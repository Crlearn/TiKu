import { useEffect } from "react";
import { FolderInput } from "lucide-react";
import type { DeckNode } from "../types";

interface Props {
  open: boolean;
  decks: DeckNode[];
  /** 要移动的张数，只用于标题 */
  count: number;
  /** 这些卡当前所在的卡组，行上标一个「当前」 */
  fromDeckId?: string | null;
  onPick: (deckId: string) => void;
  onClose: () => void;
}

/**
 * 批量移动时的卡组选择器。
 *
 * 直接点一个卡组就走，不再多一个「确定」——目标只有一个维度，
 * 选完即确认比「选中 + 确定」少一步，也不会出现选了却没点确定的悬空状态。
 */
export function DeckPicker({
  open,
  decks,
  count,
  fromDeckId,
  onPick,
  onClose,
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

  return (
    <div
      data-deck-picker
      className="fixed inset-0 z-[60] grid place-items-center bg-black/25 p-4"
      onClick={onClose}
    >
      <div
        className="flex max-h-[70vh] w-full max-w-sm flex-col rounded-xl border border-line bg-surface shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 border-b border-line px-5 py-3">
          <FolderInput size={14} strokeWidth={1.7} className="text-ink-soft" />
          <h2 className="text-[14px] font-medium text-ink">移到哪个卡组</h2>
          <span className="ml-auto text-[11px] text-ink-faint">{count} 张</span>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
          {decks.length === 0 ? (
            <p className="px-3 py-6 text-center text-[12px] leading-relaxed text-ink-faint">
              还没有卡组。先在侧栏新建一个，再回来移动。
            </p>
          ) : (
            decks.map((d) => {
              const here = d.id === fromDeckId;
              return (
                <button
                  key={d.id}
                  onClick={() => onPick(d.id)}
                  className="flex w-full items-center justify-between gap-2 rounded-md py-1.5 pr-3 text-left text-[13px] text-ink-soft transition hover:bg-accent-soft hover:text-accent"
                  style={{ paddingLeft: 12 + d.depth * 14 }}
                >
                  <span className="truncate">{d.name}</span>
                  <span className="flex shrink-0 items-center gap-1.5 text-[11px] text-ink-faint">
                    {here && <span className="rounded bg-black/[0.05] px-1 py-0.5">当前</span>}
                    {d.card_count}
                  </span>
                </button>
              );
            })
          )}
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-line px-5 py-2.5">
          <span className="text-[11px] text-ink-faint">
            移过去会排在目标卡组末尾，复习进度保留
          </span>
          <button
            onClick={onClose}
            className="shrink-0 rounded-md px-3 py-1 text-[12px] text-ink-soft transition hover:bg-black/[0.04]"
          >
            取消
          </button>
        </div>
      </div>
    </div>
  );
}
