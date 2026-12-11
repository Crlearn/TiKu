/**
 * ProseMirror schema：卡片正文的最小集合。
 *
 * 只有四种「块」：段落、独立公式、代码块；行内四种：文字、行内公式、图片、填空；
 * 外加七个文字样式 mark：加粗 / 斜体 / 下划线 / 删除线 / 上标 / 下标 / 字体颜色。
 * 不做标题 / 列表 / 表格：这个工具的正文字段就是一问一答，块级结构越多，
 * 序列化回标记字符串的边界越难保证。需要排版时靠空行和独立公式已经够用，
 * 代码则整块放进 code_block（内部只认纯文字）。
 */

import { Schema, type DOMOutputSpec, type Node as PMNode } from "prosemirror-model";
import { normalizeColor } from "../lib/content";

const mathInlineSpec = {
  inline: true,
  group: "inline",
  atom: true,
  selectable: true,
  // 公式是排出来的图形，加粗/下划线套在外面没有意义，干脆不允许带 mark
  marks: "",
  attrs: { latex: { default: "" } },
  toDOM: (node: PMNode) =>
    ["span", { class: "tiku-math", "data-latex": node.attrs.latex }, node.attrs.latex] as DOMOutputSpec,
  parseDOM: [
    {
      tag: "span[data-latex]",
      getAttrs: (el: HTMLElement) => ({ latex: el.getAttribute("data-latex") ?? "" }),
    },
  ],
};

const mathBlockSpec = {
  group: "block",
  atom: true,
  selectable: true,
  attrs: { latex: { default: "" } },
  toDOM: (node: PMNode) =>
    [
      "div",
      { class: "tiku-math-block", "data-latex": node.attrs.latex },
      node.attrs.latex,
    ] as DOMOutputSpec,
  parseDOM: [
    {
      tag: "div[data-latex]",
      getAttrs: (el: HTMLElement) => ({ latex: el.getAttribute("data-latex") ?? "" }),
    },
  ],
};

/**
 * 图片。`regions` 是贴纸式挖空的遮罩块（千分比坐标），存成 JSON 串放进
 * `data-regions`，这样复制粘贴一段带遮罩的图不会把遮罩丢掉。
 * `width` 是显示宽度（容器宽度的百分比 5~100），null = 原尺寸。
 */
const imageSpec = {
  inline: true,
  group: "inline",
  atom: true,
  selectable: true,
  marks: "",
  attrs: { asset: {}, alt: { default: "" }, width: { default: null }, regions: { default: null } },
  toDOM: (node: PMNode) =>
    [
      "img",
      {
        class: "tiku-image",
        "data-asset": node.attrs.asset,
        alt: node.attrs.alt,
        "data-width": node.attrs.width ?? null,
        "data-regions": node.attrs.regions?.length ? JSON.stringify(node.attrs.regions) : null,
        src: "",
      },
    ] as DOMOutputSpec,
  parseDOM: [
    {
      tag: "img[data-asset]",
      getAttrs: (el: HTMLElement) => {
        let regions = null;
        try {
          regions = JSON.parse(el.getAttribute("data-regions") ?? "null");
        } catch {
          regions = null;
        }
        const rawW = el.getAttribute("data-width");
        const width = rawW && Number.isFinite(Number(rawW)) ? Number(rawW) : null;
        return {
          asset: el.getAttribute("data-asset") ?? "",
          alt: el.getAttribute("alt") ?? "",
          width,
          regions,
        };
      },
    },
  ],
};

/**
 * 填空节点带内容（`content: "inline*"`）而不是做成原子节点：
 * 原子节点里没法直接改字，用户每改一个字都要弹一次窗，太蠢。
 * 代价是序列化时要递归取内容，见 serialize.ts。
 */
const clozeSpec = {
  inline: true,
  group: "inline",
  content: "inline*",
  marks: "",
  attrs: { gid: { default: 1 }, hint: { default: "" } },
  toDOM: (node: PMNode) =>
    [
      "span",
      {
        class: "tiku-cloze",
        "data-gid": String(node.attrs.gid),
        "data-hint": node.attrs.hint,
      },
      0,
    ] as DOMOutputSpec,
  parseDOM: [
    {
      tag: "span[data-gid]",
      getAttrs: (el: HTMLElement) => ({
        gid: Number(el.getAttribute("data-gid") ?? 1),
        hint: el.getAttribute("data-hint") ?? "",
      }),
    },
  ],
};

/**
 * 代码块：整块一个 `pre`，内容只有纯文字（不许带样式 mark）。
 *
 * `code: true` + `whitespace: "pre"` 让 ProseMirror 按代码的规则处理换行与空格，
 * baseKeymap 的 Enter 在里面是「插换行」而不是「分段」——这正好是代码要的行为，
 * 自动缩进在 FieldEditor 里另做（见 `smartNewlineInCode`）。
 * `lang` 存语言 id（空串 = 自动识别），只影响着色，不影响内容。
 */
const codeBlockSpec = {
  content: "text*",
  group: "block",
  marks: "",
  code: true,
  defining: true,
  whitespace: "pre" as const,
  attrs: { lang: { default: "" } },
  toDOM: (node: PMNode) =>
    [
      "pre",
      { class: "tiku-code-body", "data-lang": node.attrs.lang },
      ["code", 0],
    ] as DOMOutputSpec,
  parseDOM: [
    {
      tag: "pre",
      preserveWhitespace: "full" as const,
      getAttrs: (el: HTMLElement) => ({ lang: el.getAttribute("data-lang") ?? "" }),
    },
  ],
};

export const schema = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: {
      content: "inline*",
      group: "block",
      parseDOM: [{ tag: "p" }],
      toDOM: () => ["p", 0] as DOMOutputSpec,
    },
    math_block: mathBlockSpec,
    code_block: codeBlockSpec,
    text: { group: "inline" },
    math_inline: mathInlineSpec,
    image: imageSpec,
    cloze: clozeSpec,
  },
  marks: {
    bold: {
      parseDOM: [{ tag: "strong" }, { tag: "b" }],
      toDOM: () => ["strong", 0] as DOMOutputSpec,
    },
    italic: {
      parseDOM: [{ tag: "em" }, { tag: "i" }],
      toDOM: () => ["em", 0] as DOMOutputSpec,
    },
    underline: {
      parseDOM: [{ tag: "u" }],
      toDOM: () => ["u", 0] as DOMOutputSpec,
    },
    strike: {
      parseDOM: [{ tag: "s" }, { tag: "del" }, { tag: "strike" }],
      toDOM: () => ["s", 0] as DOMOutputSpec,
    },
    sup: {
      parseDOM: [{ tag: "sup" }],
      toDOM: () => ["sup", 0] as DOMOutputSpec,
    },
    sub: {
      parseDOM: [{ tag: "sub" }],
      toDOM: () => ["sub", 0] as DOMOutputSpec,
    },
    color: {
      attrs: { color: { default: null } },
      parseDOM: [
        {
          tag: "span[data-tiku-color]",
          getAttrs: (el: HTMLElement) => ({ color: normalizeColor(el.getAttribute("data-tiku-color")) }),
        },
        {
          tag: "font[color]",
          getAttrs: (el: HTMLElement) => ({ color: normalizeColor(el.getAttribute("color")) }),
        },
      ],
      toDOM: (mark) =>
        [
          "span",
          {
            class: "tiku-text-color",
            "data-tiku-color": mark.attrs.color ?? null,
            style: mark.attrs.color ? `color: ${mark.attrs.color}` : null,
          },
          0,
        ] as DOMOutputSpec,
    },
  },
});

/** 空正文：PM 要求 doc 至少有一个块，空卡片就是「一个空段落」。 */
export function emptyDoc(): PMNode {
  return schema.node("doc", null, [schema.node("paragraph")]);
}
