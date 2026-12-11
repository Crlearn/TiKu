/**
 * ProseMirror doc 与标记字符串的互转。
 *
 * 存库用 doc（`card.fields` 的每个值是 doc JSON），下游一律用标记字符串：
 * 模板渲染、全文索引、列表预览、将来的导出都只认文本，不需要认识 JSON 结构。
 *
 * 两个方向都要稳：编辑器打开旧卡片时 `markerToDoc`，保存时 `docToField`，
 * 而复习界面拿到的 `front`/`back` 是 Rust 侧按同一套规则生成的字符串。
 * 所以这里与 `src-tauri/src/content.rs` 的规则必须逐条对齐，测试里也各写一份。
 */

import { Fragment, Node as PMNode, type Mark } from "prosemirror-model";
import { MARK_ORDER, parseContent, type MarkName, type OiRegion, type Segment } from "../lib/content";
import { emptyDoc, schema } from "./schema";

// ---------------- 文字样式 ----------------

/** `<b>` / `<i>` / `<u>`：写进库里的形态，与 `lib/content.ts` 的解析规则一一对应 */
const MARK_TAG: Record<MarkName, string> = {
  bold: "b",
  italic: "i",
  underline: "u",
  strike: "s",
  sup: "sup",
  sub: "sub",
  color: "color",
};

function marksFrom(names?: MarkName[], color?: string): Mark[] {
  return (names ?? [])
    .map((n) => (n === "color" && !color ? null : schema.marks[n].create(n === "color" ? { color } : undefined)))
    .filter((m): m is Mark => m !== null);
}

function markNamesOf(node: PMNode): MarkName[] {
  const names = node.marks
    .map((m) => m.type.name)
    .filter(
      (n): n is MarkName =>
        n === "bold" ||
        n === "italic" ||
        n === "underline" ||
        n === "strike" ||
        n === "sup" ||
        n === "sub" ||
        n === "color",
    );
  return MARK_ORDER.filter((m) => names.includes(m));
}

function colorOf(node: PMNode): string | undefined {
  const mark = node.marks.find((m) => m.type.name === "color");
  if (!mark) return undefined;
  const value = typeof mark.attrs.color === "string" ? mark.attrs.color.toLowerCase() : "";
  return /^#[0-9a-f]{6}$/.test(value) ? value : undefined;
}

// ---------------- 字符串 → doc ----------------

function inlineNode(seg: Segment): PMNode | null {
  switch (seg.type) {
    case "text":
      return seg.text ? schema.text(seg.text, marksFrom(seg.marks, seg.color)) : null;
    case "math":
      return schema.node(seg.display ? "math_block" : "math_inline", { latex: seg.latex });
    case "image":
      return schema.node("image", {
        asset: seg.asset,
        alt: seg.alt,
        width: seg.width ?? null,
        regions: seg.regions?.length ? seg.regions : null,
      });
    case "cloze":
      return schema.node("cloze", { gid: seg.gid, hint: seg.hint }, clozeContent(seg.text));
    default:
      return null;
  }
}

/** 填空里允许再放公式：`{{c1::比重 $\dfrac{A}{B}$}}` 是常见写法。 */
function clozeContent(text: string): PMNode[] {
  const nodes: PMNode[] = [];
  for (const seg of parseContent(text.replace(/\n/g, " "))) {
    if (seg.type === "text") {
      if (seg.text) nodes.push(schema.text(seg.text, marksFrom(seg.marks, seg.color)));
      continue;
    }
    // 填空里不再嵌套填空，遇到就按原文当文本
    if (seg.type === "cloze") {
      nodes.push(schema.text(`{{c${seg.gid}::${seg.text}}}`));
      continue;
    }
    const n = inlineNode(seg);
    if (n) nodes.push(n);
  }
  return nodes;
}

/** 标记字符串 → doc。空串得到「一个空段落」，保证 doc 结构合法。 */
export function markerToDoc(src: string): PMNode {
  if (!src.trim()) return emptyDoc();

  const blocks: PMNode[] = [];
  let inline: PMNode[] = [];
  const flush = () => {
    blocks.push(schema.node("paragraph", null, inline));
    inline = [];
  };

  for (const seg of parseContent(src)) {
    if (seg.type === "text") {
      // 换行即分段：库里一直是「用户敲的换行就是排版」，这里保持一致。
      // 但紧跟独立公式的那个换行只是块分隔符（序列化时拼上去的），
      // 不该再额外造一个空段落，否则每次往返都会多出一行空白。
      const parts = seg.text.split("\n");
      parts.forEach((part, i) => {
        if (part) inline.push(schema.text(part, marksFrom(seg.marks, seg.color)));
        if (i < parts.length - 1) {
          const last = blocks[blocks.length - 1];
          if (inline.length || (last && last.type.name === "paragraph")) flush();
        }
      });
      continue;
    }
    if (seg.type === "math" && seg.display) {
      // 独立公式独占一块，前面的行内内容先收尾
      if (inline.length) flush();
      blocks.push(schema.node("math_block", { latex: seg.latex }));
      continue;
    }
    if (seg.type === "code") {
      // 代码块同理：整块内容是一段文字，换行留在文本节点里（pre 语义）
      if (inline.length) flush();
      blocks.push(
        schema.node(
          "code_block",
          { lang: seg.lang },
          seg.text ? schema.text(seg.text) : undefined,
        ),
      );
      continue;
    }
    const n = inlineNode(seg);
    if (n) inline.push(n);
  }
  if (inline.length) flush();
  return schema.node("doc", null, blocks);
}

// ---------------- doc → 字符串 ----------------

/** 文本里的 `$` 要转义，否则序列化回去会被当成公式定界符。 */
function escapeText(text: string): string {
  return text.replace(/\$/g, "\\$");
}

function inlineMarker(parent: PMNode): string {
  let out = "";
  /** 已经打开、还没闭合的样式标签；原子的公式/图片/填空不打断它们 */
  const open: MarkName[] = [];
  /** 当前打开的字体色：相邻文字颜色不同时必须先闭合再重开 */
  let openColor: string | undefined;
  const closeSome = (want: MarkName[]) => {
    for (let i = open.length - 1; i >= 0; i--) {
      if (!want.includes(open[i])) {
        out += `</${MARK_TAG[open[i]]}>`;
        open.splice(i, 1);
      }
    }
  };
  const openSome = (want: MarkName[], color?: string) => {
    for (const m of want) {
      if (!open.includes(m)) {
        out += m === "color" && color ? `<color=${color}>` : `<${MARK_TAG[m]}>`;
        open.push(m);
      }
    }
  };

  parent.forEach((child) => {
    switch (child.type.name) {
      case "text": {
        // 相邻文字节点的样式可能不同，先补齐差异再写字
        const want = markNamesOf(child);
        const c = colorOf(child);
        if (open.includes("color") && openColor !== c) {
          out += "</color>";
          open.splice(open.indexOf("color"), 1);
          openColor = undefined;
        }
        closeSome(want);
        openSome(want, c);
        openColor = want.includes("color") ? c : undefined;
        out += escapeText(child.text ?? "");
        break;
      }
      case "math_inline":
        out += `$${child.attrs.latex}$`;
        break;
      case "math_block":
        out += `$$${child.attrs.latex}$$`;
        break;
      case "image": {
        // 宽度参数与 Rust `content.rs` 的输出规则一致：5~100 的百分比才写，`?w=`
        const w = Number(child.attrs.width);
        const size = Number.isFinite(w) && w >= 5 && w <= 100 ? `?w=${Math.round(w)}` : "";
        out += `![${child.attrs.alt ?? ""}](asset:${child.attrs.asset}${size})`;
        // 遮罩紧跟图片：坐标千分比，答案 uri 编码（它可能带逗号、分号、右花括号）
        const regions = child.attrs.regions;
        if (Array.isArray(regions) && regions.length) {
          const body = regions
            .map(
              (r: { gid: number; x: number; y: number; w: number; h: number; answer?: string }) =>
                `${r.gid},${r.x},${r.y},${r.w},${r.h},${encodeURIComponent(r.answer ?? "")}`,
            )
            .join(";");
          out += `{{oi:${body}}}`;
        }
        break;
      }
      case "cloze": {
        const hint = child.attrs.hint ? `::${child.attrs.hint}` : "";
        out += `{{c${child.attrs.gid}::${inlineMarker(child)}${hint}}}`;
        break;
      }
      default:
        out += inlineMarker(child);
    }
  });

  closeSome([]);
  return out;
}

/** doc → 标记字符串。块之间用换行连接，独立公式还原成 `$$…$$`，代码块还原成围栏。 */
export function docToMarker(doc: PMNode): string {
  const parts: string[] = [];
  doc.forEach((block) => {
    if (block.type.name === "math_block") {
      parts.push(`$$${block.attrs.latex}$$`);
    } else if (block.type.name === "code_block") {
      const lang = String(block.attrs.lang ?? "");
      // 结尾的换行是围栏前的分隔，不写进代码内容；读回来会再被剥掉一次，往返稳定
      parts.push("```" + lang + "\n" + block.textContent + "\n```");
    } else {
      parts.push(inlineMarker(block));
    }
  });
  return parts.join("\n");
}

// ---------------- doc → 纯文本 ----------------

function plainInline(node: PMNode): string {
  switch (node.type.name) {
    case "text":
      return node.text ?? "";
    case "math_inline":
    case "math_block":
      return ` ${node.attrs.latex} `;
    case "image":
      return node.attrs.alt ? `［图：${node.attrs.alt}］` : "［图］";
    default: {
      // 段落、填空：递归取子节点，公式和图片才不会被 textContent 吞掉
      let out = "";
      node.forEach((child) => {
        out += plainInline(child);
      });
      return out;
    }
  }
}

/** 正文是否算「空」：既没字，也没有公式 / 图片这类不带文字的原子节点。 */
export function isDocEmpty(doc: PMNode): boolean {
  let atom = false;
  doc.descendants((node) => {
    if (node.isAtom) {
      atom = true;
      return false;
    }
    return !atom;
  });
  return !atom && doc.textContent.trim().length === 0;
}

/** 纯文本：列表预览、建卡「有没有内容」的判断都用它。 */
export function docToPlain(doc: PMNode): string {
  const parts: string[] = [];
  doc.forEach((block) => {
    parts.push(plainInline(block));
  });
  return parts.join("\n");
}

// ---------------- 打字时没被规则吃掉的 `$…$` ----------------

/**
 * 把文本节点里残留的 `$…$` 提升成公式节点。
 *
 * 输入规则只认「逐字输入」；用中文输入法敲 `$`、整段粘贴、或者从旧数据里读进来时，
 * 规则不会响，`$x^2$` 就以纯文字存下去了。保存与加载各走一次这里兜底。
 */
function splitInlineMath(node: PMNode): PMNode[] {
  const text = node.text ?? "";
  if (!text.includes("$") || text.includes("$$")) return [node];
  const segs = parseContent(text);
  if (!segs.some((s) => s.type === "math")) return [node];
  const out: PMNode[] = [];
  for (const seg of segs) {
    if (seg.type === "text") {
      if (seg.text) out.push(schema.text(seg.text, node.marks));
    } else if (seg.type === "math" && !seg.display) {
      out.push(schema.node("math_inline", { latex: seg.latex }));
    } else {
      // 图片、填空、独立公式不该出现在文本节点里，原样留着更安全
      return [node];
    }
  }
  return out.length ? out : [node];
}

export function normalizeTypedMath(doc: PMNode): PMNode {
  let changed = false;
  const blocks: PMNode[] = [];

  doc.forEach((block) => {
    if (block.type.name !== "paragraph") {
      blocks.push(block);
      return;
    }
    // 整段就是一个 `$$…$$`：单独成行的写法，升级成块级公式
    if (block.childCount === 1 && block.firstChild?.isText) {
      const m = /^\s*\$\$([^$]+)\$\$\s*$/.exec(block.textContent);
      if (m && m[1].trim()) {
        blocks.push(schema.node("math_block", { latex: m[1].trim() }));
        changed = true;
        return;
      }
    }
    const kids: PMNode[] = [];
    block.forEach((child) => {
      if (child.isText) {
        const parts = splitInlineMath(child);
        if (parts.length !== 1 || parts[0] !== child) changed = true;
        kids.push(...parts);
      } else {
        kids.push(child);
      }
    });
    blocks.push(
      kids.length === block.childCount ? block : schema.node("paragraph", block.attrs, kids),
    );
  });

  return changed ? schema.node("doc", null, blocks) : doc;
}

// ---------------- 字段值（未知形态）适配 ----------------
/** 字段值可能是 doc JSON、旧字符串、null，统一转成 doc。 */
export function valueToDoc(value: unknown): PMNode {
  // 附题等配置在内存里直接存的是 PMNode（编辑器 onChange 的产物），
  // 不能当 JSON 解析：它的 `type` 是 NodeType 对象而不是 "doc"，会被误判成空文档
  if (value instanceof PMNode) return value;
  if (typeof value === "string") return normalizeTypedMath(markerToDoc(value));
  if (value && typeof value === "object") {
    const v = value as { type?: unknown };
    if (v.type === "doc") {
      try {
        return normalizeTypedMath(schema.nodeFromJSON(value));
      } catch {
        return emptyDoc();
      }
    }
  }
  return emptyDoc();
}

/** 字段值 → 纯文本（公式留 LaTeX、图片留 alt）。导出、判空、比较都用它，不用于列表显示。 */
export function valueToPlain(value: unknown): string {
  if (typeof value === "string") return docToPlain(markerToDoc(value));
  if (value && typeof value === "object") return docToPlain(valueToDoc(value));
  return "";
}

// ---------------- 列表预览：分段 ----------------

/**
 * 一行摘要按「段」返回。
 *
 * 之前这里是把公式折成「〈公式〉」的纯文本，但列表里看到 `$x^2$` 这种半成品
 * 更难受——干脆把段交给组件，让它真的用 MathJax 渲染，公式才和卡片里一致。
 * 图片同理交给组件出缩略图；填空在列表里就是普通文字，不做任何标记。
 */
export type PreviewSeg =
  | { kind: "text"; text: string; color?: string }
  | { kind: "math"; latex: string }
  | { kind: "image"; asset: string; alt: string };

function simpleText(node: PMNode): string {
  let out = "";
  node.forEach((child) => {
    out += child.isText ? (child.text ?? "") : simpleText(child);
  });
  return out;
}

export function docToPreviewSegments(doc: PMNode, budget = 120): PreviewSeg[] {
  const out: PreviewSeg[] = [];
  let used = 0;
  let done = false;

  const pushRaw = (text: string, color?: string) => {
    if (done || !text) return;
    const room = budget - used;
    if (room <= 0) {
      done = true;
      return;
    }
    if (text.length > room) {
      out.push({ kind: "text", text: text.slice(0, room) + "…", color });
      used = budget;
      done = true;
      return;
    }
    out.push({ kind: "text", text, color });
    used += text.length;
  };

  /** 文字原样保留空格；列表预览也要能看见行首缩进 */
  const pushText = (raw: string, color?: string) => {
    pushRaw(raw.replace(/\t/g, " "), color);
  };

  doc.forEach((block, _offset, index) => {
    if (done) return;
    // 段与段之间保留换行，不再压成一个空格
    if (index > 0) pushRaw("\n");
    if (block.type.name === "math_block") {
      out.push({ kind: "math", latex: String(block.attrs.latex ?? "") });
      used += 2;
      return;
    }
    if (block.type.name === "code_block") {
      // 列表里只给一行代码的文字，不排 pre——一行标题塞不下整块代码
      pushText(block.textContent.replace(/\s+/g, " "));
      used += 2;
      return;
    }
    block.forEach((child) => {
      if (done) return;
      switch (child.type.name) {
        case "text":
          pushText(child.text ?? "", colorOf(child));
          break;
        case "math_inline":
        case "math_block":
          out.push({ kind: "math", latex: String(child.attrs.latex ?? "") });
          used += 2;
          break;
        case "image":
          out.push({
            kind: "image",
            asset: String(child.attrs.asset ?? ""),
            alt: String(child.attrs.alt ?? ""),
          });
          used += 2;
          break;
        case "cloze":
          // 列表里挖空就是普通文字：红底在标题行里太扎眼，也不该提前剧透「哪里被挖了」
          pushText(simpleText(child));
          break;
        default:
          break;
      }
    });
  });

  return out;
}

/** 字段值 → 预览分段。 */
export function valueToPreviewSegments(value: unknown, budget = 120): PreviewSeg[] {
  if (typeof value === "string") return docToPreviewSegments(markerToDoc(value), budget);
  if (value && typeof value === "object") {
    return docToPreviewSegments(valueToDoc(value), budget);
  }
  return [];
}

// ---------------- cloze 组 ----------------

/** doc 里出现的填空组编号，升序去重。非 cloze 卡返回空数组。 */
export function clozeGids(doc: PMNode): number[] {
  const set = new Set<number>();
  doc.descendants((node) => {
    if (node.type.name === "cloze") {
      const gid = Number(node.attrs.gid);
      if (Number.isFinite(gid) && gid > 0) set.add(gid);
    }
    return true;
  });
  return [...set].sort((a, b) => a - b);
}

/** 新建填空时分配的编号：现有最大组 + 1，不回收旧号，调度不会错位。 */
export function nextClozeGid(doc: PMNode): number {
  const gids = clozeGids(doc);
  return gids.length ? gids[gids.length - 1] + 1 : 1;
}

/**
 * 外部粘贴专用：把带过来的 gid 全部换号，避免和当前卡已有的组撞车。
 *
 * 粘贴内容内部同号的仍然同号（本来就是一组，得分开就乱了），不同组按出现先后重排；
 * 图片遮罩的 gid 与文字填空共用一套编号，必须一起换，否则图和字会被并成一个复习单元。
 * 组内多处保持同号这一点也让「复制同组两处」不会变成两个复习单元。
 */
export function remapClozeGids(doc: PMNode, nextGid: number): { doc: PMNode; nextGid: number } {
  const seen = new Set<number>();
  doc.descendants((node) => {
    if (node.type.name === "cloze") {
      const gid = Number(node.attrs.gid);
      if (Number.isFinite(gid) && gid > 0) seen.add(gid);
    } else if (node.type.name === "image" && Array.isArray(node.attrs.regions)) {
      for (const r of node.attrs.regions as OiRegion[]) {
        if (Number.isFinite(r.gid) && r.gid > 0) seen.add(r.gid);
      }
    }
    return true;
  });
  if (!seen.size) return { doc, nextGid };

  const sorted = [...seen].sort((a, b) => a - b);
  const map = new Map(sorted.map((g, i) => [g, nextGid + i]));
  const walk = (node: PMNode): PMNode => {
    let attrs = node.attrs;
    if (node.type.name === "cloze" && map.has(Number(attrs.gid))) {
      attrs = { ...attrs, gid: map.get(Number(attrs.gid)) };
    } else if (node.type.name === "image" && Array.isArray(attrs.regions)) {
      attrs = {
        ...attrs,
        regions: (attrs.regions as OiRegion[]).map((r) =>
          map.has(r.gid) ? { ...r, gid: map.get(r.gid)! } : r,
        ),
      };
    }
    // 文本节点的 attrs 里带 text，只能走 copy；NodeType.create 明确拒绝造 text
    // 文本节点的字存在 attrs.text 里，不需要也不能用 NodeType.create 重建
    if (node.isText) return node;
    let children: Fragment | null = null;
    if (!node.isLeaf) {
      const out: PMNode[] = [];
      node.forEach((child) => out.push(walk(child)));
      children = Fragment.fromArray(out);
    }
    if (attrs === node.attrs && children === null) return node;
    return node.type.create(attrs, children, node.marks);
  };
  return { doc: walk(doc), nextGid: nextGid + sorted.length };
}

/**
 * gid 冲突检查。
 *
 * 同一个 gid 出现多次是合法的（Anki 里同组一起遮挡、一起考），
 * 但多半是复制粘贴时带过来的意外，所以不拦，只提示。
 */
export function clozeWarnings(doc: PMNode): string[] {
  const stat = new Map<number, { count: number; hints: Set<string> }>();
  doc.descendants((node) => {
    if (node.type.name !== "cloze") return true;
    const gid = Number(node.attrs.gid);
    const cur = stat.get(gid) ?? { count: 0, hints: new Set<string>() };
    cur.count += 1;
    if (node.attrs.hint) cur.hints.add(String(node.attrs.hint));
    stat.set(gid, cur);
    return true;
  });

  const out: string[] = [];
  for (const gid of [...stat.keys()].sort((a, b) => a - b)) {
    const { count, hints } = stat.get(gid)!;
    if (!Number.isFinite(gid) || gid < 1) {
      out.push(`有填空组的编号异常（${gid}），已忽略`);
      continue;
    }
    if (count > 1) {
      out.push(`第 ${gid} 组有 ${count} 处遮挡，会合并成一个复习单元`);
    }
    if (hints.size > 1) {
      out.push(`第 ${gid} 组的提示不一致：${[...hints].join(" / ")}`);
    }
  }
  return out;
}
