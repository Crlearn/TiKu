import { useEffect, useRef, useState } from "react";
import { Formula } from "./ContentView";

interface Props {
  open: boolean;
  /** 初值：从编辑框里选中 `$...$` 再点按钮时带过来的原文 */
  initial?: string;
  initialDisplay?: boolean;
  onCancel: () => void;
  onInsert: (latex: string, display: boolean) => void;
}

/** 常用片段：点一下插到光标处，光标停在花括号里 */
const SNIPPETS: { label: string; text: string; caret?: number }[] = [
  { label: "a/b", text: "\\dfrac{}{}", caret: 7 },
  { label: "√", text: "\\sqrt{}", caret: 6 },
  { label: "×", text: "\\times " },
  { label: "÷", text: "\\div " },
  { label: "±", text: "\\pm " },
  { label: "%", text: "\\% " },
  { label: "a²", text: "^{2}" },
  { label: "a₁", text: "_{1}" },
  { label: "≤", text: "\\le " },
  { label: "≈", text: "\\approx " },
];

export function FormulaDialog({
  open,
  initial = "",
  initialDisplay = false,
  onCancel,
  onInsert,
}: Props) {
  const [latex, setLatex] = useState(initial);
  const [display, setDisplay] = useState(initialDisplay);
  const areaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!open) return;
    setLatex(initial);
    setDisplay(initialDisplay);
    // 打开即聚焦，用户可以立刻敲 LaTeX
    const t = requestAnimationFrame(() => areaRef.current?.focus());
    return () => cancelAnimationFrame(t);
  }, [open, initial, initialDisplay]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onCancel();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, onCancel]);

  if (!open) return null;

  function splice(text: string, caret?: number) {
    const el = areaRef.current;
    const cur = latex;
    const start = el?.selectionStart ?? cur.length;
    const end = el?.selectionEnd ?? cur.length;
    const next = cur.slice(0, start) + text + cur.slice(end);
    setLatex(next);
    const at = start + (caret ?? text.length);
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(at, at);
    });
  }

  const trimmed = latex.trim();

  return (
    <div
      className="fixed inset-0 z-[60] grid place-items-center bg-black/30 p-4"
      onClick={onCancel}
    >
      <div
        className="w-full max-w-md rounded-xl border border-line bg-surface p-4 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-3 flex items-center justify-between">
          <h3 className="text-[14px] font-medium">插入公式</h3>
          <div className="flex rounded-md border border-line p-0.5">
            {[
              { v: false, label: "行内" },
              { v: true, label: "独立" },
            ].map((it) => (
              <button
                key={String(it.v)}
                onClick={() => setDisplay(it.v)}
                className={`rounded px-2 py-0.5 text-[11.5px] transition ${
                  display === it.v ? "bg-ink text-paper" : "text-ink-soft hover:text-ink"
                }`}
              >
                {it.label}
              </button>
            ))}
          </div>
        </div>

        <textarea
          ref={areaRef}
          rows={3}
          value={latex}
          onChange={(e) => setLatex(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && trimmed) {
              e.preventDefault();
              onInsert(trimmed, display);
            }
          }}
          spellCheck={false}
          placeholder={"\\dfrac{A}{B} \\times \\dfrac{a-b}{1+a}"}
          className="w-full resize-none rounded-md border border-line bg-paper px-2.5 py-2 font-mono text-[12.5px] leading-relaxed outline-none focus:border-[#c9c1b5]"
        />

        <div className="mt-2 flex flex-wrap gap-1">
          {SNIPPETS.map((s) => (
            <button
              key={s.label}
              onClick={() => splice(s.text, s.caret)}
              className="rounded border border-line px-1.5 py-0.5 text-[11.5px] text-ink-soft transition hover:border-[#d8cfc2] hover:text-ink"
            >
              {s.label}
            </button>
          ))}
        </div>

        <div className="mt-3 min-h-[76px] rounded-md border border-dashed border-line bg-paper px-3 py-2">
          {trimmed ? (
            <Formula latex={trimmed} display={display} />
          ) : (
            <p className="py-3 text-center text-[11.5px] text-ink-faint">
              在这里预览。公式里只写数学，中文放在公式外面。
            </p>
          )}
        </div>

        <div className="mt-3 flex items-center justify-between">
          <span className="text-[11px] text-ink-faint">Ctrl + Enter 插入</span>
          <div className="flex gap-2">
            <button
              onClick={onCancel}
              className="rounded-md px-3 py-1.5 text-[12px] text-ink-soft hover:bg-black/[0.04]"
            >
              取消
            </button>
            <button
              onClick={() => trimmed && onInsert(trimmed, display)}
              disabled={!trimmed}
              className="rounded-md bg-ink px-3.5 py-1.5 text-[12px] text-paper transition hover:bg-accent disabled:opacity-40"
            >
              插入
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
