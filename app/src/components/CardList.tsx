import { Check, CirclePause, CirclePlay, Clock, Dices, FolderInput, LayoutGrid, Layers, List, Menu, Play, Search, Tag, Trash2, X } from "lucide-react";
import {
  useMemo,
  useRef,
  useState,
  useEffect,
  type DragEvent as ReactDragEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { valueToPreviewSegments } from "../editor/serialize";
import { useMediaUrl } from "../lib/media";
import { splitByTokens } from "../lib/searchHighlight";
import type { CardSummary, DeckNode, NotetypeInfo, ReviewQuota, TagStat } from "../types";
import { api } from "../api";
import { stateLabel, stateTone } from "../utils";
import { Formula } from "./ContentView";

interface Props {
  cards: CardSummary[];
  deckName: string | null;
  /** 用来判断每张卡该拿哪个字段做预览（模板 order 最小的那个） */
  notetypes?: NotetypeInfo[];
  loading: boolean;
  onNewCard: () => void;
  onOpenNav: () => void;
  onCardContext: (e: ReactMouseEvent, card: CardSummary) => void;
  /** 单击卡片：打开查看界面（不再只是右键才能操作） */
  onCardOpen: (card: CardSummary) => void;
  query: string;
  onQueryChange: (value: string) => void;
  /** 防抖等待中，用于占位文案 */
  searching: boolean;
  quota: ReviewQuota | null;
  onStartReview: () => void;
  /** 随机测验：n 为抽取张数；deckIds 为勾选的卡组（各含子组），空 = 全库 */
  onStartQuiz?: (n: number, deckIds: string[] | null) => void;
  /** 卡组树（测验面板的勾选列表用），扁平按深度排好 */
  decks?: DeckNode[];
  /** 当前选中的卡组：打开测验面板时默认勾上它 */
  selectedDeckId?: string | null;
  /** wrong = 错题集视图：不显示新建按钮，主按钮改为巩固 */
  variant?: "deck" | "wrong";
  /** 错题视图下每张卡的错误次数，key = card.id */
  wrongCounts?: Record<string, number>;
  /** 错题视图下待巩固的复习单元总数 */
  wrongTotal?: number;
  onStartConsolidate?: () => void;
  /** 允许拖拽排序。只在选中具体卡组、非搜索态时为真 */
  reorderable?: boolean;
  onReorder?: (cardId: string, prevId: string | null, nextId: string | null) => void;
  /** 键盘导航当前高亮的卡片 */
  activeId?: string | null;
  /** 空白区域右键（新建卡片 / 刷新） */
  onBlankContext?: (e: ReactMouseEvent) => void;
  /** 多选集合：非空即进入批量模式 */
  selected?: Set<string>;
  /** 点卡片时按下 Ctrl/Cmd 或 Shift：交给上层决定怎么改选择集 */
  onToggleSelect?: (card: CardSummary, shift: boolean) => void;
  onClearSelection?: () => void;
  /** 底部操作条的四个动作 */
  onBatchAction?: (action: "move" | "tag" | "suspend" | "delete") => void;
  /** 搜索命中高亮用的 token（由后端按 jieba 切好） */
  tokens?: string[];
  /** 主查询无结果，后端已放宽为单字匹配 */
  searchDegraded?: boolean;
  /** 最近搜过的词，输入框聚焦且为空时列出 */
  history?: string[];
  onPickHistory?: (query: string) => void;
  onRemoveHistory?: (query: string) => void;
  onClearHistory?: () => void;
  /** 按标签 / 类型筛选（null = 不限），搜索与列表都吃这两个 */
  filterTag?: string | null;
  filterType?: string | null;
  onFilterTag?: (tag: string | null) => void;
  onFilterType?: (type: string | null) => void;
  /** 列表排序（manual / due / created / updated / wrong / difficulty），null = 手排 */
  sort?: string;
  onSort?: (sort: string) => void;
  tags?: TagStat[];
}

const typeTone: Record<string, string> = {
  QA: "bg-[#eef2f7] text-[#5a7184]",
  NOTE: "bg-[#f2f0ec] text-[#6f6a60]",
  CHOICE: "bg-[#f3eef7] text-[#6d5a80]",
  CLOZE: "bg-[#eef4f2] text-[#4c7a6f]",
};

// 卡片左侧的细色条，与类型徽标同色系但更实，给列表一个视觉锚点
const typeBar: Record<string, string> = {
  QA: "bg-[#9fb4c6]",
  NOTE: "bg-[#c2b8a4]",
  CHOICE: "bg-[#b7a6c9]",
  CLOZE: "bg-[#94b8ab]",
};

/**
 * 列表里的一行摘要。公式走 MathJax（结果有缓存，几十张卡也不卡），
 * 图片给一个压小的缩略图——看得出「这里有张图」，又不把行高撑开。
 */
function PreviewImage({ asset, alt }: { asset: string; alt: string }) {
  const url = useMediaUrl(asset);
  if (!url) {
    return (
      <span className="mx-0.5 rounded bg-black/[0.04] px-1 text-[12px] text-ink-soft">
        〔图{alt ? `：${alt}` : ""}〕
      </span>
    );
  }
  return (
    <img
      src={url}
      alt={alt}
      title={alt}
      loading="lazy"
      // 高度压到两行文字左右，宽度按原图比例、封顶 7em：
      // 不裁切，整张图缩进来才认得出是什么；行高也稳
      className="mx-0.5 inline-block h-[2.2em] max-w-[7em] rounded-[3px] border border-line/80 bg-white align-middle object-contain"
    />
  );
}

/** 命中处涂一层暖黄，跟纸底色系一致；mark 默认那抹荧光黄太刺眼 */
function Hit({ text, tokens }: { text: string; tokens?: string[] }) {
  if (!tokens || tokens.length === 0) return <>{text}</>;
  return (
    <>
      {splitByTokens(text, tokens).map((s, i) =>
        s.hit ? (
          <mark key={i} className="rounded-[2px] bg-[#f6e6b8] px-px text-ink">
            {s.text}
          </mark>
        ) : (
          <span key={i}>{s.text}</span>
        ),
      )}
    </>
  );
}

function PreviewLine({ value, tokens }: { value: unknown; tokens?: string[] }) {
  const segs = useMemo(() => valueToPreviewSegments(value, 120), [value]);
  if (segs.length === 0) return <>（空卡片）</>;

  return (
    <>
      {segs.map((s, i) => {
        const key = `${i}-${s.kind}`;
        if (s.kind === "text") return <Hit key={key} text={s.text} tokens={tokens} />;
        if (s.kind === "math") {
          return (
            <span key={key} className="tiku-preview-math">
              <Formula latex={s.latex} display={false} compact />
            </span>
          );
        }
        return <PreviewImage key={key} asset={s.asset} alt={s.alt} />;
      })}
    </>
  );
}

export function CardList({
  cards,
  deckName,
  notetypes,
  loading,
  onNewCard,
  onOpenNav,
  onCardContext,
  onCardOpen,
  query,
  onQueryChange,
  searching,
  quota,
  onStartReview,
  onStartQuiz,
  decks = [],
  selectedDeckId = null,
  variant = "deck",
  wrongCounts,
  wrongTotal = 0,
  onStartConsolidate,
  reorderable = false,
  onReorder,
  activeId = null,
  onBlankContext,
  selected,
  onToggleSelect,
  onClearSelection,
  onBatchAction,
  tokens = [],
  searchDegraded = false,
  history = [],
  onPickHistory,
  onRemoveHistory,
  onClearHistory,
  filterTag = null,
  filterType = null,
  onFilterTag,
  onFilterType,
  sort = "manual",
  onSort,
  tags = [],
}: Props) {
  const searchMode = query.trim().length > 0;
  const picking = (selected?.size ?? 0) > 0;
  /** 选中的卡是否全都已暂停：决定批量条上那颗按钮是「暂停」还是「取消暂停」 */
  const allPickedSuspended =
    picking && cards.every((c) => !selected?.has(c.id) || c.suspended);
  /** 输入框聚焦且还没输入时展示历史 */
  const [histOpen, setHistOpen] = useState(false);
  const [quizOpen, setQuizOpen] = useState(false);
  /** 测验勾选的卡组。空集 = 全库；打开面板时以当前选中卡组为初始勾选 */
  const [quizSel, setQuizSel] = useState<Set<string>>(new Set());
  /** 所选卡组池子里有多少张卡（后端现算，含子树、按勾选取并集） */
  const [quizPool, setQuizPool] = useState<number | null>(null);
  const blurTimer = useRef<number | null>(null);
  /** 列表 / 网格视图，记在本机（纯观感偏好，不进库） */
  const [cardView, setCardView] = useState<"list" | "grid">(() => {
    try {
      return localStorage.getItem("tiku.cardView") === "grid" ? "grid" : "list";
    } catch {
      return "list";
    }
  });
  function changeCardView(v: "list" | "grid") {
    setCardView(v);
    try {
      localStorage.setItem("tiku.cardView", v);
    } catch {
      /* 隐私模式写不了就只在本轮生效 */
    }
  }
  // 上限只是「今天还能学多少」，库里真有多少要看 available。
  // 以前两个数直接相加，界面上就出现了「共 8 张 · 待新学 19 · 待复习 100」这种假数。
  const newShown = quota ? Math.min(quota.new_left, quota.new_available) : 0;
  const reviewShown = quota ? Math.min(quota.review_left, quota.review_available) : 0;
  const todo = newShown + reviewShown;
  const isWrong = variant === "wrong";

  // 打开测验面板时以当前选中卡组为初始勾选；全库视图则全不勾 = 全库
  useEffect(() => {
    if (!quizOpen) return;
    setQuizSel(new Set(selectedDeckId ? [selectedDeckId] : []));
  }, [quizOpen, selectedDeckId]);

  // 勾选变化即刷新池子计数（面板内操作频率低，不防抖）
  useEffect(() => {
    if (!quizOpen) return;
    let alive = true;
    setQuizPool(null);
    api
      .quizPoolCount(quizSel.size ? [...quizSel] : null)
      .then((n) => {
        if (alive) setQuizPool(n);
      })
      .catch(() => {
        if (alive) setQuizPool(null);
      });
    return () => {
      alive = false;
    };
  }, [quizOpen, quizSel]);

  const [dragId, setDragId] = useState<string | null>(null);
  const [dropAt, setDropAt] = useState<{ id: string; before: boolean } | null>(null);

  /** 每个模板「正面字段」的名字，列表预览用 */
  const frontField = useMemo(() => {
    const map: Record<string, string> = {};
    for (const n of notetypes ?? []) {
      const first = [...n.fields].sort((a, b) => a.order - b.order)[0];
      if (first) map[n.id] = first.name;
    }
    return map;
  }, [notetypes]);

  /** 题型下拉的选项：按 type 去重，显示模板名（问答 / 填空 / 选择题 / 笔记） */
  const typeOptions = useMemo(() => {
    const seen = new Map<string, string>();
    for (const n of notetypes ?? []) if (!seen.has(n.type)) seen.set(n.type, n.name);
    return [...seen.entries()];
  }, [notetypes]);

  // 键盘选中换行时把它带进可视区，长列表才不会「选中了但看不见」
  useEffect(() => {
    if (!activeId) return;
    document
      .querySelector(`[data-card-id="${activeId}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [activeId]);

  function resetDrag() {
    setDragId(null);
    setDropAt(null);
  }

  function handleDragOver(e: ReactDragEvent<HTMLLIElement>, card: CardSummary) {
    if (!dragId || dragId === card.id) return;
    e.preventDefault();
    const rect = e.currentTarget.getBoundingClientRect();
    const before = e.clientY < rect.top + rect.height / 2;
    if (!dropAt || dropAt.id !== card.id || dropAt.before !== before) {
      setDropAt({ id: card.id, before });
    }
  }

  function handleDrop(e: ReactDragEvent<HTMLLIElement>) {
    e.preventDefault();
    if (!dragId || !dropAt || !onReorder) {
      resetDrag();
      return;
    }
    // 目标位置按「移除拖拽项之后」的列表算，避免自己算自己
    const without = cards.filter((c) => c.id !== dragId);
    const idx = without.findIndex((c) => c.id === dropAt.id);
    if (idx < 0) {
      resetDrag();
      return;
    }
    const insertAt = dropAt.before ? idx : idx + 1;
    const from = cards.findIndex((c) => c.id === dragId);
    // 插回原位不必打扰后端（移除自己后，原位置就是 without 里的 from）
    if (insertAt !== from) {
      const prev = without[insertAt - 1]?.id ?? null;
      const next = without[insertAt]?.id ?? null;
      onReorder(dragId, prev, next);
    }
    resetDrag();
  }

  return (
    <main className="flex min-h-0 flex-1 flex-col">
      <header className="flex items-center gap-3 border-b border-line px-4 py-3 min-[900px]:px-6">
        <button
          onClick={onOpenNav}
          title="卡组"
          className="grid h-8 w-8 shrink-0 place-items-center rounded-md text-ink-soft transition hover:bg-black/[0.04] min-[900px]:hidden"
        >
          <Menu size={17} strokeWidth={1.8} />
        </button>
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-[15px] font-medium tracking-wide">
            {searchMode
              ? `搜索「${query.trim()}」`
              : isWrong
                ? `错题集${deckName ? ` · ${deckName}` : ""}`
                : (deckName ?? "全部卡片")}
          </h1>
          <p className="text-[12px] text-ink-faint">
            {searching || loading
              ? "加载中…"
              : searchMode
                ? `${cards.length} 条结果`
                : isWrong
                  ? `${cards.length} 张卡片 · ${wrongTotal} 个复习单元待巩固`
                  : quota
                    ? `待新学 ${newShown} · 待复习 ${reviewShown} · 共 ${cards.length} 张`
                    : `${cards.length} 张卡片`}
          </p>
        </div>
        {isWrong ? (
          <button
            onClick={onStartConsolidate}
            disabled={wrongTotal === 0}
            title={wrongTotal === 0 ? "错题已经消化干净" : "按错误次数从多到少逐个巩固"}
            className="flex shrink-0 items-center gap-1.5 rounded-md bg-[#8a6b4f] px-3 py-1.5 text-[12px] text-white transition hover:brightness-95 disabled:opacity-40 disabled:hover:brightness-100"
          >
            <Play size={12} strokeWidth={2.2} fill="currentColor" />
            巩固
            {wrongTotal > 0 && <span className="tabular-nums opacity-80">{wrongTotal}</span>}
          </button>
        ) : (
          <>
            <button
              onClick={onStartReview}
              disabled={todo === 0}
              title={todo === 0 ? "今天的新卡和复习都清空了" : "开始今天的学习"}
              className="flex shrink-0 items-center gap-1.5 rounded-md bg-accent px-3 py-1.5 text-[12px] text-white transition hover:brightness-95 disabled:opacity-40 disabled:hover:brightness-100"
            >
              <Play size={12} strokeWidth={2.2} fill="currentColor" />
              学习
              {todo > 0 && <span className="tabular-nums opacity-80">{todo}</span>}
            </button>
            {onStartQuiz && (
              <div className="relative shrink-0">
                <button
                  onClick={() => setQuizOpen((v) => !v)}
                  title="无视限额与到期日，从当前范围随机抽几张卡练一练"
                  className="flex items-center gap-1.5 rounded-md border border-line px-3 py-1.5 text-[12px] text-ink-soft transition hover:border-[#d8cfc2] hover:text-ink"
                >
                  <Dices size={12} strokeWidth={2} />
                  测验
                </button>
                {quizOpen && (
                  <>
                    {/* 遮罩：点外面收起 */}
                    <div className="fixed inset-0 z-10" onClick={() => setQuizOpen(false)} />
                    <div className="absolute right-0 top-full z-20 mt-1.5 w-72 rounded-lg border border-line bg-surface p-2.5 shadow-lg">
                      <p className="px-0.5 pb-1.5 text-[11px] leading-relaxed text-ink-faint">
                        抽卡测验 · 勾选要出题的卡组（父组含子组），都不勾 = 全部卡片
                      </p>
                      <div className="max-h-44 overflow-y-auto rounded-md border border-line/70">
                        {decks.map((d) => (
                          <label
                            key={d.id}
                            className="flex cursor-pointer items-center gap-2 py-1 pr-2 text-[12px] text-ink-soft transition hover:bg-black/[0.03] hover:text-ink"
                            style={{ paddingLeft: 8 + d.depth * 14 }}
                          >
                            <input
                              type="checkbox"
                              className="shrink-0 accent-[var(--color-accent,#b8452f)]"
                              checked={quizSel.has(d.id)}
                              onChange={() =>
                                setQuizSel((s) => {
                                  const next = new Set(s);
                                  if (next.has(d.id)) next.delete(d.id);
                                  else next.add(d.id);
                                  return next;
                                })
                              }
                            />
                            <span className="truncate">{d.name}</span>
                            <span className="ml-auto shrink-0 text-[10.5px] tabular-nums text-ink-faint">
                              {d.card_count}
                            </span>
                          </label>
                        ))}
                      </div>
                      <div className="mt-2 flex items-center justify-between px-0.5">
                        <span className="text-[11px] tabular-nums text-ink-faint">
                          {quizPool === null ? "统计中…" : `可选 ${quizPool} 张`}
                        </span>
                        <div className="flex gap-1">
                          {[10, 20, 30, 50].map((n) => (
                            <button
                              key={n}
                              onClick={() => {
                                setQuizOpen(false);
                                onStartQuiz(n, quizSel.size ? [...quizSel] : null);
                              }}
                              title={
                                quizPool !== null && quizPool < n
                                  ? `池子里只有 ${quizPool} 张，会全出`
                                  : `随机抽 ${n} 张`
                              }
                              className="rounded border border-line px-2 py-1 text-[11.5px] tabular-nums text-ink-soft transition hover:border-[#d8cfc2] hover:text-ink"
                            >
                              {n}
                            </button>
                          ))}
                        </div>
                      </div>
                    </div>
                  </>
                )}
              </div>
            )}
            <button
              onClick={onNewCard}
              className="shrink-0 rounded-md border border-line px-3 py-1.5 text-[12px] text-ink-soft transition hover:border-[#d8cfc2] hover:text-ink"
            >
              新建卡片
            </button>
          </>
        )}
      </header>

      {quota && !searchMode && !isWrong && (
        <div
          data-daily-stats
          className="flex items-center gap-3 border-b border-line/70 px-4 py-1.5 text-[11.5px] text-ink-faint min-[900px]:px-6"
        >
          <span>今日新学 <b className="font-medium tabular-nums text-ink-mid">{quota.new_done}</b></span>
          <span className="text-line">·</span>
          <span>今日复习 <b className="font-medium tabular-nums text-ink-mid">{quota.review_done}</b></span>
          <span className="text-line">·</span>
          <span title="断签后从 0 重新计算">连续打卡 <b className="font-medium tabular-nums text-accent">{quota.study_streak}</b> 天</span>
          <span className="text-line">·</span>
          <span title="所有有学习记录的日子，不受断签影响">累计学习 <b className="font-medium tabular-nums text-ink-mid">{quota.total_study_days}</b> 天</span>
        </div>
      )}

      <div className="relative border-b border-line/70">
        <div className="flex items-center gap-2 px-4 py-2 min-[900px]:px-6">
          <Search size={14} strokeWidth={1.8} className="shrink-0 text-ink-faint" />
          <input
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            onFocus={() => {
              if (blurTimer.current) window.clearTimeout(blurTimer.current);
              setHistOpen(true);
            }}
            onBlur={() => {
              // 稍等一下再关：不然点历史项时面板先消失，click 落空
              blurTimer.current = window.setTimeout(() => setHistOpen(false), 120);
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                onQueryChange("");
                setHistOpen(false);
              }
            }}
            placeholder="搜索卡片内容或标签"
            className="min-w-0 flex-1 bg-transparent text-[13px] text-ink outline-none placeholder:text-ink-faint"
          />
          {searchMode && (
            <button
              onClick={() => onQueryChange("")}
              title="清除搜索"
              className="grid h-5 w-5 shrink-0 place-items-center rounded-full text-ink-faint transition hover:bg-black/[0.05] hover:text-ink-soft"
            >
              <X size={13} strokeWidth={2} />
            </button>
          )}

          {!isWrong && (
            <div className="flex shrink-0 items-center gap-1">
              {/* 视图切换：列表（一行一张，信息全）/ 网格（拼图式，扫得快） */}
              <div className="mr-1 flex items-center rounded border border-line p-0.5" role="group" aria-label="视图切换">
                <button
                  onClick={() => changeCardView("list")}
                  title="列表视图"
                  data-view-mode="list"
                  aria-pressed={cardView === "list"}
                  className={`grid h-5 w-5 place-items-center rounded transition ${
                    cardView === "list" ? "bg-ink text-paper" : "text-ink-faint hover:text-ink-soft"
                  }`}
                >
                  <List size={12} strokeWidth={2} />
                </button>
                <button
                  onClick={() => changeCardView("grid")}
                  title="网格视图"
                  data-view-mode="grid"
                  aria-pressed={cardView === "grid"}
                  className={`grid h-5 w-5 place-items-center rounded transition ${
                    cardView === "grid" ? "bg-ink text-paper" : "text-ink-faint hover:text-ink-soft"
                  }`}
                >
                  <LayoutGrid size={12} strokeWidth={2} />
                </button>
              </div>
              <select
                value={filterType ?? ""}
                onChange={(e) => onFilterType?.(e.target.value || null)}
                title="按题型筛选"
                data-filter-type
                className={`rounded border bg-transparent px-1 py-0.5 text-[11.5px] outline-none transition ${
                  filterType
                    ? "border-accent/50 text-accent"
                    : "border-line text-ink-soft hover:border-[#d8cfc2]"
                }`}
              >
                <option value="">全部题型</option>
                {typeOptions.map(([type, name]) => (
                  <option key={type} value={type}>
                    {name}
                  </option>
                ))}
              </select>

              <select
                value={filterTag ?? ""}
                onChange={(e) => onFilterTag?.(e.target.value || null)}
                title="按标签筛选"
                data-filter-tag
                className={`max-w-[9em] rounded border bg-transparent px-1 py-0.5 text-[11.5px] outline-none transition ${
                  filterTag
                    ? "border-accent/50 text-accent"
                    : "border-line text-ink-soft hover:border-[#d8cfc2]"
                }`}
              >
                <option value="">全部标签</option>
                {tags.map((t) => (
                  <option key={t.tag} value={t.tag}>
                    #{t.tag}（{t.count}）
                  </option>
                ))}
              </select>

              {/* 排序：非手排会禁用拖拽，避免「拖着拖着顺序又跳回去」 */}
              <select
                value={sort ?? "manual"}
                onChange={(e) => onSort?.(e.target.value)}
                title={sort && sort !== "manual" ? "当前按此排序，拖拽排序已停用" : "列表排序"}
                data-sort
                className={`rounded border bg-transparent px-1 py-0.5 text-[11.5px] outline-none transition ${
                  sort && sort !== "manual"
                    ? "border-accent/50 text-accent"
                    : "border-line text-ink-soft hover:border-[#d8cfc2]"
                }`}
              >
                <option value="manual">手动顺序</option>
                <option value="due">按到期日</option>
                <option value="created">按创建时间</option>
                <option value="updated">按更新时间</option>
                <option value="wrong">按错误次数</option>
                <option value="difficulty">按难度（易→难）</option>
              </select>
            </div>
          )}
        </div>

        {searchMode && searchDegraded && !searching && (
          <div
            data-search-degraded
            className="border-b border-[#e6d9c8] bg-[#fbf7f1] px-4 py-1.5 text-[11.5px] text-[#8a6b4f] min-[900px]:px-6"
          >
            没找到包含整个词的结果，已放宽为单字匹配；结果可能比预期更宽泛。
          </div>
        )}

        {/* 历史面板：只在「聚焦 + 还没输入」时出现，输入后立刻让位给结果 */}
        {histOpen && !searchMode && !isWrong && history.length > 0 && (
          <div className="absolute inset-x-4 top-full z-30 mt-1 overflow-hidden rounded-lg border border-line bg-surface shadow-xl min-[900px]:inset-x-6">
            <div className="flex items-center justify-between px-3 py-1.5 text-[11px] text-ink-faint">
              <span className="flex items-center gap-1">
                <Clock size={11} strokeWidth={1.8} />
                最近搜索
              </span>
              <button
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => onClearHistory?.()}
                className="rounded px-1 transition hover:text-ink-soft"
              >
                清空
              </button>
            </div>
            {history.map((h) => (
              <div key={h} className="group flex items-center gap-1 px-1">
                <button
                  data-history={h}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    onPickHistory?.(h);
                    setHistOpen(false);
                  }}
                  className="min-w-0 flex-1 truncate rounded px-2 py-1 text-left text-[12.5px] text-ink-soft transition hover:bg-black/[0.04] hover:text-ink"
                >
                  {h}
                </button>
                <button
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => onRemoveHistory?.(h)}
                  title="删掉这条"
                  className="grid h-5 w-5 shrink-0 place-items-center rounded text-ink-faint opacity-0 transition hover:bg-black/[0.05] group-hover:opacity-100"
                >
                  <X size={11} strokeWidth={2} />
                </button>
              </div>
            ))}
          </div>
        )}

        {/* 当前筛选条件：两个下拉本身就能看出来，但选中后给一个可点的「×」更省事 */}
        {!isWrong && (filterType || filterTag) && (
          <div className="flex flex-wrap items-center gap-1.5 px-4 pb-2 min-[900px]:px-6">
            {filterType && (
              <button
                onClick={() => onFilterType?.(null)}
                className="flex items-center gap-1 rounded-full bg-accent-soft px-2 py-0.5 text-[11.5px] text-accent transition hover:brightness-95"
              >
                {typeOptions.find(([t]) => t === filterType)?.[1] ?? filterType}
                <X size={10} strokeWidth={2.4} />
              </button>
            )}
            {filterTag && (
              <button
                onClick={() => onFilterTag?.(null)}
                className="flex items-center gap-1 rounded-full bg-accent-soft px-2 py-0.5 text-[11.5px] text-accent transition hover:brightness-95"
              >
                #{filterTag}
                <X size={10} strokeWidth={2.4} />
              </button>
            )}
          </div>
        )}
      </div>

      <div
        onContextMenu={(e) => {
          // 只在空白处（不是卡片、不是按钮）弹菜单
          if ((e.target as HTMLElement).closest("[data-card-id]")) return;
          e.preventDefault();
          onBlankContext?.(e);
        }}
        className="min-h-0 flex-1 overflow-y-auto bg-[linear-gradient(180deg,#f6f2ec_0%,#faf8f5_140px)] px-3 py-3 min-[900px]:px-6 min-[900px]:py-4"
      >
        {cards.length === 0 && !loading ? (
          <div className="grid place-items-center py-20 text-center">
            <Layers size={26} strokeWidth={1.3} className="mb-3 text-[#c8c1b6]" />
            <p className="text-[13px] text-ink-faint">
              {searchMode
                ? "没有找到匹配的卡片。试试更短的词。"
                : isWrong
                  ? "这个范围里没有错题。答错过的卡片会自动收进来。"
                  : "这里还是空的。先建个卡组，再往里面放卡片。"}
            </p>
          </div>
        ) : (
          <ul
            className={
              cardView === "grid"
                ? "grid gap-2.5 grid-cols-[repeat(auto-fill,minmax(210px,1fr))]"
                : "grid gap-2.5"
            }
          >
            {cards.map((c) => {
              const picked = selected?.has(c.id) ?? false;
              return (
              <li
                key={c.id}
                data-card-id={c.id}
                draggable={reorderable && cardView === "list"}
                onDragStart={(e) => {
                  if (!reorderable) return;
                  setDragId(c.id);
                  e.dataTransfer.effectAllowed = "move";
                  e.dataTransfer.setData("text/plain", c.id);
                }}
                onDragOver={(e) => handleDragOver(e, c)}
                onDrop={handleDrop}
                onDragEnd={resetDrag}
                onClick={(e) => {
                  // 拖动结束时也会补一个 click，别把拖拽当成打开
                  if (dragId) return;
                  // 批量模式里单击就是勾选/取消，不再打开详情；
                  // 平时带 Ctrl/Cmd 或 Shift 单击才进多选。
                  if (picking || e.ctrlKey || e.metaKey || e.shiftKey) {
                    e.preventDefault();
                    onToggleSelect?.(c, e.shiftKey);
                    return;
                  }
                  onCardOpen(c);
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  onCardContext(e, c);
                }}
                className={`group relative overflow-hidden rounded-lg border py-2.5 pl-3.5 pr-3 transition min-[900px]:pl-4 min-[900px]:pr-4 ${
                  picked
                    ? "border-accent/50 bg-accent-soft/40 ring-1 ring-inset ring-accent/25"
                    : activeId === c.id
                      ? "border-[#c9b9a3] bg-surface shadow-[0_2px_10px_rgba(34,37,42,0.09)]"
                      : "border-line bg-surface hover:border-[#d8cfc2] hover:shadow-[0_2px_8px_rgba(34,37,42,0.055)]"
                } ${reorderable && cardView === "list" ? "cursor-grab active:cursor-grabbing" : ""} ${
                  dragId === c.id ? "opacity-40" : ""
                }`}
              >
                {dropAt?.id === c.id && (
                  <span
                    className={`pointer-events-none absolute inset-x-0 z-10 h-[2px] bg-accent ${
                      dropAt.before ? "top-0" : "bottom-0"
                    }`}
                  />
                )}
                <span
                  className={`absolute inset-y-0 left-0 w-[2.5px] ${
                    typeBar[c.notetype_type] ?? "bg-[#d5cec2]"
                  }`}
                />
                <div className={cardView === "grid" ? "flex flex-wrap items-start gap-1.5" : "flex items-start gap-2.5"}>
                  {(picking || picked) && (
                    <span
                      data-batch-check
                      className={`mt-0.5 grid h-4 w-4 shrink-0 place-items-center rounded-full border transition ${
                        picked
                          ? "border-accent bg-accent text-white"
                          : "border-[#cfc7ba] bg-surface text-transparent"
                      }`}
                    >
                      <Check size={10} strokeWidth={3.2} />
                    </span>
                  )}
                  <span
                    className={`mt-0.5 shrink-0 rounded px-1.5 py-0.5 text-[11px] tracking-wide ${
                      typeTone[c.notetype_type] ?? "bg-[#f2f0ec] text-[#6f6a60]"
                    }`}
                  >
                    {c.notetype_name}
                  </span>
                  <p
                    className={
                      cardView === "grid"
                        ? "order-last mt-0.5 w-full min-w-0 break-words text-[13px] leading-relaxed text-ink line-clamp-6"
                        : "min-w-0 flex-1 break-words text-[13.5px] leading-relaxed text-ink"
                    }
                  >
                    <PreviewLine
                      tokens={searchMode ? tokens : undefined}
                      value={
                        frontField[c.notetype_id] in c.fields
                          ? c.fields[frontField[c.notetype_id]]
                          : Object.values(c.fields ?? {})[0]
                      }
                    />
                  </p>
                  {wrongCounts?.[c.id] ? (
                    <span className="shrink-0 rounded bg-[#f8efe6] px-1.5 py-0.5 text-[11px] text-[#9a6b3a]">
                      错 {wrongCounts[c.id]} 次
                    </span>
                  ) : null}
                  {c.state && (
                    <span
                      className={`shrink-0 rounded px-1.5 py-0.5 text-[11px] ${
                        stateTone[c.state] ?? "bg-[#f2f0ec] text-[#6f6a60]"
                      }`}
                    >
                      {stateLabel[c.state] ?? c.state}
                    </span>
                  )}
                  {c.suspended && (
                    <span
                      title="已暂停：不进复习队列，到期日保留"
                      className="flex shrink-0 items-center gap-0.5 rounded bg-[#efe9df] px-1.5 py-0.5 text-[11px] text-[#8a7c66]"
                    >
                      <CirclePause size={9} strokeWidth={2} />
                      已暂停
                    </span>
                  )}
                </div>

                {c.tags.length > 0 && (
                  <div
                    className={`mt-1.5 flex flex-wrap gap-1 ${
                      cardView === "grid" ? "" : picking ? "pl-[80px]" : "pl-[54px]"
                    }`}
                  >
                    {c.tags.map((t) => (
                      <span
                        key={t}
                        className="rounded bg-black/[0.035] px-1.5 py-0.5 text-[11px] text-ink-soft"
                      >
                        #{t}
                      </span>
                    ))}
                  </div>
                )}
              </li>
              );
            })}
          </ul>
        )}
      </div>

      {/* 批量操作条：多选后才出现，固定在列表底部，不随滚动跑掉 */}
      {picking && (
        <div
          data-batch-bar
          className="flex shrink-0 items-center gap-2 border-t border-line bg-surface px-4 py-2.5 min-[900px]:px-6"
        >
          <span className="text-[12px] text-ink-soft">
            已选 <span className="font-semibold tabular-nums text-ink">{selected?.size}</span> 张
          </span>
          <button
            onClick={onClearSelection}
            title="退出多选（Esc）"
            className="rounded-md px-2 py-1 text-[12px] text-ink-faint transition hover:bg-black/[0.04] hover:text-ink-soft"
          >
            取消
          </button>

          <div className="ml-auto flex items-center gap-1.5">
            <button
              onClick={() => onBatchAction?.("move")}
              className="flex items-center gap-1.5 rounded-md border border-line px-2.5 py-1 text-[12px] text-ink-soft transition hover:border-[#d8cfc2] hover:text-ink"
            >
              <FolderInput size={12} strokeWidth={1.8} />
              移动到
            </button>
            <button
              onClick={() => onBatchAction?.("tag")}
              className="flex items-center gap-1.5 rounded-md border border-line px-2.5 py-1 text-[12px] text-ink-soft transition hover:border-[#d8cfc2] hover:text-ink"
            >
              <Tag size={12} strokeWidth={1.8} />
              加标签
            </button>
            <button
              onClick={() => onBatchAction?.("suspend")}
              title={
                allPickedSuspended
                  ? "取消暂停，按原到期日回到复习队列"
                  : "暂停后不再进复习队列，到期日与进度保留"
              }
              className="flex items-center gap-1.5 rounded-md border border-line px-2.5 py-1 text-[12px] text-ink-soft transition hover:border-[#d8cfc2] hover:text-ink"
            >
              {allPickedSuspended ? (
                <CirclePlay size={12} strokeWidth={1.8} />
              ) : (
                <CirclePause size={12} strokeWidth={1.8} />
              )}
              {allPickedSuspended ? "取消暂停" : "暂停"}
            </button>
            <button
              onClick={() => onBatchAction?.("delete")}
              className="flex items-center gap-1.5 rounded-md border border-[#e6c9c1] px-2.5 py-1 text-[12px] text-accent transition hover:bg-accent-soft"
            >
              <Trash2 size={12} strokeWidth={1.8} />
              删除
            </button>
          </div>
        </div>
      )}
    </main>
  );
}
