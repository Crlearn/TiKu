/** 有 id 的条目即可参与排序，不依赖完整的 TagStat */
export interface WithId {
  id: string;
}

/**
 * 把 `dragId` 插到 `targetId` 之前，返回目标在当前顺序下的左右邻居。
 *
 * 邻居要基于「已移除拖动项」的列表算：从前往后拖时，目标在原数组里的
 * 前一个恰好是自己，不先摘掉就会生成自环，后端算出的 sort_key 会落在
 * 自己原来的位置上，看起来像没拖动。
 */
export function reorderNeighbors<T extends WithId>(
  items: T[],
  dragId: string,
  targetId: string,
): { prev: string | null; next: string | null } | null {
  if (dragId === targetId) return null;
  const from = items.findIndex((item) => item.id === dragId);
  if (from < 0) return null;
  const rest = items.filter((item) => item.id !== dragId);
  const pos = rest.findIndex((item) => item.id === targetId);
  if (pos < 0) return null;

  // 从前往后拖落在目标之后，从后往前拖落在目标之前；
  // 这样拖到最后一项也能真的排到末尾，而不是卡在它前面。
  if (from < pos) {
    return {
      prev: targetId,
      next: pos + 1 < rest.length ? rest[pos + 1].id : null,
    };
  }
  return {
    prev: pos > 0 ? rest[pos - 1].id : null,
    next: targetId,
  };
}
