import { invoke } from "@tauri-apps/api/core";
import type {
  BaiduStatus,
  BackupEntry,
  BackupResult,
  CardSummary,
  CloudConfig,
  CloudFile,
  CloudLatest,
  ConsolidateItem,
  ConsolidateSettings,
  CsvMapping,
  CsvSnippet,
  DbGuard,
  DeckNode,
  DirInfo,
  ApkgExportResult,
  ImportOutcome,
  ImportReport,
  DeckLimits,
  DeckStats,
  ExportOptions,
  ExportPreview,
  ExportResult,
  EfficiencyPoint,
  FenbiBridgeConfig,
  FenbiBridgeStatus,
  GcResult,
  GradeOutcome,
  GradePreview,
  ModuleStat,
  NotetypeInfo,
  PdfPlan,
  QueueItem,
  QueueMode,
  Rating,
  RestoreResult,
  ReviewLogEntry,
  ReviewQuota,
  SearchResult,
  SyncDir,
  TemplatePreview,
  SyncHandshake,
  SyncMergePlan,
  SyncMergeResult,
  SyncVersionToken,
  TagStat,
  TikuImportResult,
  TikuPackEntry,
  TikuPackInfo,
  TikuPackResult,
  TrashItems,
  UndoOutcome,
  UploadResult,
  WrongCard,
} from "./types";


import { recordEntry } from "./lib/journal";

/** 撤销快照：后端原样吐回的列值，前端只搬运不解释，所以不细分形状 */
export interface UndoCardSnapshot {
  cards: Record<string, unknown>[];
  tags: Record<string, unknown>[];
}

/** 记一步撤销。记失败也不该连累本来那步操作——大不了这一步撤不了 */
function track(label: string, undo: () => Promise<void>, redo: () => Promise<void>) {
  try {
    recordEntry(label, undo, redo);
  } catch {
    /* 栈本身出错不影响用户的操作 */
  }
}

/** 取这几张卡的整行状态；ids 为空时只取标签目录（撤销「新建标签」用） */
async function takeCards(ids: string[]): Promise<UndoCardSnapshot> {
  if (ids.length === 0) {
    return { cards: [], tags: await invoke<Record<string, unknown>[]>("snapshot_tags") };
  }
  return invoke<UndoCardSnapshot>("snapshot_cards", { ids });
}

/**
 * 卡片类写操作的统一记法：前像 → 动作 → 后像，撤销 / 重做各写回一份。
 * 快照在手就不用为每个操作单独写逆操作，批量改标签和改到期走同一条路。
 */
async function cardWrite<T>(label: string, ids: string[], run: () => Promise<T>): Promise<T> {
  let before: UndoCardSnapshot | null = null;
  try {
    before = await takeCards(ids);
  } catch {
    before = null;
  }
  const out = await run();
  if (!before) return out;
  try {
    const after = await takeCards(ids);
    track(
      label,
      async () => {
        // expect 传后像：撤销点之后被评过分的复习单元会跳过，不抹掉复习进度
        await invoke("restore_cards", { snap: before, expect: after });
      },
      async () => {
        await invoke("restore_cards", { snap: after, expect: before });
      },
    );
  } catch {
    /* 后像取不到就这一步不可撤，操作本身已经成功了 */
  }
  return out;
}

/** 卡组类写操作：卡组树很小，整棵树拍两份最省事（顺带存了限额与折叠态） */
async function deckWrite<T>(label: string, run: () => Promise<T>): Promise<T> {
  let before: Record<string, unknown>[] | null = null;
  try {
    before = await invoke<Record<string, unknown>[]>("snapshot_decks");
  } catch {
    before = null;
  }
  const out = await run();
  if (!before) return out;
  try {
    const after = await invoke<Record<string, unknown>[]>("snapshot_decks");
    track(
      label,
      async () => {
        await invoke("restore_decks", { decks: before });
      },
      async () => {
        await invoke("restore_decks", { decks: after });
      },
    );
  } catch {
    /* 同上 */
  }
  return out;
}

/**
 * 标签类写操作。改标签名 / 删标签会顺手改掉贴了这个标签的卡片，
 * 所以先把那些卡一起拍进快照，不然撤销后侧栏回来了、卡片上却没了。
 * `dropIds` 是这一步新建的标签 id，撤销时立碑。
 */
async function tagWrite<T>(
  label: string,
  tagNames: string[],
  run: () => Promise<T>,
  dropIds: string[] = [],
): Promise<T> {
  const ids = new Set<string>();
  for (const name of tagNames) {
    try {
      for (const id of await invoke<string[]>("cards_with_tag", { tag: name })) ids.add(id);
    } catch {
      /* 取不到就当这个标签下没有卡 */
    }
  }
  const before = await takeCards([...ids]);
  const out = await run();
  try {
    const after = await takeCards([...ids]);
    track(
      label,
      async () => {
        await invoke("restore_cards", { snap: before, expect: after });
        if (dropIds.length) await invoke("restore_tags", { tags: [], dropIds });
      },
      async () => {
        await invoke("restore_cards", { snap: after, expect: before });
      },
    );
  } catch {
    /* 同上 */
  }
  return out;
}

export const api = {
  listDecks: () => invoke<DeckNode[]>("list_decks"),
  createDeck: async (name: string, parentId?: string | null) => {
    const deck = await invoke<DeckNode>("create_deck", { name, parentId: parentId ?? null });
    try {
      const after = await invoke<Record<string, unknown>[]>("snapshot_decks");
      track(
        `新建卡组「${name}」`,
        async () => {
          await invoke("delete_deck", { id: deck.id });
        },
        async () => {
          await invoke("restore_decks", { decks: after });
        },
      );
    } catch {
      /* 快照失败就这一步不可撤 */
    }
    return deck;
  },
  renameDeck: (id: string, name: string) =>
    deckWrite("重命名卡组", () => invoke<void>("rename_deck", { id, name })),
  deleteDeck: (id: string) =>
    deckWrite("删除卡组", () => invoke<number>("delete_deck", { id })),
  /** 批量删除卡组：整批只记一步撤销，一次快照一起回滚 */
  deleteDecks: (ids: string[]) =>
    deckWrite(`删除 ${ids.length} 个卡组`, async () => {
      for (const id of ids) await invoke<number>("delete_deck", { id });
    }),
  /** 换父级：parentId 为 null = 移到根，追加到新父级末尾 */
  moveDeck: (id: string, parentId: string | null) =>
    deckWrite("移动卡组", () => invoke<void>("move_deck", { id, parentId })),
  /** 插到 beforeId 前面，成为同级兄弟 */
  reorderDeckBefore: (id: string, before: string) =>
    deckWrite("调整卡组顺序", () => invoke<void>("reorder_deck_before", { id, before })),
  /** 折叠 / 展开（存进 deck.collapsed，不是纯界面状态） */
  setDeckCollapsed: (id: string, collapsed: boolean) =>
    invoke<void>("set_deck_collapsed", { id, collapsed }),

  /** 列表。tag / notetypeType 为筛选条件（null = 不限），sort 为排序（null = 手排）。
   * includeChildren = true 时父组连子组的卡一起取。 */
  listCards: (
    deckId?: string | null,
    tag?: string | null,
    notetypeType?: string | null,
    sort?: string | null,
    includeChildren = false,
  ) =>
    invoke<CardSummary[]>("list_cards", {
      deckId: deckId ?? null,
      tag: tag ?? null,
      notetypeType: notetypeType ?? null,
      sort: sort ?? null,
      includeChildren,
    }),
  createCard: async (
    deckId: string,
    notetypeId: string,
    fields: Record<string, unknown>,
    tags: string[] = [],
    config: Record<string, unknown> = {},
  ) => {
    const id = await invoke<string>("create_card", { deckId, notetypeId, fields, tags, config });
    try {
      const after = await takeCards([id]);
      track(
        "新建卡片",
        async () => {
          await invoke("delete_card", { id });
        },
        async () => {
          await invoke("restore_cards", { snap: after });
        },
      );
    } catch {
      /* 同上 */
    }
    return id;
  },
  /** `label` 只影响撤销提示条上的说法 */
  updateCard: (
    id: string,
    fields: Record<string, unknown>,
    tags: string[] = [],
    config: Record<string, unknown> = {},
    label = "编辑卡片",
  ) => cardWrite(label, [id], () => invoke<void>("update_card", { id, fields, tags, config })),
  /** 编辑已有卡时换题型：字段已由前端按字段顺序搬好，后端单事务落库并对齐复习单元 */
  changeCardNotetype: (
    id: string,
    notetypeId: string,
    fields: Record<string, unknown>,
    tags: string[],
    config: Record<string, unknown>,
  ) =>
    cardWrite("更换题型", [id], () =>
      invoke<void>("change_card_notetype", { id, notetypeId, fields, tags, config }),
    ),
  deleteCard: (id: string) =>
    cardWrite("删除卡片", [id], () => invoke<void>("delete_card", { id })),
  /** 批量软删，整批一个事务；返回真正被删掉的张数 */
  deleteCards: (ids: string[]) =>
    cardWrite(`删除 ${ids.length} 张卡片`, ids, () => invoke<number>("delete_cards", { ids })),
  /** 回收站：软删的卡组与卡片 */
  trash: () => invoke<TrashItems>("list_trash"),
  restoreCard: (id: string) =>
    cardWrite("从回收站恢复卡片", [id], () => invoke<void>("restore_card", { id })),
  /** 恢复卡组及整棵子树，返回恢复的卡片数 */
  restoreDeck: (id: string) =>
    deckWrite("从回收站恢复卡组", () => invoke<number>("restore_deck", { id })),
  /** 媒体库垃圾回收；apply=false 只预览 */
  mediaGc: (apply: boolean) => invoke<GcResult>("media_gc", { apply }),
  /** 批量移动到卡组，按传入顺序追加到末尾 */
  moveCards: (ids: string[], deckId: string) =>
    cardWrite(`移动 ${ids.length} 张卡片`, ids, () => invoke<number>("move_cards", { ids, deckId })),
  /** 批量追加标签（不覆盖已有），返回被改动过的卡片数 */
  addTags: (ids: string[], tags: string[]) =>
    cardWrite(`给 ${ids.length} 张卡加标签`, ids, () => invoke<number>("add_tags", { ids, tags })),
  /** 暂停 / 取消暂停：暂停的卡不进复习与巩固队列，到期日保留 */
  setCardsSuspended: (ids: string[], suspended: boolean) =>
    cardWrite(`${suspended ? "暂停" : "恢复"} ${ids.length} 张卡片`, ids, () =>
      invoke<number>("set_cards_suspended", { ids, suspended }),
    ),
  /** 手动改到期：只挪 due_date，不写复习日志 */
  setCardsDue: (ids: string[], dueAt: number) =>
    cardWrite(`改 ${ids.length} 张卡的到期时间`, ids, () =>
      invoke<number>("set_cards_due", { ids, dueAt }),
    ),
  /** 重置调度回新卡；复习日志保留 */
  resetCardsProgress: (ids: string[]) =>
    cardWrite(`重置 ${ids.length} 张卡的学习进度`, ids, () =>
      invoke<number>("reset_cards_progress", { ids }),
    ),
  duplicateCard: async (id: string) => {
    const copyId = await invoke<string>("duplicate_card", { id });
    try {
      const after = await takeCards([copyId]);
      track(
        "复制卡片",
        async () => {
          await invoke("delete_card", { id: copyId });
        },
        async () => {
          await invoke("restore_cards", { snap: after });
        },
      );
    } catch {
      /* 同上 */
    }
    return copyId;
  },
  /** 拖拽排序：插到 prev 之后、next 之前（邻居基于「已移除拖拽项」的列表） */
  reorderCard: (cardId: string, prevId: string | null, nextId: string | null) =>
    cardWrite("卡片重新排序", [cardId], () =>
      invoke<string>("reorder_card", { cardId, prevId, nextId }),
    ),

  /**
   * 全文搜索：jieba 混合索引，查询侧 AND。deckId 为 null 时全库检索。
   * 返回命中的卡片与实际参与匹配的 token（后者用来做高亮）。
   */
  searchCards: (
    query: string,
    opts: { deckId?: string | null; tag?: string | null; notetypeType?: string | null; limit?: number } = {},
  ) =>
    invoke<SearchResult>("search_cards", {
      query,
      deckId: opts.deckId ?? null,
      tag: opts.tag ?? null,
      notetypeType: opts.notetypeType ?? null,
      limit: opts.limit ?? 200,
    }),

  // ---- 标签 ----
  /** 全库标签目录（含 count=0 的空标签），按用户拖出来的顺序 */
  listTags: () => invoke<TagStat[]>("list_tags"),
  /** 新建空标签；同名时直接返回已有标签 */
  createTag: async (name: string) => {
    // 前像要在建之前取：新行不在里面，撤销时只能靠立碑（dropIds）
    const before = await takeCards([]);
    const stat = await invoke<TagStat>("create_tag", { name });
    try {
      const after = await takeCards([stat.tag]);
      track(
        `新建标签 #${stat.tag}`,
        async () => {
          await invoke("restore_tags", { tags: before.tags, dropIds: [stat.id] });
        },
        async () => {
          await invoke("restore_cards", { snap: after });
        },
      );
    } catch {
      /* 同上 */
    }
    return stat;
  },
  /** 改色：#RRGGBB 或空串恢复默认 */
  setTagColor: (id: string, color: string) =>
    tagWrite("改标签颜色", [], () => invoke<boolean>("set_tag_color", { id, color })),
  /** 拖排序：插到 prev 与 next 之间（邻居传标签 id） */
  reorderTag: (id: string, prev: string | null, next: string | null) =>
    tagWrite("调整标签顺序", [], () => invoke<boolean>("reorder_tag", { id, prev, next })),
  /** 标签改名：逐张卡替换、同名合并，返回被改动的卡片数 */
  renameTag: (oldTag: string, newTag: string) =>
    tagWrite(`标签改名 #${oldTag} → #${newTag}`, [oldTag, newTag], () =>
      invoke<number>("rename_tag", { old: oldTag, new: newTag }),
    ),
  /** 删掉一个标签（从所有卡上摘掉），返回被改动的卡片数 */
  deleteTag: (tag: string) =>
    tagWrite(`删除标签 #${tag}`, [tag], () => invoke<number>("delete_tag", { tag })),
  /** 批量删标签：整批一个事务、一步撤销，返回被改动的卡片数 */
  deleteTags: (tags: string[]) =>
    tagWrite(
      tags.length === 1 ? `删除标签 #${tags[0]}` : `批量删除 ${tags.length} 个标签`,
      tags,
      () => invoke<number>("delete_tags", { tags }),
    ),

  listNotetypes: () => invoke<NotetypeInfo[]>("list_notetypes"),
  /** 用正在编辑的正反面渲染预览；sample=placeholder 表示库中还没有这种题型的卡 */
  templatePreview: (notetypeId: string, ord: number, front: string, back: string) =>
    invoke<TemplatePreview>("template_preview", { notetypeId, ord, front, back }),
  /** 只保存现有模板的正反面，回传渲染期发现的问题 */
  updateNotetypeTemplates: (notetypeId: string, templates: NotetypeInfo["templates"]) =>
    invoke<string[]>("update_notetype_templates", { notetypeId, templates }),
  /** MinerU Markdown 预检：切题 + 归类 + 合并预演，不写库 */
  pdfImportInspect: (
    path: string,
    deck: string,
    tag: string | null,
    keepDuplicates: boolean,
  ) => invoke<PdfPlan>("pdf_import_inspect", { path, deck, tag, keepDuplicates }),
  /** MinerU Markdown 导入：整批一个事务 */
  pdfImportApply: (
    path: string,
    deck: string,
    tag: string | null,
    keepDuplicates: boolean,
  ) => invoke<ImportOutcome>("pdf_import_apply", { path, deck, tag, keepDuplicates }),
  stats: () => invoke<DeckStats>("deck_stats"),

  // ---- 复习引擎 ----
  /** 今日限额与进度。deckId 为 null 时统计全库。 */
  reviewQuota: (deckId?: string | null) =>
    invoke<ReviewQuota>("review_quota", { deckId: deckId ?? null }),
  /** 历史复习记录；days = 0 表示全部，最多返回 limit 条 */
  reviewLog: (days: number, limit = 500, cardId: string | null = null) =>
    invoke<ReviewLogEntry[]>("review_history", { cardId, days, limit }),
  /** 按本地日期聚合的复习效率，days = 0 表示全部 */
  reviewEfficiency: (days: number) =>
    invoke<EfficiencyPoint[]>("review_efficiency", { days }),
  /** 公考模块统计：按一级卡组聚合，days = 0 表示全部 */
  moduleStats: (days: number) => invoke<ModuleStat[]>("module_stats", { days }),
  /** 某卡组的限额生效值与来源（自己设的 / 继承自上级 / 全局默认） */
  deckLimits: (deckId: string) => invoke<DeckLimits>("deck_limits", { deckId }),
  /** 写限额；传 null 表示清空 = 跟随上级 */
  setDeckLimits: (deckId: string, newLimit: number | null, reviewLimit: number | null) =>
    deckWrite("改卡组限额", () =>
      invoke<void>("set_deck_limits", { deckId, newLimit, reviewLimit }),
    ),
  reviewQueue: (deckId: string | null, mode: QueueMode) =>
    invoke<QueueItem[]>("review_queue", { deckId, mode }),
  /** 右键「立即练习」：无视限额与到期日 */
  practiceQueue: (cardId: string) => invoke<QueueItem[]>("practice_queue", { cardId }),
  /** 随机测验：从若干卡组（各含子组）的并集随机抽 N 张卡，空数组 = 全库 */
  quizQueue: (deckIds: string[] | null, count: number) =>
    invoke<QueueItem[]>("quiz_queue", { deckIds, count }),
  /** 举一反三：按标签抽题（不含当前卡），口径同随机测验 */
  tagQuizQueue: (tag: string, excludeCardId: string, count: number) =>
    invoke<QueueItem[]>("tag_quiz_queue", { tag, excludeCardId, count }),
  /** 测验面板池子计数：所选卡组里未删卡片总数 */
  quizPoolCount: (deckIds: string[] | null) =>
    invoke<number>("quiz_pool_count", { deckIds }),
  reviewPreview: (cardId: string, clozeGid = -1, templateOrd = 0) =>
    invoke<GradePreview>("review_preview", { cardId, clozeGid, templateOrd }),
  gradeReview: (
    cardId: string,
    clozeGid: number,
    rating: Rating,
    durationMs: number,
    templateOrd = 0,
  ) =>
    invoke<GradeOutcome>("grade_review", { cardId, clozeGid, rating, durationMs, templateOrd }),
  /** 撤销该复习单元最近一次评分；null = 没有可撤销的记录 */
  undoGrade: (cardId: string, clozeGid: number, templateOrd = 0) =>
    invoke<UndoOutcome | null>("undo_grade", { cardId, clozeGid, templateOrd }),

  // ---- 错题巩固 ----
  /** 只含 wrong_count > 0 的复习单元，按错误次数降序 */
  consolidateQueue: (deckId?: string | null) =>
    invoke<ConsolidateItem[]>("consolidate_queue", { deckId: deckId ?? null }),
  /** 答对才消减 wrong_count；答错不动任何数据 */
  consolidateResult: (cardId: string, clozeGid: number, correct: boolean, templateOrd = 0) =>
    invoke<number>("consolidate_result", { cardId, clozeGid, correct, templateOrd }),
  consolidateSettings: () => invoke<ConsolidateSettings>("consolidate_settings"),
  listWrongCards: (deckId?: string | null) =>
    invoke<WrongCard[]>("list_wrong_cards", { deckId: deckId ?? null }),

  /**
   * WPS 复制公式时，浏览器只能看到截图和压扁的纯文本；真实 OMML 在
   * `Kingsoft WPS 9.0 Format` / `Embed Source` 私有格式里，由 Rust 读回来。
   * 返回含 `<m:oMath>` 的 XML；当前剪贴板不是 WPS 公式时为 null。
   */
  readWpsClipboardMath: () => invoke<string | null>("read_wps_clipboard_math"),

  // ---- 数据出口 ----
  /** 默认备份目录（`<data>/backups`） */
  defaultBackupDir: () => invoke<string>("default_backup_dir"),
  /** 本机已存在的网盘同步目录，界面一键填入 */
  detectSyncDirs: () => invoke<SyncDir[]>("detect_sync_dirs"),
  /** 整库快照到 `dir/tiku-<时间戳>/`，超过 keep 份时清掉最老的 */
  backupNow: (dir: string, includeMedia: boolean, keep: number) =>
    invoke<BackupResult>("backup_now", { dir, includeMedia, keep }),
  listBackups: (dir: string) => invoke<BackupEntry[]>("list_backups", { dir }),
  /** 旧备份补做完整性校验，通过后标记为已校验 */
  verifyBackup: (dir: string, name: string) => invoke<void>("verify_backup", { dir, name }),
  /** 导出到 `<dir>/导出/tiku-<时间戳>.<csv|json>`，范围与列由五个开关决定 */
  exportData: (dir: string, format: "csv" | "json", options: ExportOptions) =>
    invoke<ExportResult>("export_data", { dir, format, options }),
  /** 把界面生成的文本写到用户选中的文件（用时清单 CSV 等） */
  writeTextFile: (path: string, content: string) =>
    invoke<void>("write_text_file", { path, content }),
  /** 导出开关的即时预览，不落盘 */
  exportPreview: (options: ExportOptions) =>
    invoke<ExportPreview>("export_preview", { options }),
  /** 用一份备份文件夹覆盖当前库；会先自动备份当前库 */
  restoreBackup: (path: string) => invoke<RestoreResult>("restore_backup", { path }),
  // ---- 合并导入（P0-4）----
  /** `<dir>/导出/` 下已有的 JSON 导出 */
  listExportFiles: (dir: string) =>
    invoke<TikuPackEntry[]>("list_export_files", { dir }),
  /** 预检：只算会新建多少、哪些重复，不写库 */
  inspectImport: (path: string, keepDuplicates: boolean) =>
    invoke<ImportOutcome>("inspect_import", { path, keepDuplicates }),
  /** 合并导入：整批一个事务，失败全部回滚 */
  importMerge: (path: string, keepDuplicates: boolean) =>
    invoke<ImportOutcome>("import_merge", { path, keepDuplicates }),
  /** Anki `.apkg` 预检（媒体只算 id，不落盘） */
  inspectApkg: (path: string, keepDuplicates: boolean) =>
    invoke<ImportOutcome>("inspect_apkg", { path, keepDuplicates }),
  /** Anki `.apkg` 导入：库一个事务，媒体写在事务外，失败一起清 */
  importApkg: (path: string, keepDuplicates: boolean) =>
    invoke<ImportOutcome>("import_apkg", { path, keepDuplicates }),
  /** Anki `.apkg` 导出（旧版 schema 11 包，可被 Anki 导入） */
  exportApkg: (dir: string, deckId?: string) =>
    invoke<ApkgExportResult>("export_apkg", { dir, deckId: deckId ?? null }),

  /** CSV 第一步：读列名与前 20 行，附一份自动猜的映射。不碰库 */
  csvSnippet: (path: string, delimiter?: string | null, hasHeader?: boolean | null) =>
    invoke<CsvSnippet>("csv_snippet", { path, delimiter, hasHeader }),
  /** `<dir>/导出/` 里已有的 CSV：刚导出的那份改完可以原地导回来 */
  listCsvFiles: (dir: string) => invoke<TikuPackEntry[]>("list_csv_files", { dir }),
  /** CSV 第二步：按映射预检，不写库 */
  csvPlan: (path: string, mapping: CsvMapping, keepDuplicates: boolean) =>
    invoke<ImportOutcome>("csv_plan", { path, mapping, keepDuplicates }),
  /** CSV 第三步：按映射导入，整批一个事务 */
  importCsv: (path: string, mapping: CsvMapping, keepDuplicates: boolean) =>
    invoke<ImportOutcome>("import_csv", { path, mapping, keepDuplicates }),
  /** 把导入报告写成 txt，返回文件路径 */
  exportImportReport: (dir: string, source: string, report: ImportReport) =>
    invoke<string>("export_import_report", { dir, source, report }),

  /** 粉笔网页版桥接：当前开关、端口、令牌、是否在跑 */
  fenbiBridgeStatus: () => invoke<FenbiBridgeStatus>("fenbi_bridge_status"),
  /** 保存桥接配置并立即重启监听；token 留空 = 沿用/自动生成 */
  fenbiBridgeSave: (config: FenbiBridgeConfig) =>
    invoke<FenbiBridgeStatus>("fenbi_bridge_save", { config }),
  /** 渲染错误写进后端日志 */
  reportFrontendError: (message: string, stack: string | null) =>
    invoke<void>("report_frontend_error", { message, stack }),
  /** 导出诊断包（日志 + 版本 + 最近错误，不含题库内容） */
  exportDiagnostics: (dir: string) =>
    invoke<{ path: string; bytes: number }>("export_diagnostics", { dir }),

  // ---- 按卡合并同步 ----
  dueForecast: (days: number) =>
    invoke<{ date: string; count: number }[]>("due_forecast", { days }),

  syncLocalToken: () => invoke<SyncVersionToken>("sync_local_token"),
  syncCheckPack: (path: string) => invoke<SyncHandshake>("sync_check_pack", { path }),
  syncInspect: (path: string) => invoke<SyncMergePlan>("sync_inspect", { path }),
  syncApply: (path: string) => invoke<SyncMergeResult>("sync_apply", { path }),

  /** 启动护栏状态：只读保护 / 迁移回退 / 完整性明细 */
  guardState: () => invoke<DbGuard>("db_guard_state"),
  /** 数据目录是从哪解析出来的（位置文件丢了会带上 warning） */
  dataDirInfo: () => invoke<DirInfo>("data_dir_info"),

  /** 打一个 `.tiku` 题库包到 `<dir>/导出/` */
  exportTikuPack: (dir: string) => invoke<TikuPackResult>("export_tiku_pack", { dir }),
  /** `<dir>/导出/` 下已有的 `.tiku` 包 */
  listTikuPacks: (dir: string) => invoke<TikuPackEntry[]>("list_tiku_packs", { dir }),
  /** 导入前先看一眼：版本、数量、包完不完整 */
  inspectTikuPack: (path: string) => invoke<TikuPackInfo>("inspect_tiku_pack", { path }),
  /** 整库替换式导入；现有库会先自动备份 */
  importTikuPack: (path: string) => invoke<TikuImportResult>("import_tiku_pack", { path }),
  /** 在文件管理器里打开目录/文件 */
  openFolder: (path: string) => invoke<void>("open_folder", { path }),

  // ---- 云同步（WebDAV） ----
  cloudConfig: () => invoke<CloudConfig | null>("cloud_config"),
  cloudSaveConfig: (config: CloudConfig) => invoke<void>("cloud_save_config", { config }),
  /** 探测服务器 + 列远端目录，验证地址与账号 */
  cloudTest: (config: CloudConfig) => invoke<string>("cloud_test", { config }),
  cloudUpload: (config: CloudConfig, backupPath: string, keep: number) =>
    invoke<UploadResult>("cloud_upload", { config, backupPath, keep }),
  cloudList: (config: CloudConfig) => invoke<CloudFile[]>("cloud_list", { config }),
  cloudDownload: (config: CloudConfig, name: string, destDir: string) =>
    invoke<string>("cloud_download", { config, name, destDir }),
  cloudDelete: (config: CloudConfig, name: string) =>
    invoke<void>("cloud_delete", { config, name }),
  /** 云端最新备份 vs 本地库的时间对比；没配置云通道时 provider 为 null */
  cloudLatest: () => invoke<CloudLatest>("cloud_latest"),

  // ---- 云同步（百度网盘） ----
  //
  // 凭据不经过前端：AppKey / SecretKey 由后端读 data/baidu.json，
  // 这里的参数只有「用户从授权页复制回来的 code」和文件名。
  baiduStatus: () => invoke<BaiduStatus>("baidu_status"),
  /** 授权页地址，拿系统浏览器打开 */
  baiduAuthorizeUrl: () => invoke<string>("baidu_authorize_url"),
  /** 打开授权页并返回地址（一步到位，省得前端再调一次系统浏览器） */
  baiduOpenAuthorize: () => invoke<string>("baidu_open_authorize"),
  /** 用授权码换 token，成功后返回账号信息 */
  baiduExchangeCode: (code: string) => invoke<BaiduStatus>("baidu_exchange_code", { code }),
  baiduLogout: () => invoke<void>("baidu_logout"),
  baiduSetRemoteDir: (dir: string) => invoke<string>("baidu_set_remote_dir", { dir }),
  baiduTest: () => invoke<string>("baidu_test"),
  baiduUpload: (backupPath: string, keep: number) =>
    invoke<UploadResult>("baidu_upload", { backupPath, keep }),
  baiduList: () => invoke<CloudFile[]>("baidu_list"),
  baiduDownload: (name: string, destDir: string) =>
    invoke<string>("baidu_download", { name, destDir }),
  baiduDelete: (name: string) => invoke<void>("baidu_delete", { name }),
};
