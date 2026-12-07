import { useMemo, useState } from "react";
import { Hash, X } from "lucide-react";

interface TagOption {
  name: string;
  /** 用了这个标签的卡片数；当前卡的标签没有这个数 */
  count?: number;
}

interface Props {
  title: string;
  hint?: string;
  tags: TagOption[];
  emptyHint?: string;
  onPick: (tag: string) => void;
  onClose: () => void;
}

/** 举一反三的标签选择弹层：做题页用当前卡标签，结束页用全库标签 */
export function TagQuizPicker({
  title,
  hint,
  tags,
  emptyHint = "这张卡还没有标签，先到卡片列表给它加一个。",
  onPick,
  onClose,
}: Props) {
  const [query, setQuery] = useState("");
  const filtered = useMemo(
    () => tags.filter((t) => t.name.toLowerCase().includes(query.trim().toLowerCase())),
    [tags, query],
  );

  return (
    <div
      data-tag-quiz-picker
      className="fixed inset-0 z-[80] flex items-center justify-center bg-black/30 px-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-[380px] rounded-xl border border-line bg-paper p-4 shadow-lg"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-[13px] font-medium text-ink">{title}</p>
            {hint && <p className="mt-0.5 text-[11px] leading-snug text-ink-faint">{hint}</p>}
          </div>
          <button
            onClick={onClose}
            title="关闭"
            className="grid h-6 w-6 shrink-0 place-items-center rounded text-ink-faint transition hover:bg-black/[0.04] hover:text-ink"
          >
            <X size={14} strokeWidth={1.8} />
          </button>
        </div>

        {tags.length === 0 ? (
          <p className="mt-4 rounded-md border border-dashed border-line px-3 py-4 text-center text-[11.5px] leading-relaxed text-ink-faint">
            {emptyHint}
          </p>
        ) : (
          <>
            {tags.length > 8 && (
              <input
                autoFocus
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="筛选标签"
                className="mt-3 w-full rounded-md border border-line bg-surface px-2.5 py-1.5 text-[12px] text-ink outline-none placeholder:text-ink-faint focus:border-accent/50"
              />
            )}
            <div className="mt-3 max-h-[280px] space-y-1 overflow-y-auto">
              {filtered.map((t) => (
                <button
                  key={t.name}
                  data-tag-option={t.name}
                  onClick={() => onPick(t.name)}
                  className="flex w-full items-center gap-2 rounded-md border border-line/70 bg-surface px-2.5 py-2 text-left text-[12px] text-ink-soft transition hover:border-accent/40 hover:bg-accent-soft/40"
                >
                  <Hash size={13} strokeWidth={1.8} className="shrink-0 text-ink-faint" />
                  <span className="min-w-0 flex-1 truncate">{t.name}</span>
                  {t.count !== undefined && (
                    <span className="shrink-0 text-[11px] tabular-nums text-ink-faint">
                      {t.count} 张
                    </span>
                  )}
                </button>
              ))}
              {filtered.length === 0 && (
                <p className="py-3 text-center text-[11px] text-ink-faint">没有匹配的标签</p>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
