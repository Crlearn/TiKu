/**
 * 搜索结果高亮：把一段文字按「命中的 token」切成若干片段。
 *
 * token 由后端给（jieba 切的），前端不自己切词——「增长率」在 JS 里没有分词器，
 * 按空格切只会得到一个整串，跟索引对不上，会出现「明明搜到了却一处都不亮」。
 */

export interface Span {
  text: string;
  /** 这一片是不是命中 */
  hit: boolean;
}

/**
 * 大小写不敏感地把 tokens 全部标进 mask，再合并成片段。
 *
 * 用 mask 而不是「逐个 token 切字符串」：token 之间有重叠时
 * （`增长率` 与 `增长`）逐个切会切出嵌套的碎块，mask 天然去重。
 */
export function splitByTokens(text: string, tokens: string[]): Span[] {
  const clean = tokens.map((t) => t.trim()).filter(Boolean);
  if (!text || clean.length === 0) return text ? [{ text, hit: false }] : [];

  const lower = text.toLowerCase();
  const mask = new Array<boolean>(text.length).fill(false);

  for (const token of clean) {
    const needle = token.toLowerCase();
    if (!needle) continue;
    let from = 0;
    for (;;) {
      const at = lower.indexOf(needle, from);
      if (at < 0) break;
      for (let i = at; i < at + needle.length; i += 1) mask[i] = true;
      // 从下一个字符继续找，允许重叠命中（如「aaa」里的「aa」）
      from = at + 1;
    }
  }

  const out: Span[] = [];
  let start = 0;
  for (let i = 1; i <= text.length; i += 1) {
    if (i === text.length || mask[i] !== mask[start]) {
      out.push({ text: text.slice(start, i), hit: mask[start] });
      start = i;
    }
  }
  return out;
}

/** 整张卡里出现过的 token（去重，给「这条为什么命中」用） */
export function matchedTokens(text: string, tokens: string[]): string[] {
  const lower = text.toLowerCase();
  return tokens.filter((t) => t.trim() && lower.includes(t.trim().toLowerCase()));
}
