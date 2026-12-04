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
  ImportOutcome,
  DeckLimits,
  DeckStats,
  ExportOptions,
  ExportPreview,
  ExportResult,
  EfficiencyPoint,
  GcResult,
  GradeOutcome,
  GradePreview,
  NotetypeInfo,
  QueueItem,
  QueueMode,
  Rating,
  RestoreResult,
  ReviewLogEntry,
  ReviewQuota,
  SearchResult,
  SyncDir,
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

export const api = {
  listDecks: () => invoke<DeckNode[]>("list_decks"),
  createDeck: (name: string, parentId?: string | null) =>
    invoke<DeckNode>("create_deck", { name, parentId: parentId ?? null }),
  renameDeck: (id: string, name: string) => invoke<void>("rename_deck", { id, name }),
  deleteDeck: (id: string) => invoke<number>("delete_deck", { id }),
  /** 换父级：parentId 为 null = 移到根，追加到新父级末尾 */
  moveDeck: (id: string, parentId: string | null) =>
    invoke<void>("move_deck", { id, parentId }),
  /** 折叠 / 展开（存进 deck.collapsed，不是纯界面状态） */
  setDeckCollapsed: (id: string, collapsed: boolean) =>
    invoke<void>("set_deck_collapsed", { id, collapsed }),

  /** 列表。tag / notetypeType 为筛选条件（null = 不限），sort 为排序（null = 手排） */
  listCards: (
    deckId?: string | null,
    tag?: string | null,
    notetypeType?: string | null,
    sort?: string | null,
  ) =>
    invoke<CardSummary[]>("list_cards", {
      deckId: deckId ?? null,
      tag: tag ?? null,
      notetypeType: notetypeType ?? null,
      sort: sort ?? null,
    }),
  createCard: (
    deckId: string,
    notetypeId: string,
    fields: Record<string, unknown>,
    tags: string[] = [],
    config: Record<string, unknown> = {},
  ) => invoke<string>("create_card", { deckId, notetypeId, fields, tags, config }),
  updateCard: (
    id: string,
    fields: Record<string, unknown>,
    tags: string[] = [],
    config: Record<string, unknown> = {},
  ) => invoke<void>("update_card", { id, fields, tags, config }),
  deleteCard: (id: string) => invoke<void>("delete_card", { id }),
  /** 批量软删，整批一个事务；返回真正被删掉的张数 */
  deleteCards: (ids: string[]) => invoke<number>("delete_cards", { ids }),
  /** 回收站：软删的卡组与卡片 */
  trash: () => invoke<TrashItems>("list_trash"),
  restoreCard: (id: string) => invoke<void>("restore_card", { id }),
  /** 恢复卡组及整棵子树，返回恢复的卡片数 */
  restoreDeck: (id: string) => invoke<number>("restore_deck", { id }),
  /** 媒体库垃圾回收；apply=false 只预览 */
  mediaGc: (apply: boolean) => invoke<GcResult>("media_gc", { apply }),
  /** 批量移动到卡组，按传入顺序追加到末尾 */
  moveCards: (ids: string[], deckId: string) =>
    invoke<number>("move_cards", { ids, deckId }),
  /** 批量追加标签（不覆盖已有），返回被改动过的卡片数 */
  addTags: (ids: string[], tags: string[]) => invoke<number>("add_tags", { ids, tags }),
  /** 暂停 / 取消暂停：暂停的卡不进复习与巩固队列，到期日保留 */
  setCardsSuspended: (ids: string[], suspended: boolean) =>
    invoke<number>("set_cards_suspended", { ids, suspended }),
  duplicateCard: (id: string) => invoke<string>("duplicate_card", { id }),
  /** 拖拽排序：插到 prev 之后、next 之前（邻居基于「已移除拖拽项」的列表） */
  reorderCard: (cardId: string, prevId: string | null, nextId: string | null) =>
    invoke<string>("reorder_card", { cardId, prevId, nextId }),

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
  /** 全库标签清单（含使用次数），按次数降序 */
  listTags: () => invoke<TagStat[]>("list_tags"),
  /** 标签改名：逐张卡替换、同名合并，返回被改动的卡片数 */
  renameTag: (oldTag: string, newTag: string) =>
    invoke<number>("rename_tag", { old: oldTag, new: newTag }),
  /** 删掉一个标签（从所有卡上摘掉），返回被改动的卡片数 */
  deleteTag: (tag: string) => invoke<number>("delete_tag", { tag }),

  listNotetypes: () => invoke<NotetypeInfo[]>("list_notetypes"),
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
  /** 某卡组的限额生效值与来源（自己设的 / 继承自上级 / 全局默认） */
  deckLimits: (deckId: string) => invoke<DeckLimits>("deck_limits", { deckId }),
  /** 写限额；传 null 表示清空 = 跟随上级 */
  setDeckLimits: (deckId: string, newLimit: number | null, reviewLimit: number | null) =>
    invoke<void>("set_deck_limits", { deckId, newLimit, reviewLimit }),
  reviewQueue: (deckId: string | null, mode: QueueMode) =>
    invoke<QueueItem[]>("review_queue", { deckId, mode }),
  /** 右键「立即练习」：无视限额与到期日 */
  practiceQueue: (cardId: string) => invoke<QueueItem[]>("practice_queue", { cardId }),
  /** 随机测验：从若干卡组（各含子组）的并集随机抽 N 张卡，空数组 = 全库 */
  quizQueue: (deckIds: string[] | null, count: number) =>
    invoke<QueueItem[]>("quiz_queue", { deckIds, count }),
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
  /** 导出到 `<dir>/导出/tiku-<时间戳>.<csv|json>`，范围与列由五个开关决定 */
  exportData: (dir: string, format: "csv" | "json", options: ExportOptions) =>
    invoke<ExportResult>("export_data", { dir, format, options }),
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
