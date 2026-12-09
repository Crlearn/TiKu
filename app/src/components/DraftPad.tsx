/**
 * 材料模式草稿板：可折叠，画笔 / 橡皮 / 清空，按 card_id 自动存 localStorage。
 *
 * 不在 useState 里放位图：canvas 本身就是真源，React 只管 UI 状态。
 * 切卡时上层用 key 重建组件，挂载时读回上一张草稿。
 */

import clsx from "clsx";
import { Eraser, Pencil, Trash2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  clearDraft,
  DRAFT_H,
  DRAFT_W,
  hasDraft,
  readDraft,
  writeDraft,
} from "../lib/draftPad";

interface Props {
  cardId: string;
  className?: string;
}

type Tool = "pen" | "eraser";

export function DraftPad({ cardId, className = "" }: Props) {
  const [open, setOpen] = useState(false);
  const [tool, setTool] = useState<Tool>("pen");
  const [saved, setSaved] = useState(false);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const drawing = useRef(false);
  const last = useRef<{ x: number; y: number } | null>(null);
  const timer = useRef<number | null>(null);

  /** 从 localStorage 的 dataURL 恢复到画布 */
  const restore = useCallback(() => {
    const c = canvasRef.current;
    const url = readDraft(cardId);
    if (!c || !url) return;
    const img = new Image();
    img.onload = () => {
      const ctx = c.getContext("2d");
      if (!ctx) return;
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

  // 组件卸载（切卡）时把未到点的绘制立即存下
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

  const pos = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const c = canvasRef.current!;
    const box = c.getBoundingClientRect();
    return {
      x: ((e.clientX - box.left) / box.width) * DRAFT_W,
      y: ((e.clientY - box.top) / box.height) * DRAFT_H,
    };
  };

  const onDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const c = canvasRef.current;
    const ctx = c?.getContext("2d");
    if (!c || !ctx) return;
    c.setPointerCapture(e.pointerId);
    drawing.current = true;
    last.current = pos(e);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.lineWidth = tool === "eraser" ? 24 : 3;
    ctx.strokeStyle = "#22252a";
    ctx.globalCompositeOperation = tool === "eraser" ? "destination-out" : "source-over";
    // 起笔先点一个小圆，单击也能留下痕迹
    ctx.beginPath();
    const p = last.current;
    ctx.arc(p.x, p.y, ctx.lineWidth / 2, 0, Math.PI * 2);
    ctx.fillStyle = "#22252a";
    ctx.fill();
    scheduleSave();
  };

  const onMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!drawing.current || !last.current) return;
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

  const wipe = () => {
    const c = canvasRef.current;
    c?.getContext("2d")?.clearRect(0, 0, DRAFT_W, DRAFT_H);
    clearDraft(cardId);
    setSaved(false);
  };

  return (
    <div className={clsx("mt-3 rounded-lg border border-line bg-paper", className)} data-draft-pad>
      <div className="flex items-center gap-2 px-3 py-1.5">
        <button
          onClick={() => setOpen((o) => !o)}
          className="text-[11.5px] tracking-wide text-ink-soft transition hover:text-ink"
          data-draft-toggle
        >
          {open ? "▾ 草稿" : "▸ 草稿"}
        </button>
        <span className="text-[10.5px] text-ink-faint">
          {saved ? "已保存（这张卡）" : "自动保存到本机"}
        </span>
        {open && (
          <span className="ml-auto flex items-center gap-2">
            <button
              onClick={() => setTool("pen")}
              title="画笔"
              className={clsx(
                "rounded p-1 transition",
                tool === "pen" ? "bg-accent-soft text-accent" : "text-ink-faint hover:text-ink-soft",
              )}
              data-draft-pen
            >
              <Pencil size={13} />
            </button>
            <button
              onClick={() => setTool("eraser")}
              title="橡皮"
              className={clsx(
                "rounded p-1 transition",
                tool === "eraser"
                  ? "bg-accent-soft text-accent"
                  : "text-ink-faint hover:text-ink-soft",
              )}
              data-draft-eraser
            >
              <Eraser size={13} />
            </button>
            <button
              onClick={wipe}
              title="清空这张草稿"
              className="rounded p-1 text-ink-faint transition hover:text-accent"
              data-draft-clear
            >
              <Trash2 size={13} />
            </button>
          </span>
        )}
      </div>
      {/* canvas 常驻（只切换可见性），折叠再展开时已画的笔迹不会丢 */}
      <canvas
        ref={canvasRef}
        width={DRAFT_W}
        height={DRAFT_H}
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerCancel={onUp}
        className={clsx(
          "aspect-[900/560] w-full touch-none rounded-b-lg border-t border-line bg-white",
          open ? "block" : "hidden",
        )}
        style={{ cursor: tool === "eraser" ? "cell" : "crosshair" }}
        data-draft-canvas
      />
    </div>
  );
}
