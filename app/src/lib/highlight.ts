/**
 * 代码高亮：一套很小的词法扫描器 + 常见语言的关键字表。
 *
 * 为什么不用 highlight.js / shiki：这是个离线自用工具，卡片里的代码通常只有十几行，
 * 为它引一个一兆多的包不划算；而且教材上的配色就那六种（关键字蓝、类型青、
 * 字符串赭红、数字棕、注释绿、函数名紫），自己定比迁就别人的主题省事。
 * 代价是不追求语法级正确：只按词法切分，宏、模板嵌套这类边界不保证。
 *
 * 输出的 token 只带类别，颜色全在 CSS（`index.css` 的 `.tok-*`），
 * 所以「配色开关」只是不生成 token 或换一个属性，不必改这里。
 */

export type TokenKind = "kw" | "type" | "str" | "num" | "com" | "fn" | "pp" | "plain";

export interface Token {
  text: string;
  kind: TokenKind;
}

interface LangSpec {
  id: string;
  label: string;
  /** 关键字（蓝色）：控制流、声明词 */
  words: string[];
  /** 类型名（青色）：内置类型、常用库类名 */
  types: string[];
  /** 行注释前缀 */
  line: string[];
  /** 块注释定界符 */
  block?: [string, string];
  /** 字符串定界符 */
  strings: string[];
  /** 行首 `#` 开头的预处理指令（C / C++） */
  pp?: boolean;
  /** 关键字大小写不敏感（SQL） */
  ci?: boolean;
  /** 标识符后跟 `(` 时算函数名 */
  fnCall?: boolean;
}

const C_WORDS = [
  "auto", "break", "case", "char", "const", "continue", "default", "do", "double", "else",
  "enum", "extern", "float", "for", "goto", "if", "inline", "int", "long", "register",
  "return", "short", "signed", "sizeof", "static", "struct", "switch", "typedef", "union",
  "unsigned", "void", "volatile", "while", "bool", "true", "false", "NULL", "restrict",
];

const C_TYPES = [
  "size_t", "ssize_t", "ptrdiff_t", "wchar_t", "int8_t", "int16_t", "int32_t", "int64_t",
  "uint8_t", "uint16_t", "uint32_t", "uint64_t", "FILE", "va_list", "stdin", "stdout", "stderr",
];

const CPP_WORDS = [
  ...C_WORDS,
  "class", "namespace", "template", "typename", "using", "public", "private", "protected",
  "virtual", "override", "final", "new", "delete", "this", "operator", "friend", "explicit",
  "constexpr", "consteval", "noexcept", "try", "catch", "throw", "nullptr", "decltype",
  "mutable", "static_cast", "dynamic_cast", "reinterpret_cast", "const_cast", "auto",
  "co_await", "co_return", "co_yield", "concept", "requires", "export", "import", "module",
];

const CPP_TYPES = [
  ...C_TYPES,
  "std", "string", "wstring", "vector", "map", "set", "unordered_map", "unordered_set",
  "pair", "queue", "stack", "deque", "list", "tuple", "array", "optional", "variant",
  "shared_ptr", "unique_ptr", "weak_ptr", "ostream", "istream", "stringstream", "cout",
  "cin", "cerr", "endl", "string_view", "function", "initializer_list",
];

const JAVA_WORDS = [
  "abstract", "assert", "break", "case", "catch", "class", "const", "continue", "default",
  "do", "else", "enum", "extends", "final", "finally", "for", "goto", "if", "implements",
  "import", "instanceof", "interface", "native", "new", "package", "private", "protected",
  "public", "return", "static", "strictfp", "super", "switch", "synchronized", "this",
  "throw", "throws", "transient", "try", "var", "void", "volatile", "while", "record",
  "sealed", "permits", "yield", "true", "false", "null",
];

const JAVA_TYPES = [
  "boolean", "byte", "char", "short", "int", "long", "float", "double", "String", "Object",
  "Integer", "Long", "Double", "Boolean", "Character", "Byte", "Short", "Float", "List",
  "Map", "Set", "ArrayList", "LinkedList", "HashMap", "HashSet", "TreeMap", "StringBuilder",
  "StringBuffer", "Scanner", "System", "Math", "Arrays", "Collections", "Optional", "Stream",
  "Exception", "RuntimeException", "Thread", "Comparator", "Iterator",
];

const PY_WORDS = [
  "and", "as", "assert", "async", "await", "break", "class", "continue", "def", "del",
  "elif", "else", "except", "finally", "for", "from", "global", "if", "import", "in", "is",
  "lambda", "nonlocal", "not", "or", "pass", "raise", "return", "try", "while", "with",
  "yield", "match", "case", "True", "False", "None", "self",
];

const PY_TYPES = [
  "int", "float", "complex", "str", "bool", "bytes", "list", "dict", "set", "tuple",
  "frozenset", "range", "enumerate", "zip", "map", "filter", "len", "print", "open", "type",
  "isinstance", "super", "sorted", "sum", "min", "max", "abs", "round", "input", "format",
  "object", "Exception", "ValueError", "TypeError", "KeyError", "IndexError", "AttributeError",
];

const JS_WORDS = [
  "await", "break", "case", "catch", "class", "const", "continue", "debugger", "default",
  "delete", "do", "else", "export", "extends", "finally", "for", "function", "if", "import",
  "in", "instanceof", "let", "new", "return", "super", "switch", "this", "throw", "try",
  "typeof", "var", "void", "while", "with", "yield", "of", "async", "static", "get", "set",
  "from", "as", "true", "false", "null", "undefined", "NaN", "Infinity",
];

const JS_TYPES = [
  "Array", "Object", "String", "Number", "Boolean", "Function", "Promise", "Map", "Set",
  "WeakMap", "WeakSet", "Date", "RegExp", "Error", "JSON", "Math", "console", "document",
  "window", "Symbol", "BigInt", "globalThis", "require", "module", "exports",
];

const TS_WORDS = [
  ...JS_WORDS,
  "interface", "type", "enum", "implements", "namespace", "declare", "abstract", "readonly",
  "keyof", "infer", "never", "unknown", "any", "satisfies", "is", "asserts", "override",
];

const TS_TYPES = [
  ...JS_TYPES,
  "string", "number", "boolean", "object", "void", "Partial", "Required", "Record", "Pick",
  "Omit", "Readonly", "Exclude", "Extract", "NonNullable", "ReturnType", "Awaited",
];

const GO_WORDS = [
  "break", "case", "chan", "const", "continue", "default", "defer", "else", "fallthrough",
  "for", "func", "go", "goto", "if", "import", "interface", "map", "package", "range",
  "return", "select", "struct", "switch", "type", "var", "nil", "true", "false", "iota",
];

const GO_TYPES = [
  "int", "int8", "int16", "int32", "int64", "uint", "uint8", "uint16", "uint32", "uint64",
  "uintptr", "float32", "float64", "complex64", "complex128", "string", "bool", "byte",
  "rune", "error", "any", "make", "append", "len", "cap", "print", "println", "fmt",
];

const RS_WORDS = [
  "as", "async", "await", "break", "const", "continue", "crate", "dyn", "else", "enum",
  "extern", "false", "fn", "for", "if", "impl", "in", "let", "loop", "match", "mod", "move",
  "mut", "pub", "ref", "return", "self", "Self", "static", "struct", "super", "trait",
  "true", "type", "unsafe", "use", "where", "while", "union",
];

const RS_TYPES = [
  "i8", "i16", "i32", "i64", "i128", "isize", "u8", "u16", "u32", "u64", "u128", "usize",
  "f32", "f64", "bool", "char", "str", "String", "Vec", "Option", "Result", "Box", "Rc",
  "Arc", "RefCell", "HashMap", "HashSet", "BTreeMap", "BTreeSet", "Some", "None", "Ok", "Err",
];

const SQL_WORDS = [
  "select", "from", "where", "insert", "into", "values", "update", "set", "delete", "create",
  "table", "drop", "alter", "add", "column", "join", "inner", "left", "right", "full", "outer",
  "on", "group", "by", "order", "having", "limit", "offset", "as", "and", "or", "not", "null",
  "is", "in", "like", "between", "distinct", "union", "all", "case", "when", "then", "else",
  "end", "primary", "key", "foreign", "references", "index", "default", "asc", "desc",
];

const SQL_TYPES = [
  "int", "integer", "bigint", "smallint", "varchar", "char", "text", "date", "time",
  "datetime", "timestamp", "decimal", "numeric", "float", "double", "real", "boolean", "blob",
];

const SPECS: LangSpec[] = [
  {
    id: "c",
    label: "C",
    words: C_WORDS,
    types: C_TYPES,
    line: ["//"],
    block: ["/*", "*/"],
    strings: ['"', "'"],
    pp: true,
    fnCall: true,
  },
  {
    id: "cpp",
    label: "C++",
    words: CPP_WORDS,
    types: CPP_TYPES,
    line: ["//"],
    block: ["/*", "*/"],
    strings: ['"', "'"],
    pp: true,
    fnCall: true,
  },
  {
    id: "java",
    label: "Java",
    words: JAVA_WORDS,
    types: JAVA_TYPES,
    line: ["//"],
    block: ["/*", "*/"],
    strings: ['"', "'"],
    fnCall: true,
  },
  {
    id: "python",
    label: "Python",
    words: PY_WORDS,
    types: PY_TYPES,
    line: ["#"],
    strings: ['"', "'"],
    fnCall: true,
  },
  {
    id: "js",
    label: "JavaScript",
    words: JS_WORDS,
    types: JS_TYPES,
    line: ["//"],
    block: ["/*", "*/"],
    strings: ['"', "'", "`"],
    fnCall: true,
  },
  {
    id: "ts",
    label: "TypeScript",
    words: TS_WORDS,
    types: TS_TYPES,
    line: ["//"],
    block: ["/*", "*/"],
    strings: ['"', "'", "`"],
    fnCall: true,
  },
  {
    id: "go",
    label: "Go",
    words: GO_WORDS,
    types: GO_TYPES,
    line: ["//"],
    block: ["/*", "*/"],
    strings: ['"', "'", "`"],
    fnCall: true,
  },
  {
    id: "rust",
    label: "Rust",
    words: RS_WORDS,
    types: RS_TYPES,
    line: ["//"],
    block: ["/*", "*/"],
    strings: ['"', "'"],
    fnCall: true,
  },
  {
    id: "sql",
    label: "SQL",
    words: SQL_WORDS,
    types: SQL_TYPES,
    line: ["--"],
    block: ["/*", "*/"],
    strings: ["'", '"'],
    ci: true,
  },
];

/** 语言下拉用的完整列表：空 id 表示「自动」，text 表示不着色 */
export const LANG_OPTIONS: { id: string; label: string }[] = [
  { id: "", label: "自动识别" },
  { id: "text", label: "纯文本" },
  ...SPECS.map((s) => ({ id: s.id, label: s.label })),
];

interface Compiled {
  spec: LangSpec;
  words: Set<string>;
  types: Set<string>;
}

const COMPILED = new Map<string, Compiled>(
  SPECS.map((spec) => [
    spec.id,
    { spec, words: new Set(spec.words), types: new Set(spec.types) },
  ]),
);

export function langLabel(id: string): string {
  if (!id || id === "text") return "代码";
  return SPECS.find((s) => s.id === id)?.label ?? "代码";
}

/** 把代码块里记的语言（可能是空 = 自动）解析成真正要用的语言 id。 */
export function resolveLang(lang: string, code: string): string {
  if (lang === "text") return "text";
  if (lang && COMPILED.has(lang)) return lang;
  return detectLang(code);
}

/**
 * 猜语言。只用于「自动识别」这一项，猜不出来就给纯文本——
 * 猜错比不猜更难受（C 的代码按 Java 关键字上色会一片乱）。
 */
export function detectLang(code: string): string {
  const s = code;
  if (/#include\s*[<"]/.test(s)) {
    return /std::|using\s+namespace|std::cout|\bnamespace\b|\btemplate\b/.test(s) ? "cpp" : "c";
  }
  // 没有 include 的片段（教材上的例题、随手抄的一小段）靠特征词认
  if (/#\[derive|\bfn\s+main\b|\blet\s+mut\b|println!|\bimpl\b|\buse\s+std::/.test(s)) return "rust";
  if (/\bpackage\s+main\b|:=|\bfunc\s+\w+\s*\(/.test(s)) return "go";
  if (/\bpublic\s+(static\s+)?(class|void|int|String)\b|System\.out\.println|String\[\]\s*args/.test(s))
    return "java";
  if (/^[ \t]*(def|elif|class)\s/m.test(s) || /^[ \t]*(import\s+\w+|from\s+\w+\s+import)[ \t]*$/m.test(s))
    return "python";
  if (/^[ \t]*(interface|type)\s+\w+\s*[={]/m.test(s) || /:\s*(string|number|boolean)\b/.test(s))
    return "ts";
  if (/\bexport\s+(default\s+)?(const|function|class)\b|\binterface\s+\w+/.test(s)) return "ts";
  if (/\bfunction\b|=>|console\.log|\bconst\s+\w+\s*=|\blet\s+\w+\s*=/.test(s)) return "js";
  if (/^[ \t]*(SELECT|INSERT\s+INTO|UPDATE|DELETE\s+FROM|CREATE\s+TABLE)\b/im.test(s)) return "sql";
  // 没有 include 的片段（教材上的例题、随手抄的一小段）靠特征词认。
  // 放在最后：`int main` 这类片段在 Java 里也常见，先让更明确的签名（public class 等）命中。
  if (/\bstd::|\bcout\b|\bcin\b|\bvector\s*<|\btemplate\s*</.test(s)) return "cpp";
  if (/\bprintf\s*\(|\bscanf\s*\(|\bmalloc\s*\(|\bint\s+main\s*\(|\bvoid\s+main\s*\(/.test(s))
    return "c";
  return "text";
}

const ID_START = /[A-Za-z_$]/;
const ID_REST = /[A-Za-z0-9_$]/;
const NUM_RE =
  /^(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|\d[\d_]*(?:\.[\d_]*)?(?:[eE][+-]?\d+)?)(?:[uUlLfFdDmMnN]+)?/;

function isLineStart(src: string, i: number): boolean {
  return i === 0 || src[i - 1] === "\n";
}

/** 读一个字符串字面量；没闭合读到行尾（反引号可以跨行） */
function readString(src: string, start: number, quote: string): { text: string; end: number } {
  const n = src.length;
  const triple = quote.repeat(3);
  if (src.startsWith(triple, start)) {
    const close = src.indexOf(triple, start + 3);
    const end = close < 0 ? n : close + 3;
    return { text: src.slice(start, end), end };
  }
  let i = start + 1;
  while (i < n) {
    const c = src[i];
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c === quote) return { text: src.slice(start, i + 1), end: i + 1 };
    if (c === "\n" && quote !== "`") return { text: src.slice(start, i), end: i };
    i += 1;
  }
  return { text: src.slice(start), end: n };
}

/**
 * 切词。返回的 token 拼起来必须等于原文——渲染端直接按 token 输出文本，
 * 丢了字符就是丢内容（有单测盯这一点）。
 */
export function highlight(code: string, lang: string): Token[] {
  const compiled = COMPILED.get(lang);
  if (!compiled) return code ? [{ text: code, kind: "plain" }] : [];
  const { spec, words, types } = compiled;

  const out: Token[] = [];
  let plain = "";
  const push = (text: string, kind: TokenKind) => {
    if (!text) return;
    if (kind === "plain") {
      plain += text;
      return;
    }
    if (plain) {
      out.push({ text: plain, kind: "plain" });
      plain = "";
    }
    out.push({ text, kind });
  };

  const n = code.length;
  let i = 0;
  while (i < n) {
    const c = code[i];

    if (spec.pp && c === "#" && isLineStart(code, i)) {
      const eol = code.indexOf("\n", i);
      const end = eol < 0 ? n : eol;
      push(code.slice(i, end), "pp");
      i = end;
      continue;
    }

    const lineMark = spec.line.find((p) => code.startsWith(p, i));
    if (lineMark) {
      const eol = code.indexOf("\n", i);
      const end = eol < 0 ? n : eol;
      push(code.slice(i, end), "com");
      i = end;
      continue;
    }

    if (spec.block && code.startsWith(spec.block[0], i)) {
      const close = code.indexOf(spec.block[1], i + spec.block[0].length);
      const end = close < 0 ? n : close + spec.block[1].length;
      push(code.slice(i, end), "com");
      i = end;
      continue;
    }

    if (spec.strings.includes(c)) {
      const r = readString(code, i, c);
      push(r.text, "str");
      i = r.end;
      continue;
    }

    if ((c >= "0" && c <= "9") || (c === "." && code[i + 1] >= "0" && code[i + 1] <= "9")) {
      const m = NUM_RE.exec(code.slice(i));
      if (m) {
        push(m[0], "num");
        i += m[0].length;
        continue;
      }
    }

    if (ID_START.test(c)) {
      let j = i + 1;
      while (j < n && ID_REST.test(code[j])) j += 1;
      const word = code.slice(i, j);
      const key = spec.ci ? word.toLowerCase() : word;
      if (types.has(key)) push(word, "type");
      else if (words.has(key)) push(word, "kw");
      else if (spec.fnCall && isCall(code, j)) push(word, "fn");
      else push(word, "plain");
      i = j;
      continue;
    }

    push(c, "plain");
    i += 1;
  }

  if (plain) out.push({ text: plain, kind: "plain" });
  return out;
}

/** 标识符后面（跳掉空格）是不是 `(`，用来区分函数调用与普通变量 */
function isCall(code: string, from: number): boolean {
  let i = from;
  while (i < code.length && (code[i] === " " || code[i] === "\t")) i += 1;
  return code[i] === "(";
}

/**
 * 缩进单位（空格数）。优先跟随代码块里已有的缩进：
 * 教材上的代码多是 4 空格，抄来的片段常是 2 空格，跟着它走，粘贴后按回车才不会错位。
 */
export function detectIndentUnit(code: string): number {
  let min = 0;
  for (const line of code.split("\n")) {
    const m = /^[ \t]+/.exec(line);
    if (!m) continue;
    const width = m[0].includes("\t") ? 4 : m[0].length;
    if (min === 0 || width < min) min = width;
  }
  if (min === 0) return 4;
  return min >= 4 ? 4 : 2;
}
