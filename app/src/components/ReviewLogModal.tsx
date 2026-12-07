/**
 * 历史复习记录。日志一直在 review_log 里写，但以前只能翻数据库才能看到；
 * 这里给一个只读入口，按时间倒序列出最近若干天的评分、间隔与耗时。
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { History, X } from "lucide-react";
import { api } from "../api";
import type { DueForecastPoint, EfficiencyPoint, ModuleStat, Rating, ReviewLogEntry } from "../types";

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
  const before = row.intervalBefore > 0 ? `${row.intervalBefore} 天` : "新卡";
  const after = row.intervalAfter > 0 ? `${row.intervalAfter} 天` : "明天";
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

/** 到期预测：每天一根柱子，一眼看出未来两周哪天负担重。纯 SVG，不引图表库。 */
function ForecastChart({ points }: { points: { date: string; count: number }[] }) {  const W = 600;
  const H = 168;
  const left = 30;
  const bottom = 30;
  const top = 12;
  const innerW = W - left - 12;
  const innerH = H - top - bottom;
  const max = Math.max(1, ...points.map((p) => p.count));
  const bw = innerW / points.length;
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="w-full text-ink-faint" role="img" aria-label="到期预测">
      <line x1={left} x2={W - 8} y1={H - bottom} y2={H - bottom} stroke="currentColor" strokeOpacity={0.3} />
      {points.map((p, i) => {
        const h = (p.count / max) * innerH;
        return (
          <g key={p.date}>
            <rect
              x={left + i * bw + bw * 0.16}
              y={H - bottom - h}
              width={bw * 0.68}
              height={h}
              fill="#b8452f"
              fillOpacity={0.75}
              rx={2}
            />
            {p.count > 0 && (
              <text
                x={left + i * bw + bw / 2}
                y={H - bottom - h - 3}
                textAnchor="middle"
                fontSize="9"
                fill="currentColor"
              >
                {p.count}
              </text>
            )}
            <text
              x={left + i * bw + bw / 2}
              y={H - bottom + 13}
              textAnchor="middle"
              fontSize="9"
              fill="currentColor"
            >
              {p.date.slice(5)}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

function localDay(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * 学习日历热力图：近 365 天，一列一周、一行一天。
 *
 * 只按「复习次数」上色（不是保持率），因为热力图回答的是「有没有坚持」，
 * 而不是「记得好不好」——后者在趋势页看。缺记录的日子也要画出来，
 * 日历的空白本身就是信息。
 */
function Heatmap({ points }: { points: EfficiencyPoint[] }) {
  const cells = useMemo(() => {
    const counts = new Map(points.map((p) => [p.date, p.reviews]));
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const start = new Date(today);
    start.setDate(start.getDate() - 364);
    // 对齐到周一，第一列才不会缺半截
    const mondayOffset = (start.getDay() + 6) % 7;
    start.setDate(start.getDate() - mondayOffset);

    const out: { date: string; count: number }[] = [];
    for (let d = new Date(start); d <= today; d.setDate(d.getDate() + 1)) {
      const key = localDay(d);
      out.push({ date: key, count: counts.get(key) ?? 0 });
    }
    return out;
  }, [points]);

  const total = cells.reduce((s, c) => s + c.count, 0);
  const active = cells.filter((c) => c.count > 0).length;
  const busiest = cells.reduce(
    (best, c) => (c.count > best.count ? c : best),
    { date: "", count: 0 },
  );
  const tint = (n: number): string => {
    if (n === 0) return "var(--color-line)";
    if (n < 5) return "rgba(184,69,47,0.22)";
    if (n < 10) return "rgba(184,69,47,0.42)";
    if (n < 20) return "rgba(184,69,47,0.64)";
    return "rgba(184,69,47,0.88)";
  };

  return (
    <div className="px-3 py-3" data-heatmap>
      <div className="mb-2 flex flex-wrap gap-x-5 gap-y-1 text-[11.5px] text-ink-soft">
        <span>近一年复习 {total} 次</span>
        <span>有记录 {active} 天</span>
        {busiest.count > 0 && (
          <span>
            最忙 {busiest.date}（{busiest.count} 次）
          </span>
        )}
      </div>
      <div
        className="grid"
        style={{
          gridAutoFlow: "column",
          gridTemplateRows: "repeat(7, 10px)",
          gridAutoColumns: "10px",
          gap: "2px",
        }}
      >
        {cells.map((c) => (
          <span
            key={c.date}
            data-heatmap-cell={c.date}
            data-count={c.count}
            title={`${c.date} · ${c.count} 次复习`}
            className="rounded-[2px]"
            style={{ background: tint(c.count) }}
          />
        ))}
      </div>
      <div className="mt-2 flex items-center justify-end gap-1 text-[10.5px] text-ink-faint">
        少
        {[0, 3, 7, 15, 25].map((n) => (
          <span
            key={n}
            className="h-[10px] w-[10px] rounded-[2px]"
            style={{ background: tint(n) }}
          />
        ))}
        多
      </div>
    </div>
  );
}

export function ReviewLogModal({ open, onClose }: Props) {
  const [days, setDays] = useState(7);
  const [view, setView] = useState<"log" | "trend" | "heatmap" | "forecast" | "module">("log");
  const [forecast, setForecast] = useState<DueForecastPoint[]>([]);
  const [modules, setModules] = useState<ModuleStat[]>([]);
  const [moduleLoading, setModuleLoading] = useState(false);
  const [query, setQuery] = useState("");
  const [rows, setRows] = useState<ReviewLogEntry[]>([]);
  const [trend, setTrend] = useState<EfficiencyPoint[]>([]);
  const [trendLoading, setTrendLoading] = useState(false);
  const [heat, setHeat] = useState<EfficiencyPoint[]>([]);
  const [heatLoading, setHeatLoading] = useState(false);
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

  /** 热力图固定看近一年，不跟上面的 1/7/30 天筛选联动 */
  const loadHeat = useCallback(async () => {
    setHeatLoading(true);
    setError("");
    try {
      setHeat(await api.reviewEfficiency(365));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setHeatLoading(false);
    }
  }, []);

  /** 模块统计：一级卡组就是公考模块，子卡组自动滚进来 */
  const loadModules = useCallback(async (d: number) => {
    setModuleLoading(true);
    setError("");
    try {
      setModules(await api.moduleStats(d));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setModuleLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    if (view === "log") void load(days);
    else if (view === "trend") void loadTrend(days);
    else if (view === "heatmap") void loadHeat();
    else if (view === "module") void loadModules(days);
    else void api.dueForecast(14).then(setForecast).catch(() => setForecast([]));
  }, [open, days, view, load, loadTrend, loadHeat, loadModules]);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter(
      (r) => r.question.toLowerCase().includes(q) || r.cardId.toLowerCase().includes(q),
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
                ["module", "模块"],
                ["heatmap", "日历"],
                ["forecast", "到期预测"],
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
          {view !== "heatmap" && view !== "forecast" && (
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
          )}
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
          ) : view === "module" ? (
            moduleLoading ? (
              <p className="px-3 py-8 text-center text-[12px] text-ink-faint">读取中…</p>
            ) : modules.length === 0 ? (
              <p className="px-3 py-8 text-center text-[12px] text-ink-faint">
                还没有一级卡组。把「图推 / 定义判断 / 类比」建成一级卡组，这里就会分模块统计。
              </p>
            ) : (
              <div className="px-3 py-3" data-module-stats>
                <p className="mb-2 text-[11.5px] leading-relaxed text-ink-soft">
                  模块 = 一级卡组，子卡组自动汇总；保持率 =
                  时间范围内非「重来」评分占比。
                </p>
                <table className="w-full border-collapse text-[12px]">
                  <thead>
                    <tr className="border-b border-line text-[11px] text-ink-faint">
                      <th className="py-1.5 text-left font-normal">模块</th>
                      <th className="py-1.5 text-right font-normal">卡片</th>
                      <th className="py-1.5 text-right font-normal">复习</th>
                      <th className="py-1.5 text-left font-normal">保持率</th>
                      <th className="py-1.5 text-right font-normal">错题</th>
                      <th className="py-1.5 text-right font-normal">到期</th>
                    </tr>
                  </thead>
                  <tbody>
                    {modules.map((m) => (
                      <tr key={m.deckId} className="border-b border-line/60 last:border-0">
                        <td className="max-w-[9em] truncate py-2 pr-2 text-ink" title={m.name}>
                          {m.name}
                        </td>
                        <td className="py-2 text-right tabular-nums text-ink-soft">{m.cards}</td>
                        <td className="py-2 text-right tabular-nums text-ink-soft">{m.reviews}</td>
                        <td className="py-2 pl-2">
                          <div className="flex items-center gap-2">
                            <span className="h-1.5 w-16 overflow-hidden rounded-full bg-black/[0.06]">
                              <span
                                className="block h-full rounded-full bg-[#b8452f]"
                                style={{ width: `${Math.min(100, Math.max(0, m.retention))}%` }}
                              />
                            </span>
                            <span className="w-9 text-right tabular-nums text-[11px] text-ink-soft">
                              {m.reviews > 0 ? `${m.retention.toFixed(0)}%` : "—"}
                            </span>
                          </div>
                        </td>
                        <td className="py-2 text-right tabular-nums text-[#9a6b3a]">
                          {m.wrong > 0 ? m.wrong : "—"}
                        </td>
                        <td className="py-2 text-right tabular-nums text-ink-soft">
                          {m.due > 0 ? m.due : "—"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          ) : view === "heatmap" ? (
            heatLoading ? (
              <p className="px-3 py-8 text-center text-[12px] text-ink-faint">读取中…</p>
            ) : heat.length === 0 ? (
              <p className="px-3 py-8 text-center text-[12px] text-ink-faint">
                近一年还没有复习记录
              </p>
            ) : (
              <Heatmap points={heat} />
            )
          ) : view === "forecast" ? (
            forecast.length === 0 ? (
              <p className="px-3 py-8 text-center text-[12px] text-ink-faint">
                未来两周没有到期的卡片
              </p>
            ) : (
              <div data-forecast-chart className="px-3 py-3">
                <p className="mb-3 text-[11.5px] text-ink-soft">
                  未来 14 天到期 {forecast.reduce((s, p) => s + p.count, 0)} 张（不含暂停的卡）
                </p>
                <ForecastChart points={forecast} />
              </div>
            )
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
                    {stamp(r.reviewedAt)}
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[12.5px] text-ink" title={r.question}>
                      {r.question || "（空白卡片）"}
                      {r.clozeGid > 0 && (
                        <span className="ml-1 text-[11px] text-ink-faint">第 {r.clozeGid} 组</span>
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
