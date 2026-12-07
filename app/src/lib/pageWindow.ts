/** 列表增量渲染的纯函数，单测用；组件里只管调它。 */
export function pageWindow(total: number, visible: number): number {
  return Math.min(Math.max(total, 0), visible);
}

/** 滚动条离底多远时触发下一页。 */
export function shouldLoadMore(
  scrollHeight: number,
  scrollTop: number,
  clientHeight: number,
  threshold: number,
): boolean {
  return scrollHeight - scrollTop - clientHeight <= threshold;
}
