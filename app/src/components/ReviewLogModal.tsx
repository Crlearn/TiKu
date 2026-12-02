/**
 * 历史复习记录。日志一直在 review_log 里写，但以前只能翻数据库才能看到；
 * 这里给一个只读入口，按时间倒序列出最近若干天的评分、间隔与耗时。
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { History, X } from "lucide-react";
import { api } from "../api";
import type { EfficiencyPoint, Rating, ReviewLogEntry } from "../types";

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

/** 记忆保持率趋势。横轴按日期等距，纵轴 0–100%；耗时与间隔增量放在点的提示里。 */
function EfficiencyChart({ points }: { points: EfficiencyPoint[] }) {
  const W = 600;
  const H = 168;
  const left = 36;
  const right = 14;
  const top = 16;
  const bottom = 32;
  const innerW = W - left - right;
  const innerH = H - top - bottom;
  const x = (i: number) =>
    left + (points.length === 1 ? innerW / 2 : (i / (points.length - 1)) * innerW);
  const y = (v: number) => top + innerH - (Math.min(100, Math.max(0, v)) / 100) * innerH;
  const path = points.map((p, i) => `${i === 0 ? "M" : "L"} ${x(i)} ${y(p.retention)}`).join(" ");

  return (
    <div data-efficiency-chart>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="w-full text-ink-faint"
        role="img"
        aria-label="记忆保持率趋势"
      >
        {[0, 50, 100].map((v) => (
          <g key={v}>
            <line
              x1={left}
              x2={W - right}
              y1={y(v)}
              y2={y(v)}
              stroke="currentColor"
              strokeOpacity={v === 0 ? 0.35 : 0.14}
              strokeWidth="1"
            />
            <text x={left - 7} y={y(v) + 3.5} textAnchor="end" fontSize="9.5" fill="currentColor">
              {v}
            </text>
          </g>
        ))}
        {points.length > 1 && (
          <path d={path} fill="none" stroke="#b8452f" strokeWidth="1.8" strokeLinejoin="round" />
        )}
        {points.map((p, i) => (
          <g key={p.date}>
            <circle cx={x(i)} cy={y(p.retention)} r="3.4" fill="#faf8f5" stroke="#b8452f" strokeWidth="1.6">
              <title>
                {`${p.date} · 保持率 ${p.retention.toFixed(0)}% · ${p.reviews} 次 · 平均 ${(p.avgDurationMs / 1000).toFixed(1)} 秒 · 间隔 +${p.avgIntervalGain.toFixed(1)} 天`}
              </title>
            </circle>
            <text x={x(i)} y={y(p.retention) - 9} textAnchor="middle" fontSize="9.5" fill="#b8452f">
              {p.retention.toFixed(0)}%
            </text>
            <text x={x(i)} y={H - 10} textAnchor="middle" fontSize="9.5" fill="currentColor">
              {p.date.slice(5)}
            </text>
          </g>
        ))}
      </svg>
      <p className="mt-1 text-[10.5px] leading-relaxed text-ink-faint">
        保持率 = 当天非「重来」评分占比。悬停圆点看次数、平均耗时与间隔增长。
      </p>
    </div>
  );
}

export function ReviewLogModal({ open, onClose }: Props) {
  const [days, setDays] = useState(7);
  const [view, setView] = useState<"log" | "trend">("log");
  const [query, setQuery] = useState("");
  const [rows, setRows] = useState<ReviewLogEntry[]>([]);
  const [trend, setTrend] = useState<EfficiencyPoint[]>([]);
  const [trendLoading, setTrendLoading] = useState(false);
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

  const loadTrend = useCallback(async (d: number) => {
    setTrendLoading(true);
    setError("");
    try {
      setTrend(await api.reviewEfficiency(d));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setTrendLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    if (view === "log") void load(days);
    else void loadTrend(days);
  }, [open, days, view, load, loadTrend]);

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
            {(
              [
                ["log", "明细"],
                ["trend", "趋势"],
              ] as const
            ).map(([v, label]) => (
              <button
                key={v}
                onClick={() => setView(v)}
                data-review-view={v}
                className={`rounded px-2 py-0.5 text-[11.5px] transition ${
                  view === v ? "bg-accent-soft text-accent" : "text-ink-faint hover:text-ink"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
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
          {view === "log" && (
            <>
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="按题干筛选"
                data-review-log-query
                className="min-w-[8em] flex-1 rounded border border-line bg-transparent px-2 py-1 text-[12px] text-ink outline-none placeholder:text-ink-faint focus:border-[#d8cfc2]"
              />
              <span className="text-[11px] tabular-nums text-ink-faint">{shown.length} 条</span>
            </>
          )}
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-2 py-1.5" data-review-log-rows>
          {error ? (
            <p className="px-3 py-8 text-center text-[12px] text-accent">{error}</p>
          ) : view === "trend" ? (
            trendLoading ? (
              <p className="px-3 py-8 text-center text-[12px] text-ink-faint">读取中…</p>
            ) : trend.length === 0 ? (
              <p className="px-3 py-8 text-center text-[12px] text-ink-faint">
                这段时间还没有复习记录
              </p>
            ) : (
              <div className="px-3 py-2">
                <div className="mb-2 flex flex-wrap gap-x-5 gap-y-1 text-[11.5px] text-ink-soft">
                  <span>学习 {trend.length} 天</span>
                  <span>复习 {trend.reduce((s, p) => s + p.reviews, 0)} 次</span>
                  <span>
                    平均保持率{" "}
                    {(
                      trend.reduce((s, p) => s + p.retention, 0) / trend.length
                    ).toFixed(0)}
                    %
                  </span>
                </div>
                <EfficiencyChart points={trend} />
              </div>
            )
          ) : loading ? (
            <p className="px-3 py-8 text-center text-[12px] text-ink-faint">读取中…</p>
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
