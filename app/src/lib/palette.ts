/**
 * 自定义色板：编辑器字色与草稿画笔各存一组，保存在 localStorage。
 *
 * 固定预设写在各自组件里；这里只管用户自己「存为预设」的颜色。
 * 只收 #rrggbb，自动去重；超过 12 个丢最早的，免得色板被色轮拖出来的颜色淹没。
 */

import { useSyncExternalStore } from "react";

export type PaletteScope = "text" | "pen";

export const PALETTE_LIMIT = 12;

const HEX = /^#[0-9a-fA-F]{6}$/;
const keyOf = (scope: PaletteScope) => `tiku.palette.${scope}`;

const cache = new Map<PaletteScope, string[]>();
const rawCache = new Map<PaletteScope, string>();
const subs = new Map<PaletteScope, Set<() => void>>();

function readRaw(scope: PaletteScope): string {
  try {
    return localStorage.getItem(keyOf(scope)) ?? "[]";
  } catch {
    return "[]";
  }
}

function normalize(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item !== "string" || !HEX.test(item)) continue;
      const color = item.toLowerCase();
      if (!out.includes(color)) out.push(color);
    }
    return out.slice(-PALETTE_LIMIT);
  } catch {
    return [];
  }
}

/** getSnapshot 必须返回稳定引用，所以按原始字符串缓存一次，外部改动才会重读 */
function snapshot(scope: PaletteScope): string[] {
  const raw = readRaw(scope);
  if (rawCache.get(scope) !== raw) {
    rawCache.set(scope, raw);
    cache.set(scope, normalize(raw));
  }
  let colors = cache.get(scope);
  if (!colors) {
    colors = normalize(raw);
    cache.set(scope, colors);
    rawCache.set(scope, raw);
  }
  return colors;
}

function publish(scope: PaletteScope, colors: string[]) {
  const raw = JSON.stringify(colors);
  rawCache.set(scope, raw);
  cache.set(scope, colors);
  try {
    localStorage.setItem(keyOf(scope), raw);
  } catch {
    // 隐私模式写不进去也无所谓，本次会话内生效
  }
  subs.get(scope)?.forEach((fn) => fn());
}

export function getPalette(scope: PaletteScope): string[] {
  return snapshot(scope);
}

/** 新色追加到末尾；已存在则移到末尾，避免同一色占两个格子 */
export function addPaletteColor(scope: PaletteScope, color: string): string[] {
  if (!HEX.test(color)) return snapshot(scope);
  const value = color.toLowerCase();
  const next = [...snapshot(scope).filter((c) => c !== value), value].slice(-PALETTE_LIMIT);
  publish(scope, next);
  return next;
}

export function removePaletteColor(scope: PaletteScope, color: string): string[] {
  const next = snapshot(scope).filter((c) => c !== color.toLowerCase());
  if (next.length === snapshot(scope).length) return next;
  publish(scope, next);
  return next;
}

export function usePalette(scope: PaletteScope): string[] {
  return useSyncExternalStore(
    (cb) => {
      let set = subs.get(scope);
      if (!set) {
        set = new Set();
        subs.set(scope, set);
      }
      set.add(cb);
      return () => set?.delete(cb);
    },
    () => snapshot(scope),
    () => snapshot(scope),
  );
}
