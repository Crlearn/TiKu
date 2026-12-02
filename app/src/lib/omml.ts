/**
 * Word 公式（OMML）与 TiKu 公式（LaTeX）的双向转换。
 *
 * 进的方向（Word → TiKu）：复制 Word 公式时，剪贴板的 text/html 里带着完整的
 * OMML 结构（<m:oMath>）。解析成抽象树 → 递归转 LaTeX → 建成 TiKu 的公式节点，
 * 粘贴即得渲染好的公式。分式/上下标/根号/定界符/求和积分这类公考常用结构直接转，
 * 冷门结构（矩阵、重积分等）按文本嵌入并计数提示，内容不丢。
 *
 * 出的方向（TiKu → Word）：在 mathjax.ts 里用 SerializedMmlVisitor 把 LaTeX
 * 转成 MathML，Word 粘贴 MathML 会自动转回它的原生公式（Office 官方通路）。
 *
 * 转换核心 `ommlToLatex` 是纯函数（输入抽象树），不依赖 DOM，单测直接造树；
 * DOM 解析只在运行时的 `extractWordMath` 里做。
 */

/** OMML 抽象树节点。tag 已去掉命名空间前缀并小写（"m:f" → "f"）。 */
export interface OmmlNode {
  tag: string;
  /** 属性名小写（HTML 解析会把 m:val 保成 "m:val"） */
  attrs: Record<string, string>;
  children: OmmlNode[];
  /** 全部后代文本，降级兜底时用 */
  text: string;
}

// ---------------- 文本 → LaTeX 的字符处理 ----------------

/** 常见数学符号的 Unicode → LaTeX 映射（Word 的线性文本里大量出现） */
const OPERATOR_MAP: Record<string, string> = {
  "×": "\\times",
  "÷": "\\div",
  "−": "-",
  "–": "-",
  "＝": "=",
  "＋": "+",
  "－": "-",
  "＜": "<",
  "＞": ">",
  "≤": "\\le",
  "≥": "\\ge",
  "≠": "\\neq",
  "≈": "\\approx",
  "≡": "\\equiv",
  "±": "\\pm",
  "∓": "\\mp",
  "∞": "\\infty",
  "∑": "\\sum",
  "∏": "\\prod",
  "∫": "\\int",
  "∈": "\\in",
  "∉": "\\notin",
  "⊂": "\\subset",
  "⊆": "\\subseteq",
  "∪": "\\cup",
  "∩": "\\cap",
  "→": "\\rightarrow",
  "←": "\\leftarrow",
  "⇒": "\\Rightarrow",
  "⇐": "\\Leftarrow",
  "°": "^{\\circ}",
  "⋯": "\\cdots",
  "…": "\\ldots",
  "·": "\\cdot",
  "∙": "\\cdot",
  "√": "\\sqrt",
  "′": "'",
  "″": "''",
};

const SUP_MAP: Record<string, string> = {
  "⁰": "^{0}",
  "¹": "^{1}",
  "²": "^{2}",
  "³": "^{3}",
  "⁴": "^{4}",
  "⁵": "^{5}",
  "⁶": "^{6}",
  "⁷": "^{7}",
  "⁸": "^{8}",
  "⁹": "^{9}",
};

const SUB_MAP: Record<string, string> = {
  "₀": "_{0}",
  "₁": "_{1}",
  "₂": "_{2}",
  "₃": "_{3}",
  "₄": "_{4}",
  "₅": "_{5}",
  "₆": "_{6}",
  "₇": "_{7}",
  "₈": "_{8}",
  "₉": "_{9}",
};

/** LaTeX 里必须转义的普通字符 */
const ESCAPE_SET = new Set(["#", "$", "%", "&", "_", "{", "}"]);

/** 连续 CJK（含全角标点）段包进 \text{}，MathJax 才能以正体渲染中文字样 */
const CJK_RE = /[\u4e00-\u9fff\u3400-\u4dbf\u3000-\u303f\uff00-\uffef·]+/g;

function escapeRun(raw: string): string {
  let out = "";
  for (const ch of raw.replace(/\u00a0/g, " ")) {
    if (OPERATOR_MAP[ch]) {
      out += OPERATOR_MAP[ch];
    } else if (SUP_MAP[ch]) {
      out += SUP_MAP[ch];
    } else if (SUB_MAP[ch]) {
      out += SUB_MAP[ch];
    } else if (ESCAPE_SET.has(ch)) {
      out += `\\${ch}`;
    } else if (ch === "^") {
      out += "\\^{}";
    } else if (ch === "~") {
      out += "\\~{}";
    } else if (ch === "\\") {
      out += "\\textbackslash{}";
    } else {
      out += ch;
    }
  }
  return out.replace(CJK_RE, (m) => `\\text{${m}}`);
}

// ---------------- OMML → LaTeX ----------------

function child(node: OmmlNode, tag: string): OmmlNode | null {
  return node.children.find((c) => c.tag === tag) ?? null;
}

function childrenOf(node: OmmlNode, tag: string): OmmlNode[] {
  return node.children.filter((c) => c.tag === tag);
}

/** 递归收集 m:t 的文本（Word 偶尔把一段文字拆进多个 m:t） */
function collectText(node: OmmlNode): string {
  if (node.tag === "t") return node.text;
  return node.children.map(collectText).join("");
}

function attrVal(node: OmmlNode, key: string): string | null {
  const v = node.attrs[key] ?? node.attrs[`m:${key}`];
  return v === undefined || v === "" ? null : v;
}

const NARY_MAP: Record<string, string> = {
  "∑": "\\sum",
  "∏": "\\prod",
  "∫": "\\int",
  "∬": "\\iint",
  "∭": "\\iiint",
  "∮": "\\oint",
  "⋃": "\\bigcup",
  "⋂": "\\bigcap",
};

interface ConvState {
  bad: number;
}

function degrade(node: OmmlNode, st: ConvState): string {
  st.bad += 1;
  const t = node.text.replace(/\s+/g, " ").trim();
  return t ? `\\text{${escapeRun(t)}}` : "";
}

/** 容器型节点（m:num / m:e / m:sub…）：顺序拼子节点 */
function convInner(node: OmmlNode, st: ConvState): string {
  return node.children.map((c) => conv(c, st)).join("");
}

function conv(node: OmmlNode, st: ConvState): string {
  switch (node.tag) {
    case "t":
      return escapeRun(node.text);

    case "r":
      // m:r 里 rPr 是属性容器，有效内容全在 m:t
      return escapeRun(collectText(node));

    case "f": {
      const num = child(node, "num");
      const den = child(node, "den");
      if (!num || !den) return degrade(node, st);
      return `\\frac{${conv(num, st)}}{${conv(den, st)}}`;
    }

    case "sSub": {
      const e = child(node, "e");
      const sub = child(node, "sub");
      if (!e || !sub) return degrade(node, st);
      return `${conv(e, st)}_{${conv(sub, st)}}`;
    }
    case "sSup": {
      const e = child(node, "e");
      const sup = child(node, "sup");
      if (!e || !sup) return degrade(node, st);
      return `${conv(e, st)}^{${conv(sup, st)}}`;
    }
    case "sSubSup": {
      const e = child(node, "e");
      const sub = child(node, "sub");
      const sup = child(node, "sup");
      if (!e || !sub || !sup) return degrade(node, st);
      return `${conv(e, st)}_{${conv(sub, st)}}^{${conv(sup, st)}}`;
    }

    case "rad": {
      const e = child(node, "e");
      if (!e) return degrade(node, st);
      const degPr = child(node, "degpr");
      const hideEl = degPr && child(degPr, "deghide");
      const hidden = !!hideEl && attrVal(hideEl, "val") === "on";
      const deg = child(node, "deg");
      if (hidden || !deg) return `\\sqrt{${conv(e, st)}}`;
      return `\\sqrt[${conv(deg, st)}]{${conv(e, st)}}`;
    }

    case "d": {
      // 定界符：默认圆括号；begChr/endChr/sepChr 是 dPr 的子元素，值在其 m:val 属性
      const pr = child(node, "dpr");
      const chrOf = (name: string, fallback: string) => {
        const el = pr && child(pr, name);
        return (el && attrVal(el, "val")) || fallback;
      };
      const beg = chrOf("begchr", "(");
      const end = chrOf("endchr", ")");
      const sep = chrOf("sepchr", ",");
      const es = childrenOf(node, "e");
      if (!es.length) return degrade(node, st);
      const content = es.map((e) => conv(e, st)).join(sep);
      return `${beg}${content}${end}`;
    }

    case "nary": {
      const pr = child(node, "narypr");
      const chrEl = pr && child(pr, "chr");
      const chr = (chrEl && attrVal(chrEl, "val")) || "∫";
      const op = NARY_MAP[chr] ?? "";
      if (!op) return degrade(node, st);
      const sub = child(node, "sub");
      const sup = child(node, "sup");
      const e = child(node, "e");
      const hideVal = (name: string) => {
        const el = pr && child(pr, name);
        return (el && attrVal(el, "val")) === "on";
      };
      let out = op;
      if (!hideVal("subhide") && sub) out += `_{${conv(sub, st)}}`;
      if (!hideVal("suphide") && sup) out += `^{${conv(sup, st)}}`;
      if (e) out += ` ${conv(e, st)}`;
      return out;
    }

    case "limLow": {
      const e = child(node, "e");
      const lim = child(node, "lim");
      if (!e || !lim) return degrade(node, st);
      return `\\underset{${conv(lim, st)}}{${conv(e, st)}}`;
    }
    case "limUpp": {
      const e = child(node, "e");
      const lim = child(node, "lim");
      if (!e || !lim) return degrade(node, st);
      return `\\overset{${conv(lim, st)}}{${conv(e, st)}}`;
    }

    // 容器公式：Word/WPS 的「边框」公式（m:borderBox / m:box）
    case "borderbox":
    case "box": {
      const e = child(node, "e");
      if (!e) return degrade(node, st);
      return `\\boxed{${conv(e, st)}}`;
    }

    // 多行公式容器（m:eqArr）：一行一个 m:e，按 aligned 还原
    case "eqarr": {
      const rows = childrenOf(node, "e").map((e) => conv(e, st));
      if (!rows.length) return degrade(node, st);
      return `\\begin{aligned}${rows.join(" \\\\ ")}\\end{aligned}`;
    }

    // 矩阵容器（m:m / m:mr / m:e），WPS 有时拿它排多行多列公式
    case "m": {
      const rows = childrenOf(node, "mr").map((row) =>
        childrenOf(row, "e")
          .map((cell) => conv(cell, st))
          .join(" & "),
      );
      if (!rows.length) return degrade(node, st);
      return `\\begin{matrix}${rows.join(" \\\\ ")}\\end{matrix}`;
    }

    // 上下划线（m:bar）：默认上划线，m:pos=bot 时下划线
    case "bar": {
      const e = child(node, "e");
      if (!e) return degrade(node, st);
      const pr = child(node, "barpr");
      const posEl = pr && child(pr, "pos");
      const below = (posEl && attrVal(posEl, "val")) === "bot";
      return `${below ? "\\underline" : "\\overline"}{${conv(e, st)}}`;
    }

    case "func": {
      // 函数名 + 作用对象，直接顺拼（sin/cos 等以正体单词出现即可）
      return node.children.map((c) => conv(c, st)).join("");
    }

    // 各类属性容器：内容无 LaTeX 意义，跳过
    case "rpr":
    case "dpr":
    case "narypr":
    case "ctrlpr":
    case "degpr":
    case "fpr":
    case "ssubpr":
    case "ssuppr":
    case "ssubsuppr":
    case "funcpr":
    case "barpr":
    case "accpr":
    case "limlowpr":
    case "limupppr":
      return "";

    // 数学结构容器
    case "omath":
    case "omathpara":
    case "num":
    case "den":
    case "e":
    case "sub":
    case "sup":
    case "deg":
    case "lim":
    case "fname":
      return convInner(node, st);

    default:
      // 矩阵（m:m）、Acccent、Bar、GroupChr、EqArr 等：按文本嵌入，内容不丢
      return degrade(node, st);
  }
}

/** OMML 树 → LaTeX。degraded 计数给 UI 提示用。 */
export function ommlToLatex(root: OmmlNode): { latex: string; degraded: number } {
  const st: ConvState = { bad: 0 };
  const latex = conv(root, st).replace(/[ \t]+/g, " ").trim();
  return { latex, degraded: st.bad };
}

// ---------------- 线性格式（UnicodeMath 降级串）→ LaTeX ----------------

/**
 * WPS / Word 复制公式时，剪贴板 HTML 里未必有 OMML（WPS 全无，老 Word 藏注释里），
 * 但 text/html / text/plain 总会带一份「线性串」：结构压平成 `a/(b+c)`、`x^2` 这样
 * 的 UnicodeMath 降级写法。线性串里的结构信息（分式的分子分母、上下标）没有丢，
 * 按构建规则解析就能还原 LaTeX——这是 WPS 用户「粘贴即公式」的唯一通路。
 */

/** 低优先级二元运算符：在 run 之间分隔，输出时做符号映射 */
const LINEAR_LOW_OPS = new Set([
  "=",
  "+",
  "-",
  "−",
  "–",
  "－",
  "＋",
  "＝",
  "×",
  "÷",
  "±",
  "∓",
  "<",
  ">",
  "≤",
  "≥",
  "≠",
  "≈",
  "≡",
]);

/** Word/WPS 公式占位符文字会混进复制的纯文本，一律剥掉 */
const PLACEHOLDER_RE = /在此(处)?键入公式[。.]?|键入新公式[。.]?|请在此键入[。.]?/g;

/**
 * 看一段纯文本是否像公式的线性串（不是 LaTeX、也不是普通句子）。
 * 判据宽松但保守：必须有结构符（/ ^ _）或「CJK + 数学运算符」的组合。
 */
export function looksLikeLinearMath(text: string): boolean {
  const s = text.trim();
  if (!s || s.length > 300) return false;
  if (s.includes("\\")) return false; // 已经是 LaTeX，别越俎代庖
  if (PLACEHOLDER_RE.test(s)) return true;
  const structural = /[/_^]/.test(s);
  const cjkMath = /\p{Script=Han}/u.test(s) && /[=+×÷−<>≤≥±]/.test(s);
  return structural || cjkMath;
}

/**
 * 线性串 → LaTeX。不是线性数学串时返回 null。
 *
 * 构建规则（UnicodeMath 的核心子集）：
 * - `A/B`：分式。分子/分母取「相邻原子」——单个连续段或括号组，括号被分式吸收
 * - `x^2` / `x_(n+1)`：上下标，操作数同样取原子、括号吸收
 * - 括号组不参与结构时按字面保留
 * - CJK 连续段包 `\text{}`，Unicode 符号走 OPERATOR_MAP 映射
 */
export function linearToLatex(raw: string): string | null {
  const cleaned = raw.replace(/\u00a0/g, " ").replace(PLACEHOLDER_RE, "").trim();
  if (!looksLikeLinearMath(cleaned)) return null;

  const src = cleaned;
  const n = src.length;
  let i = 0;

  /** 读一个连续段：直到遇到结构符/低优先运算符/括号/结尾 */
  const readRun = (): string => {
    const start = i;
    while (i < n) {
      const ch = src[i];
      if (ch === "/" || ch === "^" || ch === "_" || ch === "(" || ch === ")") break;
      if (LINEAR_LOW_OPS.has(ch)) break;
      i += 1;
    }
    if (i === start) return "";
    return escapeRun(src.slice(start, i)).trim();
  };

  /** 读一个「原子」：括号组（内容已转换、括号标记待定）或连续段 */
  const readAtom = (): { body: string; grouped: boolean } => {
    if (src[i] === "(") {
      i += 1;
      const inner = parseExpr(")");
      if (src[i] === ")") i += 1;
      return { body: inner, grouped: true };
    }
    return { body: readRun(), grouped: false };
  };

  /** 结构符后面的空格不属于操作数：a / (b+c)、x^ 2 这类带空格写法要能吃上括号组 */
  const skipSpaces = () => {
    while (src[i] === " " || src[i] === "\t") i += 1;
  };

  /** 一个带后缀链的项：atom 后面可以跟 / ^ _ */
  const parseTerm = (): string => {
    const a = readAtom();
    // 括号组若不被结构符消费，按字面加回括号
    let out =
      a.grouped && src[i] !== "/" && src[i] !== "^" && src[i] !== "_" ? `(${a.body})` : a.body;

    for (;;) {
      const ch = src[i];
      if (ch === "/") {
        i += 1;
        skipSpaces();
        const d = readAtom();
        const den = d.grouped ? d.body : d.body || "";
        if (!den && !d.grouped) break; // 悬空的 /，按字面处理
        out = `\\frac{${out}}{${den}}`;
      } else if (ch === "^") {
        i += 1;
        skipSpaces();
        const e = readAtom();
        out = `${out}^{${e.grouped ? e.body : e.body}}`;
      } else if (ch === "_") {
        i += 1;
        skipSpaces();
        const e = readAtom();
        out = `${out}_{${e.grouped ? e.body : e.body}}`;
      } else {
        break;
      }
    }
    return out;
  };

  function parseExpr(stop: string | null): string {
    const parts: string[] = [];
    let guard = 0;
    while (i < n && guard++ < 5000) {
      if (stop && src[i] === stop) break;
      if (src[i] === ")") break;
      parts.push(parseTerm());
      if (i < n && LINEAR_LOW_OPS.has(src[i])) {
        const op = src[i];
        i += 1;
        parts.push(" ", OPERATOR_MAP[op] ?? op, " ");
      }
    }
    return parts.join("");
  }

  const latex = parseExpr(null).replace(/[ \t]+/g, " ").trim();
  return latex || null;
}

// ---------------- WPS「转换为 LaTeX 代码」的纯文本 → LaTeX ----------------

/**
 * 常见 LaTeX 命令。WPS 的「转换为LaTeX代码(L)」输出的是标准 LaTeX，
 * 直接按 LaTeX 收下即可，不需要再猜线性结构。
 *
 * 只认命令名而不是「有反斜杠就算」：Windows 路径 `C:\Users\…` 也带反斜杠，
 * 顺手把普通文本当公式会很难受。
 */
const LATEX_COMMANDS = new Set([
  "frac", "dfrac", "tfrac", "binom", "sqrt", "text", "textrm", "textstyle",
  "mathrm", "mathbf", "mathit", "mathcal", "mathbb", "operatorname",
  "left", "right", "middle", "big", "Big", "bigg", "Bigg",
  "times", "div", "pm", "mp", "cdot", "ast", "star",
  "le", "leq", "ge", "geq", "ne", "neq", "approx", "equiv", "sim", "propto",
  "sum", "prod", "int", "iint", "iiint", "oint", "lim", "log", "ln", "exp",
  "begin", "end", "overline", "underline", "vec", "hat", "bar", "ddot", "dot",
  "tilde", "widehat", "widetilde", "boxed", "fbox", "overbrace", "underbrace",
  "quad", "qquad", "infty", "partial", "nabla", "forall", "exists",
  "alpha", "beta", "gamma", "delta", "Delta", "epsilon", "varepsilon", "zeta",
  "eta", "theta", "Theta", "iota", "kappa", "lambda", "Lambda", "mu", "nu",
  "xi", "Xi", "pi", "Pi", "rho", "sigma", "Sigma", "tau", "upsilon", "phi",
  "Phi", "chi", "psi", "Psi", "omega", "Omega",
  "circ", "degree", "angle", "triangle", "because", "therefore",
  "rightarrow", "leftarrow", "Rightarrow", "Leftarrow", "leftrightarrow",
  "to", "mapsto", "in", "notin", "subset", "subseteq", "cup", "cap", "emptyset",
  "pm", "mp", "lt", "gt", "lvert", "rvert", "langle", "rangle",
  "sin", "cos", "tan", "cot", "sec", "csc", "arcsin", "arccos", "arctan",
]);

/**
 * 判断一段纯文本是不是 WPS 转出来的 LaTeX。
 * 支持裸 `\frac{…}{…}`，也支持 `$…$` / `$$…$$` / `\(…\)` / `\[…\]` 包一层。
 */
export function looksLikeLatexMath(raw: string): boolean {
  const s = raw.replace(/\u00a0/g, " ").replace(PLACEHOLDER_RE, "").trim();
  if (!s) return false;
  if (/^\$\$[\s\S]+\$\$$/.test(s)) return true;
  if (/^\$[^$\n]+\$$/.test(s)) return true;
  if (/^\\\[[\s\S]+\\\]$/.test(s)) return true;
  if (/^\\\([\s\S]+\\\)$/.test(s)) return true;
  const cmds = Array.from(s.matchAll(/\\([a-zA-Z]+)/g), (m) => m[1]);
  if (!cmds.length) return false;
  if (cmds.some((c) => LATEX_COMMANDS.has(c))) return true;
  // 冷门命令兜底：有花括号且带数学符号，才认为是公式，避免路径误判
  return (s.includes("{") || /[=+\-×÷^_]/.test(s)) && !/[A-Za-z]:\\/.test(s);
}

/**
 * WPS LaTeX 纯文本 → 项目内公式写法。
 * 不是 LaTeX 时返回 null；包在定界符里的会剥掉定界符并判断行内/独立。
 */
export function latexTextToMath(raw: string): { latex: string; display: boolean } | null {
  const s = raw.replace(/\u00a0/g, " ").replace(PLACEHOLDER_RE, "").trim();
  if (!s) return null;

  let inner = s;
  let display = false;
  let wrapped = false;
  if (s.startsWith("$$") && s.endsWith("$$") && s.length > 4) {
    inner = s.slice(2, -2).trim();
    display = true;
    wrapped = true;
  } else if (s.startsWith("\\[") && s.endsWith("\\]") && s.length > 4) {
    inner = s.slice(2, -2).trim();
    display = true;
    wrapped = true;
  } else if (s.startsWith("\\(") && s.endsWith("\\)") && s.length > 4) {
    inner = s.slice(2, -2).trim();
    wrapped = true;
  } else if (s.startsWith("$") && s.endsWith("$") && s.length > 2 && !s.slice(1, -1).includes("$")) {
    inner = s.slice(1, -1).trim();
    wrapped = true;
  } else if (!looksLikeLatexMath(s)) {
    return null;
  }

  if (!inner) return null;
  if (!wrapped && !looksLikeLatexMath(inner)) return null;
  return { latex: inner, display: display || inner.includes("\n") };
}

// ---------------- Word/WPS 剪贴板 HTML → 片段（运行时，依赖 DOM） ----------------

export type WordMathSegment =
  | { kind: "text"; text: string }
  | { kind: "math"; latex: string; block: boolean; degraded: number };

export interface WordMathResult {
  segments: WordMathSegment[];
  /** 未能结构化转换、按文本嵌入的元素个数 */
  degraded: number;
}

function isTag(el: Element, name: string): boolean {
  return el.tagName.toLowerCase().replace(/^.*:/, "") === name;
}

function closestTag(el: Element, name: string): Element | null {
  let cur = el.parentElement;
  while (cur) {
    if (isTag(cur, name)) return cur;
    cur = cur.parentElement;
  }
  return null;
}

/** XML 文档里 innerHTML 不一定可用：按标签递归找公式后代 */
function hasMathDescendant(el: Element): boolean {
  for (const c of Array.from(el.children)) {
    if (isTag(c, "omath")) return true;
    if (hasMathDescendant(c)) return true;
  }
  return false;
}

/**
 * 公式复制「降级形态」的 HTML 签名（HTML 里没有 OMML，只有线性文本 + 截图 img）：
 * - WPS：`ksohtml` 临时图目录、`<w:Sdt>` 公式占位控件
 * - 老 Word（无 msEquation 12 分支输出 OMML 时）：`msEquation` 条件注释
 */
export function hasEquationFallbackSignature(html: string): boolean {
  return /ksohtml/i.test(html) || /<w:Sdt/i.test(html) || /msEquation/i.test(html);
}

/**
 * 剥掉 Word 的 downlevel-revealed 条件注释壳。
 *
 * Word 复制公式时，剪贴板 HTML 里真正的 OMML 被包在
 * `<!--[if gte msEquation 12]><m:oMath>…</m:oMath><![endif]-->` 里——
 * 这是给老 IE 看的降级写法，非 IE 解析器把从 `<!--` 到 `-->` 之间的
 * 全部内容（包括 OMML 本体）当注释丢弃，公式结构就只剩线性纯文本。
 * 把这几层壳剥掉，OMML 就成为正常标记，DOMParser 才能拿到。
 */
export function stripWordConditionals(html: string): string {
  return html
    // 隐藏型开头：<!--[if gte msEquation 12]>
    .replace(/<!--\s*\[if[^\]]*\]>/gi, "")
    // 隐藏型结尾：<![endif]-->
    .replace(/<!\[endif\]\s*-->/gi, "")
    // 降级显示型：<![if !msEquation]> 与 <![endif]>
    .replace(/<!\[if[^\]]*\]>/gi, "")
    .replace(/<!\[endif\]>/gi, "");
}

function toOmml(el: Element): OmmlNode {
  const attrs: Record<string, string> = {};
  for (const a of Array.from(el.attributes)) attrs[a.name.toLowerCase()] = a.value;
  return {
    tag: el.tagName.toLowerCase().replace(/^.*:/, ""),
    attrs,
    children: Array.from(el.children).map(toOmml),
    text: el.textContent ?? "",
  };
}

/**
 * 从 Word 复制的 HTML 里抽出公式段落。没有 <m:oMath> 返回 null（让粘贴走常规路径）。
 * oMathPara 里的公式按块级（math_block）处理；行内公式所在段落若除了它没有别的
 * 实质内容，也视为块级——这正是「整段一个公式」在 Word 里的两种存在形态。
 */
export function extractWordMath(rawHtml: string): WordMathResult | null {
  if (!/omath/i.test(rawHtml)) return null;
  // WPS 私有剪贴板里是 word/document.xml（XML 文档），不是 HTML；
  // 两种都解析成 DOM 后走同一套遍历。OMML 藏在 HTML 条件注释里时先剥壳。
  const source = rawHtml.replace(/^\uFEFF/, "");
  const isXml =
    /^\s*(?:<\?xml[^>]*>\s*)?(?:<\?mso-application[^>]*>\s*)?<w:(?:document|worddocument)[\s>]/i.test(
      source,
    );
  let doc: Document;
  try {
    doc = new DOMParser().parseFromString(
      isXml ? source : stripWordConditionals(source),
      isXml ? "application/xml" : "text/html",
    );
  } catch {
    return null;
  }
  const root = (doc.body ?? doc.documentElement) as Element | null;
  if (!root) return null;
  const segments: WordMathSegment[] = [];
  let degraded = 0;

  const pushMath = (el: Element, inPara: boolean) => {
    const r = ommlToLatex(toOmml(el));
    degraded += r.degraded;
    if (!r.latex) return;
    let block = inPara;
    if (!block) {
      const p = closestTag(el, "p");
      if (p) {
        const other = Array.from(p.children).some((c) => c !== el && (c.textContent ?? "").trim());
        const extraText = Array.from(p.childNodes)
          .filter((n) => n.nodeType === 3 && (n.textContent ?? "").trim())
          .length;
        block = !other && !extraText;
      }
    }
    segments.push({ kind: "math", latex: r.latex, block, degraded: r.degraded });
  };

  const walk = (parent: Element) => {
    for (const node of Array.from(parent.childNodes)) {
      if (node.nodeType === 3) {
        const t = (node.textContent ?? "").trim();
        if (t) segments.push({ kind: "text", text: t });
        continue;
      }
      if (node.nodeType !== 1) continue;
      const el = node as Element;
      if (isTag(el, "omathpara")) {
        for (const om of Array.from(el.children).filter((c) => isTag(c, "omath"))) {
          pushMath(om, true);
        }
        continue;
      }
      if (isTag(el, "omath")) {
        pushMath(el, false);
        continue;
      }
      if (hasMathDescendant(el)) {
        walk(el);
        continue;
      }
      const t = (el.textContent ?? "").trim();
      if (t) segments.push({ kind: "text", text: t });
    }
  };
  walk(root);

  if (!segments.some((s) => s.kind === "math")) return null;
  return { segments, degraded };
}

/** 公式 XML → 一段 LaTeX（公式弹窗用）。保留块级信息。 */
export function wordXmlToLatex(raw: string): { latex: string; display: boolean } | null {
  const result = extractWordMath(raw);
  if (!result) return null;
  const latex = result.segments
    .map((s) => (s.kind === "math" ? s.latex : s.text))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  if (!latex) return null;
  const display = result.segments.some((s) => s.kind === "math" && s.block);
  return { latex, display };
}
