/**
 * 界面偏好。存在 localStorage，跨会话生效，不占数据库。
 *
 * 目前三项：
 *   1. 填空被遮住时长什么样（bracket / underline）
 *      bracket   `[…]` 或 `[提示]`——看不见长度，但一屏里最不显眼
 *      underline 留白，宽度按被遮的字数撑——更接近纸质卷子的填空线，
 *                代价是长度会透露「大概几个字」
 *      默认留白，和用户提的「应该留出空白」一致；换成方括号在复习页一键切。
 *   2. 代码专区要不要着色（on / off）
 *      关掉后代码只剩等宽字体与缩进，适合「只想看清结构」或者打印。
 *      这是全局开关：卡片里几十处代码，逐块设置没有意义。
 *   3. 选项乱序（总开关 + 卡组范围）
 *      打开后按范围自动生效，不用逐卡勾选；卡片自己的 shuffle 仍可强制开。
 */

import { useSyncExternalStore } from "react";

// ---------------- 通用小仓库 ----------------

interface Store<T> {
  get: () => T;
  set: (next: T) => void;
  use: () => T;
}

function createStore<T extends string>(key: string, initial: T, valid: (v: string | null) => T): Store<T> {
  let current: T = (() => {
    try {
      return valid(localStorage.getItem(key));
    } catch {
      return initial;
    }
  })();
  const subs = new Set<() => void>();

  const get = () => current;
  const set = (next: T) => {
    if (next === current) return;
    current = next;
    try {
      localStorage.setItem(key, next);
    } catch {
      // 隐私模式下写不进去也无所谓，本次会话内生效即可
    }
    subs.forEach((fn) => fn());
  };
  const use = () =>
    useSyncExternalStore(
      (cb) => {
        subs.add(cb);
        return () => subs.delete(cb);
      },
      () => current,
      () => current,
    );

  return { get, set, use };
}

// ---------------- 填空遮挡样式 ----------------

export type ClozeStyle = "bracket" | "underline";

const cloze = createStore<ClozeStyle>("tiku.clozeStyle", "underline", (v) =>
  v === "bracket" ? "bracket" : "underline",
);

export function getClozeStyle(): ClozeStyle {
  return cloze.get();
}

export function setClozeStyle(next: ClozeStyle) {
  cloze.set(next);
}

export function useClozeStyle(): ClozeStyle {
  return cloze.use();
}

// ---------------- 代码高亮配色 ----------------

export type CodeColor = "on" | "off";

const codeColor = createStore<CodeColor>("tiku.codeColor", "on", (v) =>
  v === "off" ? "off" : "on",
);

/**
 * 开关同步到 `<html data-code-color>`：
 * 编辑器里的着色是 ProseMirror 的 decoration，切开关后要等下一次 doc 变化才会重算，
 * 这中间可能残留半秒的旧颜色。CSS 兜一层，任何情况下都不会「关了还有颜色」。
 */
function syncHtml() {
  if (typeof document === "undefined") return;
  document.documentElement.dataset.codeColor = codeColor.get();
}
syncHtml();

export function getCodeColor(): CodeColor {
  return codeColor.get();
}

export function setCodeColor(next: CodeColor) {
  codeColor.set(next);
  syncHtml();
}

export function useCodeColor(): CodeColor {
  return codeColor.use();
}

// ---------------- 选项乱序（全局） ----------------

/**
 * 全局的「选项乱序」偏好。
 *
 * 每张卡自己的 config.shuffle 仍然保留：那是「本卡强制开」；
 * 这里管的是默认策略——打开后不用逐卡勾选，按卡组范围自动生效。
 * 存在 localStorage，跟界面偏好一样不动数据库。
 */
export interface ShuffleScope {
  enabled: boolean;
  /** all = 全部卡组；decks = 仅 deckIds 里勾选的卡组 */
  mode: "all" | "decks";
  deckIds: string[];
}

const SHUFFLE_KEY = "tiku.shuffleScope";
const defaultShuffleScope: ShuffleScope = { enabled: false, mode: "all", deckIds: [] };

function readShuffleScope(): ShuffleScope {
  try {
    const raw = localStorage.getItem(SHUFFLE_KEY);
    if (!raw) return { ...defaultShuffleScope };
    const p = JSON.parse(raw) as Partial<ShuffleScope>;
    return {
      enabled: p.enabled === true,
      mode: p.mode === "decks" ? "decks" : "all",
      deckIds: Array.isArray(p.deckIds)
        ? p.deckIds.filter((x): x is string => typeof x === "string")
        : [],
    };
  } catch {
    return { ...defaultShuffleScope };
  }
}

let shuffleScope = readShuffleScope();
const shuffleSubs = new Set<() => void>();

export function getShuffleScope(): ShuffleScope {
  return shuffleScope;
}

export function setShuffleScope(next: ShuffleScope) {
  shuffleScope = next;
  try {
    localStorage.setItem(SHUFFLE_KEY, JSON.stringify(next));
  } catch {
    // 写不进去就只在本次会话生效
  }
  shuffleSubs.forEach((fn) => fn());
}

export function useShuffleScope(): ShuffleScope {
  return useSyncExternalStore(
    (cb) => {
      shuffleSubs.add(cb);
      return () => shuffleSubs.delete(cb);
    },
    () => shuffleScope,
    () => shuffleScope,
  );
}

/** 最终是否乱序：卡片自己强制开，或全局范围覆盖到了这张卡所在的卡组 */
export function resolveShuffle(
  scope: ShuffleScope,
  cardShuffle: boolean,
  deckId: string | undefined,
): boolean {
  if (cardShuffle) return true;
  if (!scope.enabled) return false;
  return scope.mode === "all" || (!!deckId && scope.deckIds.includes(deckId));
}

// ---------------- 材料做题模式（做题 / 背题） ----------------

/**
 * 材料模式（一带多 + 材料正文）的作答方式，全局一份，复习页顶栏一键切：
 *   quiz   做题——逐题选中提交，全部答完才统一出答案，最接近考场
 *   recite 背题——选一个立即出对错和解析，适合快速过考点
 */
export type MaterialMode = "quiz" | "recite";

const materialMode = createStore<MaterialMode>("tiku.materialMode", "quiz", (v) =>
  v === "recite" ? "recite" : "quiz",
);

export function getMaterialMode(): MaterialMode {
  return materialMode.get();
}

export function setMaterialMode(next: MaterialMode) {
  materialMode.set(next);
}

export function useMaterialMode(): MaterialMode {
  return materialMode.use();
}
