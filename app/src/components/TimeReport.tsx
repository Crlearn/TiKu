import { useState } from "react";
import { save as saveFileDialog } from "@tauri-apps/plugin-dialog";
import { api } from "../api";
import { plainText } from "../lib/content";
import { formatElapsed, formatRemaining, getTimerPrefs, presetSecFor } from "../lib/timer";
import type { QueueItem } from "../types";

export interface TimedItem {
  key: string;
  label: string;
  typeName: string;
  elapsedMs: number;
  /** 0 = 当时没开倒计时，不参与超时判定 */
  limitMs: number;
  over: boolean;
  /** 巩固页可能同一题滚多轮 */
  round?: number;
}

/** 造一条本题用时记录；预设按「答题当时」的偏好取，之后改设置不追溯 */
export function timedItemOf(
  card: Pick<QueueItem, "front" | "notetype_name" | "notetype_type"> | null | undefined,
  durationMs: number,
  key: string,
  round?: number,
): TimedItem | null {
  if (!card) return null;
  const prefs = getTimerPrefs();
  const limitMs = prefs.countdown ? presetSecFor(prefs, card.notetype_type) * 1000 : 0;
  const label = plainText(card.front).replace(/\s+/g, " ").trim().slice(0, 48) || "（空卡片）";
  return {
    key,
    label,
    typeName: card.notetype_name,
    elapsedMs: Math.max(0, Math.round(durationMs)),
    limitMs,
    over: limitMs > 0 && durationMs > limitMs,
    round,
  };
}

/** RFC 4180：含逗号、引号、换行时整体加引号，内部引号翻倍 */
function csvCell(value: string | number): string {
  const s = String(value);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function buildCsv(items: TimedItem[], scene: string): string {
  const rows: (string | number)[][] = [
    ["序号", "场景", "题型", "题干摘要", "用时(秒)", "预设(秒)", "是否超时", "轮次"],
  ];
  items.forEach((it, i) => {
    rows.push([
      i + 1,
      scene,
      it.typeName,
      it.label,
      (it.elapsedMs / 1000).toFixed(1),
      it.limitMs > 0 ? String(Math.round(it.limitMs / 1000)) : "",
      it.limitMs <= 0 ? "未设" : it.over ? "是" : "否",
      it.round ?? "",
    ]);
  });
  // BOM 让 Excel 双击打开时中文不乱码
  return `\uFEFF${rows.map((r) => r.map(csvCell).join(",")).join("\r\n")}`;
}

function Row({ item }: { item: TimedItem }) {
  return (
    <li className="rounded-md border border-line/70 bg-surface px-2.5 py-1.5">
      <div className="flex items-center gap-2">
        <span
          className={`h-1.5 w-1.5 shrink-0 rounded-full ${
            item.limitMs > 0 && item.over ? "bg-accent" : "bg-ink-faint"
          }`}
        />
        <span
          className="min-w-0 flex-1 truncate text-[11.5px] text-ink-soft"
          title={item.label}
        >
          {item.label}
        </span>
        <span className="shrink-0 text-[11px] tabular-nums text-ink-mid">
          {formatElapsed(item.elapsedMs)}
          {item.limitMs > 0 && (
            <span className="text-ink-faint"> / {formatRemaining(item.limitMs)}</span>
          )}
        </span>
      </div>
      <p className="mt-0.5 pl-3.5 text-[10.5px] text-ink-faint">
        {item.typeName}
        {item.round ? ` · 第 ${item.round} 轮` : ""}
      </p>
    </li>
  );
}

function Block({
  title,
  items,
  tone,
}: {
  title: string;
  items: TimedItem[];
  tone: "accent" | "faint";
}) {
  if (!items.length) return null;
  return (
    <div>
      <p className={`mb-1 text-[11px] ${tone === "accent" ? "text-accent" : "text-ink-faint"}`}>
        {title}
      </p>
      <ul className="space-y-1">
        {items.map((it) => (
          <Row key={it.key} item={it} />
        ))}
      </ul>
    </div>
  );
}

/** 结束页的本题用时清单：超时 / 未超分组，只在本轮会话内存在 */
export function TimeReport({
  items,
  scene = "复习",
}: {
  items: TimedItem[];
  scene?: string;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!items.length) return null;

  const exportCsv = async () => {
    setBusy(true);
    setError(null);
    try {
      const safe = scene.replace(/[\\/:*?"<>|]/g, "_").slice(0, 40);
      const chosen = await saveFileDialog({
        defaultPath: `${safe}-用时清单-${new Date().toISOString().slice(0, 10)}.csv`,
        filters: [{ name: "CSV（Excel 可直接打开）", extensions: ["csv"] }],
      });
      if (typeof chosen !== "string" || !chosen) return;
      await api.writeTextFile(chosen, buildCsv(items, scene));
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const sorted = [...items].sort((a, b) => b.elapsedMs - a.elapsedMs);
  const timed = sorted.filter((it) => it.limitMs > 0);
  const over = timed.filter((it) => it.over);
  const ok = timed.filter((it) => !it.over);
  const untimed = sorted.filter((it) => it.limitMs <= 0);
  const total = items.reduce((sum, it) => sum + it.elapsedMs, 0);

  return (
    <section data-time-report className="mt-6 text-left">
      <div className="mb-2 flex items-center justify-between gap-2">
        <p className="text-[12.5px] font-medium text-ink">本题用时</p>
        <div className="flex shrink-0 items-center gap-2">
          <p className="text-[11px] tabular-nums text-ink-faint">
            共 {items.length} 题 · 合计 {formatElapsed(total)}
          </p>
          <button
            onClick={() => void exportCsv()}
            disabled={busy}
            title="导出带 BOM 的 CSV，Excel 双击即可打开"
            className="rounded border border-line px-1.5 py-0.5 text-[10.5px] text-ink-soft transition hover:bg-black/[0.03] disabled:opacity-50"
          >
            {busy ? "导出中…" : "导出 Excel"}
          </button>
        </div>
      </div>
      {error && <p className="mb-1 text-[11px] text-accent">导出失败：{error}</p>}
      {timed.length > 0 && (
        <p className="mb-2 text-[11px] text-ink-soft">
          超时 {over.length} 题 · 未超 {ok.length} 题
        </p>
      )}
      <div className="space-y-3">
        <Block title={`超时 ${over.length}`} items={over} tone="accent" />
        <Block title={`未超 ${ok.length}`} items={ok} tone="faint" />
        <Block title={`仅记录用时 ${untimed.length}`} items={untimed} tone="faint" />
      </div>
    </section>
  );
}
