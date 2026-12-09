import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { CalendarClock, CirclePause, CirclePlay, Copy, Eye, FolderPlus, Gauge, Hash, Pencil, Play, Plus, RefreshCw, RotateCcw, Trash2, X } from "lucide-react";

/** 标签右键菜单里的预设色；空串 = 恢复默认（侧栏回到 # 图标） */
const TAG_COLORS = [
  { label: "朱砂", value: "#b8452f" },
  { label: "赭石", value: "#9a6b3a" },
  { label: "青碧", value: "#2f7a73" },
  { label: "靛蓝", value: "#3f5e8a" },
  { label: "紫檀", value: "#6b4f8a" },
  { label: "灰墨", value: "#6b7280" },
  { label: "恢复默认", value: "" },
];
import { api } from "./api";
import type {
  CardSummary,
  CloudLatest,
  ConsolidateSettings,
  DbGuard,
  DeckNode,
  DirInfo,
  DeckStats,
  NotetypeInfo,
  QueueMode,
  ReviewQuota,
  TagStat,
  WrongCard,
} from "./types";
import { CardList } from "./components/CardList";
import { CardDetailModal } from "./components/CardDetailModal";
import { BackupModal } from "./components/BackupModal";
import { CsvImportModal } from "./components/CsvImportModal";
import { FenbiBridgeModal } from "./components/FenbiBridgeModal";
import { ConfirmDialog, type DialogSpec } from "./components/ConfirmDialog";
import { ConsolidateScreen } from "./components/ConsolidateScreen";
import { ContextMenu, type MenuItem } from "./components/ContextMenu";
import { DeckPicker } from "./components/DeckPicker";
import { DeckLimitsModal } from "./components/DeckLimitsModal";
import { NewCardModal } from "./components/NewCardModal";
import { PdfImportModal } from "./components/PdfImportModal";
import { ReviewLogModal } from "./components/ReviewLogModal";
import { ReviewScreen } from "./components/ReviewScreen";
import { ShortcutModal } from "./components/ShortcutModal";
import { TemplateEditorModal } from "./components/TemplateEditorModal";
import { Sidebar } from "./components/Sidebar";
import { TrashModal } from "./components/TrashModal";
import {
  loadSettings,
  saveSettings,
  todayKey,
  type BackupSettings,
} from "./lib/backup";
import { clearHistory, loadHistory, pushHistory, removeHistory } from "./lib/searchHistory";
import { matchesBinding, readBindings, type Bindings } from "./lib/shortcuts";
import { clearJournal, redoLast, setApplyHook, undoLast } from "./lib/journal";

/** 不在批量模式时传给侧栏的空集合，保持引用稳定，免得每帧都换一个 Set */
const EMPTY_DECK_SET: ReadonlySet<string> = new Set<string>();
const EMPTY_TAG_SET: ReadonlySet<string> = new Set<string>();

type MenuState =
  | { kind: "deck"; x: number; y: number; deck: DeckNode }
  | { kind: "card"; x: number; y: number; card: CardSummary }
  | { kind: "tag"; x: number; y: number; tag: TagStat }
  | { kind: "blank"; x: number; y: number }
  | null;

export default function App() {
  const [decks, setDecks] = useState<DeckNode[]>([]);
  const [cards, setCards] = useState<CardSummary[]>([]);
  const [notetypes, setNotetypes] = useState<NotetypeInfo[]>([]);
  const [stats, setStats] = useState<DeckStats | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [modalOpen, setModalOpen] = useState(false);
  const [navOpen, setNavOpen] = useState(false);
  const [editingCard, setEditingCard] = useState<CardSummary | null>(null);
  /** 非 null 表示正在看某张卡的详情（只读） */
  const [viewCard, setViewCard] = useState<CardSummary | null>(null);
  const [menu, setMenu] = useState<MenuState>(null);
  const [dialog, setDialog] = useState<DialogSpec | null>(null);
  const [hint, setHint] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  /** 数据面板开关 */
  const [backupOpen, setBackupOpen] = useState(false);
  const [reviewLogOpen, setReviewLogOpen] = useState(false);
  const [trashOpen, setTrashOpen] = useState(false);
  /** 快捷键设置。改完即时生效，不用重启 */
  const [shortcutOpen, setShortcutOpen] = useState(false);
  const [templateOpen, setTemplateOpen] = useState(false);
  const [pdfOpen, setPdfOpen] = useState(false);
  const [shortcuts, setShortcuts] = useState<Bindings>(readBindings);
  /** CSV 导入向导：独立入口，不跟「数据与备份」混在一起 */
  const [csvOpen, setCsvOpen] = useState(false);
  /** 粉笔网页版收题的桥接设置 */
  const [fenbiOpen, setFenbiOpen] = useState(false);
  /** 侧栏卡组批量删除：非 null 表示正在多选 */
  const [deckBatch, setDeckBatch] = useState<Set<string> | null>(null);
  /** 侧栏标签批量删除：存标签 id，非 null 表示正在多选 */
  const [tagBatch, setTagBatch] = useState<Set<string> | null>(null);
  /** 正在改限额的卡组；null = 弹窗关闭 */
  const [limitsDeck, setLimitsDeck] = useState<DeckNode | null>(null);
  /** 备份偏好（目录、是否带图、保留份数、每日自动备份） */
  const [backupCfg, setBackupCfg] = useState<BackupSettings>(() => loadSettings());
  /** 启动护栏状态：只读保护 / 迁移回退，来自后端 `db_guard_state` */
  const [guard, setGuard] = useState<DbGuard | null>(null);

  /**
   * 数据目录来源。位置文件丢了、回退到旧路径时必须显示出来——
   * 那种情况下界面看起来完全正常，用户会以为「数据没了」。
   */
  const [dirInfo, setDirInfo] = useState<DirInfo | null>(null);
  const [dirNoticeClosed, setDirNoticeClosed] = useState(false);
  /** 自动备份要读最新配置，但只该在启动时跑一次，所以走 ref 不进依赖数组 */
  const backupRef = useRef(backupCfg);
  useEffect(() => {
    backupRef.current = backupCfg;
  }, [backupCfg]);

  const [query, setQuery] = useState("");
  const [results, setResults] = useState<CardSummary[] | null>(null);
  const [searching, setSearching] = useState(false);
  /** 搜索命中高亮的 token：由后端按 jieba 切好，前端不自己切词 */
  const [tokens, setTokens] = useState<string[]>([]);
  /** 后端是否把查询放宽成了单字匹配 */
  const [searchDegraded, setSearchDegraded] = useState(false);
  /** 最近搜过的词（localStorage，最多 10 条） */
  const [history, setHistory] = useState<string[]>(() => loadHistory());
  /** 全库标签清单，侧栏与筛选下拉共用 */
  const [tags, setTags] = useState<TagStat[]>([]);
  /** 按标签 / 题型筛（null = 不限），列表与搜索都吃这两个 */
  const [filterTag, setFilterTag] = useState<string | null>(null);
  const [filterType, setFilterType] = useState<string | null>(null);
  /**
   * 列表排序：manual / due / created / updated / wrong / difficulty。
   * 记在本机，下次打开保持；只有 manual 允许拖拽排序。
   */
  const [cardSort, setCardSort] = useState<string>(() => {
    try {
      return localStorage.getItem("tiku.cardSort") ?? "manual";
    } catch {
      return "manual";
    }
  });
  const changeCardSort = useCallback((value: string) => {
    setCardSort(value);
    try {
      localStorage.setItem("tiku.cardSort", value);
    } catch {
      // 隐私模式禁写 localStorage：本次会话仍生效，不影响功能
    }
  }, []);
  /** 父组列表是否连子组的卡一起显示。默认关，只看直属卡；要聚合就点开。 */
  const [includeChildren, setIncludeChildren] = useState<boolean>(() => {
    try {
      return localStorage.getItem("tiku.includeChildren") === "1";
    } catch {
      return false;
    }
  });
  const changeIncludeChildren = useCallback((value: boolean) => {
    setIncludeChildren(value);
    try {
      localStorage.setItem("tiku.includeChildren", value ? "1" : "0");
    } catch {
      /* 隐私模式禁写：本次会话仍生效 */
    }
  }, []);
  const searchSeq = useRef(0);
  /** 键盘导航高亮的卡片 */
  const [activeId, setActiveId] = useState<string | null>(null);
  /** 多选集合；非空即进入批量模式 */
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  /** Shift 区间的锚点 */
  const [anchorId, setAnchorId] = useState<string | null>(null);
  const [deckPickerOpen, setDeckPickerOpen] = useState(false);

  /** 今日限额与进度 */
  const [quota, setQuota] = useState<ReviewQuota | null>(null);
  /** 错题巩固设置（自动进入 / 连续答对阈值） */
  const [consolidateCfg, setConsolidateCfg] = useState<ConsolidateSettings>({
    auto_enter: true,
    require_streak: 1,
  });
  /** 主视图：普通卡片列表 / 错题集 */
  const [view, setView] = useState<"deck" | "wrong">("deck");
  const [wrongCards, setWrongCards] = useState<WrongCard[]>([]);
  /** 非 null 表示正在复习；stage 区分阶段一正常复习与阶段二错题巩固；quiz 非空表示随机测验 */
  const [session, setSession] = useState<{
    mode: QueueMode;
    cardId: string | null;
    stage: "review" | "consolidate";
    quiz?: number;
    /** 测验的卡组范围（各含子组），null = 全库；可与当前所选卡组不同 */
    quizDecks?: string[] | null;
    /** 举一反三：按标签抽题，排除当前这张 */
    quizTag?: string | null;
    quizExclude?: string | null;
    /** 举一反三按「实际出题数」截断（后端按卡抽会展开多单元） */
    quizUnitLimit?: number | null;
  } | null>(null);

  /** 云端是否有比本地新的备份（启动时查一次，多设备场景提示拉取） */
  const [cloud, setCloud] = useState<CloudLatest | null>(null);
  const [cloudDismissed, setCloudDismissed] = useState(false);

  const refreshQuota = useCallback(async (deckId: string | null) => {
    try {
      setQuota(await api.reviewQuota(deckId));
    } catch {
      // 限额只是界面提示，失败不阻断主流程
    }
  }, []);

  const refreshMeta = useCallback(async () => {
    const [d, s, t] = await Promise.all([api.listDecks(), api.stats(), api.listTags()]);
    setDecks(d);
    setStats(s);
    setTags(t);
    return d;
  }, []);

  const refreshCards = useCallback(
    async (deckId: string | null) => {
      setLoading(true);
      try {
        setCards(
          await api.listCards(deckId, filterTag, filterType, cardSort, includeChildren),
        );
      } finally {
        setLoading(false);
      }
    },
    [filterTag, filterType, cardSort, includeChildren],
  );

  const refreshWrong = useCallback(async (deckId: string | null) => {
    setLoading(true);
    try {
      setWrongCards(await api.listWrongCards(deckId));
    } finally {
      setLoading(false);
    }
  }, []);

  /** 随机测验：从勾选的卡组（各含子组）并集里随机抽 n 张，评分照常推进调度；deckIds 空 = 全库 */
  function handleStartQuiz(n: number, deckIds: string[] | null) {
    setSession({ mode: "mixed", cardId: null, stage: "review", quiz: n, quizDecks: deckIds });
  }

  /** 拉取云端最新备份并恢复：先下载到备份目录，再走既有恢复流程（自动留「恢复前」快照） */
  function handleRestoreCloudLatest() {
    if (!cloud?.latestName || !cloud.provider) return;
    const name = cloud.latestName;
    const provider = cloud.provider;
    setDialog({
      title: "恢复云端最新备份？",
      description: `将用「${name}」覆盖当前库，覆盖前会自动存一份「恢复前」快照，恢复错了还能换回来。`,
      confirmText: "恢复",
      danger: true,
      onConfirm: async () => {
        const dest = await api.defaultBackupDir();
        let path: string;
        if (provider === "baidu") {
          path = await api.baiduDownload(name, dest);
        } else {
          const cfg = await api.cloudConfig();
          if (!cfg) throw new Error("WebDAV 未配置，无法下载");
          path = await api.cloudDownload(cfg, name, dest);
        }
        await api.restoreBackup(path);
        setSelected(null);
        setQuery("");
        setResults(null);
        setTokens([]);
        setSearchDegraded(false);
        setPicked(new Set());
        setViewCard(null);
        setView("deck");
        setCloud(null);
        setHint("已恢复云端最新备份，覆盖前的旧库已自动留存");
        await reloadAll();
      },
    });
  }

  /** 搜索走序号防竞态：慢的旧请求回来时直接丢弃。 */
  const runSearch = useCallback(
    async (raw: string) => {
      const q = raw.trim();
      if (!q) {
        setResults(null);
        setTokens([]);
        setSearchDegraded(false);
        setSearching(false);
        return;
      }
      const seq = ++searchSeq.current;
      setSearching(true);
      try {
        const hit = await api.searchCards(q, {
          deckId: selected,
          tag: filterTag,
          notetypeType: filterType,
          limit: 200,
        });
        if (seq !== searchSeq.current) return;
        setResults(hit.cards);
        setTokens(hit.tokens);
        setSearchDegraded(hit.degraded);
        // 真出了结果才记历史：搜错字、搜索词半成品都不该留下
        if (hit.cards.length > 0) setHistory((h) => pushHistory(h, q));
      } catch (e) {
        if (seq === searchSeq.current) setError(String(e));
      } finally {
        if (seq === searchSeq.current) setSearching(false);
      }
    },
    [selected, filterTag, filterType],
  );

  useEffect(() => {
    if (!query.trim()) {
      setResults(null);
      setTokens([]);
      setSearchDegraded(false);
      setSearching(false);
      return;
    }
    setSearching(true);
    const timer = setTimeout(() => void runSearch(query), 220);
    return () => clearTimeout(timer);
  }, [query, runSearch]);

  // 切卡组、换筛选条件：非搜索态重拉列表（搜索态由上面的 effect 负责）
  useEffect(() => {
    if (view !== "deck" || query.trim()) return;
    void refreshCards(selected);
  }, [selected, view, query, filterTag, filterType, refreshCards]);

  // 切卡组就刷新今日限额
  useEffect(() => {
    void refreshQuota(selected);
  }, [selected, refreshQuota]);

  /** 当前可见列表刷新：搜索态重跑搜索，否则重拉卡组。 */
  const refreshList = useCallback(async () => {
    if (view === "wrong") await refreshWrong(selected);
    else if (query.trim()) await runSearch(query);
    else await refreshCards(selected);
    await refreshQuota(selected);
  }, [view, query, selected, runSearch, refreshCards, refreshWrong, refreshQuota]);

  /**
   * 撤销 / 重做把库改回去之后要重拉界面。走 ref 拿最新的 refreshList，
   * 不然闭包里还攥着记录那一刻的筛选条件。
   */
  const refreshListRef = useRef(refreshList);
  refreshListRef.current = refreshList;
  const refreshAfterUndo = useCallback(async () => {
    await Promise.all([refreshListRef.current(), refreshMeta()]);
  }, [refreshMeta]);
  useEffect(() => {
    setApplyHook(refreshAfterUndo);
    return () => setApplyHook(null);
  }, [refreshAfterUndo]);

  /**
   * 首屏与「恢复备份」之后都用这一套：整个库可能全变了，
   * 卡组、统计、模板、标签、列表、限额一次拉齐。恢复后当前选中的卡组
   * 很可能已经不存在，所以列表按全库拉，选中项由调用方置空。
   */
  const reloadAll = useCallback(async () => {
    const [d, s, n, cfg, t, g] = await Promise.all([
      api.listDecks(),
      api.stats(),
      api.listNotetypes(),
      api.consolidateSettings(),
      api.listTags(),
      api.guardState(),
    ]);
    setDecks(d);
    setStats(s);
    setNotetypes(n);
    setConsolidateCfg(cfg);
    // 标签清单也要在首屏就拉一次，否则侧栏标签区要等第一次增删改才出现
    setTags(t);
    setGuard(g);
    // 回退过的由首屏那次拉取提示，这里不重复
    setCards(await api.listCards(null));
    setQuota(await api.reviewQuota(null));
  }, []);

  useEffect(() => {
    (async () => {
      // 护栏状态先拉：库坏了的话下面那些数据请求全会 reject，
      // 得先知道「是库坏了」而不是「程序坏了」，才好走只读保护页
      try {
        // 数据目录来源与库状态无关：只读保护下也要能告诉用户「数据是从哪个目录读的」
        void api.dataDirInfo().then(setDirInfo).catch(() => {});
        const g = await api.guardState();
        setGuard(g);
        if (g.rolledBack) setHint(g.rolledBack);
        if (g.readOnly) {
          setLoading(false);
          return;
        }
      } catch {
        // 状态都拿不到就照常往下走，该报的错由下面兜住
      }
      try {
        await reloadAll();
      } catch (e) {
        setError(String(e));
      } finally {
        setLoading(false);
      }
    })();
  }, [reloadAll]);

  // 云端最新备份检查：只提示不自动恢复，覆盖本地库永远要用户点确认
  useEffect(() => {
    let alive = true;
    api
      .cloudLatest()
      .then((v) => {
        if (alive) setCloud(v);
      })
      .catch(() => {
        // 没配云通道或网络不通就当没有这回事，不打扰
      });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (!hint) return;
    const t = setTimeout(() => setHint(null), 2400);
    return () => clearTimeout(t);
  }, [hint]);

  // 每天首次打开时自动备份一份。
  //
  // 只在挂载时跑一次：把 backupCfg 放进依赖数组会导致「在目录框里每敲一个字就备份一次」，
  // 所以配置从 ref 读，依赖数组留空（长度恒定，也避开 hooks 依赖长度变化的坑）。
  useEffect(() => {
    const cfg = backupRef.current;
    if (!cfg.autoDaily) return;
    const today = todayKey();
    if (cfg.lastAutoDate === today) return;
    let alive = true;
    void (async () => {
      try {
        const dir = cfg.dir.trim() || (await api.defaultBackupDir());
        if (!alive) return;
        await api.backupNow(dir, cfg.includeMedia, cfg.keep);
        if (!alive) return;
        const next = { ...backupRef.current, lastAutoDate: today };
        setBackupCfg(next);
        saveSettings(next);
        setHint("已自动备份");
      } catch (e) {
        // 自动备份失败不该打断使用：提示一下，用户自己去面板里手动备
        if (alive) setHint(`自动备份失败：${e instanceof Error ? e.message : String(e)}`);
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (!navOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setNavOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [navOpen]);

  /**
   * 全局热键（Ctrl+Alt+N）由 Rust 注册，按下时把窗口叫到前台并广播 `quick-capture`。
   * 这里只负责打开主窗口里的新建卡片浮层——复用同一个 ProseMirror 实例，
   * 不再开第二个 WebView（多开吃内存，且状态容易和主窗口岔开）。
   */
  useEffect(() => {
    let alive = true;
    let unlisten: (() => void) | null = null;
    listen("quick-capture", () => {
      if (!alive || guard?.readOnly || session) return;
      setNavOpen(false);
      setQuery("");
      setResults(null);
      setView("deck");
      setEditingCard(null);
      if (!selected && decks.length === 0) {
        setHint("先新建一个卡组，再用 Ctrl+Alt+N 快速记卡");
        return;
      }
      if (!selected) setSelected(decks[0].id);
      setModalOpen(true);
    })
      .then((fn) => {
        if (alive) unlisten = fn;
        else fn();
      })
      .catch(() => {
        // 非 Tauri 环境（纯浏览器）没有事件通道，忽略即可
      });
    return () => {
      alive = false;
      unlisten?.();
    };
  }, [guard, session, selected, decks]);

  /**
   * 浏览器扩展收进一张题后，后端广播 `fenbi-ingested`。
   * 用户可能正停在别的卡组，这里只做「不动浏览位置」的刷新，并给一句提示。
   */
  useEffect(() => {
    let alive = true;
    let unlisten: (() => void) | null = null;
    listen("fenbi-ingested", () => {
      if (!alive) return;
      setHint("已从粉笔收进一张题");
      void reloadAll().catch(() => {
        // 刷新失败不打扰：下次切卡组还会重拉
      });
    })
      .then((fn) => {
        if (alive) unlisten = fn;
        else fn();
      })
      .catch(() => {
        // 非 Tauri 环境忽略
      });
    return () => {
      alive = false;
      unlisten?.();
    };
  }, [reloadAll]);

  function handleSelect(id: string | null) {
    setSelected(id);
    setNavOpen(false);
    setQuery("");
    setView("deck");
  }

  /** 点侧栏标签 = 按它筛；再点一次同一个 = 取消 */
  function handleSelectTag(tag: string | null) {
    setFilterTag(tag);
    setView("deck");
    setNavOpen(false);
    setQuery("");
  }

  /** 新建空标签：还没贴到任何卡上，也能在侧栏看见 */
  async function handleCreateTag(name: string) {
    try {
      const t = await api.createTag(name);
      await refreshMeta();
      setHint(`已新建标签 #${t.tag}`);
    } catch (e) {
      setHint(`新建标签失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** 标签拖排序：后端算出新的 fractional index，回来整表重排 */
  async function handleReorderTag(id: string, prev: string | null, next: string | null) {
    try {
      await api.reorderTag(id, prev, next);
      await refreshMeta();
    } catch (e) {
      setHint(`标签排序失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * 折叠 / 展开：先改本地再发请求——卡组树是纯结构数据，等一次往返会顿一下。
   * 失败就把库里的状态重新拉回来，别让界面和库各说各话。
   */
  async function handleToggleCollapse(deck: DeckNode) {
    const next = !deck.collapsed;
    setDecks((ds) => ds.map((d) => (d.id === deck.id ? { ...d, collapsed: next } : d)));
    try {
      await api.setDeckCollapsed(deck.id, next);
    } catch (e) {
      setError(String(e));
      await refreshMeta();
    }
  }

  /** 切到错题集视图 */
  async function handleSelectWrong() {
    setNavOpen(false);
    setQuery("");
    setView("wrong");
    try {
      await refreshWrong(selected);
      await refreshQuota(selected);
    } catch (e) {
      setError(String(e));
    }
  }

  /** 7 天冲刺：近 7 天出错且还没消化的单元，直接用复习界面跑一轮 */
  function handleSelectSprint() {
    setNavOpen(false);
    if ((quota?.sprint_available ?? 0) === 0) {
      setHint("近 7 天没有仍待消化的错题");
      return;
    }
    setSession({ mode: "sprint", cardId: null, stage: "review" });
  }

  /**
   * 侧栏统计行：三个数字都能点。
   * 总数跳「全部卡片」，待新学 / 待复习直接开一轮对应模式的学习。
   */
  function handleStatClick(kind: "all" | "new" | "due") {
    setNavOpen(false);
    if (kind === "all") {
      handleSelect(null);
      return;
    }
    setSession({ mode: kind === "new" ? "new" : "review", cardId: null, stage: "review" });
  }

  /** 重命名卡组：右键菜单与双击共用同一个弹窗 */
  function openRenameDeck(deck: DeckNode) {
    setDialog({
      title: "重命名卡组",
      input: { value: deck.name },
      confirmText: "保存",
      onConfirm: async (name) => {
        if (name === deck.name) return;
        await api.renameDeck(deck.id, name);
        await refreshMeta();
        setHint("已重命名");
      },
    });
  }

  /** 退出复习后把列表、限额、统计都刷新一遍 */
  async function handleExitReview() {
    setSession(null);
    try {
      await Promise.all([refreshList(), refreshMeta()]);
    } catch (e) {
      setError(String(e));
    }
  }

  /** 拖拽排序：只改 sort_key，顺序以数据库为准，回来重拉一次 */
  async function handleReorder(cardId: string, prevId: string | null, nextId: string | null) {
    try {
      await api.reorderCard(cardId, prevId, nextId);
      await refreshCards(selected);
    } catch (e) {
      setError(String(e));
    }
  }

  async function handleCreateDeck(name: string) {
    try {
      await api.createDeck(name, selected);
      await refreshMeta();
      setHint(`已创建卡组「${name}」`);
    } catch (e) {
      setError(String(e));
    }
  }

  async function handleSubmitCard(
    notetypeId: string,
    fields: Record<string, unknown>,
    config: Record<string, unknown>,
    tags: string[],
  ) {
    if (editingCard) {
      try {
        const changedType = notetypeId !== editingCard.notetype_id;
        if (changedType) {
          await api.changeCardNotetype(editingCard.id, notetypeId, fields, tags, config);
        } else {
          await api.updateCard(editingCard.id, fields, tags, config);
        }
        // 标签可能改了，侧栏的标签清单要跟着刷新
        await Promise.all([refreshList(), refreshMeta()]);
        setHint(changedType ? "题型已更换，内容按字段顺序搬运" : "卡片已更新");
      } catch (e) {
        setError(String(e));
      }
      return;
    }
    if (!selected) {
      setHint("先选一个卡组，再建卡片");
      return;
    }
    try {
      await api.createCard(selected, notetypeId, fields, tags, config);
      await Promise.all([refreshList(), refreshMeta()]);
      setHint("卡片已保存");
    } catch (e) {
      setError(String(e));
    }
  }

  /** 查看界面里点标签上的 × ：直接摘掉，不用进编辑器 */
  async function handleRemoveTag(card: CardSummary, tag: string) {
    try {
      const next = card.tags.filter((t) => t !== tag);
      await api.updateCard(card.id, card.fields, next, card.config, `摘掉标签 #${tag}`);
      setViewCard((c) => (c && c.id === card.id ? { ...c, tags: next } : c));
      await Promise.all([refreshList(), refreshMeta()]);
      setHint(`已摘掉 #${tag}`);
    } catch (e) {
      setError(String(e));
    }
  }

  function openNewCard() {
    if (!selected) {
      setHint("先选一个卡组，再建卡片");
      return;
    }
    setEditingCard(null);
    setModalOpen(true);
  }

  function closeCardModal() {
    setModalOpen(false);
    setEditingCard(null);
  }

  // ---- 右键菜单项 ----

  function deckMenuItems(deck: DeckNode): MenuItem[] {
    return [
      {
        label: "新建子卡组",
        icon: <FolderPlus size={14} strokeWidth={1.7} />,
        onSelect: () =>
          setDialog({
            title: "新建子卡组",
            description: `将在「${deck.name}」下创建`,
            input: { value: "", placeholder: "卡组名" },
            confirmText: "创建",
            onConfirm: async (name) => {
              await api.createDeck(name, deck.id);
              await refreshMeta();
              setHint(`已创建「${name}」`);
            },
          }),
      },
      {
        label: "重命名",
        icon: <Pencil size={14} strokeWidth={1.7} />,
        onSelect: () => openRenameDeck(deck),
      },
      { label: "", separator: true, onSelect: () => {} },
      {
        label: "今日限额…",
        icon: <Gauge size={14} strokeWidth={1.7} />,
        onSelect: () => setLimitsDeck(deck),
      },
      {
        label: "批量删除卡组…",
        icon: <Trash2 size={14} strokeWidth={1.7} />,
        onSelect: () => {
          setTagBatch(null);
          setDeckBatch(new Set([deck.id]));
        },
      },
      {
        label: "删除卡组",
        danger: true,
        icon: <Trash2 size={14} strokeWidth={1.7} />,
        onSelect: () =>
          setDialog({
            title: "删除卡组",
            description: `「${deck.name}」连同其子卡组与其中的 ${deck.card_count} 张卡片都会被移除。`,
            confirmText: "删除",
            danger: true,
            onConfirm: async () => {
              await api.deleteDeck(deck.id);
              const remaining = await refreshMeta();
              if (selected && !remaining.some((d) => d.id === selected)) {
                setSelected(null);
                await refreshCards(null);
              }
              setHint("卡组已删除");
            },
          }),
      },
    ];
  }

  /**
   * 批量删除卡组。选中的可能是同一棵子树里的父与子，先只留最上层的：
   * 删父组本来就级联，子组再删一次纯属多余，统计也会重复。
   */
  function handleDeckBatchDelete() {
    if (!deckBatch || deckBatch.size === 0) return;
    const byId = new Map(decks.map((d) => [d.id, d]));
    const roots = decks.filter((d) => {
      if (!deckBatch.has(d.id)) return false;
      let p = d.parent_id;
      while (p) {
        if (deckBatch.has(p)) return false;
        p = byId.get(p)?.parent_id ?? null;
      }
      return true;
    });
    if (roots.length === 0) {
      setDeckBatch(null);
      return;
    }
    const affected = decks.filter((d) => roots.some((r) => d.path.startsWith(r.path)));
    const cardTotal = affected.reduce((n, d) => n + d.card_count, 0);
    setDialog({
      title: `删除 ${roots.length} 个卡组？`,
      description:
        roots.length === 1
          ? `「${roots[0].name}」连同子卡组一起删除，共 ${affected.length} 个卡组、${cardTotal} 张卡片。删除后可在回收站恢复。`
          : `选中的 ${roots.length} 个卡组（含子组共 ${affected.length} 个）和 ${cardTotal} 张卡片会被移除。删除后可在回收站恢复。`,
      confirmText: "删除",
      danger: true,
      onConfirm: async () => {
        // 整批一起删、一起撤：逐个记步会让 Ctrl+Z 只恢复最后一个卡组
        await api.deleteDecks(roots.map((d) => d.id));
        setDeckBatch(null);
        const remaining = await refreshMeta();
        if (selected && !remaining.some((d) => d.id === selected)) {
          setSelected(null);
          await refreshCards(null);
        }
        setHint(`已删除 ${roots.length} 个卡组`);
      },
    });
  }

  /** 批量删除标签：选中的是标签 id，映射回名字后整批一次删、一步撤销 */
  function handleTagBatchDelete() {
    if (!tagBatch || tagBatch.size === 0) return;
    const picked = tags.filter((t) => tagBatch.has(t.id));
    if (picked.length === 0) {
      setTagBatch(null);
      return;
    }
    const names = picked.map((t) => t.tag);
    setDialog({
      title: `删除 ${picked.length} 个标签？`,
      description: `会从卡片上摘掉 ${names.map((n) => `#${n}`).join("、")}；卡片本身不受影响，可用 Ctrl+Z 撤销。`,
      confirmText: "删除",
      danger: true,
      onConfirm: async () => {
        const n = await api.deleteTags(names);
        setTagBatch(null);
        if (filterTag && names.includes(filterTag)) setFilterTag(null);
        await Promise.all([refreshMeta(), refreshList()]);
        setHint(`已删除 ${picked.length} 个标签，从 ${n} 张卡上摘掉`);
      },
    });
  }

  function tagMenuItems(t: TagStat): MenuItem[] {
    return [
      {
        label: "只看这个标签",
        icon: <Hash size={14} strokeWidth={1.7} />,
        onSelect: () => handleSelectTag(t.tag),
      },
      {
        label: "重命名标签",
        icon: <Pencil size={14} strokeWidth={1.7} />,
        onSelect: () =>
          setDialog({
            title: "重命名标签",
            description: `这个标签用在 ${t.count} 张卡上，改名后它们一起变。`,
            input: { value: t.tag, placeholder: "新标签名" },
            confirmText: "保存",
            onConfirm: async (value) => {
              const next = value.trim().replace(/^#/, "");
              if (!next || next === t.tag) return;
              const n = await api.renameTag(t.tag, next);
              // 正在按旧名筛的话，跟着切到新名，否则筛选条件指向一个不存在的标签
              if (filterTag === t.tag) setFilterTag(next);
              await Promise.all([refreshMeta(), refreshList()]);
              setHint(`已改为 #${next}，影响 ${n} 张卡`);
            },
          }),
      },
      ...TAG_COLORS.map((c) => ({
        label: c.label,
        icon: c.value ? (
          <span
            className="h-3 w-3 rounded-full ring-1 ring-black/10"
            style={{ backgroundColor: c.value }}
          />
        ) : (
          <Hash size={14} strokeWidth={1.7} />
        ),
        onSelect: async () => {
          try {
            await api.setTagColor(t.id, c.value);
            await refreshMeta();
            setHint(`#${t.tag} 已改为${c.label}`);
          } catch (e) {
            setHint(`改色失败：${e instanceof Error ? e.message : String(e)}`);
          }
        },
      })),
      { label: "", separator: true, onSelect: () => {} },
      {
        label: "批量删除标签…",
        icon: <Trash2 size={14} strokeWidth={1.7} />,
        onSelect: () => {
          setDeckBatch(null);
          setTagBatch(new Set([t.id]));
        },
      },
      {
        label: "删除这个标签",
        danger: true,
        icon: <Trash2 size={14} strokeWidth={1.7} />,
        onSelect: () =>
          setDialog({
            title: `删除标签 #${t.tag}？`,
            description: `会从 ${t.count} 张卡上摘掉这个标签，卡片本身不受影响。`,
            confirmText: "删除",
            danger: true,
            onConfirm: async () => {
              const n = await api.deleteTag(t.tag);
              if (filterTag === t.tag) setFilterTag(null);
              await Promise.all([refreshMeta(), refreshList()]);
              setHint(`已从 ${n} 张卡上摘掉 #${t.tag}`);
            },
          }),
      },
    ];
  }

  /** 右键「改到期」默认给明天 09:00，免得一进来就填今天、保存后立刻出队 */
  function defaultDueInput(): string {
    const d = new Date();
    d.setDate(d.getDate() + 1);
    d.setHours(9, 0, 0, 0);
    const p = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  /** 解析 YYYY-MM-DD 或 YYYY-MM-DD HH:mm，按本机时区；null = 格式不对 */
  function parseDueInput(s: string): number | null {
    const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?$/.exec(s.trim());
    if (!m) return null;
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    const h = m[4] ? Number(m[4]) : 9;
    const mi = m[5] ? Number(m[5]) : 0;
    if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59) return null;
    const t = new Date(y, mo - 1, d, h, mi, 0, 0).getTime();
    // 回读一次，挡住 2 月 30 日被 Date 静默滚到 3 月 3 日
    const chk = new Date(t);
    if (chk.getFullYear() !== y || chk.getMonth() !== mo - 1 || chk.getDate() !== d) {
      return null;
    }
    return t;
  }

  function cardMenuItems(card: CardSummary): MenuItem[] {
    return [
      {
        label: "查看",
        icon: <Eye size={14} strokeWidth={1.7} />,
        onSelect: () => setViewCard(card),
      },
      {
        label: "立即练习",
        icon: <Play size={14} strokeWidth={1.9} />,
        onSelect: () => setSession({ mode: "mixed", cardId: card.id, stage: "review" }),
      },
      {
        label: card.suspended ? "取消暂停" : "暂停",
        icon: card.suspended ? (
          <CirclePlay size={14} strokeWidth={1.7} />
        ) : (
          <CirclePause size={14} strokeWidth={1.7} />
        ),
        onSelect: async () => {
          try {
            await api.setCardsSuspended([card.id], !card.suspended);
            await Promise.all([refreshList(), refreshMeta()]);
            setHint(card.suspended ? "已取消暂停，按原到期日回归" : "已暂停，不再进复习队列");
          } catch (e) {
            setError(String(e));
          }
        },
      },
      {
        label: "改到期…",
        icon: <CalendarClock size={14} strokeWidth={1.7} />,
        onSelect: () =>
          setDialog({
            title: "改到期",
            description:
              "只改到期时间，间隔、熟练度、错误次数都不变，也不写复习日志。格式：YYYY-MM-DD 或 YYYY-MM-DD HH:mm；填过去的日期会立刻进队列。",
            input: {
              value: defaultDueInput(),
              label: "到期时间",
              placeholder: "2026-12-06 09:00",
            },
            confirmText: "保存",
            onConfirm: async (value) => {
              const due = parseDueInput(value);
              if (due === null) {
                throw new Error("日期格式不对，请写成 2026-12-06 或 2026-12-06 09:00");
              }
              await api.setCardsDue([card.id], due);
              await Promise.all([refreshList(), refreshMeta()]);
              setHint("已改到期，列表与计数已更新");
            },
          }),
      },
      {
        label: "重置进度",
        danger: true,
        icon: <RotateCcw size={14} strokeWidth={1.7} />,
        onSelect: () =>
          setDialog({
            title: "重置这张卡的进度？",
            description:
              "所有复习单元回到新卡：间隔、熟练度、遗忘次数、错题标记清零，暂停也会解除。复习记录保留，此操作不能撤销。",
            confirmText: "重置",
            danger: true,
            onConfirm: async () => {
              const n = await api.resetCardsProgress([card.id]);
              await Promise.all([refreshList(), refreshMeta()]);
              setHint(`已重置 ${n} 个复习单元，按新卡重新排`);
            },
          }),
      },
      { label: "", separator: true, onSelect: () => {} },
      {
        label: "编辑",
        icon: <Pencil size={14} strokeWidth={1.7} />,
        onSelect: () => {
          setEditingCard(card);
          setModalOpen(true);
        },
      },
      {
        label: "复制一份",
        icon: <Copy size={14} strokeWidth={1.7} />,
        onSelect: async () => {
          try {
            await api.duplicateCard(card.id);
            await Promise.all([refreshList(), refreshMeta()]);
            setHint("已复制");
          } catch (e) {
            setError(String(e));
          }
        },
      },
      { label: "", separator: true, onSelect: () => {} },
      {
        label: "删除卡片",
        danger: true,
        icon: <Trash2 size={14} strokeWidth={1.7} />,
        onSelect: () =>
          setDialog({
            title: "删除卡片",
            description: "删除后这张卡片不再出现，复习记录也会一并移除。",
            confirmText: "删除",
            danger: true,
            onConfirm: async () => {
              await api.deleteCard(card.id);
              await Promise.all([refreshList(), refreshMeta()]);
              setHint("卡片已删除");
            },
          }),
      },
    ];
  }

  function blankMenuItems(): MenuItem[] {
    return [
      {
        label: "新建卡片",
        icon: <Plus size={14} strokeWidth={1.8} />,
        onSelect: openNewCard,
      },
      {
        label: "刷新列表",
        icon: <RefreshCw size={14} strokeWidth={1.7} />,
        onSelect: () => {
          void refreshList();
          void refreshMeta();
        },
      },
    ];
  }

  const deckName = useMemo(
    () => decks.find((d) => d.id === selected)?.name ?? null,
    [decks, selected],
  );

  /** 错题视图下每张卡的错误次数 */
  const wrongMap = useMemo(() => {
    const m: Record<string, number> = {};
    for (const c of wrongCards) m[c.id] = c.wrong_count;
    return m;
  }, [wrongCards]);

  /** 当前屏幕上看到的列表，键盘导航按它走 */
  const visibleCards = useMemo(
    () => (view === "wrong" ? wrongCards : (results ?? cards)),
    [view, wrongCards, results, cards],
  );

  // ---- 多选与批量操作 ----

  const pickedCards = useMemo(
    () => visibleCards.filter((c) => picked.has(c.id)),
    [visibleCards, picked],
  );

  function clearPicked() {
    setPicked(new Set());
    setAnchorId(null);
  }

  /**
   * 单击带修饰键时改选择集。Shift 走区间：从锚点到当前卡整段，
   * 加还是减取决于锚点当时的状态，这样「先选中一段再取消一段」都顺手。
   */
  function handleToggleSelect(card: CardSummary, shift: boolean) {
    if (shift && anchorId) {
      const a = visibleCards.findIndex((c) => c.id === anchorId);
      const b = visibleCards.findIndex((c) => c.id === card.id);
      if (a >= 0 && b >= 0) {
        const [from, to] = a <= b ? [a, b] : [b, a];
        const add = picked.has(anchorId);
        setPicked((prev) => {
          const next = new Set(prev);
          for (let i = from; i <= to; i += 1) {
            if (add) next.add(visibleCards[i].id);
            else next.delete(visibleCards[i].id);
          }
          return next;
        });
        return;
      }
    }
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(card.id)) next.delete(card.id);
      else next.add(card.id);
      return next;
    });
    setAnchorId(card.id);
  }

  /** 侧栏拖动换父级 */
  async function handleMoveDeck(id: string, parentId: string | null) {
    try {
      await api.moveDeck(id, parentId);
      // 落点是收起的组时先展开它：不然刚搬过去的那一行当场消失，像被删了
      const target = parentId ? decks.find((d) => d.id === parentId) : null;
      if (target?.collapsed) await api.setDeckCollapsed(target.id, false);
      await refreshMeta();
      setHint(parentId ? "已换到该卡组下" : "已移到根目录");
    } catch (e) {
      setError(String(e));
    }
  }

  /** 侧栏拖动插到某组前面（同级排序） */
  async function handleReorderDeck(id: string, beforeId: string) {
    try {
      await api.reorderDeckBefore(id, beforeId);
      const target = decks.find((d) => d.id === beforeId);
      // 目标藏在收起的父组里时先展开，否则刚插过去那一行看不见
      const parent = target?.parent_id ? decks.find((d) => d.id === target.parent_id) : null;
      if (parent?.collapsed) await api.setDeckCollapsed(parent.id, false);
      await refreshMeta();
      setHint("已调整卡组顺序");
    } catch (e) {
      setError(String(e));
    }
  }

  async function handleBatchMove(deckId: string) {
    const ids = [...picked];
    setDeckPickerOpen(false);
    try {
      const n = await api.moveCards(ids, deckId);
      clearPicked();
      await Promise.all([refreshList(), refreshMeta()]);
      setHint(n > 0 ? `已移动 ${n} 张卡片` : "没有可移动的卡片");
    } catch (e) {
      setError(String(e));
    }
  }

  function batchAction(action: "move" | "tag" | "delete" | "suspend") {
    const ids = [...picked];
    if (ids.length === 0) return;

    if (action === "suspend") {
      // 一个按钮两用：选中的卡全都暂停了，这一下就是恢复；否则统一暂停。
      // 混选（一半暂停一半没暂停）按「暂停」处理，符合「先都停下来」的直觉。
      const chosen = visibleCards.filter((c) => picked.has(c.id));
      const allPaused = chosen.length > 0 && chosen.every((c) => c.suspended);
      void (async () => {
        try {
          const n = await api.setCardsSuspended(ids, !allPaused);
          clearPicked();
          await Promise.all([refreshList(), refreshMeta()]);
          setHint(
            allPaused
              ? `${ids.length} 张已恢复，按原到期日回归（${n} 个复习单元）`
              : `${ids.length} 张已暂停，不再进复习队列（${n} 个复习单元）`,
          );
        } catch (e) {
          setError(String(e));
        }
      })();
      return;
    }

    if (action === "move") {
      setDeckPickerOpen(true);
      return;
    }

    if (action === "tag") {
      setDialog({
        title: "给选中的卡片加标签",
        description: `共 ${ids.length} 张。多个标签用逗号或空格分开，已经有的不会重复加。`,
        input: { value: "", placeholder: "如：易错 速算" },
        confirmText: "加上",
        onConfirm: async (value) => {
          const tags = value
            .split(/[,，\s]+/)
            .map((s) => s.trim())
            .filter(Boolean);
          if (tags.length === 0) throw new Error("至少写一个标签");
          const n = await api.addTags(ids, tags);
          clearPicked();
          await Promise.all([refreshList(), refreshMeta()]);
          setHint(n > 0 ? `已给 ${n} 张卡加上标签` : "这些标签原来就有了");
        },
      });
      return;
    }

    setDialog({
      title: `删除选中的 ${ids.length} 张卡片？`,
      description: "删掉后它们不再出现在列表里，复习记录也一并移除。",
      confirmText: "删除",
      danger: true,
      onConfirm: async () => {
        const n = await api.deleteCards(ids);
        clearPicked();
        await Promise.all([refreshList(), refreshMeta()]);
        setHint(`已删除 ${n} 张卡片`);
      },
    });
  }

  // 键盘导航：↑↓ 选中、Enter 打开详情、Esc 退出多选。输入框里不抢键，有弹层时不响应
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // 任何弹层 / 会话打开时，全局撤销都让位：在回收站、备份、导入面板里按
      // Ctrl+Z 却把背后的卡片撤了，是比「没反应」更糟的意外
      if (
        session ||
        modalOpen ||
        dialog ||
        menu ||
        viewCard ||
        deckPickerOpen ||
        navOpen ||
        backupOpen ||
        reviewLogOpen ||
        trashOpen ||
        shortcutOpen ||
        templateOpen ||
        pdfOpen ||
        csvOpen ||
        fenbiOpen ||
        limitsDeck
      ) {
        return;
      }

      // 全局撤销 / 重做：Ctrl+Z 退一步，Ctrl+Shift+Z 或 Ctrl+Y 再走回来。
      // 焦点在输入框或正文编辑器里时让出去——那里有自己的撤销，抢过来会整卡回滚。
      const el = e.target as HTMLElement | null;
      const inField =
        !!el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable);
      if (!inField && (e.ctrlKey || e.metaKey) && !e.altKey) {
        const key = e.key.toLowerCase();
        const wantUndo = key === "z" && !e.shiftKey;
        const wantRedo = (key === "z" && e.shiftKey) || key === "y";
        if (wantUndo || wantRedo) {
          e.preventDefault();
          const back = wantRedo;
          void (back ? redoLast() : undoLast())
            .then((entry) => {
              if (!entry) {
                setHint(back ? "没有可重做的操作" : "没有可撤销的操作");
                return;
              }
              setHint(`${back ? "已重做" : "已撤销"}：${entry.label}`);
            })
            .catch((err) =>
              setError(`${back ? "重做" : "撤销"}失败：${err instanceof Error ? err.message : String(err)}`),
            );
          return;
        }
      }

      // 全局快捷键先于「输入框不抢键」：Ctrl+F 就是为了把光标送进搜索框
      if (matchesBinding(e, shortcuts.search)) {
        e.preventDefault();
        document.querySelector<HTMLInputElement>("[data-search-input]")?.focus();
        return;
      }
      if (matchesBinding(e, shortcuts.newCard)) {
        e.preventDefault();
        openNewCard();
        return;
      }
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) {
        return;
      }
      if (e.key === "Escape" && picked.size > 0) {
        e.preventDefault();
        setPicked(new Set());
        setAnchorId(null);
        return;
      }
      if (visibleCards.length === 0) return;

      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const down = e.key === "ArrowDown";
        const cur = visibleCards.findIndex((c) => c.id === activeId);
        const next =
          cur < 0
            ? down
              ? 0
              : visibleCards.length - 1
            : Math.min(visibleCards.length - 1, Math.max(0, cur + (down ? 1 : -1)));
        setActiveId(visibleCards[next].id);
        return;
      }

      if (e.key === "Enter" && activeId) {
        const card = visibleCards.find((c) => c.id === activeId);
        if (!card) return;
        e.preventDefault();
        setViewCard(card);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [
    visibleCards,
    activeId,
    session,
    modalOpen,
    dialog,
    menu,
    viewCard,
    picked,
    deckPickerOpen,
    navOpen,
    backupOpen,
    reviewLogOpen,
    trashOpen,
    shortcutOpen,
    templateOpen,
    pdfOpen,
    csvOpen,
    fenbiOpen,
    limitsDeck,
    shortcuts,
  ]);

  // 列表换了（切卡组、换搜索词）就清掉高亮与多选，避免指向不存在的卡片
  useEffect(() => {
    setActiveId(null);
    setPicked(new Set());
    setAnchorId(null);
  }, [selected, view, query]);

  /** 恢复备份之后：整个库换了一份，选中项可能已经不存在，全部重来 */
  const handleRestored = useCallback(() => {
    // 整库换掉了，撤销栈里的行 id 全部作废，留着只会撤出个错误结果
    clearJournal();
    setSelected(null);
    setQuery("");
    setResults(null);
    setTokens([]);
    setSearchDegraded(false);
    setPicked(new Set());
    setViewCard(null);
    setView("deck");
    void reloadAll().catch((e) => setError(String(e)));
  }, [reloadAll]);

  /** CSV 导入只是加卡，不动当前浏览位置——用户多半想马上看看新卡落在哪 */
  const handleCsvImported = useCallback(() => {
    void reloadAll().catch((e) => setError(String(e)));
  }, [reloadAll]);

  // 库坏了：数据请求基本全废，正常界面也拼不出来，单独给一页说明 + 出路。
  // 顺序必须在 `error` 之前——这时候 `error` 一定是「读库失败」，那只是症状。
  if (guard?.readOnly) {
    return (
      <div
        data-guard-readonly
        className="grid h-full place-items-center overflow-auto bg-paper p-6"
      >
        <div className="w-full max-w-xl rounded-lg border border-[#e3c4bc] bg-surface p-6">
          <p className="mb-2 text-[14px] font-medium text-[#8f3a26]">数据库已进入只读保护</p>
          <p className="mb-3 text-[12.5px] leading-relaxed text-ink-soft">
            完整性检查没通过，为避免把库写得更坏，这次打开只允许读、不允许写。
            卡组列表可能加载不全，请不要在这个状态下继续录入。
          </p>
          <pre className="mb-3 max-h-32 overflow-auto whitespace-pre-wrap break-all rounded bg-black/[0.04] px-2.5 py-2 text-[11.5px] leading-relaxed text-ink-soft">
            {guard.integrity ?? guard.migrationError ?? "（没有更多明细）"}
          </pre>
          {guard.fullCheck && (
            <details className="mb-3">
              <summary className="cursor-pointer select-none text-[11.5px] text-ink-soft/80">
                完整完整性检查输出（integrity_check，含索引与外键层面）
              </summary>
              <pre className="mt-1.5 max-h-40 overflow-auto whitespace-pre-wrap break-all rounded bg-black/[0.04] px-2.5 py-2 text-[11.5px] leading-relaxed text-ink-soft">
                {guard.fullCheck}
              </pre>
            </details>
          )}
          {guard.rolledBack && (
            <p className="mb-3 text-[12px] leading-relaxed text-ink-soft">{guard.rolledBack}</p>
          )}
          <ol className="mb-4 list-decimal space-y-1 pl-4 text-[12px] leading-relaxed text-ink-soft">
            <li>用最近的备份恢复（覆盖前会自动把当前库另存一份，换错了还能换回来）。</li>
            <li>恢复成功后这一页会自动退出；如果还停在这里，说明备份本身也有问题。</li>
            <li>没有可用备份时，先把 data 目录整份复制出来留证，再排查原因。</li>
          </ol>
          <div className="flex flex-wrap gap-2">
            <button
              onClick={() => setBackupOpen(true)}
              className="rounded-md bg-[#8f3a26] px-3 py-1.5 text-[12px] text-white transition hover:brightness-95"
            >
              打开备份
            </button>
            <button
              onClick={() => {
                void api
                  .defaultBackupDir()
                  .then((dir) => api.openFolder(dir))
                  .catch((e) => setHint(`打不开目录：${e instanceof Error ? e.message : e}`));
              }}
              className="rounded-md border border-line px-3 py-1.5 text-[12px] text-ink-soft transition hover:bg-black/[0.03]"
            >
              打开备份目录
            </button>
            <button
              onClick={() => window.location.reload()}
              className="rounded-md border border-line px-3 py-1.5 text-[12px] text-ink-soft transition hover:bg-black/[0.03]"
            >
              重新检查
            </button>
          </div>
        </div>
        <BackupModal
          open={backupOpen}
          settings={backupCfg}
          deckId={null}
          deckName={null}
          notetypes={[]}
          tags={[]}
          pickedIds={[]}
          onChange={setBackupCfg}
          onRestored={handleRestored}
          onClose={() => setBackupOpen(false)}
        />
      </div>
    );
  }

  if (error) {
    return (
      <div className="grid h-full place-items-center bg-paper p-6">
        <div className="max-w-md rounded-lg border border-line bg-surface p-5">
          <p className="mb-2 text-[13px] font-medium text-accent">启动出错</p>
          <p className="mb-4 break-all text-[12px] leading-relaxed text-ink-soft">{error}</p>
          <button
            onClick={() => window.location.reload()}
            className="rounded-md bg-ink px-3 py-1.5 text-[12px] text-paper"
          >
            重试
          </button>
        </div>
      </div>
    );
  }

  if (session) {
    /** 结束页举一反三：按标签新开一轮，不排除任何卡（新一轮本身从全库抽） */
    const handleTagQuiz = (tag: string, count: number) =>
      setSession({
        mode: "mixed",
        cardId: null,
        stage: "review",
        quiz: count,
        quizTag: tag,
        quizUnitLimit: count,
      });

    if (session.stage === "consolidate") {
      return (
        <ConsolidateScreen
          deckId={selected}
          deckName={deckName}
          settings={consolidateCfg}
          tags={tags}
          onTagQuiz={handleTagQuiz}
          onExit={handleExitReview}
        />
      );
    }
    return (
      <ReviewScreen
        deckId={selected}
        deckName={deckName}
        mode={session.mode}
        practiceCardId={session.cardId}
        quizCount={session.stage === "review" ? (session.quiz ?? null) : null}
        quizDeckIds={session.stage === "review" ? (session.quizDecks ?? null) : null}
        quizTag={session.stage === "review" ? (session.quizTag ?? null) : null}
        quizExcludeCardId={session.stage === "review" ? (session.quizExclude ?? null) : null}
        quizUnitLimit={session.stage === "review" ? (session.quizUnitLimit ?? null) : null}
        autoConsolidate={consolidateCfg.auto_enter}
        tags={tags}
        onTagQuiz={handleTagQuiz}
        onConsolidate={() =>
          setSession((s) => (s ? { ...s, stage: "consolidate" } : s))
        }
        onExit={handleExitReview}
      />
    );
  }

  return (
    <div className="flex h-full flex-col bg-paper text-ink min-[900px]:flex-row">
      {navOpen && (
        <div
          onClick={() => setNavOpen(false)}
          className="fixed inset-0 z-20 bg-ink/25 min-[900px]:hidden"
        />
      )}

      <Sidebar
        decks={decks}
        notetypes={notetypes}
        stats={stats}
        selectedId={selected}
        view={view}
        wrongCount={quota?.wrong_available ?? 0}
        sprintCount={quota?.sprint_available ?? 0}
        open={navOpen}
        tags={tags}
        activeTag={filterTag}
        onSelect={handleSelect}
        onSelectWrong={handleSelectWrong}
        onSelectSprint={handleSelectSprint}
        onStatClick={handleStatClick}
        onDeckRename={openRenameDeck}
        onSelectTag={handleSelectTag}
        onTagContext={(e, tag) => setMenu({ kind: "tag", x: e.clientX, y: e.clientY, tag })}
        onCreateTag={handleCreateTag}
        onReorderTag={handleReorderTag}
        onToggleCollapse={handleToggleCollapse}
        onCreateDeck={handleCreateDeck}
        onDeckContext={(e, deck) =>
          setMenu({ kind: "deck", x: e.clientX, y: e.clientY, deck })
        }
        onMoveDeck={handleMoveDeck}
        onReorderDeck={handleReorderDeck}
        batchMode={deckBatch !== null}
        batchIds={deckBatch ?? EMPTY_DECK_SET}
        onBatchChange={setDeckBatch}
        onBatchCancel={() => setDeckBatch(null)}
        onBatchDelete={handleDeckBatchDelete}
        tagBatchMode={tagBatch !== null}
        tagBatchIds={tagBatch ?? EMPTY_TAG_SET}
        onTagBatchChange={setTagBatch}
        onTagBatchCancel={() => setTagBatch(null)}
        onTagBatchDelete={handleTagBatchDelete}
        onOpenBackup={() => setBackupOpen(true)}
        onOpenCsv={() => setCsvOpen(true)}
        onOpenPdf={() => setPdfOpen(true)}
        onOpenReviewLog={() => setReviewLogOpen(true)}
        onOpenShortcuts={() => setShortcutOpen(true)}
        onOpenTemplates={() => setTemplateOpen(true)}
        onOpenTrash={() => setTrashOpen(true)}
        onClose={() => setNavOpen(false)}
      />

      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {dirInfo?.warning && !dirNoticeClosed && (
          <div
            data-dir-warning
            className="flex items-start gap-3 border-b border-[#e2d3b3] bg-[#fdf8ec] px-4 py-2 min-[900px]:px-6"
          >
            <div className="min-w-0 flex-1 text-[12px] leading-relaxed text-[#8a6a1f]">
              <p>{dirInfo.warning}</p>
              <p className="mt-0.5 break-all opacity-75">
                当前数据目录：{dirInfo.path}
                {dirInfo.sourceLabel ? `（来源：${dirInfo.sourceLabel}）` : ""}
              </p>
            </div>
            <button
              onClick={() => setDirNoticeClosed(true)}
              aria-label="关闭提示"
              className="shrink-0 rounded p-1 text-[#8a6a1f]/70 transition hover:bg-black/[0.04]"
            >
              <X size={14} />
            </button>
          </div>
        )}
        {guard?.readOnly && (
          <div
            data-guard-readonly
            className="flex items-start gap-3 border-b border-[#e3c4bc] bg-[#fdf1ee] px-4 py-2 min-[900px]:px-6"
          >
            <div className="min-w-0 flex-1 text-[12px] leading-relaxed text-[#8f3a26]">
              <p>
                数据库完整性检查没通过，已进入<strong className="font-medium">只读保护</strong>
                ：卡片照常能看、能搜、能导出，但任何写入都会被拒绝。
                {guard.migrationError ? `升级也失败了（${guard.migrationError}）。` : ""}
              </p>
              {(guard.integrity || guard.rolledBack) && (
                <p className="mt-0.5 break-all opacity-75">
                  {guard.integrity ?? guard.rolledBack}
                </p>
              )}
              <p className="mt-0.5 opacity-75">
                请到「备份与恢复」用最近的备份恢复；恢复前会自动把当前库另存一份，换错了还能换回来。
              </p>
            </div>
            <button
              onClick={() => setBackupOpen(true)}
              className="shrink-0 rounded-md bg-[#8f3a26] px-2.5 py-1 text-[11.5px] text-white transition hover:brightness-95"
            >
              打开备份
            </button>
          </div>
        )}
        {cloud?.newer && !cloudDismissed && (
          <div className="flex items-center gap-3 border-b border-[#e6d9c8] bg-[#fbf7f1] px-4 py-2 min-[900px]:px-6">
            <p className="min-w-0 flex-1 truncate text-[12px] text-[#8a6b4f]">
              云端有更新的备份（{cloud.latestModified} ·{" "}
              {cloud.provider === "baidu" ? "百度网盘" : "WebDAV"}），可能来自另一台机器。
            </p>
            <button
              onClick={() => void handleRestoreCloudLatest()}
              className="shrink-0 rounded-md bg-[#8a6b4f] px-2.5 py-1 text-[11.5px] text-white transition hover:brightness-95"
            >
              恢复到最新
            </button>
            <button
              onClick={() => setCloudDismissed(true)}
              title="本次运行不再提示"
              className="shrink-0 rounded p-1 text-[#8a6b4f]/70 transition hover:bg-black/[0.04] hover:text-[#8a6b4f]"
            >
              <X size={13} strokeWidth={1.8} />
            </button>
          </div>
        )}
        <CardList
          cards={view === "wrong" ? wrongCards : (results ?? cards)}
          onUndoNotice={(text, isError) => (isError ? setError(text) : setHint(text))}
          deckName={deckName}
          notetypes={notetypes}
          loading={loading}
          decks={decks}
          selectedDeckId={view === "deck" ? selected : null}
          onNewCard={openNewCard}
          onOpenNav={() => setNavOpen(true)}
          onCardContext={(e, card) =>
            setMenu({ kind: "card", x: e.clientX, y: e.clientY, card })
          }
          onCardOpen={setViewCard}
          onBlankContext={(e) =>
            setMenu({ kind: "blank", x: e.clientX, y: e.clientY })
          }
          query={query}
          onQueryChange={setQuery}
          tokens={tokens}
          searchDegraded={searchDegraded}
          history={history}
          onPickHistory={(q) => setQuery(q)}
          onRemoveHistory={(q) => setHistory((h) => removeHistory(h, q))}
          onClearHistory={() => setHistory(clearHistory())}
          filterTag={filterTag}
          filterType={filterType}
          onFilterTag={setFilterTag}
          onFilterType={setFilterType}
          sort={cardSort}
          onSort={changeCardSort}
          includeChildren={includeChildren}
          onIncludeChildrenChange={changeIncludeChildren}
          tags={tags}
          searching={searching}
          quota={quota}
          onStartReview={() => setSession({ mode: "mixed", cardId: null, stage: "review" })}
          onStartQuiz={handleStartQuiz}
          variant={view}
          wrongCounts={wrongMap}
          wrongTotal={quota?.wrong_available ?? 0}
          onStartConsolidate={() =>
            setSession({ mode: "mixed", cardId: null, stage: "consolidate" })
          }
          reorderable={
            view === "deck" &&
            !!selected &&
            !query.trim() &&
            !loading &&
            picked.size === 0 &&
            cardSort === "manual"
          }
          onReorder={handleReorder}
          activeId={activeId}
          selected={picked}
          onToggleSelect={handleToggleSelect}
          onClearSelection={clearPicked}
          onBatchAction={batchAction}
        />
      </div>

      <NewCardModal
        open={modalOpen}
        notetypes={notetypes}
        deckName={deckName}
        tags={tags}
        editing={editingCard}
        onClose={closeCardModal}
        onSubmit={handleSubmitCard}
      />

      <CardDetailModal
        card={viewCard}
        notetypes={notetypes}
        onClose={() => setViewCard(null)}
        onEdit={(card) => {
          setViewCard(null);
          setEditingCard(card);
          setModalOpen(true);
        }}
        onPractice={(card) => {
          setViewCard(null);
          setSession({ mode: "mixed", cardId: card.id, stage: "review" });
        }}
        onRemoveTag={handleRemoveTag}
      />

      <ReviewLogModal open={reviewLogOpen} onClose={() => setReviewLogOpen(false)} />
      <ShortcutModal
        open={shortcutOpen}
        onClose={() => setShortcutOpen(false)}
        onSaved={setShortcuts}
      />
      <TemplateEditorModal
        open={templateOpen}
        onClose={() => setTemplateOpen(false)}
        onSaved={() => {
          void refreshMeta();
        }}
      />
      <PdfImportModal
        open={pdfOpen}
        onClose={() => setPdfOpen(false)}
        onDone={() => {
          void reloadAll().catch((e) => setError(String(e)));
        }}
      />
      <TrashModal
        open={trashOpen}
        onRestored={() => {
          void reloadAll().catch((e) => setError(String(e)));
        }}
        onClose={() => setTrashOpen(false)}
      />

      <BackupModal
        open={backupOpen}
        settings={backupCfg}
        deckId={selected}
        deckName={deckName}
        notetypes={notetypes}
        tags={tags}
        pickedIds={[...picked]}
        onChange={setBackupCfg}
        onRestored={handleRestored}
        onOpenCsv={() => {
          setBackupOpen(false);
          setCsvOpen(true);
        }}
        onOpenFenbi={() => {
          setBackupOpen(false);
          setFenbiOpen(true);
        }}
        onClose={() => setBackupOpen(false)}
      />

      <CsvImportModal
        open={csvOpen}
        decks={decks}
        notetypes={notetypes}
        defaultDeckId={selected}
        dataDir={backupCfg.dir.trim() || dirInfo?.path || ""}
        onImported={handleCsvImported}
        onClose={() => setCsvOpen(false)}
      />

      <FenbiBridgeModal open={fenbiOpen} onClose={() => setFenbiOpen(false)} />

      <DeckLimitsModal
        deck={limitsDeck}
        onClose={() => setLimitsDeck(null)}
        onSaved={() => {
          void refreshMeta();
          void refreshQuota(selected);
          setHint("已保存限额");
        }}
      />

      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          items={
            menu.kind === "deck"
              ? deckMenuItems(menu.deck)
              : menu.kind === "card"
                ? cardMenuItems(menu.card)
                : menu.kind === "tag"
                  ? tagMenuItems(menu.tag)
                  : blankMenuItems()
          }
          onClose={() => setMenu(null)}
        />
      )}

      <DeckPicker
        open={deckPickerOpen}
        decks={decks}
        count={picked.size}
        fromDeckId={
          pickedCards.length > 0 &&
          pickedCards.every((c) => c.deck_id === pickedCards[0].deck_id)
            ? pickedCards[0].deck_id
            : null
        }
        onPick={handleBatchMove}
        onClose={() => setDeckPickerOpen(false)}
      />

      <ConfirmDialog spec={dialog} onClose={() => setDialog(null)} />

      {hint && (
        <div className="pointer-events-none fixed bottom-5 left-1/2 -translate-x-1/2 rounded-full bg-ink px-3.5 py-1.5 text-[12px] text-paper shadow-lg">
          {hint}
        </div>
      )}
    </div>
  );
}
