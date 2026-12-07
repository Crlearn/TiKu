/**
 * 做题计时器偏好。存在 localStorage，跨会话生效，不动数据库。
 *
 * 两个读数共用同一道题的起点，但各自可开关：
 *   elapsed   正向增长（本题已用，精确到 0.1 秒）
 *   countdown 倒计时（剩余，按 presetSec 预设）
 * 默认全关——关掉时复习页顶栏与现在完全一样。
 */

import { useSyncExternalStore } from "react";

export interface TimerPrefs {
  elapsed: boolean;
  countdown: boolean;
  /** 兜底倒计时秒数：某题型没单独设时用这个，5~3600 */
  presetSec: number;
  /** 按题型 type（QA / CHOICE / CLOZE / ...）分设的秒数 */
  byType: Record<string, number>;
}

const KEY = "tiku.timer";
const DEFAULTS: TimerPrefs = {
  elapsed: false,
  countdown: false,
  presetSec: 120,
  byType: {},
};

/** 设置面板与计时器齿轮共用的预设档位（秒） */
export const TIMER_PRESETS = [30, 60, 90, 120, 180, 300, 600] as const;

export function normalizePreset(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return DEFAULTS.presetSec;
  return Math.min(3600, Math.max(5, Math.round(n)));
}

function readByType(raw: unknown): Record<string, number> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof key !== "string" || !key) continue;
    const n = typeof value === "number" ? value : Number(value);
    if (Number.isFinite(n)) out[key] = normalizePreset(n);
  }
  return out;
}

function read(): TimerPrefs {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return { ...DEFAULTS, byType: {} };
    const p = JSON.parse(raw) as Partial<TimerPrefs>;
    return {
      elapsed: p.elapsed === true,
      countdown: p.countdown === true,
      presetSec: normalizePreset(p.presetSec),
      byType: readByType(p.byType),
    };
  } catch {
    return { ...DEFAULTS, byType: {} };
  }
}

let current = read();
const subs = new Set<() => void>();

export function getTimerPrefs(): TimerPrefs {
  return current;
}

export function setTimerPrefs(next: TimerPrefs) {
  const value: TimerPrefs = {
    elapsed: next.elapsed,
    countdown: next.countdown,
    presetSec: normalizePreset(next.presetSec),
    byType: readByType(next.byType),
  };
  if (JSON.stringify(value) === JSON.stringify(current)) return;
  current = value;
  try {
    localStorage.setItem(KEY, JSON.stringify(value));
  } catch {
    // 隐私模式写不进去：本次会话仍然生效
  }
  subs.forEach((fn) => fn());
}

/** 本题型专用秒数优先；没设就回落到全局预设 */
export function presetSecFor(prefs: TimerPrefs, notetypeType?: string): number {
  if (!notetypeType) return prefs.presetSec;
  const own = prefs.byType[notetypeType];
  return typeof own === "number" && Number.isFinite(own)
    ? normalizePreset(own)
    : prefs.presetSec;
}

/** 题型专用是否覆盖全局，供界面标注预设来源 */
export function hasTypePreset(prefs: TimerPrefs, notetypeType?: string): boolean {
  return !!notetypeType && Object.prototype.hasOwnProperty.call(prefs.byType, notetypeType);
}

export function useTimerPrefs(): TimerPrefs {
  return useSyncExternalStore(
    (cb) => {
      subs.add(cb);
      return () => subs.delete(cb);
    },
    () => current,
    () => current,
  );
}

/** 正计时显示到 0.1 秒；超过 99 分钟不再进页面，这里仍按两位分钟输出 */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 100) / 10);
  const m = Math.floor(total / 60);
  const s = Math.floor(total % 60);
  const t = Math.floor((total % 1) * 10);
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${t}`;
}

/** 倒计时只到秒；归零后停在 00:00，不往负数走 */
export function formatRemaining(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}
