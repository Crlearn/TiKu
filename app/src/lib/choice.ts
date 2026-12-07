/**
 * 选择题（CHOICE）的结构解析。
 *
 * 「选项」字段在库里仍是一个普通正文字段（标记字符串 / doc JSON），不做结构化存储——
 * 好处是复制粘贴、公式、图片全都照旧能用；代价是“哪一行是第几个选项”靠这里拆。
 *
 * 约定：
 * - **一行一个选项**，空行忽略（编辑器里换行就是分段，粘多段正好对上）。
 * - 行首自带 `A.` / `A、` / `A)` / `（A）` 这类前缀会剥掉，再按位置补字母；
 *   只有前缀字母与位置字母**一致**时才剥，不一致就原样留着，避免把 `C. xxx` 排到第一行还标成 A。
 * - 「答案」填单个字母、多个字母（`AC`）、或 `A、C` 时按“选字母”处理，对应选项会标绿；
 *   填其它文字（`对`、`增大`、一段解释）就只进答案框，不标绿。
 *
 * 为什么答案不做成独立的结构化字段（如 `{"correct": ["C"]}`）：沿用既有约定，
 * 字段值统一是文本，导出、搜索、模板都能直接用；这里只在读的时候解释一次。
 */

import { docToMarker, valueToDoc } from "../editor/serialize";

export interface ChoiceOption {
  /** 由位置决定的字母：A、B、C……（超过 26 个用数字） */
  letter: string;
  /** 去掉字母前缀后的正文（标记字符串） */
  text: string;
}

export interface ChoiceData {
  /** 选项列表，空数组 = 这个字段没东西 */
  options: ChoiceOption[];
  /** 答案原文（已去掉 `答案：` 之类的前缀） */
  answerText: string;
  /** 答案里点到的正确字母；空集合 = 答案不是“选字母”那种写法 */
  correct: Set<string>;
}

const ALPHA = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";

/** 字段值 → 标记字符串。字符串按旧数据原样用，对象走 doc 序列化。 */
export function fieldToMarker(value: unknown): string {
  if (typeof value === "string") return value;
  // 交给 valueToDoc 统一处理：doc JSON 与内存里的 PMNode 都认，
  // 否则附题这类「刚在编辑器里改过、还没落库」的字段会被当成空值
  if (value && typeof value === "object") return docToMarker(valueToDoc(value));
  return "";
}

/** 行首字母前缀：`A.` `A、` `A)` `A：` `(A)` `（A）`，分界符必须有，否则 `I think` 会被误剥。 */
function letterPrefix(letter: string): RegExp {
  const l = letter.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^(?:[(（]\\s*${l}\\s*[)）]|${l}\\s*[.．、,，:：)）])\\s*`, "i");
}

/**
 * 行内横排选项的分界标记：前面必须是行首或空白，后面必须跟分隔符。
 * 只认大写字母，避免把正文里的 `e.` 之类缩写当成分界。
 */
const INLINE_MARK_RE = /(^|[\s\u3000])(?:[(（]\s*([A-Z])\s*[)）]|([A-Z])\s*[.．、:：)）])\s*/g;

/**
 * 一行里写了多个选项时（`A. 甲  B. 乙  C. 丙`）拆成多段。
 * 至少要两个标记且字母整体递增才拆；否则保持原样，交给「一行一个选项」的旧规则。
 */
function splitInlineOptions(line: string): string[] {
  const marks: { at: number; letter: string }[] = [];
  INLINE_MARK_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = INLINE_MARK_RE.exec(line))) {
    const lead = m[1] ?? "";
    const letter = (m[2] ?? m[3] ?? "").toUpperCase();
    if (letter) marks.push({ at: m.index + lead.length, letter });
  }
  if (marks.length < 2) return [line];
  for (let i = 1; i < marks.length; i += 1) {
    if (marks[i].letter <= marks[i - 1].letter) return [line];
  }

  const out: string[] = [];
  if (marks[0].at > 0) {
    const head = line.slice(0, marks[0].at).trim();
    if (head) out.push(head);
  }
  marks.forEach((mk, i) => {
    const end = i + 1 < marks.length ? marks[i + 1].at : line.length;
    const seg = line.slice(mk.at, end).trim();
    if (seg) out.push(seg);
  });
  return out;
}

/** 选项原文 → 选项列表。竖排一行一个，横排 `A. 甲 B. 乙` 也能拆。 */
export function splitOptions(raw: string): ChoiceOption[] {
  const lines = raw
    .split("\n")
    .flatMap((line) => splitInlineOptions(line.trim()))
    .map((s) => s.replace(/\s+$/, "").replace(/^\s+/, ""))
    // 全空行、只有公式分隔的行都算空
    .filter((s) => s.length > 0);

  return lines.map((line, i) => {
    const letter = ALPHA[i] ?? String(i + 1);
    const text = line.replace(letterPrefix(letter), "");
    return { letter, text: text.trim() ? text : line };
  });
}

/**
 * 选项乱序：只改展示顺序，字母跟着选项文字走。
 * 这样解析里写的「B 项」仍然指同一段内容，重排后也对得上。
 */
export function shuffleOptions(options: ChoiceOption[]): ChoiceOption[] {
  const out = [...options];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** 答案前缀：`答案：` / `正确答案:` / `参考答案 ` */
const ANSWER_PREFIX = /^\s*(?:正确|参考)?答案\s*[:：]?\s*/;

/** `A`、`AC`、`A、C`、`A C` 都算“选字母”；`AB` 这种长度超过选项数的不算。 */
const LETTERS_ONLY = /^[A-Za-z](?:[\s,，、/]*[A-Za-z])*$/;

function readAnswer(raw: string, options: ChoiceOption[]): { answerText: string; correct: Set<string> } {
  const text = raw.replace(ANSWER_PREFIX, "").trim();
  const correct = new Set<string>();
  if (!text) return { answerText: "", correct };

  if (LETTERS_ONLY.test(text)) {
    const letters = text.toUpperCase().replace(/[^A-Z]/g, "");
    const valid = new Set(options.map((o) => o.letter));
    // 三个条件一起卡，否则 `BAD` 这种普通单词会被拆成 B / A / D 三个选项：
    // 字母都能对上选项、个数不超过选项数、多个字母时要么有分隔符要么按字母序升序。
    const allValid = [...letters].every((l) => valid.has(l));
    const hasSep = /[\s,，、/]/.test(text);
    const ascending = [...letters].every((l, i) => i === 0 || letters[i - 1] < l);
    if (allValid && letters.length <= options.length && (letters.length === 1 || hasSep || ascending)) {
      for (const l of letters) correct.add(l);
      return { answerText: text.toUpperCase(), correct };
    }
  }
  return { answerText: text, correct };
}

/** 选择题字段（题干 / 选项 / 答案 / 解析）一次解析完。 */
export function parseChoice(fields: Record<string, unknown> | null | undefined): ChoiceData {
  const f = fields ?? {};
  const options = splitOptions(fieldToMarker(f["选项"]));
  const { answerText, correct } = readAnswer(fieldToMarker(f["答案"]), options);
  return { options, answerText, correct };
}

/** 解析字段的内容（选择题与其它类型共用同一个字段名约定） */
export function analysisOf(fields: Record<string, unknown> | null | undefined): string {
  return fieldToMarker((fields ?? {})["解析"]).trim();
}

// ---------------- 卡片级配置 ----------------

export interface ChoiceConfig {
  /** 选项前显示 A/B/C/D（默认开） */
  letters: boolean;
  /** 解析并进答案区，不单独成框（默认关 = 单独成框） */
  analysisInline: boolean;
  /** 每次显示时把选项顺序打乱（默认关；字母跟着选项走） */
  shuffle: boolean;
  /** 知识卡的附题等卡片级数据；读配置时原样保留，别被默认值吃掉 */
  [key: string]: unknown;
}

export function readConfig(config: Record<string, unknown> | null | undefined): ChoiceConfig {
  const c = config ?? {};
  return {
    ...c,
    letters: c.letters !== false,
    analysisInline: c.analysisInline === true,
    shuffle: c.shuffle === true,
  };
}
