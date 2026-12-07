import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { Check, ChevronDown, ChevronRight, Hash, History, Settings2, Trash2, X, Zap } from "lucide-react";
import { applyTheme, readTheme, type Theme } from "../lib/theme";
import { SettingsModal } from "./SettingsModal";
import type { DeckNode, DeckStats, NotetypeInfo, TagStat } from "../types";
import { reorderNeighbors } from "../lib/tagOrder";
import { canDropOn, dropModeFor } from "../lib/deckDrop";

interface Props {
  decks: DeckNode[];
  /** 全部题型，供设置面板按题型分设倒计时 */
  notetypes: NotetypeInfo[];
  stats: DeckStats | null;
  selectedId: string | null;
  /** 当前主视图，用于高亮 */
  view: "deck" | "wrong";
  /** 当前范围内待巩固的错题单元数 */
  wrongCount: number;
  /** 近 7 天出错且还没消化的单元数 */
  sprintCount: number;
  open: boolean;
  /** 全库标签清单，按使用次数降序 */
  tags: TagStat[];
  /** 正在按哪个标签筛（null = 不筛） */
  activeTag: string | null;
  onSelect: (id: string | null) => void;
  onSelectWrong: () => void;
  /** 进入 7 天冲刺（近 7 天出错的薄弱题） */
  onSelectSprint: () => void;
  /** 点统计行：全部卡片 / 待新学 / 待复习 */
  onStatClick: (kind: "all" | "new" | "due") => void;
  /** 点标签 = 按它筛列表；点同一个再点一次 = 取消 */
  onSelectTag: (tag: string | null) => void;
  onTagContext: (e: ReactMouseEvent, tag: TagStat) => void;
  /** 新建空标签（还没贴到任何卡上也会显示） */
  onCreateTag: (name: string) => void;
  /** 标签拖排序，插到 prev 与 next 之间（传标签 id） */
  onReorderTag: (id: string, prev: string | null, next: string | null) => void;
  onCreateDeck: (name: string) => void;
  onDeckContext: (e: ReactMouseEvent, deck: DeckNode) => void;
  /** 双击卡组名 = 直接改名（右键菜单里也有，双击更顺手） */
  onDeckRename: (deck: DeckNode) => void;
  /** 拖动换父级：parentId 为 null 表示移到根 */
  onMoveDeck: (id: string, parentId: string | null) => void;
  /** 拖到某行上沿：插到它前面，成为同级兄弟 */
  onReorderDeck: (id: string, beforeId: string) => void;
  /** 卡组批量删除模式：点击勾选，按住 Ctrl 拖动可连续划选 */
  batchMode: boolean;
  batchIds: ReadonlySet<string>;
  onBatchChange: (next: Set<string>) => void;
  onBatchCancel: () => void;
  onBatchDelete: () => void;
  /** 标签批量删除模式：勾选标签 id，跟卡组批量模式互斥 */
  tagBatchMode: boolean;
  tagBatchIds: ReadonlySet<string>;
  onTagBatchChange: (next: Set<string>) => void;
  onTagBatchCancel: () => void;
  onTagBatchDelete: () => void;
  /** 折叠 / 展开一个卡组（写进 deck.collapsed） */
  onToggleCollapse: (deck: DeckNode) => void;
  onOpenBackup: () => void;
  /** 打开 CSV 导入向导（逐列映射，跟「数据与备份」分开） */
  onOpenCsv: () => void;
  /** 打开题本 Markdown 导入向导 */
  onOpenPdf: () => void;
  /** 打开历史复习记录 */
  onOpenReviewLog: () => void;
  /** 打开快捷键设置 */
  onOpenShortcuts: () => void;
  /** 打开模板编辑（只改正反面） */
  onOpenTemplates: () => void;
  /** 打开回收站 */
  onOpenTrash: () => void;
  onClose: () => void;
}

/** 「全部卡片」那一行也当落点用，单独给个哨兵值 */
const ROOT_DROP = "__root__";

/** 侧栏宽度：默认 256px，可拖 200~420，双击把手回默认 */
const SIDEBAR_W_KEY = "tiku.sidebarWidth";
const SIDEBAR_W_DEFAULT = 256;
const SIDEBAR_W_MIN = 200;
const SIDEBAR_W_MAX = 420;

function clampSidebarWidth(v: number): number {
  return Math.min(SIDEBAR_W_MAX, Math.max(SIDEBAR_W_MIN, Math.round(v)));
}

function readSidebarWidth(): number {
  const raw = Number(localStorage.getItem(SIDEBAR_W_KEY));
  return Number.isFinite(raw) && raw > 0 ? clampSidebarWidth(raw) : SIDEBAR_W_DEFAULT;
}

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
  notetypes,
  stats,
  selectedId,
  view,
  wrongCount,
  sprintCount,
  open,
  tags,
  activeTag,
  onSelect,
  onSelectWrong,
  onSelectSprint,
  onStatClick,
  onSelectTag,
  onTagContext,
  onCreateTag,
  onReorderTag,
  onCreateDeck,
  onDeckContext,
  onDeckRename,
  onMoveDeck,
  onReorderDeck,
  batchMode,
  batchIds,
  onBatchChange,
  onBatchCancel,
  onBatchDelete,
  tagBatchMode,
  tagBatchIds,
  onTagBatchChange,
  onTagBatchCancel,
  onTagBatchDelete,
  onToggleCollapse,
  onOpenBackup,
  onOpenCsv,
  onOpenPdf,
  onOpenReviewLog,
  onOpenShortcuts,
  onOpenTemplates,
  onOpenTrash,
  onClose,
}: Props) {
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState("");
  /** 正在拖的卡组 */
  const [dragId, setDragId] = useState<string | null>(null);
  /** 当前落点：卡组 id，或 ROOT_DROP */
  const [overId, setOverId] = useState<string | null>(null);
  /** 落点方式：插到目标前面（同级）还是成为目标的子组 */
  const [dropMode, setDropMode] = useState<"before" | "inside">("inside");
  /** 标签分区是否展开（纯界面状态，不落库） */
  const [tagsOpen, setTagsOpen] = useState(true);
  const [theme, setTheme] = useState<Theme>(readTheme);
  /** 侧栏宽度；拖拽时实时改，抬手才落 localStorage（免得每帧写一次） */
  const [width, setWidth] = useState<number>(readSidebarWidth);
  const widthRef = useRef(width);
  /** 设置面板：外观 / 快捷键 / 模板 / 数据导入都收在里面，侧栏底部只留一个入口 */
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [tagAdding, setTagAdding] = useState(false);
  const [tagDraft, setTagDraft] = useState("");
  /** 标签拖动与卡组拖动分开记，避免互相干扰 */
  const [tagDragId, setTagDragId] = useState<string | null>(null);
  const [tagOverId, setTagOverId] = useState<string | null>(null);
  /** 批量删除的起点；Shift 点、Ctrl 划选都从它开始 */
  const [batchAnchor, setBatchAnchor] = useState<string | null>(null);
  /** 按住 Ctrl 划选时鼠标是否按下 */
  const painting = useRef(false);
  /**
   * 划选时 mouseenter 可能连着来，等 React 重渲染会丢中间几行，
   * 所以这里即时记一份，父组件的状态只负责最终展示。
   */
  const batchDraft = useRef<Set<string>>(new Set(batchIds));
  batchDraft.current = new Set(batchIds);
  /** 标签批量删除的起点；Shift 点、Ctrl 划选都从它开始（与卡组批量分开记） */
  const [tagBatchAnchor, setTagBatchAnchor] = useState<string | null>(null);
  const tagPainting = useRef(false);
  const tagBatchDraft = useRef<Set<string>>(new Set(tagBatchIds));
  tagBatchDraft.current = new Set(tagBatchIds);

  /** 把拖动的标签插到目标位置之前，邻居按「已移除拖动项」的列表算 */
  function dropTag(targetId: string) {
    if (!tagDragId) return;
    const from = tags.findIndex((t) => t.id === tagDragId);
    if (from < 0 || targetId === tagDragId) {
      setTagDragId(null);
      setTagOverId(null);
      return;
    }
    const neighbors = reorderNeighbors(tags, tagDragId, targetId);
    if (neighbors) onReorderTag(tagDragId, neighbors.prev, neighbors.next);
    setTagDragId(null);
    setTagOverId(null);
  }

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

  /** 当前真实可见的顺序（折叠起来的子组不参与 Shift 范围） */
  const visibleDecks = useMemo(
    () => decks.filter((d) => !hidden.has(d.id)),
    [decks, hidden],
  );

  useEffect(() => {
    if (!batchMode && !tagBatchMode) {
      painting.current = false;
      tagPainting.current = false;
      return;
    }
    const onUp = () => {
      painting.current = false;
      tagPainting.current = false;
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (batchMode) onBatchCancel();
        else if (tagBatchMode) onTagBatchCancel();
      }
    };
    window.addEventListener("mouseup", onUp);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mouseup", onUp);
      window.removeEventListener("keydown", onKey);
    };
  }, [batchMode, tagBatchMode, onBatchCancel, onTagBatchCancel]);

  function addDeckRange(base: Set<string>, fromId: string, toId: string): Set<string> {
    const a = visibleDecks.findIndex((d) => d.id === fromId);
    const b = visibleDecks.findIndex((d) => d.id === toId);
    if (a < 0 || b < 0) return base;
    const [start, end] = a <= b ? [a, b] : [b, a];
    const next = new Set(base);
    for (let i = start; i <= end; i += 1) next.add(visibleDecks[i].id);
    return next;
  }

  function handleDeckClick(d: DeckNode, e: ReactMouseEvent<HTMLButtonElement>) {
    if (!batchMode) {
      onSelect(d.id);
      return;
    }
    const base = batchDraft.current;
    let next: Set<string>;
    if (e.shiftKey && batchAnchor) {
      next = addDeckRange(base, batchAnchor, d.id);
    } else {
      next = new Set(base);
      if (next.has(d.id)) next.delete(d.id);
      else next.add(d.id);
      setBatchAnchor(d.id);
    }
    batchDraft.current = next;
    onBatchChange(next);
  }

  /** 按住 Ctrl / ⌘ 按下鼠标开始划选；之后经过哪行就勾上哪行 */
  function handleDeckMouseDown(d: DeckNode, e: ReactMouseEvent<HTMLButtonElement>) {
    if (!batchMode || e.button !== 0) return;
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    painting.current = true;
    setBatchAnchor(d.id);
    const next = new Set(batchDraft.current);
    next.add(d.id);
    batchDraft.current = next;
    onBatchChange(next);
  }

  function handleDeckMouseEnter(d: DeckNode) {
    if (!batchMode || !painting.current) return;
    const base = batchDraft.current;
    if (base.has(d.id)) return;
    const next = new Set(base);
    next.add(d.id);
    batchDraft.current = next;
    onBatchChange(next);
  }

  /** Shift 选连续一段标签（标签是平铺列表，按当前显示顺序取下标） */
  function addTagRange(base: Set<string>, fromId: string, toId: string): Set<string> {
    const a = tags.findIndex((t) => t.id === fromId);
    const b = tags.findIndex((t) => t.id === toId);
    if (a < 0 || b < 0) return base;
    const [start, end] = a <= b ? [a, b] : [b, a];
    const next = new Set(base);
    for (let i = start; i <= end; i += 1) next.add(tags[i].id);
    return next;
  }

  function handleTagClick(t: TagStat, e: ReactMouseEvent<HTMLButtonElement>) {
    if (!tagBatchMode) {
      onSelectTag(activeTag === t.tag ? null : t.tag);
      return;
    }
    const base = tagBatchDraft.current;
    let next: Set<string>;
    if (e.shiftKey && tagBatchAnchor) {
      next = addTagRange(base, tagBatchAnchor, t.id);
    } else {
      next = new Set(base);
      if (next.has(t.id)) next.delete(t.id);
      else next.add(t.id);
      setTagBatchAnchor(t.id);
    }
    tagBatchDraft.current = next;
    onTagBatchChange(next);
  }

  /** 按住 Ctrl / ⌘ 按下开始划选标签 */
  function handleTagMouseDown(t: TagStat, e: ReactMouseEvent<HTMLButtonElement>) {
    if (!tagBatchMode || e.button !== 0) return;
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    tagPainting.current = true;
    setTagBatchAnchor(t.id);
    const next = new Set(tagBatchDraft.current);
    next.add(t.id);
    tagBatchDraft.current = next;
    onTagBatchChange(next);
  }

  function handleTagMouseEnter(t: TagStat) {
    if (!tagBatchMode || !tagPainting.current) return;
    const base = tagBatchDraft.current;
    if (base.has(t.id)) return;
    const next = new Set(base);
    next.add(t.id);
    tagBatchDraft.current = next;
    onTagBatchChange(next);
  }

  /**
   * 目标能不能放：不能放自己，也不能放自己的子孙——后者会把子树搬进它内部，
   * `path` 前缀互相包含，成一个永远收敛不了的环。后端也拦，这里只是为了给出
   * 「不可放置」的光标，别让人白拖一次。
   */
  const canDrop = (target: DeckNode) => canDropOn(dragDeck, target);

  function endDrag() {
    setDragId(null);
    setOverId(null);
    setDropMode("inside");
  }

  function submit() {
    const name = draft.trim();
    if (name) onCreateDeck(name);
    setDraft("");
    setAdding(false);
  }

  /**
   * 拖把手改宽度。用 window 上的 pointermove/pointerup 而不是把手自己的：
   * 拖快了指针会跑出那条 6px 的窄条，挂在把手上会丢事件。
   * 拖动期间给 body 挂 col-resize 并禁选，松手后摘掉。
   */
  function startResize(e: ReactPointerEvent) {
    e.preventDefault();
    const startX = e.clientX;
    const startW = widthRef.current;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";

    const onMove = (ev: PointerEvent) => {
      const next = clampSidebarWidth(startW + ev.clientX - startX);
      widthRef.current = next;
      setWidth(next);
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      localStorage.setItem(SIDEBAR_W_KEY, String(widthRef.current));
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }

  function resetWidth() {
    widthRef.current = SIDEBAR_W_DEFAULT;
    setWidth(SIDEBAR_W_DEFAULT);
    localStorage.setItem(SIDEBAR_W_KEY, String(SIDEBAR_W_DEFAULT));
  }

  return (
    <aside
      data-sidebar
      style={{ "--sb-w": `${width}px` } as React.CSSProperties}
      className={[
        "tiku-sidebar flex shrink-0 flex-col border-r border-line bg-surface",
        // 窄屏：覆盖式抽屉，默认收在屏幕左侧之外
        "fixed inset-y-0 left-0 z-30 w-72 max-w-[86vw] shadow-xl transition-transform duration-200 ease-out",
        open ? "translate-x-0" : "-translate-x-full",
        // 宽屏：回归常驻侧栏（宽度由 --sb-w 给，可拖）；用 relative 而不是 static，
        // 右边那条拖拽把手要绝对定位在里面
        "min-[900px]:relative min-[900px]:z-auto min-[900px]:max-w-none",
        "min-[900px]:translate-x-0 min-[900px]:shadow-none min-[900px]:transition-none",
      ].join(" ")}
    >
      {/* 拖拽改宽：只在常驻形态出现，抽屉形态不拖 */}
      <span
        data-sidebar-resize
        role="separator"
        aria-orientation="vertical"
        title="拖动调整侧栏宽度，双击恢复默认"
        onPointerDown={startResize}
        onDoubleClick={resetWidth}
        className="absolute inset-y-0 right-0 z-20 hidden w-1.5 cursor-col-resize min-[900px]:block hover:bg-accent/25 active:bg-accent/40"
      />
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

      {batchMode && (
        <div className="mx-2 mb-1 flex items-center gap-2 rounded-md border border-[#e3c4bb] bg-[#fdf2ee] px-2 py-1.5">
          <span className="shrink-0 text-[11.5px] font-medium text-[#8f3f2a]">
            已选 {batchIds.size} 个
          </span>
          <span className="min-w-0 flex-1 truncate text-[10.5px] text-[#8f3f2a]/70">
            Ctrl+拖动可划选
          </span>
          <button
            type="button"
            onClick={onBatchCancel}
            className="shrink-0 rounded border border-[#dcc0b6] px-1.5 py-0.5 text-[11px] text-[#8f3f2a] transition hover:bg-[#f8e6df]"
          >
            取消
          </button>
          <button
            type="button"
            onClick={onBatchDelete}
            disabled={batchIds.size === 0}
            className="shrink-0 rounded bg-[#a5472e] px-2 py-0.5 text-[11px] text-white transition hover:bg-[#8f3a26] disabled:opacity-40"
          >
            删除
          </button>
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

        <button
          onClick={onSelectSprint}
          title="近 7 天出错、且还没消化干净的题，按错误次数优先"
          data-sprint
          className={`flex w-full items-center justify-between gap-2 rounded-md px-3 py-1.5 text-left text-[13px] transition ${
            sprintCount > 0
              ? "text-[#8a5a2b] hover:bg-[#fbf3e8]"
              : "text-ink-soft hover:bg-black/[0.03]"
          }`}
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <Zap size={12} strokeWidth={2} className={sprintCount > 0 ? "text-[#b8732f]" : "opacity-60"} />
            <span className="truncate">7 天冲刺</span>
          </span>
          {sprintCount > 0 && (
            <span className="text-[11px] tabular-nums text-[#b8732f]">{sprintCount}</span>
          )}
        </button>

        {decks.map((d) => {
          if (hidden.has(d.id)) return null;
          const active = selectedId === d.id && view === "deck";
          const droppable = dragId ? canDrop(d) : false;
          const hasKids = withChildren.has(d.id);
          const checked = batchMode && batchIds.has(d.id);
          return (
            <button
              key={d.id}
              data-deck-id={d.id}
              data-deck-depth={d.depth}
              onClick={(e) => handleDeckClick(d, e)}
              onDoubleClick={batchMode ? undefined : () => onDeckRename(d)}
              onMouseDown={(e) => handleDeckMouseDown(d, e)}
              onMouseEnter={() => handleDeckMouseEnter(d)}
              onContextMenu={(e) => {
                e.preventDefault();
                onDeckContext(e, d);
              }}
              draggable={!batchMode}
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
                // 上沿 40% = 插到它前面（同级），其余 = 变成它的子卡组
                const rect = e.currentTarget.getBoundingClientRect();
                setDropMode(dropModeFor(e.clientY, rect));
                setOverId(d.id);
              }}
              onDrop={(e) => {
                if (!droppable) return;
                e.preventDefault();
                const id = dragId;
                const mode = dropMode;
                endDrag();
                if (!id) return;
                if (mode === "before") onReorderDeck(id, d.id);
                else onMoveDeck(id, d.id);
              }}
              title={
                batchMode
                  ? "点击勾选；Shift 点选范围；按住 Ctrl 拖动可连续划选"
                  : dragId && !droppable
                    ? "不能放到自己或自己的子卡组里"
                    : "双击改名；拖到行上沿插到它前面，拖到行中间变成它的子卡组"
              }
              className={`relative flex w-full items-center justify-between gap-2 rounded-md py-1.5 pr-3 text-[13px] transition ${
                checked
                  ? "bg-accent-soft text-accent ring-1 ring-inset ring-accent/30"
                  : overId === d.id && dropMode === "inside"
                    ? "bg-accent-soft text-accent ring-1 ring-inset ring-accent/40"
                    : active && !batchMode
                      ? "bg-accent-soft text-accent"
                      : "text-ink-soft hover:bg-black/[0.03]"
              } ${dragId === d.id ? "opacity-40" : ""} ${
                dragId && !droppable ? "cursor-no-drop" : ""
              }`}
              style={{ paddingLeft: 8 + d.depth * 14 }}
            >
              {overId === d.id && dropMode === "before" && (
                <span className="pointer-events-none absolute inset-x-1 top-0 h-[2px] rounded-full bg-accent" />
              )}
              <span className="flex min-w-0 items-center gap-1">
                {batchMode && (
                  <span
                    className={`grid h-3.5 w-3.5 shrink-0 place-items-center rounded-[3px] border ${
                      checked
                        ? "border-accent bg-accent text-white"
                        : "border-line bg-paper text-transparent"
                    }`}
                  >
                    <Check size={10} strokeWidth={3} />
                  </span>
                )}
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
              <span
                className="text-[11px] tabular-nums text-ink-faint"
                title={`直属 ${d.card_count} 张 · 含子组 ${d.total_card_count} 张`}
              >
                {d.total_card_count}
              </span>
            </button>
          );
        })}

        {decks.length === 0 && (
          <p className="px-2 py-3 text-[12px] leading-relaxed text-ink-faint">
            还没有卡组，点右上角 + 新建一个。
          </p>
        )}

        <div className="mt-2 border-t border-line/70 pt-1">
          <div className="flex items-center gap-1">
            <button
              onClick={() => setTagsOpen((v) => !v)}
              title={tagsOpen ? "收起标签" : "展开标签"}
              className="flex min-w-0 flex-1 items-center gap-1 rounded-md px-2 py-1.5 text-[11.5px] tracking-wide text-ink-faint transition hover:bg-black/[0.03] hover:text-ink-soft"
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

            {tagAdding ? (
              <input
                autoFocus
                value={tagDraft}
                data-tag-input
                onChange={(e) => setTagDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    const name = tagDraft.trim().replace(/^#/, "");
                    if (name) onCreateTag(name);
                    setTagDraft("");
                    setTagAdding(false);
                  }
                  if (e.key === "Escape") {
                    setTagDraft("");
                    setTagAdding(false);
                  }
                }}
                onBlur={() => {
                  setTagDraft("");
                  setTagAdding(false);
                }}
                placeholder="标签名"
                className="w-20 rounded border border-line bg-paper px-1.5 py-0.5 text-[11.5px] outline-none focus:border-[#c9c1b5]"
              />
            ) : (
              <button
                onClick={() => {
                  setTagsOpen(true);
                  setTagAdding(true);
                }}
                title="新建空标签"
                data-tag-add
                className="grid h-6 w-6 shrink-0 place-items-center rounded-md text-sm leading-none text-ink-faint transition hover:bg-accent-soft hover:text-accent"
              >
                +
              </button>
            )}
          </div>

          {tagBatchMode && (
            <div className="mx-1 mb-1 mt-1 flex items-center gap-2 rounded-md border border-[#e3c4bb] bg-[#fdf2ee] px-2 py-1.5">
              <span className="shrink-0 text-[11.5px] font-medium text-[#8f3f2a]">
                已选 {tagBatchIds.size} 个
              </span>
              <span className="min-w-0 flex-1 truncate text-[10.5px] text-[#8f3f2a]/70">
                Ctrl+拖动可划选
              </span>
              <button
                type="button"
                onClick={onTagBatchCancel}
                className="shrink-0 rounded border border-[#dcc0b6] px-1.5 py-0.5 text-[11px] text-[#8f3f2a] transition hover:bg-[#f8e6df]"
              >
                取消
              </button>
              <button
                type="button"
                onClick={onTagBatchDelete}
                disabled={tagBatchIds.size === 0}
                className="shrink-0 rounded bg-[#a5472e] px-2 py-0.5 text-[11px] text-white transition hover:bg-[#8f3a26] disabled:opacity-40"
              >
                删除
              </button>
            </div>
          )}

          {tagsOpen && (
            /* 不给标签单独开滚动条：整条侧栏一个滚动容器就够，
               两层滚动条并排出现会像图里那样「两侧各一根」。 */
            <div className="pb-1">
              {tags.map((t) => {
                const active = activeTag === t.tag;
                const over = tagOverId === t.id && tagDragId !== t.id;
                const checked = tagBatchMode && tagBatchIds.has(t.id);
                return (
                  <button
                    key={t.id}
                    data-tag={t.tag}
                    data-tag-id={t.id}
                    data-tag-color={t.color}
                    draggable={!tagBatchMode}
                    onClick={(e) => handleTagClick(t, e)}
                    onMouseDown={(e) => handleTagMouseDown(t, e)}
                    onMouseEnter={() => handleTagMouseEnter(t)}
                    onDragStart={(e) => {
                      setTagDragId(t.id);
                      e.dataTransfer.effectAllowed = "move";
                      e.dataTransfer.setData("text/plain", t.id);
                    }}
                    onDragEnd={() => {
                      setTagDragId(null);
                      setTagOverId(null);
                    }}
                    onDragOver={(e) => {
                      if (!tagDragId || tagDragId === t.id) return;
                      e.preventDefault();
                      e.dataTransfer.dropEffect = "move";
                      setTagOverId(t.id);
                    }}
                    onDrop={(e) => {
                      if (!tagDragId || tagDragId === t.id) return;
                      e.preventDefault();
                      dropTag(t.id);
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      onTagContext(e, t);
                    }}
                    title={
                      tagBatchMode
                        ? "点击勾选；Shift 点选范围；按住 Ctrl 拖动可连续划选"
                        : active
                          ? "再点一次取消筛选"
                          : `只看带 #${t.tag} 的卡片；可拖动排序`
                    }
                    className={`flex w-full items-center gap-1.5 rounded-md py-1 pl-3 pr-2 text-left text-[12.5px] transition ${
                      checked
                        ? "bg-accent-soft text-accent ring-1 ring-inset ring-accent/30"
                        : over
                          ? "bg-accent-soft ring-1 ring-inset ring-accent/40"
                          : active && !tagBatchMode
                            ? "bg-accent-soft text-accent"
                            : "text-ink-soft hover:bg-black/[0.03]"
                    } ${tagDragId === t.id ? "opacity-40" : ""}`}
                  >
                    {tagBatchMode && (
                      <span
                        className={`grid h-3.5 w-3.5 shrink-0 place-items-center rounded-[3px] border ${
                          checked
                            ? "border-accent bg-accent text-white"
                            : "border-line bg-paper text-transparent"
                        }`}
                      >
                        <Check size={10} strokeWidth={3} />
                      </span>
                    )}
                    {t.color ? (
                      <span
                        className="h-2.5 w-2.5 shrink-0 rounded-full ring-1 ring-black/10"
                        style={{ backgroundColor: t.color }}
                      />
                    ) : (
                      <Hash size={11} strokeWidth={2} className="shrink-0 opacity-60" />
                    )}
                    <span className="truncate">{t.tag}</span>
                    <span className="ml-auto shrink-0 text-[11px] tabular-nums text-ink-faint">
                      {t.count}
                    </span>
                  </button>
                );
              })}
              {tags.length === 0 && !tagAdding && (
                <p className="px-3 py-1.5 text-[11.5px] text-ink-faint">还没有标签，点 + 新建</p>
              )}
            </div>
          )}
        </div>
      </nav>

      <button
        onClick={onOpenReviewLog}
        title="查看历史复习记录"
        data-open-review-log
        className="mx-2 flex shrink-0 items-center gap-2 rounded-md px-3 py-1.5 text-[12px] text-ink-faint transition hover:bg-black/[0.03] hover:text-ink-soft"
      >
        <History size={13} strokeWidth={1.7} />
        复习记录
      </button>
      <button
        onClick={onOpenTrash}
        title="查看并恢复软删的卡组与卡片"
        data-open-trash
        className="mx-2 flex shrink-0 items-center gap-2 rounded-md px-3 py-1.5 text-[12px] text-ink-faint transition hover:bg-black/[0.03] hover:text-ink-soft"
      >
        <Trash2 size={13} strokeWidth={1.7} />
        回收站
      </button>
      <button
        onClick={() => setSettingsOpen(true)}
        title="外观、快捷键、模板与数据导入"
        data-open-settings
        className="mx-2 mb-2 flex shrink-0 items-center gap-2 rounded-md px-3 py-1.5 text-[12px] text-ink-faint transition hover:bg-black/[0.03] hover:text-ink-soft"
      >
        <Settings2 size={13} strokeWidth={1.7} />
        设置
      </button>

      <SettingsModal
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        decks={decks}
        notetypes={notetypes}
        theme={theme}
        onToggleTheme={() => {
          const next = theme === "dark" ? "light" : "dark";
          setTheme(next);
          applyTheme(next);
        }}
        onOpenShortcuts={onOpenShortcuts}
        onOpenTemplates={onOpenTemplates}
        onOpenBackup={onOpenBackup}
        onOpenCsv={onOpenCsv}
        onOpenPdf={onOpenPdf}
      />
    </aside>
  );
}
