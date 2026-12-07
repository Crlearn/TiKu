import { useEffect, useState } from "react";
import { Settings2, Timer } from "lucide-react";
import {
  formatElapsed,
  formatRemaining,
  hasTypePreset,
  presetSecFor,
  setTimerPrefs,
  TIMER_PRESETS,
  useTimerPrefs,
} from "../lib/timer";

interface Props {
  /** 本题显示起点（毫秒时间戳），换题时由调用方更新 */
  startedAt: number;
  /** 本轮结束或队列还没就绪时停表，读数冻结在最后一刻 */
  active?: boolean;
  /** 当前题的题型，用于取该题型专属倒计时预设 */
  notetypeType?: string;
  notetypeName?: string;
  className?: string;
}

/** 复习 / 巩固页顶栏右侧的做题计时器：一行两个读数，齿轮负责循环切预设 */
export function TimerWidget({
  startedAt,
  active = true,
  notetypeType,
  notetypeName,
  className = "",
}: Props) {
  const prefs = useTimerPrefs();
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    setNow(Date.now());
  }, [startedAt]);

  useEffect(() => {
    if (!active) return;
    const id = window.setInterval(() => setNow(Date.now()), 100);
    return () => window.clearInterval(id);
  }, [active]);

  // 两个开关都关着：顶栏保持原样，连图标都不占位置
  if (!prefs.elapsed && !prefs.countdown) return null;

  const elapsed = Math.max(0, now - startedAt);
  const presetSec = presetSecFor(prefs, notetypeType);
  const remain = Math.max(0, presetSec * 1000 - elapsed);
  const expired = remain <= 0;
  const at = TIMER_PRESETS.findIndex((s) => s === presetSec);
  const nextSec = TIMER_PRESETS[(at + 1) % TIMER_PRESETS.length];

  /** 点齿轮就切到当前题型的下一档；完整开关与自定义留在设置面板 */
  const cyclePreset = () => {
    if (notetypeType) {
      setTimerPrefs({ ...prefs, byType: { ...prefs.byType, [notetypeType]: nextSec } });
    } else {
      setTimerPrefs({ ...prefs, presetSec: nextSec });
    }
  };

  return (
    <div className={`flex shrink-0 items-center gap-1.5 ${className}`}>
      <Timer size={13} strokeWidth={1.8} className="text-ink-faint" />
      {prefs.elapsed && (
        <span
          title="本题已用，精确到 0.1 秒；评分后自动归零"
          className="text-[11.5px] tabular-nums text-ink-mid"
        >
          已用 {formatElapsed(elapsed)}
        </span>
      )}
      {prefs.countdown && (
        <span
          title={`本题预设 ${formatRemaining(presetSec * 1000)}，归零只提示不打断`}
          className={`text-[11.5px] tabular-nums ${
            expired ? "animate-pulse text-accent" : "text-ink-mid"
          }`}
        >
          剩 {formatRemaining(remain)}
        </span>
      )}
      <button
        onClick={cyclePreset}
        title={`${notetypeName ?? "本题"}预设 ${formatRemaining(presetSec * 1000)}（${
          hasTypePreset(prefs, notetypeType) ? "题型专用" : "跟随全局"
        }）· 点击切到 ${formatRemaining(nextSec * 1000)}；开关在设置面板`}
        aria-label="切换倒计时预设"
        className="grid h-6 w-6 place-items-center rounded text-ink-faint transition hover:bg-black/[0.04] hover:text-ink"
      >
        <Settings2 size={12} strokeWidth={1.8} />
      </button>
    </div>
  );
}
