/** 侧栏卡组拖放的判定规则，抽出来单测，免得只能靠手拖试。 */

export type DropMode = "before" | "inside";

/**
 * 落点方式：行的上沿 40% 是「插到它前面（同级）」，其余是「成为它的子卡组」。
 * 上沿给得窄一点，避免想换父级时误插成一堆兄弟。
 */
export function dropModeFor(clientY: number, rect: { top: number; height: number }): DropMode {
  if (rect.height <= 0) return "inside";
  return clientY < rect.top + rect.height * 0.4 ? "before" : "inside";
}

/**
 * 能不能放到这一行：不能是自己，也不能是自己的子孙。
 * 卡组 path 形如 `/父 id/子 id/`，带尾斜杠，所以前缀比较不会把
 * 「资料」和「资料分析」这种名字相近的组误判成父子。
 */
export function canDropOn(
  drag: { id: string; path: string } | null,
  target: { id: string; path: string },
): boolean {
  if (!drag) return false;
  if (target.id === drag.id) return false;
  return !target.path.startsWith(drag.path);
}
