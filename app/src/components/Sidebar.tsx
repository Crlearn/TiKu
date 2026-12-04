import {
  useMemo,
  useState,
  type DragEvent as ReactDragEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { ChevronDown, ChevronRight, Database, FileSpreadsheet, Hash, History, Trash2, X } from "lucide-react";
import type { DeckNode, DeckStats, TagStat } from "../types";

interface Props {
  decks: DeckNode[];
  stats: DeckStats | null;
  selectedId: string | null;
  /** 当前主视图，用于高亮 */
  view: "deck" | "wrong";
  /** 当前范围内待巩固的错题单元数 */
  wrongCount: number;
  open: boolean;
  /** 全库标签清单，按使用次数降序 */
  tags: TagStat[];
  /** 正在按哪个标签筛（null = 不筛） */
  activeTag: string | null;
  onSelect: (id: string | null) => void;
  onSelectWrong: () => void;
  /** 点统计行：全部卡片 / 待新学 / 待复习 */
  onStatClick: (kind: "all" | "new" | "due") => void;
  /** 点标签 = 按它筛列表；点同一个再点一次 = 取消 */
  onSelectTag: (tag: string | null) => void;
  onTagContext: (e: ReactMouseEvent, tag: TagStat) => void;
  onCreateDeck: (name: string) => void;
  onDeckContext: (e: ReactMouseEvent, deck: DeckNode) => void;
  /** 双击卡组名 = 直接改名（右键菜单里也有，双击更顺手） */
  onDeckRename: (deck: DeckNode) => void;
  /** 拖动换父级：parentId 为 null 表示移到根 */
  onMoveDeck: (id: string, parentId: string | null) => void;
  /** 折叠 / 展开一个卡组（写进 deck.collapsed） */
  onToggleCollapse: (deck: DeckNode) => void;
  onOpenBackup: () => void;
  /** 打开 CSV 导入向导（逐列映射，跟「数据与备份」分开） */
  onOpenCsv: () => void;
  /** 打开历史复习记录 */
  onOpenReviewLog: () => void;
  /** 打开回收站 */
  onOpenTrash: () => void;
  onClose: () => void;
}

/** 「全部卡片」那一行也当落点用，单独给个哨兵值 */
const ROOT_DROP = "__root__";

/** 统计行：可点，点了就跳到对应视图 / 直接开一轮学习 */
function Stat({
  label,
  value,
  title,
  onClick,
}: {
  label: string;
  value: number;
  title: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      className="group -mx-1.5 flex items-baseline justify-between rounded-md px-1.5 py-0.5 text-left transition hover:bg-black/[0.04]"
    >
      <span className="font-medium text-ink-mid transition group-hover:text-ink">{label}</span>
      <span className="font-semibold tabular-nums text-ink transition group-hover:text-accent">
        {value}
      </span>
    </button>
  );
}

export function Sidebar({
  decks,
  stats,
  selectedId,
  view,
  wrongCount,
  open,
  tags,
  activeTag,
  onSelect,
  onSelectWrong,
  onStatClick,
  onSelectTag,
  onTagContext,
  onCreateDeck,
  onDeckContext,
  onDeckRename,
  onMoveDeck,
  onToggleCollapse,
  onOpenBackup,
  onOpenCsv,
  onOpenReviewLog,
  onOpenTrash,
  onClose,
}: Props) {
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState("");
  /** 正在拖的卡组 */
  const [dragId, setDragId] = useState<string | null>(null);
  /** 当前落点：卡组 id，或 ROOT_DROP */
  const [overId, setOverId] = useState<string | null>(null);
  /** 标签分区是否展开（纯界面状态，不落库） */
  const [tagsOpen, setTagsOpen] = useState(true);

  const dragDeck = decks.find((d) => d.id === dragId) ?? null;

  /** 有子卡组的行才显示折叠箭头 */
  const withChildren = useMemo(() => {
    const s = new Set<string>();
    for (const d of decks) if (d.parent_id) s.add(d.parent_id);
    return s;
  }, [decks]);

  /**
   * 被折叠的祖先把谁藏起来了。折叠是链式的：祖父收起，父与子一起消失，
   * 所以只记父级自己的 collapsed 不够，得往上走完整条 parent 链。
   */
  const hidden = useMemo(() => {
    const byId = new Map(decks.map((d) => [d.id, d]));
    const out = new Set<string>();
    for (const d of decks) {
      let p = d.parent_id;
      while (p) {
        const parent = byId.get(p);
        if (!parent) break;
        if (parent.collapsed) {
          out.add(d.id);
          break;
        }
        p = parent.parent_id;
      }
    }
    return out;
  }, [decks]);

  /**
   * 目标能不能放：不能放自己，也不能放自己的子孙——后者会把子树搬进它内部，
   * `path` 前缀互相包含，成一个永远收敛不了的环。后端也拦，这里只是为了给出
   * 「不可放置」的光标，别让人白拖一次。
   */
  function canDropOn(target: DeckNode) {
    if (!dragDeck || target.id === dragDeck.id) return false;
    return !target.path.startsWith(dragDeck.path);
  }

  function endDrag() {
    setDragId(null);
    setOverId(null);
  }

  function submit() {
    const name = draft.trim();
    if (name) onCreateDeck(name);
    setDraft("");
    setAdding(false);
  }

  return (
    <aside
      className={[
        "flex shrink-0 flex-col border-r border-line bg-surface",
        // 窄屏：覆盖式抽屉，默认收在屏幕左侧之外
        "fixed inset-y-0 left-0 z-30 w-72 max-w-[86vw] shadow-xl transition-transform duration-200 ease-out",
        open ? "translate-x-0" : "-translate-x-full",
        // 宽屏：回归常驻侧栏
        "min-[900px]:static min-[900px]:z-auto min-[900px]:w-64 min-[900px]:max-w-none",
        "min-[900px]:translate-x-0 min-[900px]:shadow-none min-[900px]:transition-none",
      ].join(" ")}
    >
      <div className="flex items-center justify-between px-4 pb-2 pt-3">
        <div className="flex items-baseline gap-2">
          <span className="text-[15px] font-semibold tracking-[0.18em]">TiKu</span>
          <span className="text-[11px] tracking-[0.3em] text-ink-faint">题库</span>
        </div>

        <div className="flex items-center gap-0.5">
          {adding ? (
            <input
              autoFocus
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") submit();
                if (e.key === "Escape") {
                  setDraft("");
                  setAdding(false);
                }
              }}
              onBlur={() => {
                setDraft("");
                setAdding(false);
              }}
              placeholder="卡组名"
              className="w-24 rounded border border-line bg-paper px-1.5 py-0.5 text-[12px] outline-none focus:border-[#c9c1b5]"
            />
          ) : (
            <button
              onClick={() => setAdding(true)}
              title="新建卡组"
              className="grid h-7 w-7 place-items-center rounded-md text-base leading-none text-ink-soft transition hover:bg-accent-soft hover:text-accent"
            >
              +
            </button>
          )}

          <button
            onClick={onClose}
            title="收起"
            className="grid h-7 w-7 place-items-center rounded-md text-ink-soft transition hover:bg-black/[0.04] min-[900px]:hidden"
          >
            <X size={15} strokeWidth={1.8} />
          </button>
        </div>
      </div>

      {stats && (
        <div className="grid grid-cols-1 gap-1 px-4 pb-3 text-[12px] text-ink-soft">
          <Stat
            label="卡片总数"
            value={stats.total_cards}
            title="查看全部卡片"
            onClick={() => onStatClick("all")}
          />
          <Stat
            label="待新学"
            value={stats.new_cards}
            title="开始学新卡"
            onClick={() => onStatClick("new")}
          />
          <Stat
            label="待复习"
            value={stats.due_today}
            title="开始复习到期卡片"
            onClick={() => onStatClick("due")}
          />
        </div>
      )}

      <nav className="flex min-h-0 flex-1 flex-col gap-px overflow-y-auto px-2 pb-3">
        <button
          onClick={() => onSelect(null)}
          onDragOver={(e) => {
            if (!dragId) return;
            e.preventDefault();
            setOverId(ROOT_DROP);
          }}
          onDrop={(e) => {
            if (!dragId) return;
            e.preventDefault();
            const id = dragId;
            endDrag();
            onMoveDeck(id, null);
          }}
          title={dragId ? "放这里：移到根目录" : undefined}
          className={`w-full rounded-md px-3 py-1.5 text-left text-[13px] transition ${
            overId === ROOT_DROP
              ? "bg-accent-soft text-accent ring-1 ring-inset ring-accent/40"
              : selectedId === null && view === "deck"
                ? "bg-accent-soft text-accent"
                : "text-ink-soft hover:bg-black/[0.03]"
          }`}
        >
          全部卡片
        </button>

        <button
          onClick={onSelectWrong}
          className={`flex w-full items-center justify-between gap-2 rounded-md px-3 py-1.5 text-left text-[13px] transition ${
            view === "wrong" ? "bg-accent-soft text-accent" : "text-ink-soft hover:bg-black/[0.03]"
          }`}
        >
          <span className="truncate">错题集</span>
          {wrongCount > 0 && (
            <span className="text-[11px] tabular-nums text-[#9a6b3a]">{wrongCount}</span>
          )}
        </button>

        {decks.map((d) => {
          if (hidden.has(d.id)) return null;
          const active = selectedId === d.id && view === "deck";
          const droppable = dragId ? canDropOn(d) : false;
          const hasKids = withChildren.has(d.id);
          return (
            <button
              key={d.id}
              onClick={() => onSelect(d.id)}
              onDoubleClick={() => onDeckRename(d)}
              onContextMenu={(e) => {
                e.preventDefault();
                onDeckContext(e, d);
              }}
              draggable
              onDragStart={(e: ReactDragEvent<HTMLButtonElement>) => {
                setDragId(d.id);
                e.dataTransfer.effectAllowed = "move";
                e.dataTransfer.setData("text/plain", d.id);
              }}
              onDragEnd={endDrag}
              onDragOver={(e) => {
                if (!droppable) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = "move";
                setOverId(d.id);
              }}
              onDrop={(e) => {
                if (!droppable) return;
                e.preventDefault();
                const id = dragId;
                endDrag();
                if (id) onMoveDeck(id, d.id);
              }}
              title={dragId && !droppable ? "不能放到自己或自己的子卡组里" : "双击改名；拖到别的卡组上可换父级"}
              className={`flex w-full items-center justify-between gap-2 rounded-md py-1.5 pr-3 text-[13px] transition ${
                overId === d.id
                  ? "bg-accent-soft text-accent ring-1 ring-inset ring-accent/40"
                  : active
                    ? "bg-accent-soft text-accent"
                    : "text-ink-soft hover:bg-black/[0.03]"
              } ${dragId === d.id ? "opacity-40" : ""} ${
                dragId && !droppable ? "cursor-no-drop" : ""
              }`}
              style={{ paddingLeft: 8 + d.depth * 14 }}
            >
              <span className="flex min-w-0 items-center gap-1">
                {hasKids ? (
                  <span
                    role="button"
                    tabIndex={-1}
                    aria-label={d.collapsed ? "展开" : "折叠"}
                    title={d.collapsed ? "展开" : "折叠"}
                    data-collapse-toggle={d.id}
                    onClick={(e) => {
                      // 只切折叠，不选中这个卡组（否则点箭头就把列表切跑了）
                      e.stopPropagation();
                      onToggleCollapse(d);
                    }}
                    className="grid h-4 w-4 shrink-0 place-items-center rounded text-ink-faint transition hover:bg-black/[0.06] hover:text-ink"
                  >
                    {d.collapsed ? (
                      <ChevronRight size={12} strokeWidth={2} />
                    ) : (
                      <ChevronDown size={12} strokeWidth={2} />
                    )}
                  </span>
                ) : (
                  <span className="h-4 w-4 shrink-0" />
                )}
                <span className="truncate">{d.name}</span>
                {d.collapsed && hasKids && (
                  <span className="text-[10px] text-ink-faint">…</span>
                )}
              </span>
              <span className="text-[11px] tabular-nums text-ink-faint">{d.card_count}</span>
            </button>
          );
        })}

        {decks.length === 0 && (
          <p className="px-2 py-3 text-[12px] leading-relaxed text-ink-faint">
            还没有卡组，点右上角 + 新建一个。
          </p>
        )}

        {tags.length > 0 && (
          <div className="mt-2 border-t border-line/70 pt-1">
            <button
              onClick={() => setTagsOpen((v) => !v)}
              title={tagsOpen ? "收起标签" : "展开标签"}
              className="flex w-full items-center gap-1 rounded-md px-2 py-1.5 text-[11.5px] tracking-wide text-ink-faint transition hover:bg-black/[0.03] hover:text-ink-soft"
            >
              {tagsOpen ? (
                <ChevronDown size={12} strokeWidth={2} />
              ) : (
                <ChevronRight size={12} strokeWidth={2} />
              )}
              标签
              <span className="tabular-nums text-ink-faint/80">{tags.length}</span>
              {activeTag && (
                <span className="ml-auto truncate text-accent">#{activeTag}</span>
              )}
            </button>

            {tagsOpen && (
              <div className="max-h-56 overflow-y-auto pb-1">
                {tags.map((t) => {
                  const active = activeTag === t.tag;
                  return (
                    <button
                      key={t.tag}
                      data-tag={t.tag}
                      onClick={() => onSelectTag(active ? null : t.tag)}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        onTagContext(e, t);
                      }}
                      title={active ? "再点一次取消筛选" : `只看带 #${t.tag} 的卡片`}
                      className={`flex w-full items-center gap-1.5 rounded-md py-1 pl-3 pr-2 text-left text-[12.5px] transition ${
                        active
                          ? "bg-accent-soft text-accent"
                          : "text-ink-soft hover:bg-black/[0.03]"
                      }`}
                    >
                      <Hash size={11} strokeWidth={2} className="shrink-0 opacity-60" />
                      <span className="truncate">{t.tag}</span>
                      <span className="ml-auto shrink-0 text-[11px] tabular-nums text-ink-faint">
                        {t.count}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </nav>

      <button
        onClick={onOpenBackup}
        title="备份与导出"
        className="mx-2 flex shrink-0 items-center gap-2 rounded-md px-3 py-1.5 text-[12px] text-ink-faint transition hover:bg-black/[0.03] hover:text-ink-soft"
      >
        <Database size={13} strokeWidth={1.7} />
        数据与备份
      </button>
      <button
        onClick={onOpenCsv}
        title="把 CSV 表格按列映射成本程序的卡片"
        data-open-csv
        className="mx-2 flex shrink-0 items-center gap-2 rounded-md px-3 py-1.5 text-[12px] text-ink-faint transition hover:bg-black/[0.03] hover:text-ink-soft"
      >
        <FileSpreadsheet size={13} strokeWidth={1.7} />
        导入 CSV
      </button>
      <button
        onClick={onOpenReviewLog}
        title="查看历史复习记录"
        data-open-review-log
        className="mx-2 mb-2 flex shrink-0 items-center gap-2 rounded-md px-3 py-1.5 text-[12px] text-ink-faint transition hover:bg-black/[0.03] hover:text-ink-soft"
      >
        <History size={13} strokeWidth={1.7} />
        复习记录
      </button>
      <button
        onClick={onOpenTrash}
        title="查看并恢复软删的卡组与卡片"
        data-open-trash
        className="mx-2 mb-2 flex shrink-0 items-center gap-2 rounded-md px-3 py-1.5 text-[12px] text-ink-faint transition hover:bg-black/[0.03] hover:text-ink-soft"
      >
        <Trash2 size={13} strokeWidth={1.7} />
        回收站
      </button>
    </aside>
  );
}
