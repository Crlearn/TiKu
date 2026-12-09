-- ============================================================
-- TiKu 数据模型 v1（已冻结，基线 user_version = 13）
--
-- 冻结的含义：**语义定稿，之后只加不改**。
--   * 这份文件只在「新库」上执行一次（`include_str!` 编进二进制，user_version = 0 时整库跑），
--     所以改它对已有数据库没有任何作用——结构变更一律另写 vN → vN+1 迁移。
--   * 不许改的：review 的调度列（interval 以天为单位、ease_factor、state 四态）、
--     card.fields 的形态（ProseMirror doc JSON + 中文字段键），sort_key 的字典序口径。
--     这三处一旦有真实数据，改语义就得重算全库且无法回滚。
--   * due_date 是唯一的语义例外：P1-10 由「本地零点毫秒」改为「精确时刻毫秒」
--     （learning/relearning 走 1/10 分钟步骤，长期 = 评分时刻 + 整天）。列结构未变，
--     不需要迁移；新旧行混存也安全——到期判定一律用 `due_date <= now`。
--   * 允许的：加表、加列（带默认值）、加索引。FSRS 之类的需求属于这一类，不冲突。
--
-- 命名说明：
--   card 表对应 Anki 的 note（一条笔记），review 表的每一行才是 Anki 的 card
--   （复习单元）。cloze 一张笔记有 N 个 gid，就有 N 条 review 行。
-- 时间单位：全库 INTEGER 毫秒（Unix epoch ms），与 JS Date.now() 对齐。
-- ============================================================

PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA synchronous = NORMAL;

-- ------------------------------------------------------------
-- 1. notetype：模板表，收敛 NOTE / QA / CHOICE / CLOZE 的差异
-- ------------------------------------------------------------
CREATE TABLE notetype (
    id          TEXT PRIMARY KEY,              -- 客户端 UUID
    name        TEXT NOT NULL,                 -- 显示名，如「基础问答」
    type        TEXT NOT NULL
                CHECK (type IN ('NOTE', 'QA', 'CHOICE', 'CLOZE', 'KNOWLEDGE')),
    fields      TEXT NOT NULL,                 -- JSON: [{"name":"问题","order":0},...]
    templates   TEXT NOT NULL,                 -- JSON: [{"name":"Card 1","front":"{{问题}}","back":"{{答案}}"}]
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL,
    sync_version INTEGER NOT NULL DEFAULT 0,
    sync_device  TEXT NOT NULL DEFAULT '',
    deleted     INTEGER NOT NULL DEFAULT 0     -- 0/1
);

-- CLOZE 类型说明：
--   templates 中 front 形如 "{{cloze:内容}}"，运行时扫描 fields.内容 里 cloze
--   节点的 attrs.gid（1、2…），每个 gid 展开成一个复习单元。NOTE/QA/CHOICE
--   为一模板一单元，对应 review.cloze_gid = -1。

-- ------------------------------------------------------------
-- 2. deck：卡组（树形，物化路径 + fractional index 排序）
-- ------------------------------------------------------------
CREATE TABLE deck (
    id                 TEXT PRIMARY KEY,       -- 客户端 UUID
    name               TEXT NOT NULL,
    parent_id          TEXT REFERENCES deck(id) ON DELETE SET NULL,
    path               TEXT NOT NULL,          -- 物化路径 '/uuid/uuid/'，建议深度 <= 5
    depth              INTEGER NOT NULL DEFAULT 0,
    sort_key           TEXT NOT NULL,          -- loro_fractional_index
    daily_new_limit    INTEGER DEFAULT NULL,   -- NULL = 继承父级
    daily_review_limit INTEGER DEFAULT NULL,   -- NULL = 继承父级
    collapsed          INTEGER NOT NULL DEFAULT 0,
    created_at         INTEGER NOT NULL,
    updated_at         INTEGER NOT NULL,
    sync_version       INTEGER NOT NULL DEFAULT 0,
    sync_device  TEXT NOT NULL DEFAULT '',
    deleted            INTEGER NOT NULL DEFAULT 0
);

-- path 说明：每层 37 字符（UUID + 斜杠），5 层约 185 字符。
-- 子树查询用 path LIKE '/root/xxx/%'。卡组移动时级联重写子树 path。

CREATE INDEX idx_deck_parent_sort ON deck(parent_id, sort_key) WHERE deleted = 0;
CREATE INDEX idx_deck_path        ON deck(path) WHERE deleted = 0;

-- ------------------------------------------------------------
-- 3. card：笔记（内容按 notetype 的字段存放）
-- ------------------------------------------------------------
CREATE TABLE card (
    id          TEXT PRIMARY KEY,              -- 客户端 UUID
    deck_id     TEXT NOT NULL REFERENCES deck(id) ON DELETE CASCADE,
    notetype_id TEXT NOT NULL REFERENCES notetype(id),
    fields      TEXT NOT NULL,                 -- JSON: {"问题": <PM doc>, "答案": <PM doc>}
    tags        TEXT NOT NULL DEFAULT '[]',    -- JSON 数组
    sort_key    TEXT NOT NULL,                 -- loro_fractional_index
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL,
    sync_version INTEGER NOT NULL DEFAULT 0,
    sync_device  TEXT NOT NULL DEFAULT '',
    deleted     INTEGER NOT NULL DEFAULT 0
);

-- fields 中的每个值是一个完整 ProseMirror doc（JSON 对象），不是纯字符串。
-- cloze 的 gid 存在于 fields 内 cloze 节点的 attrs.gid，不是表字段。

CREATE INDEX idx_card_deck_sort ON card(deck_id, sort_key) WHERE deleted = 0;
CREATE INDEX idx_card_notetype  ON card(notetype_id) WHERE deleted = 0;
CREATE INDEX idx_card_updated   ON card(updated_at) WHERE deleted = 0;

-- ------------------------------------------------------------
-- 4. review：复习单元（gid 级调度）
-- ------------------------------------------------------------
CREATE TABLE review (
    card_id      TEXT NOT NULL REFERENCES card(id) ON DELETE CASCADE,
    template_ord INTEGER NOT NULL DEFAULT 0,   -- 第几个模板（一张笔记多模板出多张卡）
    cloze_gid    INTEGER NOT NULL DEFAULT -1,  -- 非 cloze 用 -1 哨兵
    interval     REAL    NOT NULL DEFAULT 0,   -- 天，允许小数（hard 档 ×1.3）
    ease_factor  REAL    NOT NULL DEFAULT 2.5,
    due_date     INTEGER NOT NULL,             -- 到期时刻（毫秒，精确；P1-10 起不再归一到零点）
    repetitions  INTEGER NOT NULL DEFAULT 0,
    state        TEXT    NOT NULL DEFAULT 'new'
                 CHECK (state IN ('new', 'learning', 'review', 'relearning')),
    wrong_count  INTEGER NOT NULL DEFAULT 0,
    lapses       INTEGER NOT NULL DEFAULT 0,
    last_wrong_at INTEGER,
    first_seen_at INTEGER,                     -- 该复习单元首次学习时刻，NULL = 未学
    created_at   INTEGER NOT NULL,
    updated_at   INTEGER NOT NULL,
    sync_version INTEGER NOT NULL DEFAULT 0,
    sync_device  TEXT NOT NULL DEFAULT '',
    deleted      INTEGER NOT NULL DEFAULT 0,
    suspended    INTEGER NOT NULL DEFAULT 0,   -- 暂停：不进队列、不参与巩固，到期日保留
    PRIMARY KEY (card_id, template_ord, cloze_gid)
);

-- first_seen_at 放在这里而不是 card 表：cloze 一张笔记有多个 gid，各组的首学
-- 时间互不相同。放 card 会让多组共用一个时间戳，导致限额计数与「今日新学」
-- 判断失真。
-- 新学入口：WHERE state='new' AND first_seen_at IS NULL
-- 限额计数：COUNT(*) WHERE first_seen_at >= 今日 00:00 且 < 次日 00:00

CREATE INDEX idx_review_due         ON review(due_date) WHERE deleted = 0;
CREATE INDEX idx_review_state_first ON review(state, first_seen_at) WHERE deleted = 0;
CREATE INDEX idx_review_wrong       ON review(wrong_count) WHERE wrong_count > 0 AND deleted = 0;

-- ------------------------------------------------------------
-- 5. review_log：复习日志（只追加）
-- ------------------------------------------------------------
CREATE TABLE review_log (
    id              TEXT PRIMARY KEY,          -- 客户端 UUID
    card_id         TEXT NOT NULL,
    template_ord    INTEGER NOT NULL DEFAULT 0, -- 第几个模板（与 review 的三元主键对应）
    cloze_gid       INTEGER NOT NULL DEFAULT -1,
    rating          TEXT NOT NULL CHECK (rating IN ('again', 'hard', 'good')),
    duration        INTEGER NOT NULL DEFAULT 0, -- 毫秒
    interval_before REAL NOT NULL DEFAULT 0,
    interval_after  REAL NOT NULL DEFAULT 0,
    ease_before     REAL,
    ease_after      REAL,
    state_before    TEXT,
    state_after     TEXT,
    reviewed_at     INTEGER NOT NULL,
    -- v8 追加：撤销评分需要的完整「评分前」快照。
    -- 旧日志这五列为 NULL，撤销时会被判为「缺少回滚信息」而不动数据。
    due_before            INTEGER,
    repetitions_before    INTEGER,
    lapses_before         INTEGER,
    wrong_count_before    INTEGER,
    first_seen_before     INTEGER,
    sync_version    INTEGER NOT NULL DEFAULT 0,
    sync_device  TEXT NOT NULL DEFAULT '',
    deleted         INTEGER NOT NULL DEFAULT 0
);

-- 日志表不加外键到 card：软删除后仍需保留历史统计。

CREATE INDEX idx_review_log_card ON review_log(card_id, reviewed_at);
CREATE INDEX idx_review_log_time ON review_log(reviewed_at);

-- ------------------------------------------------------------
-- 6. app_setting：全局设置
-- ------------------------------------------------------------
CREATE TABLE app_setting (
    key        TEXT PRIMARY KEY,
    value      TEXT NOT NULL,                  -- JSON 编码
    updated_at INTEGER NOT NULL
);

INSERT INTO app_setting (key, value, updated_at) VALUES
    ('daily_new_limit',                  '20',      strftime('%s','now') * 1000),
    ('daily_review_limit',               '100',     strftime('%s','now') * 1000),
    ('auto_enter_wrong_consolidation',   'true',    strftime('%s','now') * 1000),
    ('wrong_consecutive_correct_threshold', '1',    strftime('%s','now') * 1000),
    ('wrong_consolidation_max_rounds',   '3',       strftime('%s','now') * 1000);

-- ------------------------------------------------------------
-- 7. tag：标签目录（空标签也能存在；card.tags 仍是卡片上的实际贴标签）
-- ------------------------------------------------------------
-- name 不加 UNIQUE：删除走 deleted=1 墓碑，同名新标签要能复用，唯一约束会挡路。
-- 活跃同名由代码保证唯一；sort_key 用 fractional index，拖拽插入不用重排全表。
CREATE TABLE tag (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    color       TEXT NOT NULL DEFAULT '',
    sort_key    TEXT NOT NULL,
    deleted     INTEGER NOT NULL DEFAULT 0,
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL,
    sync_version INTEGER NOT NULL DEFAULT 0,
    sync_device  TEXT NOT NULL DEFAULT ''
);

CREATE INDEX idx_tag_active ON tag(deleted, sort_key);

-- ------------------------------------------------------------
-- 9. 同步逻辑时钟（P1-11）
-- ------------------------------------------------------------
-- sync_version 是 lamport 计数，sync_device 是最后改动设备的 id；
-- 冲突按 (sync_version, sync_device) 全序比较，不用墙钟。
-- 六张参与同步的表都挂 AFTER INSERT/UPDATE 触发器：普通写入自动推进，
-- 合并远端时显式写版本，触发器不介入。新增表必须补上同样的触发器。

INSERT INTO app_setting (key, value, updated_at) VALUES
    ('sync_lamport',    '0', strftime('%s','now') * 1000),
    ('sync_device_id',  '',  strftime('%s','now') * 1000);

CREATE TRIGGER sync_notetype_ins AFTER INSERT ON notetype WHEN NEW.sync_version = 0 BEGIN
    UPDATE app_setting SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'sync_lamport';
    UPDATE notetype SET
        sync_version = (SELECT CAST(value AS INTEGER) FROM app_setting WHERE key = 'sync_lamport'),
        sync_device  = COALESCE((SELECT value FROM app_setting WHERE key = 'sync_device_id'), '')
    WHERE rowid = NEW.rowid;
END;
CREATE TRIGGER sync_notetype_upd AFTER UPDATE ON notetype WHEN NEW.sync_version = OLD.sync_version BEGIN
    UPDATE app_setting SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'sync_lamport';
    UPDATE notetype SET
        sync_version = (SELECT CAST(value AS INTEGER) FROM app_setting WHERE key = 'sync_lamport'),
        sync_device  = COALESCE((SELECT value FROM app_setting WHERE key = 'sync_device_id'), '')
    WHERE rowid = NEW.rowid;
END;

CREATE TRIGGER sync_deck_ins AFTER INSERT ON deck WHEN NEW.sync_version = 0 BEGIN
    UPDATE app_setting SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'sync_lamport';
    UPDATE deck SET
        sync_version = (SELECT CAST(value AS INTEGER) FROM app_setting WHERE key = 'sync_lamport'),
        sync_device  = COALESCE((SELECT value FROM app_setting WHERE key = 'sync_device_id'), '')
    WHERE rowid = NEW.rowid;
END;
CREATE TRIGGER sync_deck_upd AFTER UPDATE ON deck WHEN NEW.sync_version = OLD.sync_version BEGIN
    UPDATE app_setting SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'sync_lamport';
    UPDATE deck SET
        sync_version = (SELECT CAST(value AS INTEGER) FROM app_setting WHERE key = 'sync_lamport'),
        sync_device  = COALESCE((SELECT value FROM app_setting WHERE key = 'sync_device_id'), '')
    WHERE rowid = NEW.rowid;
END;

CREATE TRIGGER sync_card_ins AFTER INSERT ON card WHEN NEW.sync_version = 0 BEGIN
    UPDATE app_setting SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'sync_lamport';
    UPDATE card SET
        sync_version = (SELECT CAST(value AS INTEGER) FROM app_setting WHERE key = 'sync_lamport'),
        sync_device  = COALESCE((SELECT value FROM app_setting WHERE key = 'sync_device_id'), '')
    WHERE rowid = NEW.rowid;
END;
CREATE TRIGGER sync_card_upd AFTER UPDATE ON card WHEN NEW.sync_version = OLD.sync_version BEGIN
    UPDATE app_setting SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'sync_lamport';
    UPDATE card SET
        sync_version = (SELECT CAST(value AS INTEGER) FROM app_setting WHERE key = 'sync_lamport'),
        sync_device  = COALESCE((SELECT value FROM app_setting WHERE key = 'sync_device_id'), '')
    WHERE rowid = NEW.rowid;
END;

CREATE TRIGGER sync_review_ins AFTER INSERT ON review WHEN NEW.sync_version = 0 BEGIN
    UPDATE app_setting SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'sync_lamport';
    UPDATE review SET
        sync_version = (SELECT CAST(value AS INTEGER) FROM app_setting WHERE key = 'sync_lamport'),
        sync_device  = COALESCE((SELECT value FROM app_setting WHERE key = 'sync_device_id'), '')
    WHERE rowid = NEW.rowid;
END;
CREATE TRIGGER sync_review_upd AFTER UPDATE ON review WHEN NEW.sync_version = OLD.sync_version BEGIN
    UPDATE app_setting SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'sync_lamport';
    UPDATE review SET
        sync_version = (SELECT CAST(value AS INTEGER) FROM app_setting WHERE key = 'sync_lamport'),
        sync_device  = COALESCE((SELECT value FROM app_setting WHERE key = 'sync_device_id'), '')
    WHERE rowid = NEW.rowid;
END;

CREATE TRIGGER sync_review_log_ins AFTER INSERT ON review_log WHEN NEW.sync_version = 0 BEGIN
    UPDATE app_setting SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'sync_lamport';
    UPDATE review_log SET
        sync_version = (SELECT CAST(value AS INTEGER) FROM app_setting WHERE key = 'sync_lamport'),
        sync_device  = COALESCE((SELECT value FROM app_setting WHERE key = 'sync_device_id'), '')
    WHERE rowid = NEW.rowid;
END;
CREATE TRIGGER sync_review_log_upd AFTER UPDATE ON review_log WHEN NEW.sync_version = OLD.sync_version BEGIN
    UPDATE app_setting SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'sync_lamport';
    UPDATE review_log SET
        sync_version = (SELECT CAST(value AS INTEGER) FROM app_setting WHERE key = 'sync_lamport'),
        sync_device  = COALESCE((SELECT value FROM app_setting WHERE key = 'sync_device_id'), '')
    WHERE rowid = NEW.rowid;
END;

CREATE TRIGGER sync_tag_ins AFTER INSERT ON tag WHEN NEW.sync_version = 0 BEGIN
    UPDATE app_setting SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'sync_lamport';
    UPDATE tag SET
        sync_version = (SELECT CAST(value AS INTEGER) FROM app_setting WHERE key = 'sync_lamport'),
        sync_device  = COALESCE((SELECT value FROM app_setting WHERE key = 'sync_device_id'), '')
    WHERE rowid = NEW.rowid;
END;
CREATE TRIGGER sync_tag_upd AFTER UPDATE ON tag WHEN NEW.sync_version = OLD.sync_version BEGIN
    UPDATE app_setting SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'sync_lamport';
    UPDATE tag SET
        sync_version = (SELECT CAST(value AS INTEGER) FROM app_setting WHERE key = 'sync_lamport'),
        sync_device  = COALESCE((SELECT value FROM app_setting WHERE key = 'sync_device_id'), '')
    WHERE rowid = NEW.rowid;
END;

-- ------------------------------------------------------------
-- 8. card_fts：全文索引（外部维护，不用触发器）
-- ------------------------------------------------------------
CREATE VIRTUAL TABLE card_fts USING fts5(
    card_id UNINDEXED,
    tokens,
    tokenize = "unicode61 remove_diacritics 2"
);

-- tokens 存「空格分隔的 token 流」，由应用层在 card 写入/更新时生成：
--   jieba 分词 + 单字 + 双字 n-gram 三路合并去重。
-- 例："人工智能" -> "人工智能 人 工 智 能 人工 工智 智能"
-- 查询侧同样切词后空格连接（FTS5 隐式 AND），不展开 OR：
--   查 "智能" -> tokens MATCH '"智能"'，靠双字 token 命中。
-- 分工词无法用触发器表达，故索引同步在 Rust 侧 CRUD 事务内完成。
