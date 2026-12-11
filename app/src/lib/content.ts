/**
 * 卡片内容的标记语法，以及解析它的纯函数。
 *
 * 库里的字段值有两种形态：
 *   1. ProseMirror doc（新数据，编辑器保存的就是这个）
 *   2. 纯字符串（P0-B-4a 之前的旧数据）
 *
 * 两者都靠这套标记语法互通，语法定义只在这里：
 *
 *   $...$             行内公式（不跨行）
 *   $$...$$           独立公式（居中显示）
 *   ```lang ... ```    代码块（独占一行，语言可省略）
 *   ![alt](asset:id)  图片，id 由后端 `save_media` 生成并落在 <data>/media
 *                     可带宽度参数 `?w=百分比`（5~100），省略 = 原尺寸
 *   {{c1::文字}}       填空（cloze）组，可带提示：{{c1::文字::提示}}
 *   {{blank:3}}       复习正面里被遮住的填空（3 = 字数），见 `render_template`
 *   <b>…</b>          加粗，另有 <i>斜体</i> / <u>下划线</u> /
 *                     <s>删除线</s> / <sup>上标</sup> / <sub>下标</sub>，可嵌套
 *   <color=#rrggbb>… 字体颜色（六位十六进制，可嵌套在其他样式里）
 *   \$                字面量美元符
 *
 * 为什么保留字符串这一层：模板渲染、列表预览、全文索引、导出都在 Rust 侧，
 * 它们吃的是文本不是 doc；让 doc 在保存时序列化成这层标记，下游就不用认识 JSON 结构。
 */

/** 文字样式。顺序即序列化时的规范顺序，保证往返稳定。 */
export type MarkName = "bold" | "italic" | "underline" | "strike" | "sup" | "sub" | "color";

export const MARK_ORDER: MarkName[] = [
  "bold",
  "italic",
  "underline",
  "strike",
  "sup",
  "sub",
  "color",
];

/** 字体色统一收成 #rrggbb，避免标记串里混进任意 CSS 表达式 */
export function normalizeColor(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim().toLowerCase();
  return /^#[0-9a-f]{6}$/.test(v) ? v : null;
}

/** 标记写法 → mark 名。`<strong>` / `<em>` 也认，方便从别处粘进来的 HTML */
const MARK_TAGS: Record<string, MarkName> = {
  b: "bold",
  strong: "bold",
  i: "italic",
  em: "italic",
  u: "underline",
  s: "strike",
  del: "strike",
  strike: "strike",
  sup: "sup",
  sub: "sub",
  color: "color",
};

/** `<color=#b8452f>` / `</color>`；六位色值固定，别让标记串变成注入口 */
const TAG_RE = /^<(\/?)(color|strong|b|em|i|u|strike|del|s|sup|sub)(?:=(#[0-9a-fA-F]{6}))?>/;

/** 图片上的一块遮罩（贴纸式挖空）。坐标是图片宽高的千分比，0~1000。 */
export interface OiRegion {
  /** 所属填空组，与文字的 `{{cN::}}` 共用一套 gid */
  gid: number;
  x: number;
  y: number;
  w: number;
  h: number;
  /** 揭开后显示的答案，可能为空（那就只是把图露出来） */
  answer: string;
}

export type Segment =
  | { type: "text"; text: string; marks?: MarkName[]; color?: string }
  | { type: "math"; latex: string; display: boolean }
  | { type: "image"; alt: string; asset: string; width?: number; regions?: OiRegion[] }
  | { type: "code"; lang: string; text: string }
  | { type: "cloze"; gid: number; text: string; hint: string }
  /** 被复习界面遮住的填空：`{{blank:3}}` / `{{blank:3|提示}}`，3 是被遮的字数 */
  | { type: "blank"; width: number; hint: string };

/** 只认 asset 引用，外部 http 图片不收（离线自用工具，外链随时会挂）。
 *  `?w=60` 是可选的显示宽度（容器宽度的百分比，5~100），Rust 侧输出同一形态。 */
const IMAGE_RE = /^!\[([^\]]*)\]\(asset:([A-Za-z0-9-]+\.[A-Za-z0-9]+)(?:\?w=(\d{1,3}))?\)/;
/** 图片后面紧跟的遮罩清单：`{{oi:gid,x,y,w,h,答案;…}}`，坐标是千分比 */
const OI_RE = /^\{\{oi:([^}]*)\}\}/;

function readRegions(raw: string): OiRegion[] {
  const out: OiRegion[] = [];
  for (const part of raw.split(";")) {
    if (!part.trim()) continue;
    const f = part.split(",");
    if (f.length < 5) continue;
    const num = (v: string) => Math.max(0, Math.min(1000, Math.round(Number(v) || 0)));
    const answer = f.length > 5 ? decodeURIComponent(f.slice(5).join(",")) : "";
    out.push({
      gid: Math.max(1, Math.round(Number(f[0]) || 1)),
      x: num(f[1]),
      y: num(f[2]),
      w: num(f[3]),
      h: num(f[4]),
      answer,
    });
  }
  return out;
}
/** 填空组：`{{c1::文字}}` / `{{c1::文字::提示}}`，不跨组嵌套 */
const CLOZE_RE = /^\{\{c(\d+)::([\s\S]*?)\}\}/;
/** 遮挡块：后端渲染正面时把不该露的填空换成它，只报「遮了几个字」 */
const BLANK_RE = /^\{\{blank:(\d+)(?:\|([\s\S]*?))?\}\}/;

interface Fence {
  lang: string;
  text: string;
  /** 收尾围栏之后的位置（顺带吃掉它那一行的换行） */
  end: number;
}

/**
 * 读一个代码围栏。行首 ``` 开始，到「另一行行首的 ```」结束——就是 Markdown 的老写法，
 * 从编辑器、文档、聊天窗里粘过来的代码基本都长这样。
 *
 * 正文原样保留：里面的 `$`、`<b>`、`{{c1::}}` 都不解析，否则代码里的 `$i` 会变成公式。
 * 没闭合的围栏返回 null，按普通文字处理，不吞后面的内容。
 */
function readFence(src: string, start: number): Fence | null {
  const n = src.length;
  const openEnd = src.indexOf("\n", start + 3);
  if (openEnd < 0) return null;
  const langRaw = src.slice(start + 3, openEnd).trim();
  if (langRaw.includes("`")) return null;

  const bodyStart = openEnd + 1;
  let lineStart = bodyStart;
  while (lineStart <= n) {
    const eol = src.indexOf("\n", lineStart);
    const lineEnd = eol < 0 ? n : eol;
    if (src.slice(lineStart, lineEnd).trimStart().startsWith("```")) {
      const raw = src.slice(bodyStart, lineStart).replace(/\r\n/g, "\n");
      // 正文末尾那个换行是围栏前的分隔，不属于代码内容
      const text = raw.endsWith("\n") ? raw.slice(0, -1) : raw;
      return { lang: langRaw.split(/\s+/)[0], text, end: eol < 0 ? n : eol + 1 };
    }
    if (eol < 0) break;
    lineStart = eol + 1;
  }
  return null;
}

export function parseContent(src: string): Segment[] {
  const out: Segment[] = [];
  let buf = "";
  /** 当前还开着的 mark，按出现顺序压栈；`</b>` 只摘掉对应的那个 */
  const active: { name: MarkName; color?: string }[] = [];
  const flush = () => {
    if (buf) {
      const marks = MARK_ORDER.filter((m) => active.some((a) => a.name === m));
      const color = [...active].reverse().find((a) => a.name === "color")?.color;
      out.push({
        type: "text",
        text: buf,
        marks: marks.length ? marks : undefined,
        color,
      });
      buf = "";
    }
  };

  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];

    // 代码围栏：只认行首（上一字符是换行），正文里的反引号不打扰
    if (c === "`" && src.startsWith("```", i) && (i === 0 || src[i - 1] === "\n")) {
      const fence = readFence(src, i);
      if (fence) {
        // 围栏前那个换行只是块分隔，留着渲染时会多出一个空行
        if (buf.endsWith("\n")) buf = buf.slice(0, -1);
        flush();
        out.push({ type: "code", lang: fence.lang, text: fence.text });
        i = fence.end;
        continue;
      }
    }

    // 文字样式标签：只认这几种，别的 `<` 当正文
    if (c === "<") {
      const m = TAG_RE.exec(src.slice(i));
      if (m) {
        flush();
        const name = MARK_TAGS[m[2]];
        if (m[1]) {
          for (let k = active.length - 1; k >= 0; k--) {
            if (active[k].name === name) {
              active.splice(k, 1);
              break;
            }
          }
        } else if (!active.some((a) => a.name === name)) {
          active.push(name === "color" ? { name, color: normalizeColor(m[3]) ?? undefined } : { name });
        }
        i += m[0].length;
        continue;
      }
    }

    // \$ 转义：后面那个 $ 不再当定界符
    if (c === "\\" && src[i + 1] === "$") {
      buf += "$";
      i += 2;
      continue;
    }

    if (c === "!" && src[i + 1] === "[") {
      const m = IMAGE_RE.exec(src.slice(i));
      if (m) {
        flush();
        i += m[0].length;
        // 图片后面紧跟的 `{{oi:…}}` 属于这张图：解析完坐标就不让它再当正文
        let regions: OiRegion[] | undefined;
        if (src.startsWith("{{oi:", i)) {
          const oi = OI_RE.exec(src.slice(i));
          if (oi) {
            regions = readRegions(oi[1]);
            i += oi[0].length;
          }
        }
        out.push({
          type: "image",
          alt: m[1],
          asset: m[2],
          width: m[3] ? Math.max(5, Math.min(100, Number(m[3]))) : undefined,
          regions,
        });
        continue;
      }
    }

    if (c === "{" && src.startsWith("{{blank:", i)) {
      const m = BLANK_RE.exec(src.slice(i));
      if (m) {
        flush();
        out.push({ type: "blank", width: Number(m[1]) || 1, hint: m[2] ?? "" });
        i += m[0].length;
        continue;
      }
    }

    if (c === "{" && src.startsWith("{{c", i)) {
      const m = CLOZE_RE.exec(src.slice(i));
      if (m) {
        const body = m[2];
        const sep = body.indexOf("::");
        flush();
        out.push({
          type: "cloze",
          gid: Number(m[1]),
          text: sep >= 0 ? body.slice(0, sep) : body,
          hint: sep >= 0 ? body.slice(sep + 2) : "",
        });
        i += m[0].length;
        continue;
      }
    }

    if (c === "$") {
      if (src.startsWith("$$", i)) {
        const end = src.indexOf("$$", i + 2);
        const body = end > 0 ? src.slice(i + 2, end) : "";
        if (body.trim()) {
          flush();
          out.push({ type: "math", latex: body.trim(), display: true });
          i = end + 2;
          continue;
        }
        // 没闭合（或空公式）：整段按字面量
        buf += "$$";
        i += 2;
        continue;
      }

      // 行内公式不跨行：换行就说明这个 $ 是正文里的钱数，不是公式
      let j = i + 1;
      let closed = -1;
      while (j < n) {
        const d = src[j];
        if (d === "\\") {
          j += 2;
          continue;
        }
        if (d === "\n") break;
        if (d === "$") {
          closed = j;
          break;
        }
        j += 1;
      }
      const body = closed > 0 ? src.slice(i + 1, closed) : "";
      // 公式首尾不能是空白：「价格 $5 元，还是 $6 元」这类句子里的 $ 是钱数，
      // 按「$…$ 不许贴空格」的通行规则就自然挡掉了
      if (body.trim() && body === body.trim()) {
        flush();
        out.push({ type: "math", latex: body.trim(), display: false });
        i = closed + 1;
        continue;
      }
      buf += "$";
      i += 1;
      continue;
    }

    buf += c;
    i += 1;
  }

  flush();
  return out;
}

/** 列表预览用：公式留 LaTeX 原文，图片留 alt，填空留原文，代码留代码本身。不渲染，不加载图片。 */
export function plainText(src: string): string {
  return parseContent(src)
    .map((s) => {
      if (s.type === "text") return s.text;
      if (s.type === "math") return ` ${s.latex} `;
      if (s.type === "code") return s.text;
      if (s.type === "cloze") return s.text;
      if (s.type === "blank") return "[…]";
      return s.alt ? `［图：${s.alt}］` : "［图］";
    })
    .join("");
}

/** 卡片里引用到的图片 id，将来做「媒体库清理」用得上。 */
export function assetIds(src: string): string[] {
  return parseContent(src)
    .filter((s): s is Extract<Segment, { type: "image" }> => s.type === "image")
    .map((s) => s.asset);
}
