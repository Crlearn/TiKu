/**
 * 设置面板（P2-20）。
 *
 * 侧栏底部原来平铺了七个入口（暗色模式 / 快捷键 / 模板编辑 / 数据与备份 /
 * 导入 CSV / 导入题本 / 复习记录 / 回收站），把卡组和标签挤到没地方。
 * 这里只收「配置类」的六项，按外观 / 编辑 / 数据分三组；复习记录与回收站
 * 属于日常查看，仍留在侧栏底部，点一下就开，不用先进设置。
 *
 * 行里保留原来的 data-* 钩子，验证脚本改选择器时照旧能用。
 */

import { useEffect } from "react";
import {
  Braces,
  ChevronRight,
  Database,
  FileSpreadsheet,
  FileText,
  Keyboard,
  Moon,
  Settings2,
  Shuffle,
  Sun,
  Timer,
  X,
} from "lucide-react";
import type { DeckNode, NotetypeInfo } from "../types";
import type { Theme } from "../lib/theme";
import { setShuffleScope, useShuffleScope } from "../lib/prefs";
import {
  formatRemaining,
  setTimerPrefs,
  TIMER_PRESETS,
  useTimerPrefs,
} from "../lib/timer";

interface Props {
  open: boolean;
  onClose: () => void;
  theme: Theme;
  onToggleTheme: () => void;
  onOpenShortcuts: () => void;
  onOpenTemplates: () => void;
  onOpenBackup: () => void;
  onOpenCsv: () => void;
  onOpenPdf: () => void;
  /** 供「选项乱序」选择生效的卡组范围 */
  decks: DeckNode[];
  /** 供「做题计时」按题型分设预设 */
  notetypes: NotetypeInfo[];
}

function Row({
  icon,
  label,
  hint,
  onClick,
  attr,
  trailing,
}: {
  icon: React.ReactNode;
  label: string;
  hint?: string;
  onClick?: () => void;
  attr?: Record<string, string>;
  trailing?: React.ReactNode;
}) {
  const Comp = onClick ? "button" : "div";
  return (
    <Comp
      {...attr}
      onClick={onClick}
      className={`flex w-full items-center gap-2.5 px-3 py-2 text-left transition ${
        onClick ? "hover:bg-black/[0.035]" : ""
      }`}
    >
      <span className="shrink-0 text-ink-faint">{icon}</span>
      <span className="min-w-0 flex-1">
        <span className="block text-[12.5px] text-ink-soft">{label}</span>
        {hint && (
          <span className="mt-0.5 block text-[11px] leading-snug text-ink-faint">{hint}</span>
        )}
      </span>
      {trailing ?? (onClick ? <ChevronRight size={13} className="shrink-0 text-ink-faint" /> : null)}
    </Comp>
  );
}

function Group({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="overflow-hidden rounded-lg border border-line/70">
      <p className="border-b border-line/70 bg-[#faf8f5] px-3 py-1 text-[11px] text-ink-faint">
        {title}
      </p>
      <div className="divide-y divide-line/60">{children}</div>
    </section>
  );
}

/** 选项乱序：总开关 + 全选 / 指定卡组（勾父组会带上所有子组） */
function ShuffleGroup({ decks }: { decks: DeckNode[] }) {
  const shuffle = useShuffleScope();
  const selected = new Set(shuffle.deckIds);

  /** 卡组是扁平列表，紧跟在后面、层级更深的都算后代 */
  const groupIds = (index: number): string[] => {
    const ids = [decks[index].id];
    const depth = decks[index].depth;
    for (let i = index + 1; i < decks.length && decks[i].depth > depth; i += 1) {
      ids.push(decks[i].id);
    }
    return ids;
  };

  const toggleDeck = (index: number) => {
    const group = groupIds(index);
    const allOn = group.every((id) => selected.has(id));
    const next = new Set(selected);
    group.forEach((id) => (allOn ? next.delete(id) : next.add(id)));
    setShuffleScope({ ...shuffle, deckIds: [...next] });
  };

  const hint = !shuffle.enabled
    ? "默认关；打开后不用逐卡勾选"
    : shuffle.mode === "all"
      ? "已对全部卡组生效"
      : `已对 ${shuffle.deckIds.length} 个卡组生效`;

  return (
    <Group title="复习">
      <Row
        attr={{ "data-shuffle-toggle": "" }}
        icon={<Shuffle size={14} strokeWidth={1.7} />}
        label="选项乱序"
        hint={hint}
        onClick={() => setShuffleScope({ ...shuffle, enabled: !shuffle.enabled })}
        trailing={
          <span
            className={`h-4 w-7 shrink-0 rounded-full p-0.5 transition ${
              shuffle.enabled ? "bg-accent" : "bg-line"
            }`}
          >
            <span
              className={`block h-3 w-3 rounded-full bg-surface transition ${
                shuffle.enabled ? "translate-x-3" : ""
              }`}
            />
          </span>
        }
      />
      {shuffle.enabled && (
        <div className="px-3 py-2">
          <div className="flex gap-1.5">
            {(["all", "decks"] as const).map((mode) => (
              <button
                key={mode}
                onClick={() =>
                  setShuffleScope({
                    ...shuffle,
                    mode,
                    // 首次切到「指定卡组」时默认全选，再让用户往下取消
                    deckIds:
                      mode === "decks" && shuffle.deckIds.length === 0
                        ? decks.map((d) => d.id)
                        : shuffle.deckIds,
                  })
                }
                className={`rounded-full px-2.5 py-1 text-[11px] transition ${
                  shuffle.mode === mode
                    ? "bg-accent-soft text-accent"
                    : "border border-line text-ink-soft hover:bg-black/[0.03]"
                }`}
              >
                {mode === "all" ? "全部卡组" : "指定卡组"}
              </button>
            ))}
          </div>

          {shuffle.mode === "decks" && (
            <>
              <div className="mt-2 flex items-center justify-between text-[11px] text-ink-faint">
                <span>
                  已选 {shuffle.deckIds.length} / {decks.length}
                </span>
                <div className="flex gap-2">
                  <button
                    onClick={() =>
                      setShuffleScope({ ...shuffle, deckIds: decks.map((d) => d.id) })
                    }
                    className="transition hover:text-ink"
                  >
                    全选
                  </button>
                  <button
                    onClick={() => setShuffleScope({ ...shuffle, deckIds: [] })}
                    className="transition hover:text-ink"
                  >
                    清空
                  </button>
                </div>
              </div>
              <div className="mt-1 max-h-44 overflow-y-auto rounded-md border border-line/60 py-0.5">
                {decks.length === 0 ? (
                  <p className="px-2 py-1.5 text-[11px] text-ink-faint">还没有卡组</p>
                ) : (
                  decks.map((d, i) => (
                    <label
                      key={d.id}
                      className="flex cursor-pointer items-center gap-2 py-[3px] pr-2 text-[11.5px] text-ink-soft transition hover:bg-black/[0.03]"
                      style={{ paddingLeft: 8 + d.depth * 12 }}
                    >
                      <input
                        type="checkbox"
                        checked={selected.has(d.id)}
                        onChange={() => toggleDeck(i)}
                        className="accent-ink"
                      />
                      <span className="truncate">{d.name}</span>
                    </label>
                  ))
                )}
              </div>
            </>
          )}
        </div>
      )}
    </Group>
  );
}

/** 做题计时：正计时 / 倒计时各自开关，倒计时按每题预设 */
function TimerGroup({ notetypes }: { notetypes: NotetypeInfo[] }) {
  const prefs = useTimerPrefs();
  const switchOn = (on: boolean) => (
    <span
      className={`h-4 w-7 shrink-0 rounded-full p-0.5 transition ${
        on ? "bg-accent" : "bg-line"
      }`}
    >
      <span
        className={`block h-3 w-3 rounded-full bg-surface transition ${
          on ? "translate-x-3" : ""
        }`}
      />
    </span>
  );

  return (
    <Group title="做题计时">
      <Row
        attr={{ "data-timer-elapsed": "" }}
        icon={<Timer size={14} strokeWidth={1.7} />}
        label="正计时"
        hint="显示本题已用，精确到 0.1 秒"
        onClick={() => setTimerPrefs({ ...prefs, elapsed: !prefs.elapsed })}
        trailing={switchOn(prefs.elapsed)}
      />
      <Row
        attr={{ "data-timer-countdown": "" }}
        icon={<Timer size={14} strokeWidth={1.7} />}
        label="倒计时"
        hint={
          prefs.countdown
            ? `兜底 ${formatRemaining(prefs.presetSec * 1000)}${
                Object.keys(prefs.byType).length
                  ? ` · ${Object.keys(prefs.byType).length} 种题型单独设`
                  : ""
              }，归零只提示`
            : "按每题预设倒计时，归零只提示不打断"
        }
        onClick={() => setTimerPrefs({ ...prefs, countdown: !prefs.countdown })}
        trailing={switchOn(prefs.countdown)}
      />
      {prefs.countdown && (
        <div className="px-3 py-2">
          <p className="text-[11px] text-ink-faint">兜底预设（未单独设的题型）</p>
          <div className="mt-1 flex flex-wrap gap-1">
            {TIMER_PRESETS.map((sec) => (
              <button
                key={sec}
                onClick={() => setTimerPrefs({ ...prefs, presetSec: sec })}
                className={`rounded-full px-2 py-0.5 text-[11px] tabular-nums transition ${
                  prefs.presetSec === sec
                    ? "bg-accent-soft text-accent"
                    : "border border-line text-ink-soft hover:bg-black/[0.03]"
                }`}
              >
                {formatRemaining(sec * 1000)}
              </button>
            ))}
          </div>
          <label className="mt-2 flex items-center gap-2 text-[11px] text-ink-faint">
            自定义
            <input
              key={prefs.presetSec}
              type="number"
              min={5}
              max={3600}
              step={5}
              defaultValue={prefs.presetSec}
              onBlur={(e) =>
                setTimerPrefs({ ...prefs, presetSec: Number(e.target.value) })
              }
              onKeyDown={(e) => {
                if (e.key === "Enter") (e.target as HTMLInputElement).blur();
              }}
              className="w-16 rounded border border-line bg-paper px-1.5 py-0.5 text-[11px] tabular-nums text-ink"
            />
            秒
          </label>

          {notetypes.length > 0 && (
            <>
              <p className="mt-3 text-[11px] text-ink-faint">按题型分设</p>
              <div className="mt-1 space-y-1">
                {notetypes.map((nt) => (
                  <label
                    key={nt.id}
                    className="flex items-center gap-2 text-[11.5px] text-ink-soft"
                  >
                    <span className="min-w-0 flex-1 truncate" title={nt.name}>
                      {nt.name}
                    </span>
                    <select
                      value={prefs.byType[nt.type] ?? ""}
                      onChange={(e) => {
                        const next = { ...prefs.byType };
                        if (e.target.value === "") delete next[nt.type];
                        else next[nt.type] = Number(e.target.value);
                        setTimerPrefs({ ...prefs, byType: next });
                      }}
                      className="shrink-0 rounded border border-line bg-paper px-1.5 py-0.5 text-[11px] tabular-nums text-ink"
                    >
                      <option value="">跟随全局</option>
                      {TIMER_PRESETS.map((sec) => (
                        <option key={sec} value={sec}>
                          {formatRemaining(sec * 1000)}
                        </option>
                      ))}
                    </select>
                  </label>
                ))}
              </div>
              <p className="mt-1.5 text-[10.5px] leading-snug text-ink-faint">
                没单独设的题型用兜底预设；做题时点齿轮也能改当前题型。
              </p>
            </>
          )}
        </div>
      )}
    </Group>
  );
}

export function SettingsModal({
  open,
  onClose,
  theme,
  onToggleTheme,
  onOpenShortcuts,
  onOpenTemplates,
  onOpenBackup,
  onOpenCsv,
  onOpenPdf,
  decks,
  notetypes,
}: Props) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  /** 点开某一项时先收起自己，避免两层弹窗叠着 */
  const pick = (fn: () => void) => () => {
    onClose();
    fn();
  };

  return (
    <div className="fixed inset-0 z-[70] grid place-items-center bg-black/25 p-4" onClick={onClose}>
      <div
        data-settings-modal
        className="max-h-[85vh] w-full max-w-sm overflow-y-auto rounded-xl border border-line bg-surface p-5 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="mb-3 flex items-center gap-2">
          <Settings2 size={16} strokeWidth={1.8} className="text-accent" />
          <h2 className="text-[14px] font-medium">设置</h2>
          <button
            onClick={onClose}
            title="关闭"
            className="ml-auto rounded p-1 text-ink-faint transition hover:bg-black/[0.04] hover:text-ink"
          >
            <X size={14} />
          </button>
        </header>

        <div className="grid gap-3">
          <Group title="界面">
            <Row
              attr={{ "data-theme-toggle": "" }}
              icon={
                theme === "dark" ? (
                  <Sun size={14} strokeWidth={1.7} />
                ) : (
                  <Moon size={14} strokeWidth={1.7} />
                )
              }
              label={theme === "dark" ? "浅色模式" : "暗色模式"}
              hint="按当前外观切换整界面底色"
              onClick={onToggleTheme}
              trailing={
                <span
                  className={`h-4 w-7 shrink-0 rounded-full p-0.5 transition ${
                    theme === "dark" ? "bg-accent" : "bg-line"
                  }`}
                >
                  <span
                    className={`block h-3 w-3 rounded-full bg-surface transition ${
                      theme === "dark" ? "translate-x-3" : ""
                    }`}
                  />
                </span>
              }
            />
          </Group>

          <Group title="编辑">
            <Row
              attr={{ "data-open-shortcuts": "" }}
              icon={<Keyboard size={14} strokeWidth={1.7} />}
              label="快捷键"
              hint="复习、新建卡片与搜索的组合键"
              onClick={pick(onOpenShortcuts)}
            />
            <Row
              attr={{ "data-open-templates": "" }}
              icon={<Braces size={14} strokeWidth={1.7} />}
              label="模板编辑"
              hint="改现有题型的正反面"
              onClick={pick(onOpenTemplates)}
            />
          </Group>

          <ShuffleGroup decks={decks} />

          <TimerGroup notetypes={notetypes} />

          <Group title="数据">
            <Row
              icon={<Database size={14} strokeWidth={1.7} />}
              label="数据与备份"
              hint="备份、导入导出与云同步"
              onClick={pick(onOpenBackup)}
            />
            <Row
              attr={{ "data-open-csv": "" }}
              icon={<FileSpreadsheet size={14} strokeWidth={1.7} />}
              label="导入 CSV"
              hint="按列映射成卡片"
              onClick={pick(onOpenCsv)}
            />
            <Row
              attr={{ "data-open-pdf": "" }}
              icon={<FileText size={14} strokeWidth={1.7} />}
              label="导入题本"
              hint="把 MinerU 转出的 Markdown 切成卡片"
              onClick={pick(onOpenPdf)}
            />
          </Group>
        </div>
      </div>
    </div>
  );
}
