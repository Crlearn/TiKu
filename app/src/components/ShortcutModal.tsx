/**
 * 快捷键设置（P2-19）。
 *
 * 点一行进入「录制」，再按想用的组合；Esc 取消录制。改动即时写 localStorage，
 * 不设「保存」按钮——这类偏好没有草稿态，少一次点击少一次忘点。
 */

import { useCallback, useEffect, useState } from "react";
import { Keyboard, RotateCcw, X } from "lucide-react";
import {
  DEFAULT_BINDINGS,
  SHORTCUTS,
  conflictOf,
  eventBinding,
  formatBinding,
  readBindings,
  saveBindings,
  type Bindings,
  type ShortcutAction,
} from "../lib/shortcuts";

interface Props {
  open: boolean;
  onClose: () => void;
  onSaved: (b: Bindings) => void;
}

export function ShortcutModal({ open, onClose, onSaved }: Props) {
  const [bindings, setBindings] = useState<Bindings>(() => readBindings());
  const [recording, setRecording] = useState<ShortcutAction | null>(null);
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setBindings(readBindings());
    setRecording(null);
    setNote(null);
  }, [open]);

  const commit = useCallback(
    (action: ShortcutAction, binding: string) => {
      const clash = conflictOf(bindings, action, binding);
      if (clash) {
        const other = SHORTCUTS.find((s) => s.action === clash)?.label ?? clash;
        setNote(`「${binding}」已经分给「${other}」了，换一个组合`);
        return;
      }
      const next = { ...bindings, [action]: binding };
      setBindings(next);
      saveBindings(next);
      onSaved(next);
      setNote(null);
      setRecording(null);
    },
    [bindings, onSaved],
  );

  // 录制阶段用 capture：先把按键吃掉，别让主界面的快捷键同时响应
  useEffect(() => {
    if (!open || !recording) return;
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") {
        setRecording(null);
        setNote(null);
        return;
      }
      const binding = eventBinding(e);
      if (!binding) return; // 只按了 Ctrl / Shift，继续等真正的键
      commit(recording, binding);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, recording, commit]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !recording) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, recording, onClose]);

  if (!open) return null;

  const resetAll = () => {
    const next = { ...DEFAULT_BINDINGS };
    setBindings(next);
    saveBindings(next);
    onSaved(next);
    setRecording(null);
    setNote("已恢复默认快捷键");
  };

  return (
    <div className="fixed inset-0 z-[70] grid place-items-center bg-black/25 p-4" onClick={onClose}>
      <div
        data-shortcuts-modal
        className="w-full max-w-md rounded-xl border border-line bg-surface p-5 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="mb-3 flex items-center gap-2">
          <Keyboard size={16} strokeWidth={1.8} className="text-accent" />
          <h2 className="flex-1 text-[14px] font-medium text-ink">快捷键</h2>
          <button
            onClick={onClose}
            title="关闭"
            className="grid h-7 w-7 place-items-center rounded-md text-ink-faint transition hover:bg-black/[0.04]"
          >
            <X size={16} strokeWidth={1.8} />
          </button>
        </header>

        <p className="mb-3 text-[11.5px] leading-relaxed text-ink-faint">
          点一项后按新组合；Esc 取消录制。改动即时保存。Esc、↑↓、Enter 负责离开与导航，
          不参与自定义。
        </p>

        <ul className="divide-y divide-line/70 rounded-md border border-line">
          {SHORTCUTS.map((s) => {
            const active = recording === s.action;
            return (
              <li
                key={s.action}
                data-shortcut-row={s.action}
                className="flex items-center gap-3 px-3 py-2"
              >
                <div className="min-w-0 flex-1">
                  <p className="text-[12.5px] text-ink">{s.label}</p>
                  <p className="text-[11px] text-ink-faint">{s.hint}</p>
                </div>
                <button
                  onClick={() => {
                    setRecording(active ? null : s.action);
                    setNote(null);
                  }}
                  data-shortcut-key={s.action}
                  className={`min-w-[5.5em] shrink-0 rounded border px-2 py-1 text-[11.5px] tabular-nums transition ${
                    active
                      ? "border-accent bg-accent-soft text-accent"
                      : "border-line text-ink-soft hover:border-[#d8cfc2]"
                  }`}
                >
                  {active ? "按下新组合…" : formatBinding(bindings[s.action])}
                </button>
              </li>
            );
          })}
        </ul>

        <p className="mt-2 rounded-md bg-black/[0.03] px-2.5 py-1.5 text-[11px] leading-relaxed text-ink-faint">
          全局快速记卡固定为 <span className="tabular-nums text-ink-soft">Ctrl + Alt + N</span>
          ：在别的程序里也能把 TiKu 叫到前台并打开新建卡片（程序需正在运行）。
        </p>
        <p className="mt-1.5 rounded-md bg-black/[0.03] px-2.5 py-1.5 text-[11px] leading-relaxed text-ink-faint">
          编辑框内：<span className="tabular-nums text-ink-soft">Ctrl + Z</span> 撤销，
          <span className="tabular-nums text-ink-soft">Ctrl + Y</span> 或
          <span className="tabular-nums text-ink-soft">Shift + Ctrl + Z</span> 重做；
          光标要在卡片正文里才生效。
        </p>

        <div className="mt-3 flex items-center gap-2">
          <button
            onClick={resetAll}
            data-shortcuts-reset
            className="flex items-center gap-1.5 rounded-md border border-line px-2.5 py-1 text-[11.5px] text-ink-soft transition hover:border-[#d8cfc2]"
          >
            <RotateCcw size={12} strokeWidth={1.8} />
            恢复默认
          </button>
          {note && <span className="text-[11px] text-accent">{note}</span>}
        </div>
      </div>
    </div>
  );
}
