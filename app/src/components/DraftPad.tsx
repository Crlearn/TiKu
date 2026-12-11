/**
 * 材料模式草稿：一个入口按钮 + 覆盖整页的草稿层。
 *
 * 长材料不再被画布挤在左栏：点「草稿」进全屏纸面，单指/鼠标书写；
 * 手机双指左右滑切题，电脑滚轮或 ← → 切题，顶部也有上一题/下一题按钮。
 * canvas 本身是真源且始终挂载（覆盖层关闭只做 CSS 隐藏），切卡/关层都不丢笔迹。
 */

import clsx from "clsx";
import { Eraser, Pencil, Trash2, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  clearDraft,
  DRAFT_H,
  DRAFT_W,
  hasDraft,
  PEN_COLORS,
  readDraft,
  readPenColor,
  writeDraft,
  writePenColor,
} from "../lib/draftPad";
import { addPaletteColor, removePaletteColor, usePalette } from "../lib/palette";

interface Props {
  cardId: string;
  /** 当前小题序号（0 基）与总数，供覆盖层内切题 */
  cur: number;
  total: number;
  onPrev: () => void;
  onNext: () => void;
  className?: string;
}

type Tool = "pen" | "eraser";

export function DraftPad({ cardId, cur, total, onPrev, onNext, className = "" }: Props) {
  const [open, setOpen] = useState(false);
  const [tool, setTool] = useState<Tool>("pen");
  const [color, setColor] = useState(readPenColor);
  /** 用户存下的画笔色，跨卡片、跨刷新保留 */
  const savedColors = usePalette("pen");
  const [saved, setSaved] = useState(false);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const drawing = useRef(false);
  const last = useRef<{ x: number; y: number } | null>(null);
  const timer = useRef<number | null>(null);
  /** 双指手势期间禁止落笔，避免切题时划出一道线 */
  const twoFinger = useRef(false);
  const gestureX = useRef<number | null>(null);
  const gestureFired = useRef(false);
  const lastWheel = useRef(0);
  const stageRef = useRef<HTMLDivElement>(null);
  /** 画布显示尺寸：按覆盖层可用区域等比放大，别只挂一个 900×560 的小方块 */
  const [stage, setStage] = useState({ w: DRAFT_W, h: DRAFT_H });

  const go = useCallback(
    (dir: -1 | 1) => {
      if (dir < 0) onPrev();
      else onNext();
    },
    [onPrev, onNext],
  );

  /** 从 localStorage 的 dataURL 恢复到画布；没有草稿时必须清掉上一张卡的笔迹 */
  const restore = useCallback(() => {
    const c = canvasRef.current;
    const ctx = c?.getContext("2d");
    if (!c || !ctx) return;
    ctx.clearRect(0, 0, DRAFT_W, DRAFT_H);
    const url = readDraft(cardId);
    if (!url) return;
    const img = new Image();
    img.onload = () => {
      ctx.clearRect(0, 0, DRAFT_W, DRAFT_H);
      ctx.drawImage(img, 0, 0, DRAFT_W, DRAFT_H);
    };
    img.src = url;
  }, [cardId]);

  useEffect(() => {
    restore();
    setSaved(hasDraft(cardId));
    return () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    };
  }, [cardId, restore]);

  /** 防抖写盘：停笔 400 ms 后存一次，不要每一笔都写 localStorage */
  const scheduleSave = useCallback(() => {
    setSaved(false);
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      const c = canvasRef.current;
      if (!c) return;
      const ok = writeDraft(cardId, c.toDataURL("image/png"));
      setSaved(ok);
      timer.current = null;
    }, 400);
  }, [cardId]);

  // 切卡（换 cardId）时把未到点的绘制立即存下
  useEffect(() => {
    const id = cardId;
    const c = canvasRef.current;
    return () => {
      if (timer.current !== null) {
        window.clearTimeout(timer.current);
        timer.current = null;
        if (c) writeDraft(id, c.toDataURL("image/png"));
      }
    };
  }, [cardId]);

  // 覆盖层打开时接管键盘：方向键切题，Esc 关层（capture 阶段拦掉，别触发外层的退出练习）
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA") return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        twoFinger.current = false;
      } else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        e.preventDefault();
        e.stopPropagation();
        go(e.key === "ArrowLeft" ? -1 : 1);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, go]);

  useEffect(() => {
    if (!open) return;
    const el = stageRef.current;
    if (!el) return;
    const measure = () => {
      const availW = el.clientWidth - 24; // 对应 p-3 左右内边距
      const availH = el.clientHeight - 24;
      if (availW <= 0 || availH <= 0) return;
      const k = Math.min(availW / DRAFT_W, availH / DRAFT_H);
      setStage({ w: Math.round(DRAFT_W * k), h: Math.round(DRAFT_H * k) });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [open]);

  const pos = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const c = canvasRef.current!;
    const box = c.getBoundingClientRect();
    return {
      x: ((e.clientX - box.left) / box.width) * DRAFT_W,
      y: ((e.clientY - box.top) / box.height) * DRAFT_H,
    };
  };

  const onDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (twoFinger.current) return;
    // 第二根手指落下：转到双指切题手势，不当作落笔
    if (e.pointerType === "touch" && !e.isPrimary) {
      twoFinger.current = true;
      drawing.current = false;
      last.current = null;
      return;
    }
    const c = canvasRef.current;
    const ctx = c?.getContext("2d");
    if (!c || !ctx) return;
    c.setPointerCapture(e.pointerId);
    drawing.current = true;
    last.current = pos(e);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.lineWidth = tool === "eraser" ? 24 : 3;
    ctx.strokeStyle = tool === "eraser" ? "#000000" : color;
    ctx.globalCompositeOperation = tool === "eraser" ? "destination-out" : "source-over";
    // 起笔先点一个小圆，单击也能留下痕迹
    ctx.beginPath();
    const p = last.current;
    ctx.arc(p.x, p.y, ctx.lineWidth / 2, 0, Math.PI * 2);
    ctx.fillStyle = tool === "eraser" ? "#000000" : color;
    ctx.fill();
    scheduleSave();
  };

  const onMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (twoFinger.current || !drawing.current || !last.current) return;
    const ctx = canvasRef.current?.getContext("2d");
    if (!ctx) return;
    const p = pos(e);
    ctx.beginPath();
    ctx.moveTo(last.current.x, last.current.y);
    ctx.lineTo(p.x, p.y);
    ctx.stroke();
    last.current = p;
    scheduleSave();
  };

  const onUp = () => {
    drawing.current = false;
    last.current = null;
  };

  const chooseColor = (value: string) => {
    setColor(value);
    writePenColor(value);
    setTool("pen");
  };

  const wipe = () => {
    const c = canvasRef.current;
    c?.getContext("2d")?.clearRect(0, 0, DRAFT_W, DRAFT_H);
    clearDraft(cardId);
    setSaved(false);
  };

  /** 双指中心水平滑动超过 60 px 切一题，一次手势只切一次 */
  const onTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    if (e.touches.length < 2) return;
    twoFinger.current = true;
    drawing.current = false;
    last.current = null;
    gestureX.current = (e.touches[0].clientX + e.touches[1].clientX) / 2;
    gestureFired.current = false;
  };

  const onTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
    if (!twoFinger.current || e.touches.length < 2) return;
    if (gestureX.current === null || gestureFired.current) return;
    const x = (e.touches[0].clientX + e.touches[1].clientX) / 2;
    const dx = x - gestureX.current;
    if (Math.abs(dx) < 60) return;
    gestureFired.current = true;
    go(dx < 0 ? 1 : -1);
  };

  const onTouchEnd = (e: React.TouchEvent<HTMLDivElement>) => {
    if (e.touches.length >= 2) return;
    twoFinger.current = false;
    gestureX.current = null;
    gestureFired.current = false;
  };

  /** 电脑：滚轮切题，节流 260 ms，避免大幅滚动一口气翻好几题 */
  const onWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    if (Math.abs(d) < 8) return;
    const now = Date.now();
    if (now - lastWheel.current < 260) return;
    lastWheel.current = now;
    go(d > 0 ? 1 : -1);
  };

  const overlay = (
    <div
      data-draft-overlay
      className={clsx("fixed inset-0 z-[120] flex flex-col bg-paper", !open && "hidden")}
      onTouchStartCapture={onTouchStart}
      onTouchMoveCapture={onTouchMove}
      onTouchEndCapture={onTouchEnd}
      onTouchCancelCapture={onTouchEnd}
      onWheel={onWheel}
      style={{ touchAction: "none" }}
    >
      {/* 题号与切题入口 */}
      <div className="flex flex-wrap items-center gap-2 border-b border-line bg-surface px-4 py-2.5">
        <Pencil size={15} className="text-accent" />
        <span className="text-[13px] font-medium text-ink">草稿</span>
        <span className="text-[11.5px] tabular-nums text-ink-faint" data-draft-position>
          第 {total ? cur + 1 : 0} / {total} 题
        </span>
        <span className="ml-auto flex items-center gap-1.5">
          <button
            onClick={() => go(-1)}
            disabled={cur <= 0}
            data-draft-prev
            className="rounded-md border border-line px-2.5 py-1 text-[11.5px] text-ink-soft transition hover:border-[#d8cfc2] hover:text-ink disabled:opacity-40"
          >
            上一题
          </button>
          <button
            onClick={() => go(1)}
            disabled={cur >= total - 1}
            data-draft-next
            className="rounded-md border border-line px-2.5 py-1 text-[11.5px] text-ink-soft transition hover:border-[#d8cfc2] hover:text-ink disabled:opacity-40"
          >
            下一题
          </button>
          <button
            onClick={() => setOpen(false)}
            data-draft-close
            title="关闭草稿（Esc）"
            className="rounded-md p-1 text-ink-faint transition hover:bg-black/[0.04] hover:text-ink"
          >
            <X size={16} />
          </button>
        </span>
      </div>

      {/* 工具条：笔 / 橡皮 / 预设色 / 自选色 / 清空 */}
      <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-2">
        <button
          onClick={() => setTool("pen")}
          title="画笔"
          data-draft-pen
          className={clsx(
            "flex items-center gap-1 rounded-md px-2 py-1 text-[11.5px] transition",
            tool === "pen" ? "bg-accent-soft text-accent" : "text-ink-faint hover:text-ink-soft",
          )}
        >
          <Pencil size={13} /> 画笔
        </button>
        <button
          onClick={() => setTool("eraser")}
          title="橡皮"
          data-draft-eraser
          className={clsx(
            "flex items-center gap-1 rounded-md px-2 py-1 text-[11.5px] transition",
            tool === "eraser" ? "bg-accent-soft text-accent" : "text-ink-faint hover:text-ink-soft",
          )}
        >
          <Eraser size={13} /> 橡皮
        </button>
        <span className="mx-1 h-4 w-px bg-line" />
        {PEN_COLORS.map((preset) => (
          <button
            key={preset.value}
            onClick={() => chooseColor(preset.value)}
            title={preset.name}
            data-draft-color={preset.value}
            aria-label={preset.name}
            className={clsx(
              "h-5 w-5 rounded-full border transition",
              color.toLowerCase() === preset.value
                ? "ring-2 ring-accent ring-offset-1 ring-offset-paper"
                : "border-black/10 hover:scale-110",
            )}
            style={{ backgroundColor: preset.value }}
          />
        ))}
        <label title="自选颜色" className="flex cursor-pointer items-center gap-1 text-[11px] text-ink-faint">
          <input
            type="color"
            value={color}
            data-draft-custom-color
            onWheel={(e) => e.stopPropagation()}
            onChange={(e) => chooseColor(e.target.value.toLowerCase())}
            className="h-6 w-6 cursor-pointer rounded border border-line bg-transparent p-0"
          />
          自选
        </label>
        <button
          onClick={() => addPaletteColor("pen", color)}
          title="把当前颜色存为预设，下次直接点"
          data-draft-color-save
          className="rounded-md border border-line px-2 py-1 text-[11px] text-ink-soft transition hover:border-[#d8cfc2] hover:text-ink"
        >
          ＋ 存为预设
        </button>
        {savedColors.map((c) => (
          <span key={c} className="group relative inline-flex">
            <button
              onClick={() => chooseColor(c)}
              title={`已存色 ${c}`}
              data-draft-color-saved={c}
              aria-label={c}
              className={clsx(
                "h-5 w-5 rounded-full border transition",
                color.toLowerCase() === c
                  ? "ring-2 ring-accent ring-offset-1 ring-offset-paper"
                  : "border-black/10 hover:scale-110",
              )}
              style={{ backgroundColor: c }}
            />
            <button
              onClick={() => removePaletteColor("pen", c)}
              title={`移除 ${c}`}
              data-draft-color-remove={c}
              className="absolute -right-1 -top-1 hidden h-3.5 w-3.5 items-center justify-center rounded-full bg-surface text-[10px] leading-none text-ink-faint shadow group-hover:flex hover:text-accent"
            >
              ×
            </button>
          </span>
        ))}
        <span className="ml-auto text-[11px] text-ink-faint">
          {saved ? "已保存（这张卡）" : "自动保存到本机"}
        </span>
        <button
          onClick={wipe}
          title="清空这张草稿"
          data-draft-clear
          className="rounded-md p-1 text-ink-faint transition hover:text-accent"
        >
          <Trash2 size={14} />
        </button>
      </div>

      {/* 画布：按原有逻辑尺寸等比放大，长材料不再占做题区 */}
      <div ref={stageRef} className="flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-[#efece6] p-3">
        <canvas
          ref={canvasRef}
          width={DRAFT_W}
          height={DRAFT_H}
          data-draft-canvas
          onPointerDown={onDown}
          onPointerMove={onMove}
          onPointerUp={onUp}
          onPointerCancel={onUp}
          className="rounded-md border border-line bg-white shadow-sm"
          style={{
            width: stage.w,
            height: stage.h,
            cursor: tool === "eraser" ? "cell" : "crosshair",
            touchAction: "none",
          }}
        />
      </div>

      <div className="border-t border-line px-4 py-1.5 text-center text-[11px] text-ink-faint">
        单指或鼠标书写 · 手机双指左右滑切题 · 电脑滚轮 / ← → 切题 · Esc 关闭
      </div>
    </div>
  );

  return (
    <>
      <button
        data-draft-pad
        data-draft-toggle
        onClick={() => setOpen(true)}
        className={clsx(
          "flex items-center gap-1 rounded-md border border-line px-2 py-0.5 text-[11px] text-ink-soft transition hover:border-[#d8cfc2] hover:text-ink",
          className,
        )}
      >
        <Pencil size={11} />
        草稿
        {saved && <span className="sr-only">已保存</span>}
        {saved && <span className="h-1 w-1 rounded-full bg-accent" title="已有草稿" />}
      </button>
      {createPortal(overlay, document.body)}
    </>
  );
}
