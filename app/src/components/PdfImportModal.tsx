import { useState } from "react";
import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import { X } from "lucide-react";
import { api } from "../api";
import type { ImportOutcome, PdfPlan } from "../types";

interface Props {
  open: boolean;
  onClose: () => void;
  onDone?: () => void;
}

const KIND_LABEL: Record<string, string> = {
  CHOICE: "选择题",
  CLOZE: "填空",
  QA: "问答",
};

/** MinerU 的 full.md 导入向导：选文件 → 切题预检 → 看前 20 题 → 确认导入。 */
export function PdfImportModal({ open, onClose, onDone }: Props) {
  const [path, setPath] = useState("");
  const [deck, setDeck] = useState("言语理解");
  const [tag, setTag] = useState("");
  const [keepDuplicates, setKeepDuplicates] = useState(false);
  const [plan, setPlan] = useState<PdfPlan | null>(null);
  const [result, setResult] = useState<ImportOutcome | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function pickFile() {
    try {
      const picked = await openFileDialog({
        multiple: false,
        filters: [{ name: "MinerU Markdown", extensions: ["md"] }],
      });
      if (typeof picked === "string") {
        setPath(picked);
        setPlan(null);
        setResult(null);
        setErr(null);
      }
    } catch (e) {
      setErr(String(e));
    }
  }

  async function inspect() {
    if (!path.trim() || busy) return;
    setBusy(true);
    setErr(null);
    setPlan(null);
    setResult(null);
    try {
      setPlan(await api.pdfImportInspect(path.trim(), deck.trim(), tag.trim() || null, keepDuplicates));
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(false);
    }
  }

  async function apply() {
    if (!path.trim() || busy) return;
    setBusy(true);
    setErr(null);
    try {
      const out = await api.pdfImportApply(path.trim(), deck.trim(), tag.trim() || null, keepDuplicates);
      setResult(out);
      onDone?.();
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(false);
    }
  }

  if (!open) return null;

  const p = plan?.import.plan;
  const blocked = (p?.problems.length ?? 0) > 0;

  return (
    <div
      className="fixed inset-0 z-[70] grid place-items-center bg-black/25 p-4"
      onClick={onClose}
      data-pdf-import-modal
    >
      <div
        className="flex max-h-[88vh] w-full max-w-3xl flex-col overflow-hidden rounded-xl border border-line bg-surface shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex shrink-0 items-start justify-between border-b border-line px-5 py-4">
          <div>
            <h2 className="text-[14px] font-medium text-ink">导入题本 Markdown</h2>
            <p className="mt-1 text-[11.5px] leading-relaxed text-ink-faint">
              先用 MinerU 把 PDF 转成 Markdown，再在这里自动切题、拆选项、归类。答案解析默认留空，确认前可核对。
            </p>
          </div>
          <button
            onClick={onClose}
            title="关闭"
            className="rounded-md p-1 text-ink-faint transition hover:bg-black/[0.04] hover:text-ink"
          >
            <X size={16} strokeWidth={1.7} />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {err && (
            <p className="mb-3 rounded-md border border-accent/30 bg-accent-soft px-3 py-2 text-[12px] leading-relaxed text-accent">
              {err}
            </p>
          )}

          <div className="space-y-3">
            <div>
              <label className="mb-1 block text-[11.5px] text-ink-faint">MinerU 输出的 full.md</label>
              <div className="flex gap-2">
                <input
                  value={path}
                  onChange={(e) => {
                    setPath(e.target.value);
                    setPlan(null);
                  }}
                  placeholder="…/full.md"
                  data-pdf-path
                  className="min-w-0 flex-1 rounded-md border border-line bg-paper px-2.5 py-1.5 font-mono text-[11.5px] text-ink outline-none focus:border-accent"
                />
                <button
                  onClick={() => void pickFile()}
                  className="shrink-0 rounded-md border border-line px-2.5 py-1.5 text-[12px] text-ink-soft transition hover:border-accent hover:text-accent"
                >
                  选择文件
                </button>
              </div>
            </div>

            <div className="grid gap-3 min-[560px]:grid-cols-2">
              <div>
                <label className="mb-1 block text-[11.5px] text-ink-faint">
                  导入到卡组（用 / 分层）
                </label>
                <input
                  value={deck}
                  onChange={(e) => setDeck(e.target.value)}
                  data-pdf-deck
                  className="w-full rounded-md border border-line bg-paper px-2.5 py-1.5 text-[12px] text-ink outline-none focus:border-accent"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11.5px] text-ink-faint">给卡片贴的标签（可空）</label>
                <input
                  value={tag}
                  onChange={(e) => setTag(e.target.value)}
                  className="w-full rounded-md border border-line bg-paper px-2.5 py-1.5 text-[12px] text-ink outline-none focus:border-accent"
                />
              </div>
            </div>

            <label className="flex items-center gap-2 text-[12px] text-ink-soft">
              <input
                type="checkbox"
                checked={keepDuplicates}
                onChange={(e) => setKeepDuplicates(e.target.checked)}
              />
              内容重复的题也照常导入（默认跳过）
            </label>

            <button
              onClick={() => void inspect()}
              disabled={!path.trim() || busy}
              data-pdf-inspect
              className="rounded-md bg-ink px-3 py-1.5 text-[12px] text-paper transition disabled:opacity-40"
            >
              {busy && !result ? "检查中…" : "检查并切题"}
            </button>
          </div>

          {plan && (
            <div className="mt-5 border-t border-line pt-4">
              <div className="mb-3 flex flex-wrap gap-x-4 gap-y-1 text-[12px] text-ink-soft">
                <span>识别 {plan.total} 题</span>
                <span>选择题 {plan.choice}</span>
                <span>填空 {plan.cloze}</span>
                <span>问答 {plan.qa}</span>
                <span className={plan.noAnswer ? "text-accent" : ""}>无答案 {plan.noAnswer}</span>
                <span>图片占位 {plan.images}</span>
                <span className={plan.skipped ? "text-accent" : ""}>跳过 {plan.skipped}</span>
              </div>

              {p && (
                <div className="mb-3 rounded-md border border-line bg-paper px-3 py-2 text-[12px] leading-relaxed text-ink-soft">
                  <p>
                    将新建卡组 {p.decksNew} · 题型 {p.notetypesNew} · 卡片 {p.cardsNew}；重复 {p.cardsDuplicate}
                  </p>
                  {p.problems.map((s, i) => (
                    <p key={i} className="text-accent">
                      {s}
                    </p>
                  ))}
                  {p.notes.map((s, i) => (
                    <p key={i} className="mt-1 text-[11.5px] text-ink-faint">
                      · {s}
                    </p>
                  ))}
                </div>
              )}

              <div className="max-h-64 overflow-y-auto rounded-md border border-line">
                <table className="w-full border-collapse text-[11.5px]">
                  <thead className="sticky top-0 bg-paper text-ink-faint">
                    <tr>
                      <th className="px-2 py-1.5 text-left">题号</th>
                      <th className="px-2 py-1.5 text-left">类型</th>
                      <th className="px-2 py-1.5 text-left">题干</th>
                      <th className="px-2 py-1.5 text-left">答案</th>
                      <th className="px-2 py-1.5 text-left">选项</th>
                    </tr>
                  </thead>
                  <tbody>
                    {plan.preview.slice(0, 20).map((q) => (
                      <tr key={q.no} className="border-t border-line/70 align-top">
                        <td className="px-2 py-1.5 tabular-nums">{q.no}</td>
                        <td className="px-2 py-1.5">{KIND_LABEL[q.kind] ?? q.kind}</td>
                        <td className="max-w-[240px] px-2 py-1.5">
                          <span className="block break-words">{q.stem}</span>
                          {q.lowConfidence && (
                            <span className="text-[10.5px] text-accent">需核对</span>
                          )}
                        </td>
                        <td className="px-2 py-1.5">{q.answer || "—"}</td>
                        <td className="px-2 py-1.5">{q.options.length || "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {plan.preview.length > 20 && (
                  <p className="border-t border-line/70 px-2 py-1.5 text-[11px] text-ink-faint">
                    仅显示前 20 题，导入会处理全部 {plan.total} 题
                  </p>
                )}
              </div>
            </div>
          )}

          {result && (
            <div className="mt-4 rounded-md border border-line bg-paper px-3 py-2 text-[12px] leading-relaxed text-ink-soft">
              已导入 {result.report.cardsAdded} 张，跳过 {result.report.cardsSkipped} 张，新建卡组{" "}
              {result.report.decksCreated} 个、题型 {result.report.notetypesCreated} 个。
            </div>
          )}
        </div>

        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-line px-5 py-3">
          <button
            onClick={onClose}
            className="rounded-md border border-line px-3 py-1.5 text-[12px] text-ink-soft transition hover:text-ink"
          >
            关闭
          </button>
          <button
            onClick={() => void apply()}
            disabled={!plan || blocked || busy || plan.import.plan.cardsNew === 0}
            data-pdf-apply
            className="rounded-md bg-ink px-3 py-1.5 text-[12px] text-paper transition disabled:opacity-40"
          >
            {busy && result ? "导入中…" : "确认导入"}
          </button>
        </div>
      </div>
    </div>
  );
}
