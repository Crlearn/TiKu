/**
 * 搜索历史的本地存储。
 *
 * 只存字符串，最多 10 条，最近用过的排最前；同一条重复搜只保留一次。
 * 放 localStorage 而不是库：这是「这台机器上我刚才搜过什么」，
 * 换设备不该跟着同步，也不值得为它写表。
 */

const KEY = "tiku.searchHistory";
export const HISTORY_MAX = 10;

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === "string");
}

export function loadHistory(): string[] {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!isStringArray(parsed)) return [];
    return parsed.map((s) => s.trim()).filter(Boolean).slice(0, HISTORY_MAX);
  } catch {
    return [];
  }
}

function save(list: string[]): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(list));
  } catch {
    /* 存不下就算了，历史不是关键数据 */
  }
}

/**
 * 把一次搜索插到最前面：去重（大小写与首尾空格不敏感）、裁到 10 条。
 * 返回新列表，调用方拿去 setState。
 */
export function pushHistory(list: string[], query: string): string[] {
  const q = query.trim();
  if (!q) return list;
  const rest = list.filter((x) => x.trim().toLowerCase() !== q.toLowerCase());
  const next = [q, ...rest].slice(0, HISTORY_MAX);
  save(next);
  return next;
}

export function removeHistory(list: string[], query: string): string[] {
  const next = list.filter((x) => x !== query);
  save(next);
  return next;
}

export function clearHistory(): string[] {
  try {
    localStorage.removeItem(KEY);
  } catch {
    /* 同上 */
  }
  return [];
}
