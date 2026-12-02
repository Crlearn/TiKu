/**
 * 界面偏好。存在 localStorage，跨会话生效，不占数据库。
 *
 * 目前两项：
 *   1. 填空被遮住时长什么样（bracket / underline）
 *      bracket   `[…]` 或 `[提示]`——看不见长度，但一屏里最不显眼
 *      underline 留白，宽度按被遮的字数撑——更接近纸质卷子的填空线，
 *                代价是长度会透露「大概几个字」
 *      默认留白，和用户提的「应该留出空白」一致；换成方括号在复习页一键切。
 *   2. 代码专区要不要着色（on / off）
 *      关掉后代码只剩等宽字体与缩进，适合「只想看清结构」或者打印。
 *      这是全局开关：卡片里几十处代码，逐块设置没有意义。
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
