/**
 * 全局撤销 / 重做栈。
 *
 * 一条记录 = 一次用户动作：`undo` 讲怎么退回去，`redo` 讲怎么再走回来。
 * 栈只在内存里，关掉应用就清空——撤销是「刚才那几下」的后悔药，不是历史归档，
 * 真要回到某一天用「数据与备份」。
 *
 * 和编辑器里 ProseMirror 自带的撤销互不干扰：焦点在编辑框里时全局键不接管，
 * 否则在正文里按 Ctrl+Z 会整张卡片一起回滚，比不撤还糟。
 */

import { useEffect, useState } from "react";

export interface JournalEntry {
  id: number;
  /** 给人看的动作名，如「给 3 张卡加标签」，撤销后回显在提示条上 */
  label: string;
  at: number;
  undo: () => Promise<void>;
  redo: () => Promise<void>;
}

/** 保留步数。Word 是 100 步，这里按快照体积压到 20。 */
export const JOURNAL_LIMIT = 20;

let undoStack: JournalEntry[] = [];
let redoStack: JournalEntry[] = [];
let seq = 0;
let running = false;
/** 撤销 / 重做把库改回去之后，界面得跟着重拉一遍 */
let applyHook: (() => Promise<void>) | null = null;

const listeners = new Set<() => void>();

function emit() {
  for (const fn of listeners) fn();
}

export function subscribeJournal(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/** App 挂「回写后刷新界面」的钩子；不挂就只改库、界面等你手动刷新 */
export function setApplyHook(fn: (() => Promise<void>) | null) {
  applyHook = fn;
}

/** 由近及远，给人看的历史列表 */
export function undoEntries(): JournalEntry[] {
  return [...undoStack].reverse();
}

export function redoEntries(): JournalEntry[] {
  return [...redoStack].reverse();
}

export function nextUndo(): JournalEntry | null {
  return undoStack.length ? undoStack[undoStack.length - 1] : null;
}

export function nextRedo(): JournalEntry | null {
  return redoStack.length ? redoStack[redoStack.length - 1] : null;
}

/** 记一步。新的动作会清掉重做栈——和 Word 一样，走了新路旧的未来就作废。 */
export function recordEntry(
  label: string,
  undo: () => Promise<void>,
  redo: () => Promise<void>,
): JournalEntry {
  const entry: JournalEntry = { id: ++seq, label, at: Date.now(), undo, redo };
  undoStack.push(entry);
  if (undoStack.length > JOURNAL_LIMIT) undoStack.shift();
  redoStack = [];
  emit();
  return entry;
}

/** 撤一步。没有可撤的返回 null；失败时这一步留在栈上，不会悄悄丢掉 */
export async function undoLast(): Promise<JournalEntry | null> {
  if (running) return null;
  const entry = undoStack[undoStack.length - 1];
  if (!entry) return null;
  running = true;
  try {
    await entry.undo();
  } catch (e) {
    running = false;
    emit();
    throw e;
  }
  undoStack.pop();
  redoStack.push(entry);
  try {
    if (applyHook) await applyHook();
  } finally {
    running = false;
    emit();
  }
  return entry;
}

/** 重做一步 */
export async function redoLast(): Promise<JournalEntry | null> {
  if (running) return null;
  const entry = redoStack[redoStack.length - 1];
  if (!entry) return null;
  running = true;
  try {
    await entry.redo();
  } catch (e) {
    running = false;
    emit();
    throw e;
  }
  redoStack.pop();
  undoStack.push(entry);
  try {
    if (applyHook) await applyHook();
  } finally {
    running = false;
    emit();
  }
  return entry;
}

/** 连撤到某一屏（含那一步）。返回实际撤了几步 */
export async function undoTo(entryId: number): Promise<number> {
  let n = 0;
  while (nextUndo()) {
    const top = nextUndo();
    if (!top) break;
    await undoLast();
    n += 1;
    if (top.id === entryId) break;
  }
  return n;
}

/** 连重做到某一屏（含那一步） */
export async function redoTo(entryId: number): Promise<number> {
  let n = 0;
  while (nextRedo()) {
    const top = nextRedo();
    if (!top) break;
    await redoLast();
    n += 1;
    if (top.id === entryId) break;
  }
  return n;
}

/** 整库换掉了（恢复备份、导入 .tiku）之后历史全部作废 */
export function clearJournal() {
  undoStack = [];
  redoStack = [];
  emit();
}

/** 给组件用：订阅栈变化，拿到由近及远的两份列表 */
export function useJournal(): { undo: JournalEntry[]; redo: JournalEntry[] } {
  const [state, setState] = useState(() => ({ undo: undoEntries(), redo: redoEntries() }));
  useEffect(
    () => subscribeJournal(() => setState({ undo: undoEntries(), redo: redoEntries() })),
    [],
  );
  return state;
}
