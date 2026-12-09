/**
 * 材料模式草稿：每张卡一块 canvas，按 card_id 存在 localStorage。
 *
 * 只存位图 dataURL，不存工具状态——画笔/橡皮是临时操作习惯，没必要跨卡保留。
 * localStorage 容量有限（一般 5 MB），所以：
 *   - 画布按逻辑坐标 900×560 存，显示时 By CSS 缩放，不随屏幕分辨率膨胀；
 *   - 单张超过 ~600 KB 就拒绝写并给出提示，避免某张草稿把整个存储写爆；
 *   - 写入失败一律吞掉（隐私模式 / 配额满），本次会话内的绘制仍然可用。
 */

const PREFIX = "tiku.draftPad.";
const MAX_BYTES = 600 * 1000;

export const DRAFT_W = 900;
export const DRAFT_H = 560;

function keyOf(cardId: string): string {
  return `${PREFIX}${cardId}`;
}

/** 读一张草稿的 dataURL；坏数据 / 过期数据一律当没有。 */
export function readDraft(cardId: string): string | null {
  if (!cardId) return null;
  try {
    const raw = localStorage.getItem(keyOf(cardId));
    if (!raw || !raw.startsWith("data:image/")) return null;
    return raw;
  } catch {
    return null;
  }
}

/** 返回 true 表示存下了；false 表示超限或浏览器拒写。 */
export function writeDraft(cardId: string, dataUrl: string): boolean {
  if (!cardId || !dataUrl.startsWith("data:image/")) return false;
  // dataURL 比原始字节大约 4/3，留点余量
  if (dataUrl.length > MAX_BYTES) return false;
  try {
    localStorage.setItem(keyOf(cardId), dataUrl);
    return true;
  } catch {
    return false;
  }
}

export function clearDraft(cardId: string): void {
  try {
    localStorage.removeItem(keyOf(cardId));
  } catch {
    // 忽略
  }
}

export function hasDraft(cardId: string): boolean {
  return readDraft(cardId) !== null;
}
