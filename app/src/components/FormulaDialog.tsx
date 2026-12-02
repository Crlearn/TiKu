import { useEffect, useRef, useState } from "react";
import { Formula } from "./ContentView";
import { api } from "../api";
import {
  extractWordMath,
  hasEquationFallbackSignature,
  latexTextToMath,
  linearToLatex,
  looksLikeLinearMath,
  wordXmlToLatex,
} from "../lib/omml";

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
  /** WPS 堆叠公式压扁降级提示（文本没了结构，只能原样贴入让用户手动补） */
  const [flattenedTip, setFlattenedTip] = useState(false);
  const areaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!open) return;
    setLatex(initial);
    setDisplay(initialDisplay);
    setFlattenedTip(false);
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
          onChange={(e) => {
            setLatex(e.target.value);
            setFlattenedTip(false);
          }}
          onPaste={(e) => {
            // 粘的是 Word/WPS 公式：OMML、LaTeX 或线性串转成 LaTeX 进输入框，
            // 别让降级文本糊进来
            const html = e.clipboardData?.getData("text/html") ?? "";
            const plain = e.clipboardData?.getData("text/plain") ?? "";
            let text = "";
            if (/omath/i.test(html)) {
              const r = extractWordMath(html);
              if (r) {
                text = r.segments
                  .map((s) => (s.kind === "math" ? s.latex : s.text))
                  .join(" ")
                  .trim();
              }
            }
            if (text) {
              e.preventDefault();
              splice(text);
              return;
            }

            // WPS「转换为LaTeX代码(L)」后复制出来的纯 LaTeX
            const latex = latexTextToMath(plain);
            if (latex) {
              e.preventDefault();
              splice(latex.latex);
              if (latex.display) setDisplay(true);
              return;
            }

            if (hasEquationFallbackSignature(html) && looksLikeLinearMath(plain)) {
              e.preventDefault();
              const raw = plain.trim();
              const fallbackLatex = /[/_^]/.test(raw) ? linearToLatex(raw) : null;
              const fallback = () => {
                if (fallbackLatex) {
                  splice(fallbackLatex);
                } else {
                  // WPS 专业格式的纯文本压扁了；Rust 也取不到结构时才原样贴入
                  splice(raw);
                  setFlattenedTip(true);
                }
              };
              void api
                .readWpsClipboardMath()
                .then((xml) => {
                  const r = xml ? wordXmlToLatex(xml) : null;
                  if (r) {
                    splice(r.latex);
                    if (r.display) setDisplay(true);
                    return;
                  }
                  fallback();
                })
                .catch(fallback);
            }
          }}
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

        {flattenedTip && (
          <p className="mt-1.5 rounded-md border border-[#d9a441]/40 bg-[#d9a441]/[0.07] px-2.5 py-1.5 text-[11.5px] leading-relaxed text-[#8a6116]">
            没能从 WPS 剪贴板取到公式结构，已按原样贴入。可在 WPS 里右键公式选「转换为LaTeX代码(L)」后重新复制，
            或对着原公式手动补「/」和括号。
          </p>
        )}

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
