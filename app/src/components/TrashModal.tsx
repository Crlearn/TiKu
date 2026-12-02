/**
 * 回收站：软删的卡组与卡片在这里恢复。
 * 跟卡组一起删掉的卡片归到卡组那一行，恢复卡组时一起回来。
 */

import { useCallback, useEffect, useState } from "react";
import { RotateCcw, Search, Trash2, X } from "lucide-react";
import { api } from "../api";
import { formatBytes } from "../lib/backup";
import type { GcResult, TrashItems } from "../types";

interface Props {
  open: boolean;
  /** 恢复后主界面要重拉卡组/卡片/标签 */
  onRestored: () => void;
  onClose: () => void;
}

function stamp(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function TrashModal({ open, onRestored, onClose }: Props) {
  const [items, setItems] = useState<TrashItems | null>(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  /** 媒体库 GC 预览 / 结果 */
  const [gc, setGc] = useState<GcResult | null>(null);

  const load = useCallback(async () => {
    setError("");
    try {
      // 回收站和媒体 GC 预览一起拉：打开面板就能看到预计释放多少，不用先点一次检查
      const [trashItems, gcPreview] = await Promise.all([api.trash(), api.mediaGc(false)]);
      setItems(trashItems);
      setGc(gcPreview);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    if (open) void load();
  }, [open, load]);

  const restore = useCallback(
    async (kind: "deck" | "card", id: string) => {
      setBusy(id);
      setError("");
      try {
        if (kind === "deck") await api.restoreDeck(id);
        else await api.restoreCard(id);
        await load();
        onRestored();
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setBusy("");
      }
    },
    [load, onRestored],
  );

  const runGc = useCallback(async (apply: boolean) => {
    setBusy("gc");
    setError("");
    try {
      setGc(await api.mediaGc(apply));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy("");
    }
  }, []);

  if (!open) return null;
  const total = (items?.decks.length ?? 0) + (items?.cards.length ?? 0);

  return (
    <div
      className="fixed inset-0 z-50 grid place-items-center bg-black/25 p-4"
      data-trash-panel
      onClick={onClose}
    >
      <div
        className="flex max-h-[82vh] w-full max-w-xl flex-col rounded-xl border border-line bg-surface shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="flex items-center gap-2 border-b border-line px-5 py-3.5">
          <Trash2 size={16} strokeWidth={1.8} className="text-accent" />
          <div className="min-w-0 flex-1">
            <h2 className="text-[14px] font-medium text-ink">回收站</h2>
            <p className="text-[11px] text-ink-faint">软删的内容都还在库里，恢复后回到原位</p>
          </div>
          <button
            onClick={onClose}
            title="关闭"
            className="grid h-7 w-7 place-items-center rounded-md text-ink-soft transition hover:bg-black/[0.04]"
          >
            <X size={16} strokeWidth={1.8} />
          </button>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2" data-trash-rows>
          {error && <p className="px-2 py-2 text-[12px] text-accent">{error}</p>}
          {!items ? (
            <p className="px-2 py-8 text-center text-[12px] text-ink-faint">读取中…</p>
          ) : total === 0 ? (
            <p className="px-2 py-10 text-center text-[12px] text-ink-faint">回收站是空的</p>
          ) : (
            <>
              {items.decks.length > 0 && (
                <section>
                  <h3 className="px-2 py-1.5 text-[11px] tracking-wide text-ink-faint">
                    卡组（{items.decks.length}）
                  </h3>
                  <ul className="divide-y divide-line/70">
                    {items.decks.map((d) => (
                      <li key={d.id} className="flex items-center gap-3 px-2 py-2">
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-[12.5px] text-ink">{d.name}</p>
                          <p className="mt-0.5 text-[11px] text-ink-faint">
                            {d.card_count} 张卡片 · {stamp(d.deleted_at)} 删除
                          </p>
                        </div>
                        <button
                          onClick={() => void restore("deck", d.id)}
                          disabled={busy !== ""}
                          data-restore-deck={d.id}
                          className="flex shrink-0 items-center gap-1 rounded border border-line px-2 py-1 text-[11.5px] text-ink-soft transition hover:border-[#d8cfc2] hover:text-ink disabled:opacity-40"
                        >
                          <RotateCcw size={12} strokeWidth={1.8} />
                          恢复
                        </button>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
              {items.cards.length > 0 && (
                <section className="mt-2">
                  <h3 className="px-2 py-1.5 text-[11px] tracking-wide text-ink-faint">
                    卡片（{items.cards.length}）
                  </h3>
                  <ul className="divide-y divide-line/70">
                    {items.cards.map((c) => (
                      <li key={c.id} className="flex items-center gap-3 px-2 py-2">
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-[12.5px] text-ink" title={c.question}>
                            {c.question || "（空白卡片）"}
                          </p>
                          <p className="mt-0.5 text-[11px] text-ink-faint">
                            {c.deck_name} · {stamp(c.deleted_at)} 删除
                          </p>
                        </div>
                        <button
                          onClick={() => void restore("card", c.id)}
                          disabled={busy !== ""}
                          data-restore-card={c.id}
                          className="flex shrink-0 items-center gap-1 rounded border border-line px-2 py-1 text-[11.5px] text-ink-soft transition hover:border-[#d8cfc2] hover:text-ink disabled:opacity-40"
                        >
                          <RotateCcw size={12} strokeWidth={1.8} />
                          恢复
                        </button>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
            </>
          )}
        </div>

        <section className="border-t border-line px-5 py-3" data-media-gc>
          <div className="flex flex-wrap items-center gap-2">
            <div className="min-w-0 flex-1">
              <p className="text-[12px] text-ink">媒体库清理</p>
              <p className="mt-0.5 text-[11px] leading-relaxed text-ink-faint">
                只删无人引用的图片，不动任何卡片内容。回收站里的卡若含图片，恢复后会缺失，建议先恢复再清理。
              </p>
            </div>
            <button
              onClick={() => void runGc(false)}
              disabled={busy !== ""}
              data-gc-preview
              className="flex shrink-0 items-center gap-1 rounded border border-line px-2 py-1 text-[11.5px] text-ink-soft transition hover:border-[#d8cfc2] hover:text-ink disabled:opacity-40"
            >
              <Search size={12} strokeWidth={1.8} />
              检查无用图片
            </button>
            {gc && gc.candidates > 0 && gc.removed === 0 && (
              <button
                onClick={() => void runGc(true)}
                disabled={busy !== ""}
                data-gc-apply
                className="shrink-0 rounded bg-accent px-2 py-1 text-[11.5px] text-white transition hover:brightness-95 disabled:opacity-40"
              >
                清理 {gc.candidates} 张（{formatBytes(gc.bytes)}）
              </button>
            )}
          </div>
          {gc && (
            <p className="mt-1.5 text-[11px] text-ink-faint" data-gc-result>
              {gc.removed > 0
                ? `已清理 ${gc.removed} 张，释放 ${formatBytes(gc.freed)}`
                : gc.candidates === 0
                  ? "没有可清理的图片"
                  : `预计可释放 ${formatBytes(gc.bytes)}（${gc.candidates} 张无人引用的图片）`}
              {gc.errors.length > 0 && ` · ${gc.errors.length} 张删除失败`}
            </p>
          )}
        </section>
      </div>
    </div>
  );
}
