/**
 * 所见即所得的字段编辑器（ProseMirror）。
 *
 * 为什么自己写 node view 而不是引一套 UI 库：卡片正文的块结构极简（段落 + 独立公式），
 * 真正需要的只有三件事——公式按 MathJax 渲染、图片从媒体库取、填空能就地改字。
 * 引整包 UI 反而要迁就它的 schema 与样式。
 *
 * 与后端的约定：保存的是 doc JSON（`doc.toJSON()`），而复习/列表/索引走标记字符串，
 * 规则见 `src-tauri/src/content.rs`。
 */

import { baseKeymap, toggleMark } from "prosemirror-commands";
import { history, redo, undo } from "prosemirror-history";
import { InputRule, inputRules } from "prosemirror-inputrules";
import { keymap } from "prosemirror-keymap";
import { Fragment, Slice, type Node as PMNode, type ResolvedPos } from "prosemirror-model";
import { NodeSelection, Plugin, TextSelection, EditorState, type Command } from "prosemirror-state";
import { Decoration, DecorationSet, EditorView, type ViewMutationRecord } from "prosemirror-view";
import {
  Bold,
  ClipboardPaste,
  Code2,
  ImagePlus,
  Italic,
  ListMinus,
  Palette,
  Redo2,
  Sigma,
  SquarePen,
  Strikethrough,
  Subscript,
  Superscript,
  Type,
  Underline,
  Undo2,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { api } from "../api";
import { ensureMediaUrl, readClipboardImage, uploadImage } from "../lib/media";
import type { MarkName, OiRegion } from "../lib/content";
import { detectIndentUnit, highlight, LANG_OPTIONS, resolveLang } from "../lib/highlight";
import { texToSvgSafe } from "../lib/mathjax";
import { getCodeColor, setCodeColor, useCodeColor } from "../lib/prefs";
import { addPaletteColor, removePaletteColor, usePalette } from "../lib/palette";
import { ContextMenu, type MenuItem } from "../components/ContextMenu";
import { FormulaDialog } from "../components/FormulaDialog";
import { emptyDoc, schema } from "./schema";
import { isDocEmpty, nextClozeGid, remapClozeGids } from "./serialize";
import {
  extractWordMath,
  hasEquationFallbackSignature,
  latexTextToMath,
  linearToLatex,
  looksLikeLinearMath,
  type WordMathResult,
} from "../lib/omml";
import { prefetchTexMml, texToMmlCached } from "../lib/mathjax";

/** 同编辑器内复制时塞进剪贴板的私有标记：用它区分「搬一段」和「从别的卡抄一段」 */
const SELF_COPY_MIME = "application/x-tiku-editor";
let editorSeq = 0;

/** 字体色预设：先给几个常用的，再加自选色轮 */
const TEXT_COLOR_PRESETS = [
  { name: "朱砂", value: "#b8452f" },
  { name: "靛蓝", value: "#2f5a8f" },
  { name: "苔绿", value: "#3f7a68" },
  { name: "赭黄", value: "#a5761f" },
  { name: "紫棠", value: "#7a4f8a" },
] as const;

// ---------------- 输入规则：`$x$` 与 `$$x$$` ----------------

const inlineMathRule = new InputRule(/\$([^$\n]+)\$$/, (state, match, start, end) => {
  return state.tr.replaceWith(start, end, schema.nodes.math_inline.create({ latex: match[1].trim() }));
});

/** 独立公式：整段就是 `$$…$$` 时把这一段换成块级公式节点 */
const blockMathRule = new InputRule(/\$\$([^$]+)\$\$$/, (state, match, start) => {
  const $start = state.doc.resolve(start);
  const para = $start.parent;
  if (para.type.name !== "paragraph" || para.textContent.trim() !== match[0].trim()) return null;
  const from = $start.before();
  return state.tr.replaceWith(
    from,
    from + para.nodeSize,
    schema.nodes.math_block.create({ latex: match[1].trim() }),
  );
});

// ---------------- 代码块：着色与缩进 ----------------

/**
 * 输入法合成期间不重算高亮。
 *
 * decoration 一变，ProseMirror 会把对应的文字节点重画一遍，而中文输入法正靠着那几个
 * 节点的组合态工作——在合成中途重画会打断候选词（WebView 里尤其明显）。
 * 合成的这几百毫秒里代码先按单色显示，`compositionend` 之后第一次 update 自动补上。
 */
let composing = false;

/** 代码高亮 = 行内 decoration，按 `lib/highlight` 的词法结果逐个套 `.tok-*` */
const codeHighlightPlugin = new Plugin({
  props: {
    decorations(state) {
      if (composing || getCodeColor() === "off") return null;
      const decos: Decoration[] = [];
      state.doc.descendants((node, pos) => {
        if (node.type.name !== "code_block") return true;
        const text = node.textContent;
        if (!text) return false;
        const lang = resolveLang(String(node.attrs.lang ?? ""), text);
        if (lang === "text") return false;
        let at = pos + 1;
        for (const tok of highlight(text, lang)) {
          if (tok.kind !== "plain") {
            decos.push(Decoration.inline(at, at + tok.text.length, { class: `tok-${tok.kind}` }));
          }
          at += tok.text.length;
        }
        return false;
      });
      return decos.length ? DecorationSet.create(state.doc, decos) : null;
    },
  },
});

const plugins: Plugin[] = [
  history(),
  keymap({ "Mod-z": undo, "Shift-Mod-z": redo, "Mod-y": redo }),
  keymap(baseKeymap),
  inputRules({ rules: [inlineMathRule, blockMathRule] }),
  codeHighlightPlugin,
];

/** 光标所在行从行首到光标之间的文字 */
function lineBefore($pos: ResolvedPos): string {
  const before = $pos.parent.textContent.slice(0, $pos.parentOffset);
  return before.slice(before.lastIndexOf("\n") + 1);
}

/**
 * 回车时对齐上一行，并且只在三种情况下多缩一级：
 * 上一行以 `{` / `(` / `[` 结尾（C 系），或上一行以 `:` 结尾且是 Python。
 * 这是 VSCode 的行为，不多不少——多缩一级的地方（比如 `else`）手动 Shift+Tab 一下就好。
 */
function smartNewlineInCode(view: EditorView): boolean {
  const { state } = view;
  const { $from, empty } = state.selection;
  if (!empty || $from.parent.type.name !== "code_block") return false;

  const text = $from.parent.textContent;
  const line = lineBefore($from);
  const lead = /^[ \t]*/.exec(line)?.[0] ?? "";
  const tail = line.trimEnd();
  const unit = detectIndentUnit(text);
  const lang = resolveLang(String($from.parent.attrs.lang ?? ""), text);
  const deeper = /[{([]$/.test(tail) || (lang === "python" && tail.endsWith(":"));

  view.dispatch(
    state.tr.insertText("\n" + lead + (deeper ? " ".repeat(unit) : "")).scrollIntoView(),
  );
  return true;
}

/** 选区覆盖到的整行（含首尾行），坐标是相对代码块内容起点的偏移 */
function codeLineRange(state: EditorState) {
  const { $from, $to } = state.selection;
  if ($from.parent.type.name !== "code_block") return null;
  const text = $from.parent.textContent;
  const start = $from.start();
  const a = $from.parentOffset;
  const b = $to.parent === $from.parent ? $to.parentOffset : text.length;

  const firstLine = text.lastIndexOf("\n", a - 1) + 1;
  let lastEnd = text.indexOf("\n", b);
  if (lastEnd < 0) lastEnd = text.length;

  const lines: { from: number; to: number }[] = [];
  let p = firstLine;
  for (;;) {
    const nl = text.indexOf("\n", p);
    const e = nl < 0 || nl > lastEnd ? lastEnd : nl;
    lines.push({ from: p, to: e });
    if (e >= lastEnd || nl < 0) break;
    p = e + 1;
  }
  return { text, start, lines };
}

/** Tab：单行插到下一个缩进位，多行给每行都加一级 */
function indentInCode(view: EditorView): boolean {
  const info = codeLineRange(view.state);
  if (!info) return false;
  const unit = detectIndentUnit(info.text);

  if (info.lines.length <= 1) {
    const col = view.state.selection.$from.parentOffset - info.lines[0].from;
    const pad = unit - (col % unit) || unit;
    view.dispatch(view.state.tr.insertText(" ".repeat(pad)).scrollIntoView());
    return true;
  }
  const tr = view.state.tr;
  for (let k = info.lines.length - 1; k >= 0; k--) {
    const at = info.start + info.lines[k].from;
    tr.insertText(" ".repeat(unit), at, at);
  }
  view.dispatch(tr.scrollIntoView());
  return true;
}

/** Shift+Tab：每行去掉一级缩进（先去掉的优先是制表符） */
function outdentInCode(view: EditorView): boolean {
  const info = codeLineRange(view.state);
  if (!info) return false;
  const unit = detectIndentUnit(info.text);
  const tr = view.state.tr;
  for (let k = info.lines.length - 1; k >= 0; k--) {
    const { from, to } = info.lines[k];
    const m = /^[ \t]+/.exec(info.text.slice(from, to));
    if (!m) continue;
    const cut = m[0].startsWith("\t") ? 1 : Math.min(unit, m[0].length);
    tr.delete(info.start + from, info.start + from + cut);
  }
  view.dispatch(tr.scrollIntoView());
  return true;
}

/** 行首只有空格时，退格一次退一个缩进位（不是一格一格地磨） */
function dedentOnBackspace(view: EditorView): boolean {
  const { state } = view;
  const { $from, empty } = state.selection;
  if (!empty || $from.parent.type.name !== "code_block") return false;
  const line = lineBefore($from);
  if (!/^[ \t]+$/.test(line)) return false;

  const unit = detectIndentUnit($from.parent.textContent);
  const cut = ((line.length - 1) % unit) + 1;
  view.dispatch(state.tr.delete($from.pos - cut, $from.pos).scrollIntoView());
  return true;
}

/**
 * 敲 `}` 时如果这一行只剩缩进空格，先退一级再把括号放下来。
 * 不这么做就得「先退格、再敲括号」，写 C 系代码时每收一个块都要多两下。
 */
function dedentOnBrace(view: EditorView, from: number, to: number, text: string): boolean {
  if (text !== "}" || from !== to) return false;
  const $pos = view.state.doc.resolve(from);
  if ($pos.parent.type.name !== "code_block") return false;
  const line = lineBefore($pos);
  if (!/^ +$/.test(line)) return false;

  const unit = detectIndentUnit($pos.parent.textContent);
  if (line.length < unit || line.length % unit !== 0) return false;

  const tr = view.state.tr.delete(from - unit, from);
  tr.insertText(text, from - unit, to - unit);
  view.dispatch(tr);
  return true;
}

/**
 * 文字样式的统一开关。
 * 上标和下标互斥：开一个之前先摘掉另一个，否则同一段文字会同时带上两个。
 */
function toggleTextMark(view: EditorView, name: MarkName): boolean {
  if (name === "sup" || name === "sub") {
    const other = schema.marks[name === "sup" ? "sub" : "sup"];
    const { from, to, empty } = view.state.selection;
    view.dispatch(
      empty
        ? view.state.tr.removeStoredMark(other)
        : view.state.tr.removeMark(from, to, other),
    );
  }
  return toggleMark(schema.marks[name])(view.state, view.dispatch);
}

/**
 * 插入代码块。
 *
 * 三种情形都收敛到「把一段文字变成代码」，因为真实动作通常是「粘一段代码进来，然后说要代码格式」：
 *   选中了文字   → 选中的那段
 *   光标在段落里 → 整个段落（多半就是刚粘进来的代码）
 *   光标在空段落 → 空代码块
 * 换完在块后面补一个空段落：代码块是尾块时，回车只会在块里续行，没地方写普通文字。
 */
function insertCode(view: EditorView) {
  const { state } = view;
  const { from, to, empty, $from } = state.selection;
  const make = (text: string) =>
    schema.nodes.code_block.create({ lang: "" }, text ? schema.text(text) : undefined);

  let tr = state.tr;
  let at: number;

  if (!empty) {
    const text = state.doc.textBetween(from, to, "\n", "\n");
    tr = tr.replaceWith(from, to, make(text));
    at = from;
  } else if ($from.parent.type.name === "paragraph") {
    const start = $from.before();
    tr = tr.replaceWith(start, start + $from.parent.nodeSize, make($from.parent.textContent));
    at = start;
  } else {
    const pos = $from.after(1);
    tr = tr.insert(pos, make(""));
    at = pos;
  }

  const block = tr.doc.nodeAt(at);
  const end = block ? at + block.nodeSize : at;
  if (end >= tr.doc.content.size) tr = tr.insert(end, schema.nodes.paragraph.create());

  tr = tr.setSelection(TextSelection.create(tr.doc, Math.min(at + 1, tr.doc.content.size)));
  view.dispatch(tr.scrollIntoView());
  view.focus();
}

// ---------------- node views ----------------

interface Callbacks {
  onEditMath: (pos: number, latex: string, display: boolean) => void;
  onEditHint: (pos: number, hint: string) => void;
  onError: (message: string) => void;
}

function mathView(display: boolean, cbs: { current: Callbacks }) {
  return (node: PMNode, _view: EditorView, getPos: () => number | undefined) => {
    let latex = String(node.attrs.latex ?? "");
    const dom = document.createElement(display ? "div" : "span");
    dom.className = display ? "tiku-math-block" : "tiku-math-inline";
    dom.setAttribute("contenteditable", "false");

    // 渲染是异步的（引擎懒加载）：用 token 防止旧结果覆盖新 LaTeX
    let renderToken = 0;
    const render = () => {
      dom.dataset.latex = latex;
      const token = ++renderToken;
      void texToSvgSafe(latex, display).then((r) => {
        if (token !== renderToken) return;
        if (r.svg) {
          dom.innerHTML = r.svg;
          dom.classList.remove("is-error");
          dom.title = "双击修改公式";
        } else {
          dom.textContent = `$${latex}$`;
          dom.classList.add("is-error");
          dom.title = r.error ?? "公式语法有误";
        }
      });
    };
    render();

    dom.addEventListener("dblclick", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const pos = getPos();
      if (typeof pos === "number") cbs.current.onEditMath(pos, latex, display);
    });

    return {
      dom,
      update(next: PMNode) {
        if (next.type !== node.type) return false;
        const l = String(next.attrs.latex ?? "");
        if (l !== latex) {
          latex = l;
          render();
        }
        return true;
      },
      ignoreMutation: () => true,
      selectNode: () => dom.classList.add("is-selected"),
      deselectNode: () => dom.classList.remove("is-selected"),
    };
  };
}

/** doc 里已有的最大填空组号 + 1：文字挖空和图片遮罩共用一套 gid */
function nextGid(doc: PMNode): number {
  let max = 0;
  doc.descendants((n) => {
    if (n.type.name === "cloze") max = Math.max(max, Number(n.attrs.gid) || 0);
    if (n.type.name === "image" && Array.isArray(n.attrs.regions)) {
      for (const r of n.attrs.regions) max = Math.max(max, Number(r.gid) || 0);
    }
    return true;
  });
  return max + 1;
}

const clamp1000 = (v: number) => Math.max(0, Math.min(1000, Math.round(v)));

/**
 * 图片 + 贴纸式挖空。
 *
 * 遮罩框存的是千分比坐标，跟图片的实际像素无关——换屏幕宽度、换导出尺寸都不用重算。
 * 拖动与缩放先只改 DOM（跟手），松手才 dispatch 一次；每动一下就写文档会让撤销栈
 * 涨出一堆无意义的中间态。
 */
function imageView(node: PMNode, view: EditorView, getPos: () => number | undefined) {
  let asset = String(node.attrs.asset ?? "");
  let regions: OiRegion[] = Array.isArray(node.attrs.regions) ? node.attrs.regions : [];
  /** 显示宽度：容器宽度的百分比（5~100），null = 原尺寸 */
  let width: number | null = Number.isFinite(Number(node.attrs.width))
    ? Number(node.attrs.width) || null
    : null;

  const dom = document.createElement("span");
  dom.className = "tiku-image-wrap";
  dom.setAttribute("contenteditable", "false");
  const img = document.createElement("img");
  img.className = "tiku-image";
  img.alt = String(node.attrs.alt ?? "");
  dom.append(img);

  /** 宽度落到 DOM：有宽度时容器按百分比撑，图随容器缩 */
  const applyWidth = () => {
    if (width) {
      dom.style.width = `${width}%`;
      img.style.width = "100%";
      img.style.height = "auto";
    } else {
      dom.style.width = "";
      img.style.width = "";
      img.style.height = "";
    }
  };
  applyWidth();

  const layer = document.createElement("span");
  layer.className = "tiku-oi-layer";
  dom.append(layer);

  const addBtn = document.createElement("button");
  addBtn.type = "button";
  addBtn.className = "tiku-oi-add";
  addBtn.textContent = "＋ 遮罩";
  addBtn.title = "在图上加一块遮罩（贴纸式挖空），双击遮罩写答案";
  addBtn.addEventListener("mousedown", (e) => e.preventDefault());
  addBtn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    const pos = getPos();
    if (pos == null) return;
    const gid = nextGid(view.state.doc);
    // 每加一块就错开一点：连着点三下时叠成一摞就没法拖了
    const off = Math.min(regions.length * 70, 280);
    const next = [
      ...regions,
      { gid, x: 80 + off, y: 80 + off, w: 300, h: 220, answer: "" },
    ];
    view.dispatch(
      view.state.tr.setNodeMarkup(pos, undefined, {
        ...view.state.doc.nodeAt(pos)?.attrs,
        regions: next,
      }),
    );
  });
  dom.append(addBtn);

  // ---------------- 宽度手柄 ----------------
  const wHandle = document.createElement("span");
  wHandle.className = "tiku-img-resize";
  wHandle.title = "拖动调宽度，双击恢复原尺寸";
  const syncHandle = () => {
    wHandle.textContent = width ? `${Math.round(width)}%` : "";
  };
  syncHandle();
  wHandle.addEventListener("mousedown", (e) => e.preventDefault());
  wHandle.addEventListener("dblclick", (e) => {
    e.preventDefault();
    e.stopPropagation();
    const pos = getPos();
    if (pos == null) return;
    view.dispatch(
      view.state.tr.setNodeMarkup(pos, undefined, {
        ...view.state.doc.nodeAt(pos)?.attrs,
        width: null,
      }),
    );
  });
  wHandle.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    // 百分比的分母是编辑器正文宽度（图片 wrap 的父级段落）
    const host = dom.parentElement as HTMLElement | null;
    const base = host?.clientWidth ?? 0;
    if (!base) return;
    const startPct = (img.getBoundingClientRect().width / base) * 100;
    const startX = e.clientX;
    let cur = Math.round(Math.max(5, Math.min(100, startPct)));
    wHandle.setPointerCapture(e.pointerId);
    wHandle.classList.add("is-dragging");

    const move = (ev: PointerEvent) => {
      cur = Math.round(Math.max(5, Math.min(100, startPct + ((ev.clientX - startX) / base) * 100)));
      width = cur;
      applyWidth();
      wHandle.textContent = `${cur}%`;
    };
    const up = () => {
      wHandle.classList.remove("is-dragging");
      wHandle.removeEventListener("pointermove", move);
      wHandle.removeEventListener("pointerup", up);
      syncHandle();
      const pos = getPos();
      if (pos == null) return;
      view.dispatch(
        view.state.tr.setNodeMarkup(pos, undefined, {
          ...view.state.doc.nodeAt(pos)?.attrs,
          width: cur,
        }),
      );
    };
    wHandle.addEventListener("pointermove", move);
    wHandle.addEventListener("pointerup", up);
  });
  dom.append(wHandle);

  const load = () => {
    const id = asset;
    ensureMediaUrl(id)
      .then((url) => {
        if (asset === id) img.src = url;
      })
      .catch(() => dom.classList.add("is-missing"));
  };
  load();

  /** 把一块遮罩画成 div：位置、编号、右下角缩放手柄、悬停出现的删除键 */
  const makeBox = (r: OiRegion, index: number) => {
    const box = document.createElement("span");
    box.className = "tiku-oi-box";
    box.dataset.oiIndex = String(index);
    box.style.left = `${r.x / 10}%`;
    box.style.top = `${r.y / 10}%`;
    box.style.width = `${r.w / 10}%`;
    box.style.height = `${r.h / 10}%`;
    box.title = r.answer ? `答案：${r.answer}` : "双击写答案";

    const label = document.createElement("span");
    label.className = "tiku-oi-label";
    label.textContent = r.answer || `第 ${r.gid} 组`;
    box.append(label);

    const handle = document.createElement("span");
    handle.className = "tiku-oi-handle";
    box.append(handle);

    const del = document.createElement("span");
    del.className = "tiku-oi-del";
    del.textContent = "×";
    del.title = "删掉这块遮罩";
    del.addEventListener("mousedown", (e) => e.preventDefault());
    del.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const pos = getPos();
      if (pos == null) return;
      const next = regions.filter((_, i) => i !== index);
      view.dispatch(
        view.state.tr.setNodeMarkup(pos, undefined, {
          ...view.state.doc.nodeAt(pos)?.attrs,
          regions: next.length ? next : null,
        }),
      );
    });
    box.append(del);

    /** 拖动 / 缩放共用一个指针流程：移动改尺寸，松手才落库 */
    const startDrag = (e: PointerEvent, mode: "move" | "resize") => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      const host = dom.getBoundingClientRect();
      if (!host.width || !host.height) return;
      const start = { x: e.clientX, y: e.clientY };
      const base = { ...regions[index] };
      box.setPointerCapture(e.pointerId);
      box.classList.add("is-dragging");

      const toUnits = (px: number, total: number) => (px / total) * 1000;

      const move = (ev: PointerEvent) => {
        const dx = toUnits(ev.clientX - start.x, host.width);
        const dy = toUnits(ev.clientY - start.y, host.height);
        let next: OiRegion;
        if (mode === "move") {
          const x = clamp1000(Math.min(base.x + dx, 1000 - base.w));
          const y = clamp1000(Math.min(base.y + dy, 1000 - base.h));
          next = { ...base, x: Math.max(0, x), y: Math.max(0, y) };
        } else {
          const w = clamp1000(Math.max(30, Math.min(base.w + dx, 1000 - base.x)));
          const h = clamp1000(Math.max(30, Math.min(base.h + dy, 1000 - base.y)));
          next = { ...base, w, h };
        }
        Object.assign(regions[index], next);
        box.style.left = `${next.x / 10}%`;
        box.style.top = `${next.y / 10}%`;
        box.style.width = `${next.w / 10}%`;
        box.style.height = `${next.h / 10}%`;
      };

      const up = () => {
        box.classList.remove("is-dragging");
        box.removeEventListener("pointermove", move);
        box.removeEventListener("pointerup", up);
        const pos = getPos();
        if (pos == null) return;
        view.dispatch(
          view.state.tr.setNodeMarkup(pos, undefined, {
            ...view.state.doc.nodeAt(pos)?.attrs,
            regions: regions.map((x, i) => (i === index ? { ...x } : x)),
          }),
        );
      };

      box.addEventListener("pointermove", move);
      box.addEventListener("pointerup", up);
    };

    box.addEventListener("pointerdown", (e) => {
      const rect = box.getBoundingClientRect();
      const nearCorner =
        e.clientX > rect.right - 14 && e.clientY > rect.bottom - 14;
      startDrag(e as PointerEvent, nearCorner ? "resize" : "move");
    });

    // 双击写答案：就地弹一个输入框，不跳对话框
    box.addEventListener("dblclick", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (box.querySelector("input")) return;
      const input = document.createElement("input");
      input.className = "tiku-oi-input";
      input.value = regions[index].answer;
      input.placeholder = "这块被遮住的内容";
      box.append(input);
      input.focus();
      input.select();

      const commit = (save: boolean) => {
        const val = input.value.trim();
        input.remove();
        if (!save || val === regions[index].answer) return;
        const pos = getPos();
        if (pos == null) return;
        const next = regions.map((x, i) => (i === index ? { ...x, answer: val } : x));
        view.dispatch(
          view.state.tr.setNodeMarkup(pos, undefined, {
            ...view.state.doc.nodeAt(pos)?.attrs,
            regions: next,
          }),
        );
      };
      input.addEventListener("blur", () => commit(true));
      input.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") {
          ev.preventDefault();
          commit(true);
        } else if (ev.key === "Escape") {
          ev.preventDefault();
          commit(false);
        }
        ev.stopPropagation();
      });
    });

    return box;
  };

  const paint = () => {
    layer.textContent = "";
    regions.forEach((r, i) => layer.append(makeBox(r, i)));
  };
  paint();

  return {
    dom,
    update(next: PMNode) {
      if (next.type !== node.type) return false;
      const a = String(next.attrs.asset ?? "");
      if (a !== asset) {
        asset = a;
        dom.classList.remove("is-missing");
        load();
      }
      img.alt = String(next.attrs.alt ?? "");
      const nw = Number.isFinite(Number(next.attrs.width)) ? Number(next.attrs.width) || null : null;
      if (nw !== width) {
        width = nw;
        applyWidth();
        syncHandle();
      }
      const nr: OiRegion[] = Array.isArray(next.attrs.regions) ? next.attrs.regions : [];
      // 内容变了才重画：拖动过程中文档没变，重画会把正在拖的节点换掉
      const changed =
        nr.length !== regions.length ||
        nr.some((r, i) => {
          const o = regions[i];
          return (
            !o ||
            o.gid !== r.gid ||
            o.x !== r.x ||
            o.y !== r.y ||
            o.w !== r.w ||
            o.h !== r.h ||
            o.answer !== r.answer
          );
        });
      regions = nr.map((r) => ({ ...r }));
      if (changed) paint();
      return true;
    },
    ignoreMutation: () => true,
    selectNode: () => dom.classList.add("is-selected"),
    deselectNode: () => dom.classList.remove("is-selected"),
  };
}

function clozeView(cbs: { current: Callbacks }) {
  return (node: PMNode, _view: EditorView, getPos: () => number | undefined) => {
    let gid = Number(node.attrs.gid ?? 1);
    const hint = () => String(node.attrs.hint ?? "");

    const dom = document.createElement("span");
    dom.className = "tiku-cloze";
    const contentDOM = document.createElement("span");
    contentDOM.className = "tiku-cloze-text";
    const badge = document.createElement("sup");
    badge.className = "tiku-cloze-gid";
    badge.setAttribute("contenteditable", "false");
    dom.append(contentDOM, badge);

    const sync = () => {
      badge.textContent = String(gid);
      dom.dataset.gid = String(gid);
      dom.title = hint() ? `提示：${hint()}` : `第 ${gid} 组填空`;
    };
    sync();

    dom.addEventListener("dblclick", (e) => {
      e.preventDefault();
      const pos = getPos();
      if (typeof pos === "number") cbs.current.onEditHint(pos, hint());
    });

    return {
      dom,
      contentDOM,
      update(next: PMNode) {
        if (next.type !== node.type) return false;
        if (Number(next.attrs.gid) !== gid || String(next.attrs.hint ?? "") !== hint()) {
          gid = Number(next.attrs.gid);
          sync();
        }
        return true;
      },
    };
  };
}

/**
 * 代码块的 node view：上面一条语言栏，下面一个可直接编辑的 `pre`。
 *
 * 正文区就是 contentDOM 本身，所以粘贴、选中、撤销都是 ProseMirror 管的原生行为；
 * 语言栏是 contenteditable=false 的附属控件，靠 stopEvent 拦住点击与按键。
 */
function codeView(node: PMNode, view: EditorView, getPos: () => number | undefined) {
  let attrs = node.attrs;

  const dom = document.createElement("div");
  dom.className = "tiku-code tiku-code-edit";

  const bar = document.createElement("div");
  bar.className = "tiku-code-bar";
  bar.setAttribute("contenteditable", "false");

  const select = document.createElement("select");
  select.className = "tiku-code-lang";
  for (const opt of LANG_OPTIONS) {
    const o = document.createElement("option");
    o.value = opt.id;
    o.textContent = opt.label;
    select.append(o);
  }
  select.value = String(attrs.lang ?? "");

  const hint = document.createElement("span");
  hint.className = "tiku-code-hint";
  hint.textContent = "Tab 缩进 · Shift+Tab 反缩进 · Enter 自动对齐";

  bar.append(select, hint);

  const pre = document.createElement("pre");
  pre.className = "tiku-code-body";
  const code = document.createElement("code");
  code.className = "tiku-code-text";
  pre.append(code);
  dom.append(bar, pre);

  select.addEventListener("change", () => {
    const pos = getPos();
    if (typeof pos !== "number") return;
    view.dispatch(view.state.tr.setNodeMarkup(pos, undefined, { ...attrs, lang: select.value }));
    view.focus();
  });

  return {
    dom,
    contentDOM: code,
    stopEvent: (e: Event) => bar.contains(e.target as Node),
    ignoreMutation: (m: ViewMutationRecord) => !code.contains(m.target as Node),
    update(next: PMNode) {
      if (next.type !== node.type) return false;
      attrs = next.attrs;
      const lang = String(attrs.lang ?? "");
      if (select.value !== lang) select.value = lang;
      return true;
    },
  };
}

// ---------------- 工具条动作 ----------------

/** 当前选区里有没有公式节点（决定复制时是否走 MathML 序列化） */
function selectionHasMath(state: EditorState): boolean {
  let has = false;
  state.selection.content().content.descendants((n) => {
    if (n.type.name === "math_inline" || n.type.name === "math_block") has = true;
  });
  return has;
}

function insertImage(view: EditorView, asset: string, alt: string) {  view.dispatch(
    view.state.tr
      .replaceSelectionWith(schema.nodes.image.create({ asset, alt }))
      .scrollIntoView(),
  );
  view.focus();
}

/**
 * 粘贴 Word 公式：把转换出的片段插进文档。
 * 全行内 → 直接塞进当前段落；含块级公式 → 按段落组织后整块替换。
 */
function insertWordMath(
  view: EditorView,
  result: WordMathResult,
  onError: (msg: string) => void,
) {
  const { tr, selection } = view.state;
  // 光标所在段落已经有文字时一律按行内插入——用户是在句子中间粘公式，
  // 独立公式会把它劈成独占一行（观感像插了张图片），Word 里也不会这样。
  // 只有粘在空段落里才保留「整段一个公式」的块级形态与居中排版。
  const paraHasText = selection.$from.parent.textContent.trim().length > 0;
  const hasBlock =
    !paraHasText && result.segments.some((s) => s.kind === "math" && s.block);

  const mathNode = (latex: string, block: boolean) =>
    block
      ? schema.nodes.math_block.create({ latex })
      : schema.nodes.math_inline.create({ latex });

  if (!hasBlock) {
    const inline: PMNode[] = [];
    for (const seg of result.segments) {
      if (seg.kind === "text") {
        const t = seg.text.trim();
        if (t) inline.push(schema.text(t));
      } else if (seg.latex) {
        inline.push(mathNode(seg.latex, false));
      }
    }
    if (!inline.length) return;
    tr.replaceSelection(new Slice(Fragment.fromArray(inline), 0, 0));
  } else {
    const top: PMNode[] = [];
    let buf: PMNode[] = [];
    const flush = () => {
      if (buf.length) top.push(schema.nodes.paragraph.create(null, buf));
      buf = [];
    };
    for (const seg of result.segments) {
      if (seg.kind === "text") {
        const t = seg.text.trim();
        if (t) buf.push(schema.text(t));
      } else if (seg.latex) {
        if (seg.block) {
          flush();
          top.push(mathNode(seg.latex, true));
        } else {
          buf.push(mathNode(seg.latex, false));
        }
      }
    }
    flush();
    if (!top.length) return;
    tr.replaceSelection(new Slice(Fragment.fromArray(top), 0, 0));
  }

  view.dispatch(tr.scrollIntoView());
  if (result.degraded > 0) {
    onError(
      `公式已粘贴，其中 ${result.degraded} 处结构未能识别、按原文文本嵌入，建议双击公式核对`,
    );
  }
}

/**
 * 选中文字包成填空；没选中就放一个可改的占位。
 *
 * `gid` 由调用方决定：新组就是「最大组 + 1」，同组就是沿用前一个填空的组号。
 */
function wrapCloze(view: EditorView, gid: number, onError: (m: string) => void) {
  const { state } = view;
  const { from, to, empty, $from, $to } = state.selection;

  if (empty) {
    const node = schema.nodes.cloze.create({ gid }, schema.text("填空"));
    view.dispatch(state.tr.replaceSelectionWith(node).scrollIntoView());
    view.focus();
    return;
  }
  if (!$from.sameParent($to)) {
    onError("填空不能跨段：先选中同一行里的文字");
    return;
  }
  const content = state.doc.slice(from, to).content;
  view.dispatch(
    state.tr.replaceWith(from, to, schema.nodes.cloze.create({ gid }, content)).scrollIntoView(),
  );
  view.focus();
}

/** 同组挖空：沿用选区前面最近一个填空的组号，找不到就当第 1 组 */
function previousClozeGid(state: EditorState): number {
  const at = state.selection.from;
  let found = 0;
  state.doc.nodesBetween(0, Math.min(at, state.doc.content.size), (node) => {
    if (node.type.name === "cloze") {
      const gid = Number(node.attrs.gid);
      if (gid > 0) found = gid;
    }
    return true;
  });
  return found || 1;
}

/** 取消填空：把节点换回它包着的文字 */
function unwrapCloze(): Command {
  return (state, dispatch) => {
    const sel = state.selection;
    const node = sel instanceof NodeSelection ? sel.node : null;
    if (node && node.type.name === "cloze") {
      if (dispatch) dispatch(state.tr.replaceWith(sel.from, sel.to, node.content));
      return true;
    }
    // 光标在填空内部：一路往上找到它
    for (let d = sel.$from.depth; d > 0; d--) {
      const n = sel.$from.node(d);
      if (n.type.name === "cloze") {
        const from = sel.$from.before(d);
        const to = sel.$from.after(d);
        if (dispatch) dispatch(state.tr.replaceWith(from, to, n.content));
        return true;
      }
    }
    return false;
  };
}

function insertMath(view: EditorView, latex: string, display: boolean) {
  const { state } = view;
  if (display) {
    const $from = state.selection.$from;
    const para = $from.parent;
    const block = schema.nodes.math_block.create({ latex });
    if (para.type.name === "paragraph" && para.content.size === 0) {
      const from = $from.before();
      view.dispatch(state.tr.replaceWith(from, from + para.nodeSize, block).scrollIntoView());
    } else {
      const at = $from.depth > 0 ? $from.after(1) : state.doc.content.size;
      const tr = state.tr.insert(at, block);
      tr.insert(at + block.nodeSize, schema.nodes.paragraph.create());
      tr.setSelection(TextSelection.create(tr.doc, at + block.nodeSize + 1));
      view.dispatch(tr.scrollIntoView());
    }
  } else {
    view.dispatch(
      state.tr.replaceSelectionWith(schema.nodes.math_inline.create({ latex })).scrollIntoView(),
    );
  }
  view.focus();
}

// ---------------- 组件 ----------------

interface Props {
  doc: PMNode | null;
  onChange: (doc: PMNode) => void;
  onSave: () => void;
  onError: (message: string) => void;
  placeholder?: string;
  autoFocus?: boolean;
  /** 只有「填空」类型才有挖空工具；问答卡挖空没有意义，会误导用户 */
  allowCloze?: boolean;
  /** 编辑已有卡片时直接定位到能改的地方（填空卡默认全选正文） */
  className?: string;
}

export function FieldEditor({
  doc,
  onChange,
  onSave,
  onError,
  placeholder,
  autoFocus,
  allowCloze = false,
  className,
}: Props) {
  const mount = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const lastDoc = useRef<PMNode | null>(null);
  const editorId = useRef("");
  const pastingSelf = useRef(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const cbs = useRef<Callbacks>({ onEditMath: () => {}, onEditHint: () => {}, onError: () => {} });
  const cbRef = useRef({ onChange, onSave, onError, allowCloze });
  cbRef.current = { onChange, onSave, onError, allowCloze };

  /** 公式弹窗：pos 非空表示在改已有节点，否则是插入 */
  const [formula, setFormula] = useState<{ pos: number | null; latex: string; display: boolean } | null>(
    null,
  );
  /** 提示编辑：双击填空后出现的小输入条 */
  const [hintEdit, setHintEdit] = useState<{ pos: number; gid: number; value: string } | null>(null);
  const [tick, setTick] = useState(0);
  const [uploading, setUploading] = useState(false);
  /** 读剪贴板截图：只在按下时读一次，和文件上传共用 uploading 的忙碌态 */
  const [clipBusy, setClipBusy] = useState(false);
  /** 编辑器内右键菜单（挖空 / 公式 / 图片） */
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  /** 字体色浮层：颜色 mark 带值，单独一个面板比堆一排按钮清楚 */
  const [colorOpen, setColorOpen] = useState(false);
  /** 用户存下的自选色，跨卡片、跨刷新保留 */
  const savedColors = usePalette("text");
  /** 色轮当前颜色，用来「存为预设」 */
  const [customColor, setCustomColor] = useState(() => savedColors[0] ?? "#7a4f8a");
  /** 代码高亮配色是全局偏好，工具条这里只负责切 */
  const codeColor = useCodeColor();

  cbs.current = {
    onError,
    onEditMath: (pos, latex, display) => setFormula({ pos, latex, display }),
    onEditHint: (pos, hint) => {
      const node = viewRef.current?.state.doc.nodeAt(pos);
      if (!node || node.type.name !== "cloze") return;
      setHintEdit({ pos, gid: Number(node.attrs.gid), value: hint });
    },
  };

  useEffect(() => {
    const el = mount.current;
    if (!el) return;

    editorId.current = `tiku-editor-${++editorSeq}`;
    const view = new EditorView(el, {
      state: EditorState.create({ doc: doc ?? emptyDoc(), plugins }),
      attributes: { class: "tiku-editor", spellcheck: "false" },
      nodeViews: {
        math_inline: mathView(false, cbs),
        math_block: mathView(true, cbs),
        image: imageView,
        cloze: clozeView(cbs),
        code_block: codeView,
      },
      handleDOMEvents: {
        // 给同编辑器内的复制/剪切打标记，粘贴时据此保留原 gid。
        // 复制含公式的内容时顺带把 [data-latex] 节点换成 MathML——
        // Word 粘贴 MathML 会自动转成原生公式（Office 官方通路）。
        copy(view, event) {
          const data = (event as ClipboardEvent).clipboardData;
          data?.setData(SELF_COPY_MIME, editorId.current);
          if (data && selectionHasMath(view.state)) {
            const slice = view.state.selection.content();
            const { dom, text } = view.serializeForClipboard(slice);
            let missing = false;
            dom.querySelectorAll<HTMLElement>("[data-latex]").forEach((el) => {
              const latex = el.getAttribute("data-latex") ?? "";
              const mml = latex ? texToMmlCached(latex) : null;
              if (mml) el.innerHTML = mml;
              else missing = true;
            });
            data.setData("text/html", dom.innerHTML);
            data.setData("text/plain", text);
            if (missing) {
              cbRef.current.onError("部分公式的 Word 形式还在准备中，稍等片刻再复制即可");
            }
            return true; // PM 不再自己序列化
          }
          return false;
        },
        cut(_view, event) {
          event.clipboardData?.setData(SELF_COPY_MIME, editorId.current);
          return false;
        },
        // 输入法合成期间别重算代码高亮（见 composing 的注释）
        compositionstart() {
          composing = true;
          return false;
        },
        compositionend() {
          composing = false;
          return false;
        },
      },
      handleTextInput(_view, from, to, text) {
        return dedentOnBrace(_view, from, to, text);
      },
      dispatchTransaction(tr) {
        const next = view.state.apply(tr);
        view.updateState(next);
        if (tr.docChanged) {
          lastDoc.current = next.doc;
          setTick((t) => t + 1); // 让工具条按选区状态重算可用项
          cbRef.current.onChange(next.doc);
        } else {
          setTick((t) => t + 1);
        }
      },
      handleKeyDown(_view, event) {
        // 语言下拉、提示输入框里的按键不归编辑器管
        const target = event.target as HTMLElement | null;
        if (target?.closest?.("select, input, textarea")) return false;

        if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
          event.preventDefault();
          cbRef.current.onSave();
          return true;
        }
        // 普通段落：Tab 插 4 个空格（Shift+Tab 留给焦点切换，不拦）
        if (
          event.key === "Tab" &&
          !event.shiftKey &&
          !event.ctrlKey &&
          !event.metaKey &&
          !event.altKey &&
          _view.state.selection.$from.parent.type.name !== "code_block"
        ) {
          event.preventDefault();
          _view.dispatch(_view.state.tr.insertText("    ").scrollIntoView());
          return true;
        }
        // 行首空格偶尔会被 WebView 吞掉：显式补一个，缩进才看得见
        if (
          event.key === " " &&
          !event.isComposing &&
          !event.ctrlKey &&
          !event.metaKey &&
          !event.altKey &&
          _view.state.selection.empty &&
          _view.state.selection.$from.parentOffset === 0
        ) {
          event.preventDefault();
          _view.dispatch(_view.state.tr.insertText(" ").scrollIntoView());
          return true;
        }
        // 代码块：Tab / Shift+Tab 调缩进，回车对齐上一行，行首退格退一个缩进位。
        // 都只在代码块里生效——普通段落里拦 Tab 会让人按不出焦点
        if (_view.state.selection.$from.parent.type.name === "code_block") {
          if (event.key === "Tab") {
            event.preventDefault();
            if (event.shiftKey) outdentInCode(_view);
            else indentInCode(_view);
            return true;
          }
          if (event.key === "Enter" && !event.shiftKey && smartNewlineInCode(_view)) {
            event.preventDefault();
            return true;
          }
          if (event.key === "Backspace" && dedentOnBackspace(_view)) {
            event.preventDefault();
            return true;
          }
        }
        // 文字样式：与 Word 一致，选中一次应用、再按一次取消
        const styleKey: Record<string, MarkName> = { b: "bold", i: "italic", u: "underline" };
        if ((event.ctrlKey || event.metaKey) && !event.shiftKey && styleKey[event.key.toLowerCase()]) {
          event.preventDefault();
          toggleTextMark(_view, styleKey[event.key.toLowerCase()]);
          return true;
        }
        // 删除线 / 上标 / 下标
        if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === "s") {
          event.preventDefault();
          toggleTextMark(_view, "strike");
          return true;
        }
        if ((event.ctrlKey || event.metaKey) && event.shiftKey && (event.key === "=" || event.key === "+")) {
          event.preventDefault();
          toggleTextMark(_view, "sup");
          return true;
        }
        if ((event.ctrlKey || event.metaKey) && !event.shiftKey && event.key === "=") {
          event.preventDefault();
          toggleTextMark(_view, "sub");
          return true;
        }
        // 挖空：与 Anki 一致，Ctrl+Shift+C 新开一组；Ctrl+Shift+X 沿用前一组
        const k = event.key.toLowerCase();
        if ((k === "c" || k === "x") && event.shiftKey && (event.ctrlKey || event.metaKey)) {
          event.preventDefault();
          if (!cbRef.current.allowCloze) {
            cbRef.current.onError("这张卡不是填空类型：把「类型」换成「填空」才能挖空");
            return true;
          }
          const st = _view.state;
          wrapCloze(
            _view,
            k === "c" ? nextClozeGid(st.doc) : previousClozeGid(st),
            (m) => cbRef.current.onError(m),
          );
          return true;
        }
        return false;
      },
      handlePaste(view, event) {
        pastingSelf.current =
          event.clipboardData?.getData(SELF_COPY_MIME) === editorId.current;
        const html = event.clipboardData?.getData("text/html") ?? "";
        const plain = event.clipboardData?.getData("text/plain") ?? "";

        // Word 公式：剪贴板 HTML 带 OMML（<m:oMath>），转 LaTeX 后建成公式节点
        if (/omath/i.test(html)) {
          const converted = extractWordMath(html);
          if (converted) {
            event.preventDefault();
            insertWordMath(view, converted, (m) => cbRef.current.onError(m));
            return true;
          }
        }

        // WPS「转换为LaTeX代码(L)」后复制出来的就是纯 LaTeX，直接建成公式节点
        const latex = latexTextToMath(plain);
        if (latex) {
          event.preventDefault();
          insertMath(view, latex.latex, latex.display);
          return true;
        }

        // WPS 专业格式（上下堆叠）：HTML 里只有 ksohtml 截图，text/plain 是压扁的
        // （分子分母直接拼接）。真实 OMML 在 WPS 的私有剪贴板格式里，JS 看不到，
        // 所以这里必须请 Rust 把 zip / OLE Embed Source 里的 document.xml 取回来。
        if (hasEquationFallbackSignature(html) && looksLikeLinearMath(plain)) {
          event.preventDefault();
          const item = Array.from(event.clipboardData?.items ?? []).find((it) =>
            it.type.startsWith("image/"),
          );
          const file = item?.getAsFile() ?? null;
          const raw = plain.trim();
          const fallbackLatex = /[/_^]/.test(raw) ? linearToLatex(raw) : null;

          const fallback = () => {
            if (fallbackLatex) {
              insertMath(view, fallbackLatex, false);
              return;
            }
            if (file) {
              setUploading(true);
              void uploadImage(file)
                .then((asset) => {
                  const alt = (file.name || "粘贴的图片").replace(/\.[^.]+$/, "") || "图片";
                  insertImage(view, asset, alt);
                })
                .catch((e) => cbRef.current.onError(e instanceof Error ? e.message : String(e)))
                .finally(() => setUploading(false));
              cbRef.current.onError(
                "没能从 WPS 剪贴板取到公式结构，已按截图贴为图片；可在 WPS 里右键「转换为LaTeX代码」后重新复制",
              );
              return;
            }
            if (raw) {
              view.dispatch(view.state.tr.insertText(raw).scrollIntoView());
              view.focus();
              cbRef.current.onError(
                "没能从 WPS 剪贴板取到公式结构，已按原样贴入；可在 WPS 里右键「转换为LaTeX代码」后重新复制",
              );
            }
          };

          void api
            .readWpsClipboardMath()
            .then((xml) => {
              const converted = xml ? extractWordMath(xml) : null;
              if (converted) {
                insertWordMath(view, converted, (m) => cbRef.current.onError(m));
                return;
              }
              fallback();
            })
            .catch(() => fallback());
          return true;
        }

        const items = Array.from(event.clipboardData?.items ?? []);
        const item = items.find((it) => it.type.startsWith("image/"));
        const file = item?.getAsFile();
        if (!file) return false;
        event.preventDefault();
        setUploading(true);
        void uploadImage(file)
          .then((asset) => {
            const alt = (file.name || "粘贴的图片").replace(/\.[^.]+$/, "") || "图片";
            insertImage(view, asset, alt);
          })
          .catch((e) => cbRef.current.onError(e instanceof Error ? e.message : String(e)))
          .finally(() => setUploading(false));
        return true;
      },
      transformPasted(slice, view) {
        // 同编辑器内搬动：复制/剪切/拖拽都留原 gid（同组一起遮的语义不能丢）
        if (pastingSelf.current) {
          pastingSelf.current = false;
          return slice;
        }
        if (view.dragging) return slice;
        // 从别的卡（或别的程序）贴进来的填空换号，不能和本卡已有的组撞车
        const source = schema.topNodeType.create(null, slice.content);
        const { doc: mapped } = remapClozeGids(source, nextClozeGid(view.state.doc));
        return new Slice(mapped.content, slice.openStart, slice.openEnd);
      },
    });

    viewRef.current = view;
    lastDoc.current = view.state.doc;
    if (autoFocus) view.focus();
    return () => {
      view.destroy();
      viewRef.current = null;
    };
    // 只挂一次：外部 doc 变化走下面的同步 effect
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    // doc 变 null 也要清空：换题型时同名但换内容的字段会复用同一个编辑器实例，
    // 只 return 会让界面留着上一题型的旧字，而保存取的是 docs 里的空值。
    const next = doc ?? emptyDoc();
    const prev = lastDoc.current;
    // 有些调用方每次渲染都把 doc JSON 重新解析成新节点：这里比内容而不是比引用，
    // 否则每敲一个字都会重建 EditorState，光标跳回开头
    if (prev && next.eq(prev)) return;
    lastDoc.current = next;
    view.updateState(EditorState.create({ doc: next, plugins }));
  }, [doc]);

  // 预热文档里所有公式的 MathML（复制到 Word 用）；引擎懒加载，失败静默走降级
  useEffect(() => {
    if (!doc) return;
    doc.descendants((n) => {
      if ((n.type.name === "math_inline" || n.type.name === "math_block") && n.attrs.latex) {
        void prefetchTexMml(String(n.attrs.latex));
      }
    });
  }, [doc]);

  /** 配色开关变了要重算 decoration：空事务足以让 ProseMirror 重取一次 props.decorations */
  useEffect(() => {
    const view = viewRef.current;
    if (view) view.dispatch(view.state.tr);
  }, [codeColor]);

  const view = viewRef.current;
  const sel = view?.state.selection;
  const clozeSelected =
    !!sel &&
    (sel instanceof NodeSelection
      ? sel.node.type.name === "cloze"
      : sel.$from.parent.type.name === "cloze" ||
        (sel.$from.depth > 1 && sel.$from.node(sel.$from.depth - 1).type.name === "cloze"));

  // 有代码块时才显示配色开关：没代码的卡片上多一个按钮只是噪音
  const hasCode = useMemo(() => {
    let found = false;
    doc?.descendants((n) => {
      if (n.type.name === "code_block") found = true;
      return !found;
    });
    return found;
  }, [doc]);

  // tick 只是用来在每次 dispatch 后重算工具条状态，值本身不用
  void tick;

  /** 光标处是否已带某种样式（用于按钮高亮） */
  const markOn = (name: MarkName) => {
    const st = view?.state;
    if (!st) return false;
    const s = st.selection;
    if (s.empty) {
      const marks = st.storedMarks ?? s.$from.marks();
      return marks.some((m) => m.type.name === name);
    }
    return st.doc.rangeHasMark(s.from, s.to, schema.marks[name]);
  };

  const applyMark = (name: MarkName) => {
    const v = viewRef.current;
    if (!v) return;
    toggleTextMark(v, name);
    v.focus();
  };

  /**
   * 字体颜色：选中文字就改这一段；没选中就改后续输入（storedMark）。
   * 再点同一个颜色等于取消，和其余样式按钮的 toggle 口径一致。
   */
  const applyTextColor = (color: string | null) => {
    const v = viewRef.current;
    if (!v) return;
    const type = schema.marks.color;
    const { state } = v;
    const { from, to, empty } = state.selection;
    let tr = state.tr;
    if (empty) {
      const stored = (state.storedMarks ?? state.selection.$from.marks()).find(
        (m) => m.type === type,
      );
      const same = !!color && stored?.attrs.color?.toLowerCase() === color;
      if (same && stored) tr = tr.removeStoredMark(stored);
      else if (color) tr = tr.addStoredMark(type.create({ color }));
      else if (stored) tr = tr.removeStoredMark(stored);
    } else {
      const allSame =
        !!color &&
        (() => {
          let found = false;
          let same = true;
          state.doc.nodesBetween(from, to, (node) => {
            if (!node.isText) return;
            found = true;
            const m = node.marks.find((x) => x.type === type);
            if (m?.attrs.color?.toLowerCase() !== color) same = false;
          });
          return found && same;
        })();
      if (allSame || !color) tr = tr.removeMark(from, to, type);
      else tr = tr.addMark(from, to, type.create({ color }));
    }
    v.dispatch(tr.scrollIntoView());
    v.focus();
  };

  /**
   * 工具条按钮拿到焦点时，Ctrl+Z / Ctrl+Y 也归正文历史。
   * 正文与输入框本来就各管各的撤销，这里只补「点在按钮上按快捷键像没反应」那段。
   */
  const handleChromeKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
    const key = e.key.toLowerCase();
    const wantUndo = key === "z" && !e.shiftKey;
    const wantRedo = (key === "z" && e.shiftKey) || key === "y";
    if (!wantUndo && !wantRedo) return;
    const target = e.target as HTMLElement | null;
    if (!target?.closest(".tiku-toolbar")) return;
    e.preventDefault();
    e.stopPropagation();
    const v = viewRef.current;
    if (!v) return;
    if (wantUndo) undo(v.state, v.dispatch);
    else redo(v.state, v.dispatch);
    v.focus();
  };

  /**
   * 读剪贴板截图并插入光标处。走编辑器事务而不是外部替换 doc，
   * 这样插入动作能进 history，紧接着 Ctrl+Z 可以撤回。
   */
  const pasteClipboardImage = async () => {
    const v = viewRef.current;
    if (!v || clipBusy) return;
    setClipBusy(true);
    try {
      const asset = await readClipboardImage();
      // 读剪贴板是异步的，期间弹窗可能已经关掉
      const cur = viewRef.current;
      if (cur) insertImage(cur, asset, "剪贴板图片");
    } catch (e) {
      cbRef.current.onError(e instanceof Error ? e.message : String(e));
    } finally {
      setClipBusy(false);
    }
  };

  // 工具条与右键菜单共用同一批动作，避免「按钮里有、右键里没有」
  const addCloze = (sameGroup: boolean) => {
    const v = viewRef.current;
    if (!v) return;
    wrapCloze(v, sameGroup ? previousClozeGid(v.state) : nextClozeGid(v.state.doc), onError);
  };

  const editorMenu: MenuItem[] = [
    ...(allowCloze
      ? ([
          {
            label: "挖空",
            icon: <SquarePen size={13} strokeWidth={1.8} />,
            onSelect: () => addCloze(false),
          },
          {
            label: "取消填空",
            icon: <ListMinus size={13} strokeWidth={1.8} />,
            onSelect: () => {
              const v = viewRef.current;
              if (!v) return;
              unwrapCloze()(v.state, v.dispatch);
            },
          },
          { label: "", separator: true, onSelect: () => {} },
        ] as MenuItem[])
      : []),
    {
      label: "插入公式",
      icon: <Sigma size={13} strokeWidth={1.8} />,
      onSelect: () => setFormula({ pos: null, latex: "", display: false }),
    },
    {
      label: "插入图片",
      icon: <ImagePlus size={13} strokeWidth={1.8} />,
      onSelect: () => fileInput.current?.click(),
    },
    {
      label: "插入代码",
      icon: <Code2 size={13} strokeWidth={1.8} />,
      onSelect: () => {
        const v = viewRef.current;
        if (v) insertCode(v);
      },
    },
    { label: "", separator: true, onSelect: () => {} },
    {
      label: "撤销",
      icon: <Undo2 size={13} strokeWidth={1.8} />,
      onSelect: () => {
        const v = viewRef.current;
        if (v) undo(v.state, v.dispatch);
      },
    },
    {
      label: "重做",
      icon: <Redo2 size={13} strokeWidth={1.8} />,
      onSelect: () => {
        const v = viewRef.current;
        if (v) redo(v.state, v.dispatch);
      },
    },
  ];

  return (
    <div className={className} onKeyDown={handleChromeKeyDown}>
      <div className="tiku-toolbar">
        <button
          type="button"
          title="加粗（Ctrl+B）"
          className={markOn("bold") ? "is-active" : undefined}
          onClick={() => applyMark("bold")}
        >
          <Bold size={13} strokeWidth={2.1} />
        </button>
        <button
          type="button"
          title="斜体（Ctrl+I）"
          className={markOn("italic") ? "is-active" : undefined}
          onClick={() => applyMark("italic")}
        >
          <Italic size={13} strokeWidth={2.1} />
        </button>
        <button
          type="button"
          title="下划线（Ctrl+U）"
          className={markOn("underline") ? "is-active" : undefined}
          onClick={() => applyMark("underline")}
        >
          <Underline size={13} strokeWidth={2.1} />
        </button>
        <button
          type="button"
          title="删除线（Ctrl+Shift+S）"
          className={markOn("strike") ? "is-active" : undefined}
          onClick={() => applyMark("strike")}
        >
          <Strikethrough size={13} strokeWidth={2.1} />
        </button>
        <button
          type="button"
          title="上标（Ctrl+Shift+=）"
          className={markOn("sup") ? "is-active" : undefined}
          onClick={() => applyMark("sup")}
        >
          <Superscript size={13} strokeWidth={2.1} />
        </button>
        <button
          type="button"
          title="下标（Ctrl+=）"
          className={markOn("sub") ? "is-active" : undefined}
          onClick={() => applyMark("sub")}
        >
          <Subscript size={13} strokeWidth={2.1} />
        </button>
        <div className="relative">
          <button
            type="button"
            title="字体颜色：选中文字后选色，再点同色取消"
            data-editor-text-color
            className={colorOpen ? "is-active" : undefined}
            onClick={() => setColorOpen((o) => !o)}
          >
            <Type size={13} strokeWidth={2.1} />
          </button>
          {colorOpen && (
            <div
              className="absolute left-0 top-full z-30 mt-1 w-[340px] max-w-[calc(100vw-40px)] rounded-md border border-line bg-surface p-2 shadow-lg"
              onMouseDown={(e) => {
                // 别让浮层抢走编辑器选区；色轮本身要放行才能弹出系统面板
                if ((e.target as HTMLElement).tagName !== "INPUT") e.preventDefault();
              }}
            >
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  title="恢复默认字色"
                  data-editor-color-default
                  className="shrink-0 whitespace-nowrap rounded border border-line px-1.5 py-0.5 text-[11px] text-ink-soft transition hover:border-[#d8cfc2] hover:text-ink"
                  onClick={() => {
                    applyTextColor(null);
                    setColorOpen(false);
                  }}
                >
                  默认
                </button>
                {TEXT_COLOR_PRESETS.map((preset) => (
                  <button
                    key={preset.value}
                    type="button"
                    title={preset.name}
                    data-editor-color-preset={preset.value}
                    aria-label={preset.name}
                    className="h-5 w-5 rounded-full border border-black/10 transition hover:scale-110"
                    style={{ backgroundColor: preset.value }}
                    onClick={() => {
                      applyTextColor(preset.value);
                      setColorOpen(false);
                    }}
                  />
                ))}
                <label title="自选字体颜色" className="ml-auto flex cursor-pointer items-center gap-1 text-[11px] text-ink-faint">
                  <input
                    type="color"
                    value={customColor}
                    data-editor-color-custom
                    className="h-5 w-5 cursor-pointer rounded border border-line bg-transparent p-0"
                    onChange={(e) => {
                      const value = e.target.value.toLowerCase();
                      setCustomColor(value);
                      applyTextColor(value);
                    }}
                  />
                  自选
                </label>
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-1 border-t border-line pt-2">
                <button
                  type="button"
                  title="把当前自选色存为预设，下次直接点"
                  data-editor-color-save
                  className="shrink-0 whitespace-nowrap rounded border border-line px-1.5 py-0.5 text-[11px] text-ink-soft transition hover:border-[#d8cfc2] hover:text-ink"
                  onClick={() => addPaletteColor("text", customColor)}
                >
                  ＋ 存为预设
                </button>
                {savedColors.length === 0 && (
                  <span className="text-[11px] text-ink-faint">还没存自选色</span>
                )}
                {savedColors.map((color) => (
                  <span key={color} className="group relative inline-flex">
                    <button
                      type="button"
                      title={`已存色 ${color}`}
                      data-editor-color-saved={color}
                      aria-label={color}
                      className="h-5 w-5 rounded-full border border-black/10 transition hover:scale-110"
                      style={{ backgroundColor: color }}
                      onClick={() => {
                        applyTextColor(color);
                        setColorOpen(false);
                      }}
                    />
                    <button
                      type="button"
                      title={`移除 ${color}`}
                      data-editor-color-remove={color}
                      className="absolute -right-1 -top-1 h-3.5 w-3.5 items-center justify-center rounded-full bg-surface text-[10px] leading-none text-ink-faint opacity-0 shadow transition group-hover:opacity-100 hover:text-accent"
                      onClick={() => removePaletteColor("text", color)}
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
        <span className="mx-1 h-4 w-px bg-line" />
        <button
          type="button"
          title="插入公式（也可以直接敲 $x$）"
          onClick={() => {
            const v = viewRef.current;
            if (!v) return;
            const s = v.state.selection;
            if (s instanceof NodeSelection && s.node.type.name.startsWith("math_")) {
              setFormula({
                pos: s.from,
                latex: String(s.node.attrs.latex ?? ""),
                display: s.node.type.name === "math_block",
              });
              return;
            }
            setFormula({ pos: null, latex: "", display: false });
          }}
        >
          <Sigma size={13} strokeWidth={1.9} />
        </button>
        <button
          type="button"
          title="插入图片（也可以直接粘贴截图）"
          disabled={uploading}
          onClick={() => fileInput.current?.click()}
        >
          <ImagePlus size={13} strokeWidth={1.9} />
        </button>
        <button
          type="button"
          title="读剪贴板截图（只在你按下时读一次；插入后可按 Ctrl+Z 撤回）"
          disabled={clipBusy || uploading}
          onClick={() => void pasteClipboardImage()}
        >
          <ClipboardPaste size={13} strokeWidth={1.9} />
        </button>
        <button
          type="button"
          title="代码专区：把光标所在段落（或选中的文字）转成代码块，Tab 缩进、回车自动对齐"
          onClick={() => {
            const v = viewRef.current;
            if (v) insertCode(v);
          }}
        >
          <Code2 size={13} strokeWidth={1.9} />
        </button>
        {hasCode && (
          <button
            type="button"
            title={
              codeColor === "on"
                ? "代码配色：彩色（教材风格的关键字 / 字符串 / 注释着色），点一下变单色"
                : "代码配色：单色（只留正文字色），点一下恢复彩色"
            }
            className={codeColor === "on" ? "is-active" : undefined}
            onClick={() => setCodeColor(codeColor === "on" ? "off" : "on")}
          >
            <Palette size={13} strokeWidth={1.9} />
          </button>
        )}
        {allowCloze && (
          <>
            <button
              type="button"
              title="挖空：把选中的文字做成填空（Ctrl+Shift+C）。想和前一处合成一组按 Ctrl+Shift+X"
              onClick={() => addCloze(false)}
            >
              <SquarePen size={13} strokeWidth={1.9} />
            </button>
            <button
              type="button"
              title="取消选中处的填空"
              disabled={!clozeSelected}
              onClick={() => {
                const v = viewRef.current;
                if (!v) return;
                unwrapCloze()(v.state, v.dispatch);
              }}
            >
              <ListMinus size={13} strokeWidth={1.9} />
            </button>
          </>
        )}
        <button
          type="button"
          title="撤销（Ctrl+Z）"
          data-editor-undo
          onClick={() => {
            const v = viewRef.current;
            if (!v) return;
            undo(v.state, v.dispatch);
            v.focus();
          }}
        >
          <Undo2 size={13} strokeWidth={1.9} />
        </button>
        <button
          type="button"
          title="重做（Ctrl+Y 或 Shift+Ctrl+Z）"
          data-editor-redo
          onClick={() => {
            const v = viewRef.current;
            if (!v) return;
            redo(v.state, v.dispatch);
            v.focus();
          }}
        >
          <Redo2 size={13} strokeWidth={1.9} />
        </button>
        {(uploading || clipBusy) && (
          <span className="text-[11px] text-ink-faint">{clipBusy ? "读取中…" : "上传中…"}</span>
        )}
      </div>

      <div
        className="relative"
        onContextMenu={(e) => {
          if (!(e.target as HTMLElement).closest(".tiku-editor")) return;
          e.preventDefault();
          setMenu({ x: e.clientX, y: e.clientY });
        }}
      >
        <div ref={mount} className="tiku-editor-host" />
        {placeholder && doc && isDocEmpty(doc) && (
          <span className="tiku-editor-placeholder">{placeholder}</span>
        )}
      </div>

      {menu && (
        <ContextMenu x={menu.x} y={menu.y} items={editorMenu} onClose={() => setMenu(null)} />
      )}

      {hintEdit && (
        <div className="mt-1.5 flex items-center gap-2 rounded-md border border-line bg-paper px-2 py-1">
          <span className="text-[11.5px] text-ink-faint">第 {hintEdit.gid} 组提示</span>
          <input
            autoFocus
            value={hintEdit.value}
            onChange={(e) => setHintEdit((h) => (h ? { ...h, value: e.target.value } : h))}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                setHintEdit(null);
              }
              if (e.key === "Enter") {
                e.preventDefault();
                const v = viewRef.current;
                if (!v) return;
                const node = v.state.doc.nodeAt(hintEdit.pos);
                if (node) {
                  v.dispatch(
                    v.state.tr.setNodeMarkup(hintEdit.pos, undefined, {
                      ...node.attrs,
                      hint: hintEdit.value,
                    }),
                  );
                }
                setHintEdit(null);
              }
            }}
            placeholder="留空表示没有提示"
            className="min-w-0 flex-1 bg-transparent text-[12px] outline-none placeholder:text-ink-faint"
          />
        </div>
      )}

      <input
        ref={fileInput}
        type="file"
        accept="image/png,image/jpeg,image/gif,image/webp,image/bmp"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          const v = viewRef.current;
          if (!file || !v) return;
          setUploading(true);
          void uploadImage(file)
            .then((asset) => {
              const alt = file.name.replace(/\.[^.]+$/, "").trim() || "图片";
              insertImage(v, asset, alt);
            })
            .catch((err) => onError(err instanceof Error ? err.message : String(err)))
            .finally(() => {
              setUploading(false);
              if (fileInput.current) fileInput.current.value = "";
            });
        }}
      />

      <FormulaDialog
        open={formula !== null}
        initial={formula?.latex}
        initialDisplay={formula?.display}
        onCancel={() => setFormula(null)}
        onInsert={(latex, display) => {
          const v = viewRef.current;
          const target = formula;
          setFormula(null);
          if (!v || !target) return;
          if (target.pos !== null) {
            const node = v.state.doc.nodeAt(target.pos);
            if (node) {
              const type = display ? schema.nodes.math_block : schema.nodes.math_inline;
              // 块级与行内互换时节点类型也换，否则沿用原位置
              if (node.type === type) {
                v.dispatch(v.state.tr.setNodeMarkup(target.pos, undefined, { latex }));
              } else {
                v.dispatch(
                  v.state.tr.replaceWith(
                    target.pos,
                    target.pos + node.nodeSize,
                    type.create({ latex }),
                  ),
                );
              }
            }
          } else {
            insertMath(v, latex, display);
          }
          // 改已有公式走的是 setNodeMarkup，不会像 insertMath 那样收尾聚焦；
          // 不把焦点还给编辑器，紧接着按 Ctrl+Z 会落在按钮上，看起来像“撤销没反应”
          v.focus();
        }}
      />
    </div>
  );
}
