/**
 * 历史复习记录。日志一直在 review_log 里写，但以前只能翻数据库才能看到；
 * 这里给一个只读入口，按时间倒序列出最近若干天的评分、间隔与耗时。
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { History, X } from "lucide-react";
import { api } from "../api";
import type { Rating, ReviewLogEntry } from "../types";

interface Props {
  open: boolean;
  onClose: () => void;
}

const RATING_LABEL: Record<Rating, string> = {
  again: "重来",
  hard: "模糊",
  good: "记住",
};

const DAYS: { value: number; label: string }[] = [
  { value: 1, label: "今天" },
  { value: 7, label: "近 7 天" },
  { value: 30, label: "近 30 天" },
  { value: 0, label: "全部" },
];

function stamp(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function intervalText(row: ReviewLogEntry): string {
  const before = row.interval_before > 0 ? `${row.interval_before} 天` : "新卡";
  const after = row.interval_after > 0 ? `${row.interval_after} 天` : "明天";
  return `${before} → ${after}`;
}

export function ReviewLogModal({ open, onClose }: Props) {
  const [days, setDays] = useState(7);
  const [query, setQuery] = useState("");
  const [rows, setRows] = useState<ReviewLogEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(async (d: number) => {
    setLoading(true);
    setError("");
    try {
      setRows(await api.reviewLog(d));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    void load(days);
  }, [open, days, load]);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter(
      (r) => r.question.toLowerCase().includes(q) || r.card_id.toLowerCase().includes(q),
    );
  }, [rows, query]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 grid place-items-center bg-black/25 p-4"
      data-review-log-panel
      onClick={onClose}
    >
      <div
        className="flex max-h-[82vh] w-full max-w-2xl flex-col rounded-xl border border-line bg-surface shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="flex items-center gap-2 border-b border-line px-5 py-3.5">
          <History size={16} strokeWidth={1.8} className="text-accent" />
          <div className="min-w-0 flex-1">
            <h2 className="text-[14px] font-medium text-ink">复习记录</h2>
            <p className="text-[11px] text-ink-faint">按评分时间倒序，最多显示最近 500 条</p>
          </div>
          <button
            onClick={onClose}
            title="关闭"
            className="grid h-7 w-7 place-items-center rounded-md text-ink-soft transition hover:bg-black/[0.04]"
          >
            <X size={16} strokeWidth={1.8} />
          </button>
        </header>

        <div className="flex flex-wrap items-center gap-2 border-b border-line/70 px-5 py-2.5">
          <div className="flex items-center gap-1 rounded-md border border-line p-0.5">
            {DAYS.map((d) => (
              <button
                key={d.value}
                onClick={() => setDays(d.value)}
                className={`rounded px-2 py-0.5 text-[11.5px] transition ${
                  days === d.value ? "bg-accent-soft text-accent" : "text-ink-faint hover:text-ink"
                }`}
              >
                {d.label}
              </button>
            ))}
          </div>
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="按题干筛选"
            data-review-log-query
            className="min-w-[8em] flex-1 rounded border border-line bg-transparent px-2 py-1 text-[12px] text-ink outline-none placeholder:text-ink-faint focus:border-[#d8cfc2]"
          />
          <span className="text-[11px] tabular-nums text-ink-faint">{shown.length} 条</span>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-2 py-1.5" data-review-log-rows>
          {loading ? (
            <p className="px-3 py-8 text-center text-[12px] text-ink-faint">读取中…</p>
          ) : error ? (
            <p className="px-3 py-8 text-center text-[12px] text-accent">{error}</p>
          ) : shown.length === 0 ? (
            <p className="px-3 py-8 text-center text-[12px] text-ink-faint">
              这段时间还没有复习记录
            </p>
          ) : (
            <ul className="divide-y divide-line/70">
              {shown.map((r) => (
                <li key={r.id} className="flex items-start gap-3 px-3 py-2">
                  <span className="w-[94px] shrink-0 pt-0.5 text-[11px] tabular-nums text-ink-faint">
                    {stamp(r.reviewed_at)}
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[12.5px] text-ink" title={r.question}>
                      {r.question || "（空白卡片）"}
                      {r.cloze_gid > 0 && (
                        <span className="ml-1 text-[11px] text-ink-faint">第 {r.cloze_gid} 组</span>
                      )}
                    </p>
                    <p className="mt-0.5 text-[11px] text-ink-faint">
                      {intervalText(r)} · 用时 {(r.duration / 1000).toFixed(1)} 秒
                    </p>
                  </div>
                  <span
                    className={`shrink-0 rounded px-1.5 py-0.5 text-[11px] ${
                      r.rating === "again"
                        ? "bg-accent-soft text-accent"
                        : r.rating === "good"
                          ? "bg-[#eef4f2] text-[#4c7a6f]"
                          : "bg-black/[0.04] text-ink-mid"
                    }`}
                  >
                    {RATING_LABEL[r.rating] ?? r.rating}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}
