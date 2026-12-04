export interface DeckNode {
  id: string;
  name: string;
  parent_id: string | null;
  path: string;
  depth: number;
  sort_key: string;
  daily_new_limit: number | null;
  daily_review_limit: number | null;
  collapsed: boolean;
  card_count: number;
}

export interface CardSummary {
  id: string;
  deck_id: string;
  notetype_id: string;
  notetype_name: string;
  notetype_type: string;
  fields: Record<string, unknown>;
  tags: string[];
  /** 卡片级配置（选项字母开关等），空对象表示全用默认值 */
  config: Record<string, unknown>;
  sort_key: string;
  created_at: number;
  updated_at: number;
  due: number | null;
  state: string | null;
  /** 该卡所有复习单元都暂停了：不进队列，到期日保留 */
  suspended: boolean;
}

export interface NotetypeInfo {
  id: string;
  name: string;
  type: string;
  fields: { name: string; order: number }[];
  templates: { name: string; front: string; back: string }[];
}

/** 全库标签清单里的一项 */
export interface TagStat {
  tag: string;
  /** 用了这个标签的卡片数 */
  count: number;
}

/** 搜索结果：命中卡片 + 实际参与匹配的 token（界面拿去做高亮） */
export interface SearchResult {
  cards: CardSummary[];
  tokens: string[];
  /** 主查询无结果后放宽为单字 AND；界面需要给出提示 */
  degraded: boolean;
}

export interface DeckStats {
  total_cards: number;
  total_decks: number;
  due_today: number;
  new_cards: number;
}

export type QueueMode = "new" | "review" | "mixed";
export type Rating = "again" | "hard" | "good";

/** 今日限额与进度 */
export interface ReviewQuota {
  new_limit: number;
  review_limit: number;
  new_done: number;
  review_done: number;
  new_left: number;
  review_left: number;
  new_available: number;
  review_available: number;
  /** 卡组子树内 wrong_count > 0 的复习单元数 */
  wrong_available: number;
  /** 连续打卡天数（含今天；今天没学时按昨天算，中间断签归 0） */
  study_streak: number;
  /** 累计学习天数：有评分的不同本地日期数，只增不减 */
  total_study_days: number;
}

/** 复习队列里的一个复习单元 */
/** 复习正面里的一处填空。顺序与 front 中 `{{blank:…}}` 的先后一致 */
export interface BlankUnit {
  /** 所属填空组 */
  gid: number;
  /** 被遮了几个字，界面按它撑开留白宽度 */
  width: number;
  hint: string;
  /** 属于当前复习组：只有这些能在正面被逐个揭开 */
  current: boolean;
  /** 揭开的答案（marker 文本）；非当前组为空 */
  answer: string;
}

export interface QueueItem {
  card_id: string;
  deck_id: string;
  /** 该单元的模板序号：同一张笔记多模板时会各出一条，评分必须带回去 */
  template_ord: number;
  cloze_gid: number;
  notetype_name: string;
  notetype_type: string;
  fields: Record<string, unknown>;
  tags: string[];
  config: Record<string, unknown>;
  front: string;
  back: string;
  /** 正面每一处填空的答案与归属，供「点一处揭一处」 */
  blank_units: BlankUnit[];
  state: string;
  interval: number;
  ease_factor: number;
  repetitions: number;
  due_date: number;
  preview_again: string;
  preview_hard: string;
  preview_good: string;
}

export interface GradePreview {
  again: string;
  hard: string;
  good: string;
}

export interface GradeOutcome {
  interval: number;
  interval_label: string;
  due_date: number;
  state: string;
  ease_factor: number;
  repetitions: number;
  lapses: number;
  wrong_count: number;
  next: GradePreview;
}

/** 撤销一次评分的结果：界面据此把进度与计数退回评分前 */
export interface UndoOutcome {
  card_id: string;
  /** 被撤销的单元属于第几个模板 */
  template_ord: number;
  cloze_gid: number;
  /** 被撤销的那次评分（again / hard / good） */
  rating: string;
  interval: number;
  due_date: number;
  state: string;
}

/** 巩固队列的一项：复习单元 + 它还欠几次 */
export interface ConsolidateItem extends QueueItem {
  wrong_count: number;
  last_wrong_at: number | null;
}

/** 错题集里的一张卡（一张卡可能有多个 cloze 组各错各的） */
export interface WrongCard extends CardSummary {
  wrong_count: number;
  wrong_units: number;
}

export interface ConsolidateSettings {
  /** 正常队列出完后自动进入巩固 */
  auto_enter: boolean;
  /** 需连续答对几次才移出队列，1 = 答对一次即移出 */
  require_streak: number;
}

// ---------------- 数据出口：备份与导出 ----------------

/** 本机探测到的网盘同步目录 */
export interface SyncDir {
  name: string;
  path: string;
}

/** 一份备份（`<dir>/tiku-<时间戳>/`） */
export interface BackupEntry {
  name: string;
  path: string;
  db_bytes: number;
  media_files: number;
  media_bytes: number;
  /** 毫秒 */
  created_at: number;
}

export interface BackupResult {
  entry: BackupEntry;
  /** 超出版数被清掉的旧备份 */
  removed: string[];
}

export interface ExportResult {
  path: string;
  bytes: number;
  rows: number;
}

/**
 * 导出的五个开关。
 *
 * 范围：`cardIds`（选中的卡片）> `deckId`（当前卡组）> 全库。
 * `types` / `tags` 为空数组即不限；`tags` 是「命中任一」。
 */
export interface ExportOptions {
  deckId?: string | null;
  cardIds?: string[] | null;
  types: string[];
  tags: string[];
  includeTags: boolean;
  includeProgress: boolean;
  /** true 保留 `$x$` / `{{c1::…}}` / 图片引用原样；false 转纯文本 */
  richText: boolean;
  /** 带解析：cloze 提示 / 公式源码 / 解析、备注字段 */
  includeAnalysis: boolean;
}

/** 媒体垃圾回收结果 */
export interface GcResult {
  candidates: number;
  bytes: number;
  removed: number;
  freed: number;
  errors: string[];
}

/** 回收站：软删的卡组 */
export interface TrashDeck {
  id: string;
  name: string;
  path: string;
  deleted_at: number;
  card_count: number;
}

/** 回收站：软删的卡片（所属卡组还在；跟卡组一起删的卡归到卡组那行） */
export interface TrashCard {
  id: string;
  deck_name: string;
  question: string;
  deleted_at: number;
}

export interface TrashItems {
  decks: TrashDeck[];
  cards: TrashCard[];
}

/** 历史复习记录一行 */
export interface ReviewLogEntry {
  id: string;
  card_id: string;
  cloze_gid: number;
  /** 题干纯文本预览 */
  question: string;
  rating: Rating;
  state_before: string;
  state_after: string;
  interval_before: number;
  interval_after: number;
  duration: number;
  /** 毫秒时间戳 */
  reviewed_at: number;
}

/** 某一天的复习效率（按本地日期聚合） */
export interface EfficiencyPoint {
  date: string;
  reviews: number;
  /** 0..100，非「重来」评分占比 */
  retention: number;
  avgDurationMs: number;
  avgIntervalGain: number;
}

/** 后端导出进度事件 */
export interface ExportProgress {
  label: string;
  done: number;
  total: number;
}

/** 导出预览的一行：完整版 vs 当前开关导出版 */
export interface PreviewRow {
  label: string;
  full: string;
  exported: string;
}

/** 导出开关的即时预览（后端用与真实导出相同的逻辑生成） */
export interface ExportPreview {
  rows: PreviewRow[];
  losesAnalysis: boolean;
}

/** WebDAV 云同步配置。密码用应用密码，不是登录密码 */
export interface CloudConfig {
  url: string;
  username: string;
  password: string;
  /** 远端目录，如 TiKu；上传时不存在会自动创建 */
  remote_dir: string;
}

/** 远端的一份备份包 */
export interface CloudFile {
  name: string;
  bytes: number;
  /** 服务器给的原始时间串，格式各家不一，原样显示 */
  modified: string;
}

/** 云端最新备份 vs 本地库的时间对比（启动检查「别的机器传过新的没有」） */
export interface CloudLatest {
  provider: "webdav" | "baidu" | null;
  latestName: string | null;
  latestBytes: number | null;
  latestModified: string | null;
  latestMs: number | null;
  localMs: number | null;
  newer: boolean;
  error: string | null;
}

/** 上传结果：传上去的那份 + 顺手清掉的旧备份 */
export interface UploadResult {
  file: CloudFile;
  /** 这次清掉的旧备份名（按删掉的顺序） */
  removed: string[];
  /** 清理失败时的提示。上传本身是成功的，所以只算提醒 */
  prune_warning: string | null;
}

/**
 * 百度网盘登录态。`authorized` 只表示「本地有 token」，
 * token 过期会在下一次真实请求时自动刷新，所以不用前端判断。
 */
export interface BaiduStatus {
  authorized: boolean;
  nickname: string;
  quota_used: number;
  quota_total: number;
  /** 远端目录，第三方应用只能是 `/apps/<应用名>/...` */
  remote_dir: string;
}

/** 限额生效值与它的来历：自己设的 / 从某个上级继承 / 全局默认 */
export interface LimitInfo {
  value: number;
  /** self = 本卡组设定，inherited = 继承自上级，global = 全局默认 */
  source: "self" | "inherited" | "global";
  /** inherited 时的来源卡组名，其余情况为 null */
  deck_name: string | null;
}

/** 某卡组的两条限额：生效值 + 自己设的原始值（null = 跟随上级） */
export interface DeckLimits {
  new: LimitInfo;
  review: LimitInfo;
  own_new: number | null;
  own_review: number | null;
}

/** 恢复备份的结果 */
export interface RestoreResult {
  db_bytes: number;
  /** 恢复前自动存下的那一份（完整路径），恢复错了还能换回来 */
  safety_backup: string;
  /** 从备份里补回来的图片张数 */
  media_files: number;
}

/** 启动护栏状态：库是否被只读保护、迁移有没有回退 */
export interface DbGuard {
  readOnly: boolean;
  /** 当前 schema 版本 */
  version: number;
  /** quick_check 失败明细；只在 readOnly 时可能有值 */
  integrity: string | null;
  /** 完整 integrity_check 输出（已截断），只在 readOnly 时才有 */
  fullCheck: string | null;
  /** 迁移报错原文 */
  migrationError: string | null;
  /** 本次启动做过的回退说明 */
  rolledBack: string | null;
  /** 本次启动从哪个版本迁上来 */
  migratedFrom: number | null;
  /** 迁移前快照文件名（在数据目录 migrate-backup/ 下） */
  snapshot: string | null;
}

/** 数据目录的来源。回退（legacy/standard）时界面必须显示 warning */
export interface DirInfo {
  path: string;
  source: "env" | "mobile" | "pin" | "legacy" | "standard";
  /** 中文说明，直接显示，不用前端再翻译一遍 */
  sourceLabel: string;
  /** 非空表示「没按位置文件走」，要提示用户确认数据源 */
  warning: string | null;
  pinFile: string | null;
}

export interface PackCounts {
  decks: number;
  cards: number;
  reviews: number;
  media: number;
}

/** `.tiku` 包里的 manifest.json */
export interface TikuManifest {
  format: string;
  formatVersion: number;
  /** 打包时库的 schema 版本，比当前程序新就拒绝导入 */
  schemaVersion: number;
  appVersion: string;
  createdAt: number;
  createdAtText: string;
  counts: PackCounts;
  mediaBytes: number;
}

/** 导入前的检查结果 */
export interface TikuPackInfo {
  path: string;
  bytes: number;
  manifest: TikuManifest;
  /** 本程序当前支持的 schema 版本，用来判断导入时会不会迁移 */
  currentSchema: number;
  entries: number;
  /** 名字层面的完整性问题（哈希校验发生在导入时） */
  problems: string[];
}

/** 目录里已有的 `.tiku` 包 */
export interface TikuPackEntry {
  name: string;
  path: string;
  bytes: number;
  modifiedAt: number;
}

export interface TikuPackResult {
  path: string;
  bytes: number;
  counts: PackCounts;
  mediaBytes: number;
  /** 卡片引用了但磁盘上找不到的图片（打包时没带上） */
  missingMedia: string[];
}

export interface TikuImportResult {
  counts: PackCounts;
  mediaFiles: number;
  /** 卡片引用了但包里没有的图片，导入后会缺图 */
  missingMedia: string[];
  safetyBackup: string;
  dbBytes: number;
  fromSchema: number;
}

// ---------------- 合并导入（P0-4） ----------------

export interface ImportDeckPlan {
  /** 「父 / 子」形式的名字路径 */
  label: string;
  newCards: number;
  duplicateCards: number;
}

/** 导入预检结果：所有数字在写库之前算出来，确认框直接用它 */
export interface ImportPlan {
  path: string;
  bytes: number;
  format: string;
  /** 关掉富文本的导出，公式与加粗会丢 */
  isFlat: boolean;
  schemaVersion: number;
  exportedAtText: string | null;
  decksTotal: number;
  decksNew: number;
  decksReused: number;
  notetypesNew: number;
  cardsTotal: number;
  cardsNew: number;
  cardsDuplicate: number;
  /** 带媒体的来源（.apkg）：包里媒体总数 / 要新落盘 / 本地已有可复用 / 不支持的类型 */
  mediaTotal: number;
  mediaNew: number;
  mediaReused: number;
  mediaUnsupported: number;
  perDeck: ImportDeckPlan[];
  /** 非空即不允许导入 */
  problems: string[];
  notes: string[];
}

export interface ImportReport {
  cardsAdded: number;
  cardsSkipped: number;
  decksCreated: number;
  notetypesCreated: number;
  /** 引用了但本机没有的图片 id（Anki 来源是文件名） */
  missingMedia: string[];
  /** 这次实际落盘 / 复用本地同内容文件的媒体数 */
  mediaAdded: number;
  mediaReused: number;
}

export interface ImportOutcome {
  plan: ImportPlan;
  report: ImportReport;
}

// ---------------- CSV 手工映射导入 ----------------

/** 一列在导入后扮演什么。后端按 `role` 分支解析，前端按同一套渲染。 */
export type CsvRole =
  | { role: "ignore" }
  | { role: "deck" }
  | { role: "type" }
  | { role: "tags" }
  | { role: "field"; name: string };

export interface CsvSnippet {
  path: string;
  fileName: string;
  bytes: number;
  /** 嗅探出来的分隔符：`,` / `;` / `\t` / `|` */
  delimiter: string;
  hasHeader: boolean;
  columns: string[];
  /** 数据行数（不含表头、不含全空行） */
  totalRows: number;
  skippedRows: number;
  /** 前 20 行，已按列宽补齐 */
  sample: string[][];
  /** 与 `columns` 一一对应的初始猜测 */
  guess: CsvRole[];
}

export interface CsvMapping {
  delimiter: string;
  hasHeader: boolean;
  columns: CsvRole[];
  defaultDeck: string | null;
  defaultNotetype: string | null;
}
