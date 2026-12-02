/**
 * 标签的小工具：解析输入串、合并去重。
 *
 * 标签存在 `card.tags`（字符串数组）里，没有独立的 tag 表；
 * 界面上所有「输入标签」的地方都走这里，保证 「#公式」「公式」「公式,」都归一成 `公式`。
 */

/** 逗号、顿号、空白都算分隔符；前导 # 与首尾空白去掉，空串丢弃 */
export function parseTags(input: string): string[] {
  return input
    .split(/[,，、\s]+/)
    .map((s) => s.trim().replace(/^#+/, "").trim())
    .filter(Boolean);
}

/** 追加不重复（大小写敏感：`FOMC` 与 `fomc` 算两个标签，跟库里的口径一致） */
export function mergeTags(current: string[], add: string[]): string[] {
  const next = [...current];
  for (const t of add) if (!next.includes(t)) next.push(t);
  return next;
}

/** 从标签串里摘掉一个 */
export function withoutTag(current: string[], tag: string): string[] {
  return current.filter((t) => t !== tag);
}
