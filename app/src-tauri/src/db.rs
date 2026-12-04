use crate::guard::{self, GuardState};
use crate::search;
use fractional_index::FractionalIndex;
use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::sync::Mutex;

/// DDL 单一来源：直接嵌入 docs/schema-v1.sql，避免两份漂移。
pub const SCHEMA: &str = include_str!("../../../docs/schema-v1.sql");

/// 连接 + 护栏状态。状态单独一把锁：命令里常年持有连接锁，
/// 读状态的命令不该被它挡住。
pub struct Db(pub Mutex<Connection>, pub Mutex<GuardState>);

impl Db {
    /// 打开库并跑完启动护栏，顺序不能换：
    ///
    /// 1. 先看有没有上次没走完的迁移（`pending.json`），有就先回退；
    /// 2. `quick_check`，坏库直接进只读保护，**不迁移**；
    /// 3. 老库迁移前快照，失败回退并进只读。
    ///
    /// 返回 `Err` 只用于「连打开都做不到」（路径无权限、磁盘满）；
    /// 库损坏、迁移失败都走只读保护，让界面还能起来导数据。
    pub fn open(path: &Path) -> Result<Self, String> {
        if let Some(dir) = path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let mut conn = Connection::open(path).map_err(|e| format!("打开数据库失败：{e}"))?;
        let backup_dir = guard::snapshot_dir(path);
        let mut state = GuardState::default();

        // 1) 上次迁移没走完：回退到快照再继续，别在半个库上接着跑
        if let Some(p) = guard::read_pending(&backup_dir) {
            let snap = backup_dir.join(&p.snapshot);
            let version = guard::user_version(&conn).unwrap_or(0);
            if p.from == version && snap.is_file() {
                guard::rollback(&mut conn, path, &snap, p.from)?;
                state.rolled_back = Some(format!(
                    "上次升级到 v{} 没走完，已回退到升级前的快照",
                    guard::SCHEMA_VERSION
                ));
            }
            guard::clear_pending(&backup_dir);
        }

        // 2) 完整性：坏库不迁移、不写入，只让用户读与导出
        if let Err(detail) = guard::quick_check(&conn) {
            guard::lock_read_only(&conn);
            state.read_only = true;
            state.integrity = Some(detail);
            // 已经进保护了，把深层问题（索引/外键）也跑一遍，明细留给保护页
            state.full_check = Some(guard::full_check(&conn));
            state.version = guard::user_version(&conn).unwrap_or(0);
            return Ok(Db(Mutex::new(conn), Mutex::new(state)));
        }

        guard::configure(&conn).map_err(|e| format!("初始化数据库连接失败：{e}"))?;

        // 3) 迁移：老库先快照，失败回退并进只读
        let version = guard::user_version(&conn).map_err(|e| format!("读库版本失败：{e}"))?;
        if version < guard::SCHEMA_VERSION {
            let snap = if version > 0 {
                Some(guard::pre_migrate_snapshot(&conn, path, version)?)
            } else {
                None // 空库直接建表，没有可回退的东西
            };
            match migrate(&conn) {
                Ok(()) => {
                    guard::clear_pending(&backup_dir);
                    if version > 0 {
                        state.migrated_from = Some(version);
                        state.snapshot = snap
                            .as_ref()
                            .and_then(|p| p.file_name())
                            .map(|n| n.to_string_lossy().into_owned());
                    }
                }
                Err(e) => {
                    let msg = e.to_string();
                    if let Some(s) = &snap {
                        guard::rollback(&mut conn, path, s, version)?;
                        state.rolled_back = Some(format!(
                            "升级到 v{} 失败，已回退到升级前的快照",
                            guard::SCHEMA_VERSION
                        ));
                    }
                    guard::lock_read_only(&conn);
                    state.read_only = true;
                    state.migration_error = Some(msg);
                }
            }
        }
        state.version = guard::user_version(&conn).unwrap_or(version);
        Ok(Db(Mutex::new(conn), Mutex::new(state)))
    }
}

/// 把连接挪到内存库，让出 `tiku.db` 的文件句柄。
///
/// 恢复备份不能一步到位：覆盖前得先删掉旧的 `tiku.db-wal` / `-shm`，而这两步
/// 都必须在连接已经放开磁盘文件之后做。`reopen` 内部虽然也会先切内存库，
/// 但它排在整个覆盖动作之后，来不及。
pub fn detach(conn: &mut Connection) -> rusqlite::Result<()> {
    *conn = Connection::open_in_memory()?;
    Ok(())
}

/// 把连接换成另一个库文件。恢复备份时用。
///
/// 必须先把连接挪到内存库、让出 `tiku.db` 的文件句柄——Windows 上文件被占着时
/// 覆盖会失败（`os error 32`）。顺序是「让出 → 覆盖 → 重新打开」，
/// 中途任何一步失败都要能让界面知道，不要静默把库留在内存态。
pub fn reopen(conn: &mut Connection, path: &Path) -> rusqlite::Result<()> {
    *conn = Connection::open_in_memory()?;
    let fresh = Connection::open(path)?;
    guard::configure(&fresh)?;
    migrate(&fresh)?;
    *conn = fresh;
    Ok(())
}

/// 只换连接、不迁移：回退到快照后用。
///
/// 不能用 `reopen`——那里会跑 `migrate`，而回退的目的正是「停在迁移前的版本」，
/// 一跑迁移就又回到刚才失败的那一步。
pub fn reopen_raw(conn: &mut Connection, path: &Path) -> rusqlite::Result<()> {
    *conn = Connection::open_in_memory()?;
    let fresh = Connection::open(path)?;
    guard::configure(&fresh)?;
    *conn = fresh;
    Ok(())
}

/// 恢复备份后再查一遍完整性；坏了立刻上只读锁。
/// 返回 `(quick_check 明细, 完整 integrity_check 输出)`，`None` = 没问题。
pub fn recheck(conn: &Connection) -> Option<(String, String)> {
    match guard::quick_check(conn) {
        Ok(()) => None,
        Err(detail) => {
            guard::lock_read_only(conn);
            let full = guard::full_check(conn);
            Some((detail, full))
        }
    }
}

pub(crate) fn migrate(conn: &Connection) -> rusqlite::Result<()> {
    let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    if version < 1 {
        conn.execute_batch(SCHEMA)?;
        seed_notetypes(conn)?;
        conn.pragma_update(None, "user_version", 1)?;
    }
    if version < 2 {
        // 占位的时间戳键 → fractional index，保持原有顺序
        reindex_sort_keys(conn)?;
        conn.pragma_update(None, "user_version", 2)?;
    }
    if version < 3 {
        // FTS5 混合索引（jieba 词 + 单字 + 双字）接入，全量重建一次
        search::reindex_all(conn)?;
        conn.pragma_update(None, "user_version", 3)?;
    }
    if version < 4 {
        // n-gram 改为按标点断段（去掉跨标点噪声 token），重建索引
        search::reindex_all(conn)?;
        conn.pragma_update(None, "user_version", 4)?;
    }
    if version < 5 {
        // 选择题的背面模板原来只放了 Stem，答案面与题干一模一样，补上 Options
        conn.execute(
            "UPDATE notetype
             SET templates = ?1, updated_at = ?2
             WHERE type = 'CHOICE' AND templates NOT LIKE '%{{Options}}%'",
            params![
                r#"[{"name":"Card 1","front":"{{Stem}}","back":"{{Stem}}\n\n{{Options}}"}]"#,
                now_ms()
            ],
        )?;
        conn.pragma_update(None, "user_version", 5)?;
    }
    if version < 6 {
        // 模板字段名中文化：Question/Answer → 问题/答案 等，三处引用一起改
        localize_field_names(conn)?;
        conn.pragma_update(None, "user_version", 6)?;
    }
    if version < 7 {
        // 选择题加「答案」，四类都加「解析」；card 加 config 列存每卡配置
        // （选项前的 A/B/C/D 字母开关等）。模板不动：答案 / 解析由前端结构化渲染
        // （选项标绿、横线分割、拖拽），模板里的 front/back 只负责题干 / 答案主体。
        add_answer_and_analysis(conn)?;
        conn.pragma_update(None, "user_version", 7)?;
    }
    if version < 8 {
        // review_log 补「评分前」完整快照，撤销才能把 due / repetitions / lapses /
        // wrong_count / first_seen_at 一起还原（interval / ease / state 早就有）。
        add_review_log_before_columns(conn)?;
        conn.pragma_update(None, "user_version", 8)?;
    }
    if version < 9 {
        // P1-8：一张笔记可以按多个模板各出一个复习单元，review 的主键从
        // (card_id, cloze_gid) 扩成 (card_id, template_ord, cloze_gid)。
        // SQLite 改不了主键，只能重建表再拷数据；存量行全部落在 ord = 0。
        add_review_template_ord(conn)?;
        conn.pragma_update(None, "user_version", 9)?;
    }
    if version < 10 {
        // P0-5：暂停。只加一列开关，到期日原样留着，取消暂停就按原日子回来。
        // 不新增 `suspended_at`：界面上「多久前暂停的」价值不大，
        // 真要看时间可以直接读 `updated_at`。
        add_review_suspended(conn)?;
        conn.pragma_update(None, "user_version", 10)?;
    }
    Ok(())
}

/// v9 → v10：`review` 加 `suspended`。
///
/// 幂等加列：迁移中断后重试、或新库本来就有这一列，都不会报错。
fn add_review_suspended(conn: &Connection) -> rusqlite::Result<()> {
    if !has_column(conn, "review", "suspended")? {
        conn.execute(
            "ALTER TABLE review ADD COLUMN suspended INTEGER NOT NULL DEFAULT 0",
            [],
        )?;
    }
    Ok(())
}

/// v8 → v9：`review` 加 `template_ord` 并重建为三元主键，`review_log` 同步加列。
///
/// 为什么不新增 `card_unit` 表：`review` 的一行本来就是「一个可独立调度的单元」，
/// 只要主键容得下模板序号就够了。多一层表等于所有读写都多一次 JOIN，
/// 而单元的存在性完全可以从 review 行（含软删）反推，没有额外信息可存。
///
/// 拷贝时把 `last_wrong_at` 等所有列原样带上；`deleted` 也保留——回收站里的
/// 单元同样是历史的一部分，重建不该把删除标记洗掉。
fn add_review_template_ord(conn: &Connection) -> rusqlite::Result<()> {
    if !has_column(conn, "review_log", "template_ord")? {
        conn.execute(
            "ALTER TABLE review_log ADD COLUMN template_ord INTEGER NOT NULL DEFAULT 0",
            [],
        )?;
    }
    // 幂等：上次迁移中断后重试时，review 可能已经是新结构
    if has_column(conn, "review", "template_ord")? {
        return Ok(());
    }

    conn.execute_batch(
        "BEGIN;
         CREATE TABLE review_v9 (
             card_id      TEXT NOT NULL REFERENCES card(id) ON DELETE CASCADE,
             template_ord INTEGER NOT NULL DEFAULT 0,
             cloze_gid    INTEGER NOT NULL DEFAULT -1,
             interval     REAL    NOT NULL DEFAULT 0,
             ease_factor  REAL    NOT NULL DEFAULT 2.5,
             due_date     INTEGER NOT NULL,
             repetitions  INTEGER NOT NULL DEFAULT 0,
             state        TEXT    NOT NULL DEFAULT 'new'
                          CHECK (state IN ('new', 'learning', 'review', 'relearning')),
             wrong_count  INTEGER NOT NULL DEFAULT 0,
             lapses       INTEGER NOT NULL DEFAULT 0,
             last_wrong_at INTEGER,
             first_seen_at INTEGER,
             created_at   INTEGER NOT NULL,
             updated_at   INTEGER NOT NULL,
             sync_version INTEGER NOT NULL DEFAULT 0,
             deleted      INTEGER NOT NULL DEFAULT 0,
             PRIMARY KEY (card_id, template_ord, cloze_gid)
         );
         INSERT INTO review_v9 (
             card_id, template_ord, cloze_gid, interval, ease_factor, due_date,
             repetitions, state, wrong_count, lapses, last_wrong_at, first_seen_at,
             created_at, updated_at, sync_version, deleted
         )
         SELECT card_id, 0, cloze_gid, interval, ease_factor, due_date,
                repetitions, state, wrong_count, lapses, last_wrong_at, first_seen_at,
                created_at, updated_at, sync_version, deleted
         FROM review;
         DROP TABLE review;
         ALTER TABLE review_v9 RENAME TO review;
         COMMIT;",
    )?;

    // 索引跟着旧表一起被 DROP 掉了，重建。名字必须与 schema-v1.sql 一致，
    // 否则新库与迁移库的索引集合会不同。
    for sql in [
        "CREATE INDEX IF NOT EXISTS idx_review_due         ON review(due_date) WHERE deleted = 0",
        "CREATE INDEX IF NOT EXISTS idx_review_state_first ON review(state, first_seen_at) WHERE deleted = 0",
        "CREATE INDEX IF NOT EXISTS idx_review_wrong       ON review(wrong_count) WHERE wrong_count > 0 AND deleted = 0",
    ] {
        conn.execute(sql, [])?;
    }

    // 重建是手工 SQL，跑完必须自己验一遍外键：万一拷贝漏行或 card 已被删，
    // 这里会立刻炸出来，走回退而不是留个半坏的库。
    let bad: i64 = conn.query_row(
        "SELECT COUNT(*) FROM pragma_foreign_key_check('review')",
        [],
        |r| r.get(0),
    )?;
    if bad > 0 {
        return Err(rusqlite::Error::SqliteFailure(
            rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_CONSTRAINT),
            Some(format!("review 重建后外键不一致：{bad} 行")),
        ));
    }
    Ok(())
}

/// v7 → v8：`review_log` 追加撤销所需的 before 快照列。
///
/// 只加列不改旧列；旧日志这些列为 NULL，撤销时按「缺少回滚信息」拒绝，
/// 不会用猜测值把调度写坏。
fn add_review_log_before_columns(conn: &Connection) -> rusqlite::Result<()> {
    for (col, ty) in [
        ("due_before", "INTEGER"),
        ("repetitions_before", "INTEGER"),
        ("lapses_before", "INTEGER"),
        ("wrong_count_before", "INTEGER"),
        ("first_seen_before", "INTEGER"),
    ] {
        if !has_column(conn, "review_log", col)? {
            conn.execute(&format!("ALTER TABLE review_log ADD COLUMN {col} {ty}"), [])?;
        }
    }
    Ok(())
}

/// 表里是否已经有这一列（迁移幂等判断用）。
fn has_column(conn: &Connection, table: &str, column: &str) -> rusqlite::Result<bool> {
    let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})"))?;
    let names = stmt
        .query_map([], |r| r.get::<_, String>(1))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(names.iter().any(|n| n == column))
}

/// v6 → v7：card 加 `config` 列（卡片级配置 JSON），四类 notetype 追加字段。
///
/// CHOICE 追加「答案」+「解析」，其余 QA / NOTE / CLOZE 只追加「解析」。
/// 字段追加到末尾、order 递增；已存在同名字段则跳过（幂等，防重复迁移）。
/// 存量卡片不补空键：读取端 `fields.get("解析")` 拿不到就当空，编辑保存后自然补齐。
fn add_answer_and_analysis(conn: &Connection) -> rusqlite::Result<()> {
    // 幂等：某些路径（测试里手改 user_version 回退再迁移、上次迁移中断）
    // 会让 config 列已经存在，直接 ALTER 会报 duplicate column。
    if !has_column(conn, "card", "config")? {
        conn.execute(
            "ALTER TABLE card ADD COLUMN config TEXT NOT NULL DEFAULT '{}'",
            [],
        )?;
    }

    const EXTRA: [(&str, &[&str]); 4] = [
        ("QA", &["解析"]),
        ("NOTE", &["解析"]),
        ("CHOICE", &["答案", "解析"]),
        ("CLOZE", &["解析"]),
    ];

    for (ty, extra) in EXTRA {
        let rows: Vec<(String, String)> = {
            let mut stmt = conn.prepare("SELECT id, fields FROM notetype WHERE type = ?1")?;
            stmt.query_map(params![ty], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<rusqlite::Result<_>>()?
        };
        for (nt_id, fields_json) in rows {
            let mut fields: serde_json::Value =
                serde_json::from_str(&fields_json).unwrap_or_default();
            let arr = match fields.as_array_mut() {
                Some(a) => a,
                None => continue,
            };
            let mut order = arr
                .iter()
                .filter_map(|f| f.get("order").and_then(|v| v.as_i64()))
                .max()
                .unwrap_or(-1);
            for name in extra {
                let exists = arr
                    .iter()
                    .any(|f| f.get("name").and_then(|v| v.as_str()) == Some(*name));
                if exists {
                    continue;
                }
                order += 1;
                arr.push(serde_json::json!({ "name": *name, "order": order }));
            }
            conn.execute(
                "UPDATE notetype SET fields = ?1, updated_at = ?2 WHERE id = ?3",
                params![fields.to_string(), now_ms(), nt_id],
            )?;
        }
    }
    Ok(())
}

/// 内置模板的字段名从英文改成中文。
///
/// 字段名同时出现在三个地方，漏一处就会「模板取不到值、正文空白」：
///   notetype.fields 的 name、notetype.templates 里的 `{{占位符}}`、card.fields 的键。
/// 所以放在同一个迁移里一次改完，且只对已知的旧名做替换，自定义模板不受影响。
fn localize_field_names(conn: &Connection) -> rusqlite::Result<()> {
    const GROUPS: [(&str, &[(&str, &str)]); 4] = [
        ("QA", &[("Question", "问题"), ("Answer", "答案")]),
        ("NOTE", &[("Front", "正面"), ("Back", "背面")]),
        ("CHOICE", &[("Stem", "题干"), ("Options", "选项")]),
        ("CLOZE", &[("Text", "内容")]),
    ];

    for (ty, pairs) in GROUPS {
        let rows: Vec<(String, String, String)> = {
            let mut stmt =
                conn.prepare("SELECT id, fields, templates FROM notetype WHERE type = ?1")?;
            stmt.query_map(params![ty], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
                .collect::<rusqlite::Result<_>>()?
        };

        for (nt_id, fields_json, tpl_json) in rows {
            let mut nt_fields: serde_json::Value =
                serde_json::from_str(&fields_json).unwrap_or_default();
            if let Some(arr) = nt_fields.as_array_mut() {
                for f in arr.iter_mut() {
                    let old = f.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string();
                    if let Some((_, new)) = pairs.iter().find(|(o, _)| *o == old.as_str()) {
                        f["name"] = serde_json::Value::String((*new).to_string());
                    }
                }
            }

            let mut nt_tpl: serde_json::Value =
                serde_json::from_str(&tpl_json).unwrap_or_default();
            if let Some(arr) = nt_tpl.as_array_mut() {
                for t in arr.iter_mut() {
                    for key in ["front", "back"] {
                        let Some(src) = t.get(key).and_then(|v| v.as_str()) else {
                            continue;
                        };
                        let mut s = src.to_string();
                        for (old, new) in pairs {
                            s = s.replace(&format!("{{{{{old}}}}}"), &format!("{{{{{new}}}}}"));
                            s = s.replace(
                                &format!("{{{{cloze:{old}}}}}"),
                                &format!("{{{{cloze:{new}}}}}"),
                            );
                        }
                        t[key] = serde_json::Value::String(s);
                    }
                }
            }

            conn.execute(
                "UPDATE notetype SET fields = ?1, templates = ?2, updated_at = ?3 WHERE id = ?4",
                params![nt_fields.to_string(), nt_tpl.to_string(), now_ms(), nt_id],
            )?;

            let cards: Vec<(String, String)> = {
                let mut stmt =
                    conn.prepare("SELECT id, fields FROM card WHERE notetype_id = ?1")?;
                stmt.query_map(params![nt_id], |r| Ok((r.get(0)?, r.get(1)?)))?
                    .collect::<rusqlite::Result<_>>()?
            };

            for (cid, card_fields) in cards {
                let Ok(serde_json::Value::Object(obj)) =
                    serde_json::from_str::<serde_json::Value>(&card_fields)
                else {
                    continue;
                };
                let mut renamed = serde_json::Map::new();
                for (k, v) in obj {
                    let key = match pairs.iter().find(|(o, _)| *o == k.as_str()) {
                        Some((_, new)) => (*new).to_string(),
                        None => k,
                    };
                    renamed.insert(key, v);
                }
                conn.execute(
                    "UPDATE card SET fields = ?1 WHERE id = ?2",
                    params![serde_json::Value::Object(renamed).to_string(), cid],
                )?;
            }
        }
    }
    Ok(())
}

fn seed_notetypes(conn: &Connection) -> rusqlite::Result<()> {
    let now = now_ms();
    let seeds = [
        (
            "00000000-0000-0000-0000-000000000001",
            "基础问答",
            "QA",
            r#"[{"name":"问题","order":0},{"name":"答案","order":1},{"name":"解析","order":2}]"#,
            r#"[{"name":"Card 1","front":"{{问题}}","back":"{{答案}}"}]"#,
        ),
        (
            "00000000-0000-0000-0000-000000000002",
            "正反面",
            "NOTE",
            r#"[{"name":"正面","order":0},{"name":"背面","order":1},{"name":"解析","order":2}]"#,
            r#"[{"name":"Card 1","front":"{{正面}}","back":"{{背面}}"}]"#,
        ),
        (
            "00000000-0000-0000-0000-000000000003",
            "选择题",
            "CHOICE",
            r#"[{"name":"题干","order":0},{"name":"选项","order":1},{"name":"答案","order":2},{"name":"解析","order":3}]"#,
            r#"[{"name":"Card 1","front":"{{题干}}","back":"{{题干}}\n\n{{选项}}"}]"#,
        ),
        (
            "00000000-0000-0000-0000-000000000004",
            "填空",
            "CLOZE",
            r#"[{"name":"内容","order":0},{"name":"解析","order":1}]"#,
            r#"[{"name":"Card 1","front":"{{cloze:内容}}","back":"{{cloze:内容}}"}]"#,
        ),
    ];
    for (id, name, ty, fields, templates) in seeds {
        conn.execute(
            "INSERT INTO notetype (id, name, type, fields, templates, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)",
            params![id, name, ty, fields, templates, now],
        )?;
    }
    Ok(())
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

// ---------------- 排序键 ----------------
//
// 采用 fractional index（Figma《Realtime Editing of Ordered Sequences》那套思路）：
// 键是字节序列，字典序即列表顺序，任意两个键之间总能再造一个键。
// 存储形态是十六进制字符串（每字节两个字符），所以 SQLite 的 TEXT 排序
// 与 FractionalIndex 的比较结果完全一致。
//
// 规则：
//   字母表   0-9 a-f，每字节两位
//   终止符   0x80（内部隐含，不出现在字符串末尾的语义中）
//   初始键   [0x80] → "80"
//   追加     对当前最大键取 new_after，逐字节 +1：80 → 81 → … → ff，再往后自动加长
//   插入     对左右邻居取 new_between，长度按需增长，不存在精度上限
//
// 详见 docs/SORT-KEY.md。

/// 生成 `prev` 之后的键；`prev` 为空表示该作用域的第一个条目。
fn key_after(prev: Option<&str>) -> String {
    match prev.and_then(|s| FractionalIndex::from_string(s).ok()) {
        Some(idx) => FractionalIndex::new_after(&idx).to_string(),
        None => FractionalIndex::default().to_string(),
    }
}

/// 在 `lower` 与 `upper` 之间生成键，任一端为 None 表示该侧无界。
/// 两侧都无界得到初始键；两端相等或逆序返回 None。
#[allow(dead_code)] // 拖拽排序接入后启用
pub fn sort_key_between(lower: Option<&str>, upper: Option<&str>) -> Option<String> {
    let lo = lower.and_then(|s| FractionalIndex::from_string(s).ok());
    let hi = upper.and_then(|s| FractionalIndex::from_string(s).ok());
    FractionalIndex::new(lo.as_ref(), hi.as_ref()).map(|k| k.to_string())
}

fn deck_max_key(conn: &Connection, parent_id: Option<&str>) -> rusqlite::Result<Option<String>> {
    match parent_id {
        Some(pid) => conn.query_row(
            "SELECT MAX(sort_key) FROM deck WHERE deleted = 0 AND parent_id = ?1",
            params![pid],
            |r| r.get(0),
        ),
        None => conn.query_row(
            "SELECT MAX(sort_key) FROM deck WHERE deleted = 0 AND parent_id IS NULL",
            [],
            |r| r.get(0),
        ),
    }
}

fn card_max_key(conn: &Connection, deck_id: &str) -> rusqlite::Result<Option<String>> {
    conn.query_row(
        "SELECT MAX(sort_key) FROM card WHERE deleted = 0 AND deck_id = ?1",
        params![deck_id],
        |r| r.get(0),
    )
}

/// 把历史数据（旧的时间戳键）整体重排为 fractional index，保持原有顺序。
/// 分组依据：卡组按父级、卡片按所属卡组。
fn reindex_sort_keys(conn: &Connection) -> rusqlite::Result<()> {
    let mut decks: Vec<(String, Option<String>)> = Vec::new();
    {
        let mut stmt = conn.prepare(
            "SELECT id, parent_id FROM deck WHERE deleted = 0
             ORDER BY COALESCE(parent_id, ''), sort_key",
        )?;
        let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
        for row in rows {
            decks.push(row?);
        }
    }
    let mut prev: Option<String> = None;
    let mut group: Option<Option<String>> = None;
    for (id, parent) in decks {
        if group.as_ref() != Some(&parent) {
            prev = None;
            group = Some(parent);
        }
        let key = key_after(prev.as_deref());
        conn.execute("UPDATE deck SET sort_key = ?1 WHERE id = ?2", params![key, id])?;
        prev = Some(key);
    }

    let mut cards: Vec<(String, String)> = Vec::new();
    {
        let mut stmt =
            conn.prepare("SELECT id, deck_id FROM card WHERE deleted = 0 ORDER BY deck_id, sort_key")?;
        let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
        for row in rows {
            cards.push(row?);
        }
    }
    let mut prev: Option<String> = None;
    let mut group: Option<String> = None;
    for (id, deck) in cards {
        if group.as_ref() != Some(&deck) {
            prev = None;
            group = Some(deck);
        }
        let key = key_after(prev.as_deref());
        conn.execute("UPDATE card SET sort_key = ?1 WHERE id = ?2", params![key, id])?;
        prev = Some(key);
    }
    Ok(())
}

// ---------------- 模型 ----------------

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeckNode {
    pub id: String,
    pub name: String,
    pub parent_id: Option<String>,
    pub path: String,
    pub depth: i64,
    pub sort_key: String,
    pub daily_new_limit: Option<i64>,
    pub daily_review_limit: Option<i64>,
    pub collapsed: bool,
    pub card_count: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CardSummary {
    pub id: String,
    pub deck_id: String,
    pub notetype_id: String,
    pub notetype_name: String,
    pub notetype_type: String,
    pub fields: serde_json::Value,
    pub tags: Vec<String>,
    pub sort_key: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub due: Option<i64>,
    pub state: Option<String>,
    /// 卡片级配置 JSON（如选择题「选项前显示字母」开关）。默认 `{}`。
    pub config: serde_json::Value,
    /// 该卡的所有复习单元都处于暂停状态。暂停不进队列，到期日保留。
    pub suspended: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NotetypeInfo {
    pub id: String,
    pub name: String,
    pub r#type: String,
    pub fields: serde_json::Value,
    pub templates: serde_json::Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeckStats {
    pub total_cards: i64,
    pub total_decks: i64,
    pub due_today: i64,
    pub new_cards: i64,
}

// ---------------- 卡组 ----------------

pub fn list_decks(conn: &Connection) -> rusqlite::Result<Vec<DeckNode>> {
    let mut stmt = conn.prepare(
        "SELECT d.id, d.name, d.parent_id, d.path, d.depth, d.sort_key,
                d.daily_new_limit, d.daily_review_limit, d.collapsed,
                (SELECT COUNT(*) FROM card c WHERE c.deck_id = d.id AND c.deleted = 0)
         FROM deck d
         WHERE d.deleted = 0
         ORDER BY d.depth, d.sort_key",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok(DeckNode {
            id: r.get(0)?,
            name: r.get(1)?,
            parent_id: r.get(2)?,
            path: r.get(3)?,
            depth: r.get(4)?,
            sort_key: r.get(5)?,
            daily_new_limit: r.get(6)?,
            daily_review_limit: r.get(7)?,
            collapsed: r.get::<_, i64>(8)? != 0,
            card_count: r.get(9)?,
        })
    })?;
    rows.collect()
}

pub fn create_deck(
    conn: &Connection,
    name: &str,
    parent_id: Option<&str>,
) -> rusqlite::Result<DeckNode> {
    let id = uuid::Uuid::new_v4().to_string();
    let now = now_ms();
    let sort_key = key_after(deck_max_key(conn, parent_id)?.as_deref());

    let (path, depth) = match parent_id {
        Some(pid) => {
            let (ppath, pdepth): (String, i64) = conn.query_row(
                "SELECT path, depth FROM deck WHERE id = ?1 AND deleted = 0",
                params![pid],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            (format!("{}{}/", ppath, id), pdepth + 1)
        }
        None => (format!("/{}/", id), 0),
    };

    conn.execute(
        "INSERT INTO deck (id, name, parent_id, path, depth, sort_key, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)",
        params![id, name, parent_id, path, depth, sort_key, now],
    )?;

    Ok(DeckNode {
        id,
        name: name.to_string(),
        parent_id: parent_id.map(|s| s.to_string()),
        path,
        depth,
        sort_key,
        daily_new_limit: None,
        daily_review_limit: None,
        collapsed: false,
        card_count: 0,
    })
}

/// 把一个卡组挂到新父级下（`None` = 移到根部），追加到新父级的末尾。
///
/// 移动不只是改一行的 `parent_id`：后代的 `path` 与 `depth` 全都得跟着搬，
/// 否则按 `path LIKE '<前缀>%'` 做的子树查询（删除卡组、限额继承、列表缩进）
/// 仍然指在旧位置。两种目标是非法的一是自己，二是自己的子孙——后者会让
/// 新旧前缀互相包含，成环之后 path 永远收敛不了。
pub fn move_deck(conn: &Connection, id: &str, new_parent: Option<&str>) -> rusqlite::Result<()> {
    let (old_path, old_depth): (String, i64) = conn.query_row(
        "SELECT path, depth FROM deck WHERE id = ?1 AND deleted = 0",
        params![id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;

    let (parent_path, parent_depth) = match new_parent {
        Some(pid) if pid == id => {
            return Err(rusqlite::Error::InvalidParameterName(
                "不能把卡组移到它自己下面".into(),
            ))
        }
        Some(pid) => {
            let (p, d): (String, i64) = conn.query_row(
                "SELECT path, depth FROM deck WHERE id = ?1 AND deleted = 0",
                params![pid],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            // 目标在自己的子树里：搬过去就成环
            if p.starts_with(&old_path) {
                return Err(rusqlite::Error::InvalidParameterName(
                    "不能把卡组移到它的子卡组下面".into(),
                ));
            }
            (p, d)
        }
        None => (String::new(), -1),
    };

    // 根部的前缀是空串，但路径本身要以 `/` 开头（与 create_deck 的 `/{id}/` 对齐）
    let new_path = if parent_path.is_empty() {
        format!("/{id}/")
    } else {
        format!("{parent_path}{id}/")
    };
    let new_depth = parent_depth + 1;
    let shift = new_depth - old_depth;
    let now = now_ms();
    let sort_key = key_after(deck_max_key(conn, new_parent)?.as_deref());

    let tx = conn.unchecked_transaction()?;
    tx.execute(
        "UPDATE deck SET path = ?1, depth = ?2, parent_id = ?3, sort_key = ?4, updated_at = ?5
         WHERE id = ?6",
        params![new_path, new_depth, new_parent, sort_key, now, id],
    )?;
    // 后代整段换前缀、深度平移。`id <> ?id` 是为了排除自己：
    // 移到根时新旧路径相同，不排除会把自己也算成后代再改一遍。
    if new_path != old_path {
        tx.execute(
            "UPDATE deck
                SET path = replace(path, ?1, ?2),
                    depth = depth + ?3,
                    updated_at = ?4
              WHERE deleted = 0 AND id <> ?5 AND path LIKE ?6",
            params![old_path, new_path, shift, now, id, format!("{old_path}%")],
        )?;
    }
    tx.commit()?;
    Ok(())
}

// ---------------- 卡片 ----------------

/// list_cards 与搜索共用的列顺序，map_card_row 按此索引取值。
pub const CARD_SELECT_COLUMNS: &str = "c.id, c.deck_id, c.notetype_id, n.name, n.type, c.fields, c.tags,
                      c.sort_key, c.created_at, c.updated_at,
                      (SELECT MIN(r.due_date) FROM review r WHERE r.card_id = c.id AND r.deleted = 0),
                      (SELECT r.state FROM review r WHERE r.card_id = c.id AND r.deleted = 0
                       ORDER BY r.due_date LIMIT 1),
                      c.config,
                      COALESCE((SELECT MIN(r.suspended) FROM review r
                                WHERE r.card_id = c.id AND r.deleted = 0), 0)";

pub fn map_card_row(r: &Row) -> rusqlite::Result<CardSummary> {
    let tags_json: String = r.get(6)?;
    Ok(CardSummary {
        id: r.get(0)?,
        deck_id: r.get(1)?,
        notetype_id: r.get(2)?,
        notetype_name: r.get(3)?,
        notetype_type: r.get(4)?,
        fields: serde_json::from_str(&r.get::<_, String>(5)?).unwrap_or(serde_json::Value::Null),
        tags: serde_json::from_str(&tags_json).unwrap_or_default(),
        sort_key: r.get(7)?,
        created_at: r.get(8)?,
        updated_at: r.get(9)?,
        due: r.get(10)?,
        state: r.get(11)?,
        config: serde_json::from_str(&r.get::<_, String>(12)?).unwrap_or(serde_json::Value::Object(Default::default())),
        // 只有全部单元都暂停才算「这张卡暂停了」：MIN(suspended) = 1
        suspended: r.get::<_, i64>(13)? != 0,
    })
}

/// 列表/搜索共用的筛选条件。
///
/// 三个字段都是「给了才筛」：`None` 表示不限。类型取 `notetype.type`
/// （QA / CLOZE / CHOICE / NOTE），标签按「包含其中一个」匹配。
///
/// `sort` 只作用于列表，取值 manual / due / created / updated / wrong / difficulty，
/// 未知值一律回落到 manual（手排顺序，即 `sort_key`）。
#[derive(Debug, Clone, Default, Deserialize)]
pub struct CardFilter {
    pub deck_id: Option<String>,
    pub tag: Option<String>,
    pub notetype_type: Option<String>,
    pub sort: Option<String>,
}

pub fn list_cards(
    conn: &Connection,
    deck_id: Option<&str>,
) -> rusqlite::Result<Vec<CardSummary>> {
    list_cards_filtered(conn, &CardFilter { deck_id: deck_id.map(str::to_string), ..Default::default() })
}

/// 列表排序的 ORDER BY 片段。
///
/// 全是常量白名单，不接受外部拼串；未知取值回落到手排（`sort_key`）。
/// 「到期」只看已学过的单元（`first_seen_at IS NOT NULL`），未学的卡不参与到期排序；
/// 没有调度记录的卡排在最后，避免新卡把到期列表冲乱。
fn order_by_clause(sort: Option<&str>) -> &'static str {
    match sort.unwrap_or("manual") {
        "due" => {
            "(SELECT MIN(r.due_date) FROM review r
              WHERE r.card_id = c.id AND r.deleted = 0 AND r.first_seen_at IS NOT NULL) IS NULL,
             (SELECT MIN(r.due_date) FROM review r
              WHERE r.card_id = c.id AND r.deleted = 0 AND r.first_seen_at IS NOT NULL) ASC,
             c.sort_key"
        }
        "created" => "c.created_at DESC, c.id",
        "updated" => "c.updated_at DESC, c.id",
        "wrong" => {
            "COALESCE((SELECT MAX(r.wrong_count) FROM review r
              WHERE r.card_id = c.id AND r.deleted = 0), 0) DESC, c.sort_key"
        }
        "difficulty" => {
            "(SELECT MIN(r.ease_factor) FROM review r
              WHERE r.card_id = c.id AND r.deleted = 0) IS NULL,
             (SELECT MIN(r.ease_factor) FROM review r
              WHERE r.card_id = c.id AND r.deleted = 0) ASC,
             c.sort_key"
        }
        _ => "c.sort_key",
    }
}

/// 带筛选的列表。标签用 `json_each` 展开 `card.tags` 比字符串 LIKE 可靠：
/// 搜 `#公式` 不会误命中 `#公式推导`。
pub fn list_cards_filtered(
    conn: &Connection,
    filter: &CardFilter,
) -> rusqlite::Result<Vec<CardSummary>> {
    let sql = format!(
        "SELECT {CARD_SELECT_COLUMNS}
         FROM card c
         JOIN notetype n ON n.id = c.notetype_id
         WHERE c.deleted = 0
           AND (?1 IS NULL OR c.deck_id = ?1)
           AND (?2 IS NULL OR n.type = ?2)
           AND (?3 IS NULL OR EXISTS (SELECT 1 FROM json_each(c.tags) je WHERE je.value = ?3))
         ORDER BY {}",
        order_by_clause(filter.sort.as_deref())
    );

    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(
        params![
            filter.deck_id.as_deref(),
            filter.notetype_type.as_deref(),
            filter.tag.as_deref()
        ],
        map_card_row,
    )?;
    rows.collect()
}

/// 按 notetype 类型算该建哪些复习单元：cloze 卡一个 gid 一行，其余卡只有 -1。
fn review_gids(
    conn: &Connection,
    notetype_id: &str,
    fields: &serde_json::Value,
) -> rusqlite::Result<Vec<i64>> {
    let ty: String = conn
        .query_row(
            "SELECT type FROM notetype WHERE id = ?1",
            params![notetype_id],
            |r| r.get(0),
        )
        .unwrap_or_default();
    let gids = if ty == "CLOZE" {
        // gid 挂在字段的 doc 里，字段本身是 `{Text: doc}`，所以要把每个值都过一遍
        let mut all = Vec::new();
        if let Some(map) = fields.as_object() {
            for v in map.values() {
                for gid in crate::content::cloze_gids(v) {
                    if !all.contains(&gid) {
                        all.push(gid);
                    }
                }
            }
        }
        all.sort_unstable();
        all
    } else {
        Vec::new()
    };
    Ok(if gids.is_empty() { vec![-1] } else { gids })
}

/// 该题型有哪些模板序号。模板是 JSON 数组，序号就是数组下标。
///
/// 兜底成 `[0]`：模板解析失败、或者题型被手工改成空数组时，宁可当单模板出一张卡，
/// 也不要一张卡都不出。内置四种题型目前都只有一个模板，所以存量库的行为不变。
fn template_ords(conn: &Connection, notetype_id: &str) -> rusqlite::Result<Vec<i64>> {
    let raw: String = conn
        .query_row(
            "SELECT templates FROM notetype WHERE id = ?1",
            params![notetype_id],
            |r| r.get(0),
        )
        .unwrap_or_else(|_| "[]".into());
    let n = serde_json::from_str::<Vec<serde_json::Value>>(&raw)
        .map(|v| v.len())
        .unwrap_or(0);
    Ok((0..n.max(1) as i64).collect())
}

/// 建复习单元。新卡一律是 new、间隔 0、ease 2.5。
///
/// `ord` 是模板序号：同一 note 的每个模板各有一套单元，调度互不影响。
/// 一套单元共用一份 gid 列表——多模板 + 填空的组合 Anki 本身不允许（填空只有
/// 一个模板），这里按「共用」处理，省掉为每个模板单独解析 cloze 字段的成本。
fn insert_review_units(
    conn: &Connection,
    card_id: &str,
    ord: i64,
    gids: &[i64],
    now: i64,
) -> rusqlite::Result<()> {
    for gid in gids {
        conn.execute(
            "INSERT INTO review (card_id, template_ord, cloze_gid, interval, ease_factor, due_date, repetitions,
                                 state, wrong_count, lapses, created_at, updated_at)
             VALUES (?1, ?2, ?3, 0, 2.5, ?4, 0, 'new', 0, 0, ?4, ?4)",
            params![card_id, ord, gid, now],
        )?;
    }
    Ok(())
}

/// 建卡（不带卡片级开关）。命令层统一走 `create_card_with_config`，
/// 这里保留成对入口给测试与内部调用方，故允许暂未使用。
#[allow(dead_code)]
pub fn create_card(
    conn: &Connection,
    deck_id: &str,
    notetype_id: &str,
    fields: serde_json::Value,
    tags: Vec<String>,
) -> rusqlite::Result<String> {
    create_card_with_config(conn, deck_id, notetype_id, fields, tags, serde_json::json!({}))
}

pub fn create_card_with_config(
    conn: &Connection,
    deck_id: &str,
    notetype_id: &str,
    fields: serde_json::Value,
    tags: Vec<String>,
    config: serde_json::Value,
) -> rusqlite::Result<String> {
    let id = uuid::Uuid::new_v4().to_string();
    let now = now_ms();

    let tx = conn.unchecked_transaction()?;
    insert_card_row(&tx, &id, deck_id, notetype_id, &fields, &tags, &config, now)?;
    tx.commit()?;

    Ok(id)
}

/// 插入一张卡（含调度单元与全文索引），**不开事务**——由调用方决定事务边界。
///
/// 建卡与合并导入都走这里：导入要把整批塞进一个大事务，`create_card_with_config`
/// 内部那个事务在大事务里会报「cannot start a transaction within a transaction」。
pub(crate) fn insert_card_row(
    conn: &Connection,
    id: &str,
    deck_id: &str,
    notetype_id: &str,
    fields: &serde_json::Value,
    tags: &[String],
    config: &serde_json::Value,
    now: i64,
) -> rusqlite::Result<()> {
    // sort_key 每次都现取：同一批导入的卡要按顺序依次排到卡组末尾
    let sort_key = key_after(card_max_key(conn, deck_id)?.as_deref());
    let fields_str = serde_json::to_string(fields).unwrap_or_else(|_| "{}".into());
    let tags_str = serde_json::to_string(tags).unwrap_or_else(|_| "[]".into());
    let config_str = serde_json::to_string(config).unwrap_or_else(|_| "{}".into());
    let gids = review_gids(conn, notetype_id, fields)?;
    let ords = template_ords(conn, notetype_id)?;

    conn.execute(
        "INSERT INTO card (id, deck_id, notetype_id, fields, tags, config, sort_key, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)",
        params![id, deck_id, notetype_id, fields_str, tags_str, config_str, sort_key, now],
    )?;
    for ord in &ords {
        insert_review_units(conn, id, *ord, &gids, now)?;
    }
    search::upsert(conn, id, fields, &tags.to_vec())?;
    Ok(())
}

pub fn list_notetypes(conn: &Connection) -> rusqlite::Result<Vec<NotetypeInfo>> {
    let mut stmt = conn.prepare(
        "SELECT id, name, type, fields, templates FROM notetype WHERE deleted = 0 ORDER BY name",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok(NotetypeInfo {
            id: r.get(0)?,
            name: r.get(1)?,
            r#type: r.get(2)?,
            fields: serde_json::from_str(&r.get::<_, String>(3)?).unwrap_or_default(),
            templates: serde_json::from_str(&r.get::<_, String>(4)?).unwrap_or_default(),
        })
    })?;
    rows.collect()
}

pub fn deck_stats(conn: &Connection) -> rusqlite::Result<DeckStats> {
    let total_cards: i64 =
        conn.query_row("SELECT COUNT(*) FROM card WHERE deleted = 0", [], |r| r.get(0))?;
    let total_decks: i64 =
        conn.query_row("SELECT COUNT(*) FROM deck WHERE deleted = 0", [], |r| r.get(0))?;
    // 与 review::quota 用同一套判定：待新学 = 还没见过面的复习单元，
    // 待复习 = 非新卡且到期。以前这两行没 join card、也没看 first_seen_at，
    // 侧栏数字会比卡片列表顶部的「待新学」多算几个，看起来像假数。
    let new_cards: i64 = conn.query_row(
        "SELECT COUNT(*) FROM review r JOIN card c ON c.id = r.card_id
         WHERE r.deleted = 0 AND c.deleted = 0 AND r.suspended = 0
           AND r.state = 'new' AND r.first_seen_at IS NULL",
        [],
        |r| r.get(0),
    )?;
    let today = crate::review::local_midnight_ms(conn, 0)?;
    let due_today: i64 = conn.query_row(
        "SELECT COUNT(*) FROM review r JOIN card c ON c.id = r.card_id
         WHERE r.deleted = 0 AND c.deleted = 0 AND r.suspended = 0
           AND r.state != 'new' AND r.due_date <= ?1",
        params![today],
        |r| r.get(0),
    )?;
    Ok(DeckStats {
        total_cards,
        total_decks,
        due_today,
        new_cards,
    })
}

pub fn rename_deck(conn: &Connection, id: &str, name: &str) -> rusqlite::Result<()> {
    let n = conn.execute(
        "UPDATE deck SET name = ?1, updated_at = ?2 WHERE id = ?3 AND deleted = 0",
        params![name, now_ms(), id],
    )?;
    if n == 0 {
        return Err(rusqlite::Error::QueryReturnedNoRows);
    }
    Ok(())
}

/// 折叠/展开一个卡组。
///
/// 只是界面状态，但存在库里而不是 localStorage：卡组结构是库的一部分，
/// 换台机器或重装之后「哪些组是收起来的」应当跟着走。`updated_at` 一起改，
/// 将来做多端同步时能靠它判断哪边的新。
pub fn set_deck_collapsed(
    conn: &Connection,
    id: &str,
    collapsed: bool,
) -> rusqlite::Result<()> {
    let n = conn.execute(
        "UPDATE deck SET collapsed = ?1, updated_at = ?2 WHERE id = ?3 AND deleted = 0",
        params![collapsed as i64, now_ms(), id],
    )?;
    if n == 0 {
        return Err(rusqlite::Error::QueryReturnedNoRows);
    }
    Ok(())
}

/// 软删除卡组及其全部后代，连同其下卡片。返回被一并删除的卡片数。
/// 后代判定用 path 前缀：`/a/` 的所有子孙都以 `/a/` 开头。
pub fn delete_deck(conn: &Connection, id: &str) -> rusqlite::Result<usize> {
    let path: String = conn.query_row(
        "SELECT path FROM deck WHERE id = ?1 AND deleted = 0",
        params![id],
        |r| r.get(0),
    )?;
    let now = now_ms();
    let prefix = format!("{path}%");
    let tx = conn.unchecked_transaction()?;
    // 先记下要软删的卡：单卡删除会清 FTS，整组删除以前不清，索引里会一直留着垃圾
    let ids: Vec<String> = {
        let mut stmt = tx.prepare(
            "SELECT c.id FROM card c JOIN deck d ON d.id = c.deck_id
             WHERE c.deleted = 0 AND d.path LIKE ?1",
        )?;
        let rows = stmt.query_map(params![prefix], |r| r.get::<_, String>(0))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    let cards = tx.execute(
        "UPDATE card SET deleted = 1, updated_at = ?1
         WHERE deleted = 0 AND deck_id IN (SELECT id FROM deck WHERE path LIKE ?2)",
        params![now, prefix],
    )?;
    for id in &ids {
        crate::search::remove(&tx, id)?;
    }
    tx.execute(
        "UPDATE deck SET deleted = 1, updated_at = ?1 WHERE path LIKE ?2",
        params![now, prefix],
    )?;
    tx.commit()?;
    Ok(cards)
}

/// 回收站里的一行。只需要能认出这是谁、什么时候删的。
#[derive(Debug, Clone, Serialize)]
pub struct TrashDeck {
    pub id: String,
    pub name: String,
    pub path: String,
    pub deleted_at: i64,
    /// 随它一起软删的卡片数
    pub card_count: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct TrashCard {
    pub id: String,
    pub deck_name: String,
    pub question: String,
    pub deleted_at: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct TrashItems {
    pub decks: Vec<TrashDeck>,
    /// 只列所属卡组还活着的卡；跟卡组一起删掉的卡归到卡组那一行
    pub cards: Vec<TrashCard>,
}

pub fn list_trash(conn: &Connection) -> rusqlite::Result<TrashItems> {
    let mut stmt = conn.prepare(
        "SELECT d.id, d.name, d.path, d.updated_at,
                (SELECT COUNT(*) FROM card c WHERE c.deleted = 1 AND c.deck_id IN
                   (SELECT id FROM deck WHERE path LIKE d.path || '%')) AS cnt
         FROM deck d
         WHERE d.deleted = 1
         ORDER BY d.updated_at DESC",
    )?;
    let decks = stmt
        .query_map([], |r| {
            Ok(TrashDeck {
                id: r.get(0)?,
                name: r.get(1)?,
                path: r.get(2)?,
                deleted_at: r.get(3)?,
                card_count: r.get(4)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    drop(stmt);

    let mut stmt = conn.prepare(
        "SELECT c.id, d.name, c.fields, c.updated_at
         FROM card c JOIN deck d ON d.id = c.deck_id
         WHERE c.deleted = 1 AND d.deleted = 0
         ORDER BY c.updated_at DESC",
    )?;
    let cards = stmt
        .query_map([], |r| {
            let raw: String = r.get(2)?;
            let fields: serde_json::Value =
                serde_json::from_str(&raw).unwrap_or(serde_json::Value::Null);
            Ok(TrashCard {
                id: r.get(0)?,
                deck_name: r.get(1)?,
                question: crate::review::question_preview(&fields),
                deleted_at: r.get(3)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(TrashItems { decks, cards })
}

/// 恢复时只复活还在正文里的复习单元：编辑时主动删掉的 gid 不该跟着复活。
///
/// 走 `sync_review_units` 而不是自己按 gid 循环：模板数量在软删期间也可能变过
/// （题型改过模板），对齐一遍能顺带把缺失的 (模板, gid) 补齐。
fn revive_card(
    conn: &Connection,
    id: &str,
    _notetype_id: &str,
    fields: &str,
    tags: &str,
    _now: i64,
) -> rusqlite::Result<()> {
    let fields_v: serde_json::Value =
        serde_json::from_str(fields).unwrap_or(serde_json::Value::Null);
    let tags_v: Vec<String> = serde_json::from_str(tags).unwrap_or_default();
    sync_review_units(conn, id, &fields_v)?;
    crate::search::upsert(conn, id, &fields_v, &tags_v)?;
    Ok(())
}

/// 恢复一张卡。父级卡组若也被删了，先沿着 parent_id 把整条链恢复，否则卡片仍不可见。
pub fn restore_card(conn: &Connection, id: &str) -> rusqlite::Result<()> {
    let (deck_id, notetype_id, fields, tags): (String, String, String, String) = conn.query_row(
        "SELECT deck_id, notetype_id, fields, tags FROM card WHERE id = ?1 AND deleted = 1",
        params![id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
    )?;
    let now = now_ms();
    let tx = conn.unchecked_transaction()?;
    restore_deck_chain(&tx, &deck_id, now)?;
    tx.execute(
        "UPDATE card SET deleted = 0, updated_at = ?1 WHERE id = ?2 AND deleted = 1",
        params![now, id],
    )?;
    revive_card(&tx, id, &notetype_id, &fields, &tags, now)?;
    tx.commit()
}

/// 把某个卡组的祖先整条链恢复（不碰兄弟卡组）。
fn restore_deck_chain(conn: &Connection, id: &str, now: i64) -> rusqlite::Result<()> {
    let mut cur = Some(id.to_string());
    for _ in 0..64 {
        let Some(deck_id) = cur else { break };
        conn.execute(
            "UPDATE deck SET deleted = 0, updated_at = ?1 WHERE id = ?2 AND deleted = 1",
            params![now, deck_id],
        )?;
        cur = conn
            .query_row(
                "SELECT parent_id FROM deck WHERE id = ?1",
                params![deck_id],
                |r| r.get::<_, Option<String>>(0),
            )
            .optional()
            .unwrap_or(None)
            .flatten();
    }
    Ok(())
}

/// 恢复卡组连同整棵子树里的卡片。返回恢复的卡片数。
pub fn restore_deck(conn: &Connection, id: &str) -> rusqlite::Result<usize> {
    let path: String = conn.query_row(
        "SELECT path FROM deck WHERE id = ?1 AND deleted = 1",
        params![id],
        |r| r.get(0),
    )?;
    let prefix = format!("{path}%");
    let now = now_ms();
    let tx = conn.unchecked_transaction()?;
    restore_deck_chain(&tx, id, now)?;
    let rows: Vec<(String, String, String, String)> = {
        let mut stmt = tx.prepare(
            "SELECT c.id, c.notetype_id, c.fields, c.tags
             FROM card c JOIN deck d ON d.id = c.deck_id
             WHERE c.deleted = 1 AND d.path LIKE ?1",
        )?;
        let it = stmt.query_map(params![prefix], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
        })?;
        it.collect::<rusqlite::Result<Vec<_>>>()?
    };
    let n = tx.execute(
        "UPDATE card SET deleted = 0, updated_at = ?1
         WHERE deleted = 1 AND deck_id IN (SELECT id FROM deck WHERE path LIKE ?2)",
        params![now, prefix],
    )?;
    for (cid, nt, fields, tags) in &rows {
        revive_card(&tx, cid, nt, fields, tags, now)?;
    }
    tx.execute(
        "UPDATE deck SET deleted = 0, updated_at = ?1 WHERE path LIKE ?2",
        params![now, prefix],
    )?;
    tx.commit()?;
    Ok(n)
}

/// 更新卡（不带卡片级开关）。命令层统一走 `update_card_with_config`，
/// 这里保留成对入口给测试与内部调用方，故允许暂未使用。
#[allow(dead_code)]
pub fn update_card(
    conn: &Connection,
    id: &str,
    fields: serde_json::Value,
    tags: Vec<String>,
) -> rusqlite::Result<()> {
    update_card_with_config(conn, id, fields, tags, serde_json::json!({}))
}

pub fn update_card_with_config(
    conn: &Connection,
    id: &str,
    fields: serde_json::Value,
    tags: Vec<String>,
    config: serde_json::Value,
) -> rusqlite::Result<()> {
    let fields_str = serde_json::to_string(&fields).unwrap_or_else(|_| "{}".into());
    let tags_str = serde_json::to_string(&tags).unwrap_or_else(|_| "[]".into());
    let config_str = serde_json::to_string(&config).unwrap_or_else(|_| "{}".into());
    let tx = conn.unchecked_transaction()?;
    let n = tx.execute(
        "UPDATE card SET fields = ?1, tags = ?2, config = ?3, updated_at = ?4 WHERE id = ?5 AND deleted = 0",
        params![fields_str, tags_str, config_str, now_ms(), id],
    )?;
    if n == 0 {
        return Err(rusqlite::Error::QueryReturnedNoRows);
    }
    sync_review_units(&tx, id, &fields)?;
    search::upsert(&tx, id, &fields, &tags)?;
    tx.commit()?;
    Ok(())
}

/// 编辑后对齐复习单元：新增的 (模板, gid) 补行，消失的软删除。
///
/// 不硬删：那一行的 `review_log` 与调度历史还有用，gid 或模板改回来时能接着用。
/// 模板数量变了（题型改模板）也走这里，所以按「模板 × gid」的笛卡尔积对齐，
/// 而不是只看 gid。
fn sync_review_units(
    conn: &Connection,
    card_id: &str,
    fields: &serde_json::Value,
) -> rusqlite::Result<()> {
    let notetype_id: String = conn.query_row(
        "SELECT notetype_id FROM card WHERE id = ?1",
        params![card_id],
        |r| r.get(0),
    )?;
    let desired = review_gids(conn, &notetype_id, fields)?;
    let ords = template_ords(conn, &notetype_id)?;
    let now = now_ms();

    let mut existing: Vec<(i64, i64)> = Vec::new();
    {
        let mut stmt =
            conn.prepare("SELECT template_ord, cloze_gid FROM review WHERE card_id = ?1")?;
        let rows = stmt.query_map(params![card_id], |r| Ok((r.get::<_, i64>(0)?, r.get(1)?)))?;
        for row in rows {
            existing.push(row?);
        }
    }

    for ord in &ords {
        for gid in &desired {
            if existing.contains(&(*ord, *gid)) {
                conn.execute(
                    "UPDATE review SET deleted = 0
                     WHERE card_id = ?1 AND template_ord = ?2 AND cloze_gid = ?3",
                    params![card_id, ord, gid],
                )?;
            } else {
                insert_review_units(conn, card_id, *ord, &[*gid], now)?;
            }
        }
    }
    for (ord, gid) in existing {
        if !ords.contains(&ord) || !desired.contains(&gid) {
            conn.execute(
                "UPDATE review SET deleted = 1, updated_at = ?4
                 WHERE card_id = ?1 AND template_ord = ?2 AND cloze_gid = ?3",
                params![card_id, ord, gid, now],
            )?;
        }
    }
    Ok(())
}

/// 软删一张卡：卡片与它的复习单元都标记 deleted，同时从搜索索引里摘掉。
/// 返回受影响的行数（0 = 本来就不存在或已删）。
fn delete_card_in(conn: &Connection, id: &str, now: i64) -> rusqlite::Result<usize> {
    let n = conn.execute(
        "UPDATE card SET deleted = 1, updated_at = ?1 WHERE id = ?2 AND deleted = 0",
        params![now, id],
    )?;
    conn.execute(
        "UPDATE review SET deleted = 1, updated_at = ?1 WHERE card_id = ?2",
        params![now, id],
    )?;
    search::remove(conn, id)?;
    Ok(n)
}

pub fn delete_card(conn: &Connection, id: &str) -> rusqlite::Result<()> {
    let tx = conn.unchecked_transaction()?;
    delete_card_in(&tx, id, now_ms())?;
    tx.commit()?;
    Ok(())
}

/// 批量软删。整批一个事务：要么全删掉，要么一张都不动。
pub fn delete_cards(conn: &Connection, ids: &[String]) -> rusqlite::Result<usize> {
    let now = now_ms();
    let tx = conn.unchecked_transaction()?;
    let mut n = 0;
    for id in ids {
        n += delete_card_in(&tx, id, now)?;
    }
    tx.commit()?;
    Ok(n)
}

/// 暂停 / 取消暂停。按卡生效：该卡所有未删除的复习单元一起改。
///
/// 只动 `suspended` 与 `updated_at`，`due_date` 一律不碰——取消暂停后按原
/// 到期日回到队列，不会因为停了两周就凭空多排两次复习。也不写 `deleted`：
/// 暂停是可逆状态，不是删除。
///
/// 返回实际改动的单元行数（已经是目标状态的不会重复计数）。
pub fn set_cards_suspended(
    conn: &Connection,
    ids: &[String],
    suspended: bool,
) -> rusqlite::Result<usize> {
    let now = now_ms();
    let flag = i64::from(suspended);
    let tx = conn.unchecked_transaction()?;
    let mut n = 0;
    for id in ids {
        n += tx.execute(
            "UPDATE review SET suspended = ?1, updated_at = ?2
             WHERE card_id = ?3 AND deleted = 0 AND suspended <> ?1",
            params![flag, now, id],
        )?;
    }
    tx.commit()?;
    Ok(n)
}

/// 批量移动到另一个卡组，按传入顺序追加到目标末尾。
///
/// `sort_key` 逐张往后长，不沿用原来的键——旧键只在原卡组里有序，
/// 直接搬过去可能和目标卡组现有的键撞上。
pub fn move_cards(conn: &Connection, ids: &[String], deck_id: &str) -> rusqlite::Result<usize> {
    conn.query_row(
        "SELECT 1 FROM deck WHERE id = ?1 AND deleted = 0",
        params![deck_id],
        |_| Ok(()),
    )?;
    let now = now_ms();
    let tx = conn.unchecked_transaction()?;
    let mut prev = card_max_key(&tx, deck_id)?;
    let mut n = 0;
    for id in ids {
        let key = key_after(prev.as_deref());
        let changed = tx.execute(
            "UPDATE card SET deck_id = ?1, sort_key = ?2, updated_at = ?3
             WHERE id = ?4 AND deleted = 0",
            params![deck_id, key, now, id],
        )?;
        if changed > 0 {
            prev = Some(key);
            n += changed;
        }
    }
    tx.commit()?;
    Ok(n)
}

/// 批量追加标签（不覆盖已有标签），顺手刷新这两张卡的搜索索引。
pub fn add_tags(conn: &Connection, ids: &[String], tags: &[String]) -> rusqlite::Result<usize> {
    let add: Vec<String> = tags
        .iter()
        .map(|t| t.trim().trim_start_matches('#').trim().to_string())
        .filter(|t| !t.is_empty())
        .collect();
    if add.is_empty() {
        return Ok(0);
    }

    let now = now_ms();
    let tx = conn.unchecked_transaction()?;
    let mut n = 0;
    for id in ids {
        let row: Option<(String, String)> = tx
            .query_row(
                "SELECT tags, fields FROM card WHERE id = ?1 AND deleted = 0",
                params![id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let Some((tags_json, fields_json)) = row else {
            continue;
        };
        let mut current: Vec<String> = serde_json::from_str(&tags_json).unwrap_or_default();
        let before = current.len();
        for t in &add {
            if !current.contains(t) {
                current.push(t.clone());
            }
        }
        if current.len() == before {
            // 标签全都有，不写库也不重建索引
            continue;
        }
        let fields: serde_json::Value =
            serde_json::from_str(&fields_json).unwrap_or(serde_json::Value::Null);
        let merged = serde_json::to_string(&current).unwrap_or_else(|_| "[]".into());
        tx.execute(
            "UPDATE card SET tags = ?1, updated_at = ?2 WHERE id = ?3",
            params![merged, now, id],
        )?;
        search::upsert(&tx, id, &fields, &current)?;
        n += 1;
    }
    tx.commit()?;
    Ok(n)
}

// ---------------- 标签 ----------------

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TagStat {
    pub tag: String,
    /// 用了这个标签的卡片数（只算未删除的）
    pub count: i64,
}

/// 全库标签清单，按使用次数降序、同次数按名字排。
///
/// `json_each` 展开 `card.tags`：标签存在卡上、没有独立的 tag 表，
/// 所以「所有标签」只能这样聚合出来。几千张卡也只是扫一遍 JSON。
pub fn list_tags(conn: &Connection) -> rusqlite::Result<Vec<TagStat>> {
    let mut stmt = conn.prepare(
        "SELECT je.value AS tag, COUNT(*) AS n
         FROM card c, json_each(c.tags) je
         WHERE c.deleted = 0
         GROUP BY tag
         ORDER BY n DESC, tag",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok(TagStat {
            tag: r.get(0)?,
            count: r.get(1)?,
        })
    })?;
    rows.collect()
}

/// 把 `tag` 在哪几张卡上出现过找出来（含 tags 与 fields，重建索引要用）。
fn cards_with_tag(
    conn: &Connection,
    tag: &str,
) -> rusqlite::Result<Vec<(String, String, String)>> {
    let mut stmt = conn.prepare(
        "SELECT c.id, c.tags, c.fields
         FROM card c
         WHERE c.deleted = 0
           AND EXISTS (SELECT 1 FROM json_each(c.tags) je WHERE je.value = ?1)",
    )?;
    let rows = stmt.query_map(params![tag], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
    rows.collect()
}

/// 改标签名：逐张卡把 `old` 换成 `new`，同名标签合并去重，顺手重建索引。
/// 返回被改动的卡片数。
pub fn rename_tag(conn: &Connection, old: &str, new: &str) -> rusqlite::Result<usize> {
    let old = old.trim().trim_start_matches('#').trim();
    let new = new.trim().trim_start_matches('#').trim();
    if old.is_empty() || new.is_empty() {
        return Err(rusqlite::Error::InvalidParameterName("标签名不能为空".into()));
    }
    if old == new {
        return Ok(0);
    }

    let now = now_ms();
    let tx = conn.unchecked_transaction()?;
    let targets = cards_with_tag(&tx, old)?;
    let mut n = 0;
    for (id, tags_json, fields_json) in targets {
        let mut tags: Vec<String> = serde_json::from_str(&tags_json).unwrap_or_default();
        let mut next: Vec<String> = Vec::with_capacity(tags.len());
        for t in tags.drain(..) {
            let t = if t == old { new.to_string() } else { t };
            // 改名后可能与已有标签撞名，撞了就只留一个
            if !next.contains(&t) {
                next.push(t);
            }
        }
        let fields: serde_json::Value =
            serde_json::from_str(&fields_json).unwrap_or(serde_json::Value::Null);
        let merged = serde_json::to_string(&next).unwrap_or_else(|_| "[]".into());
        tx.execute(
            "UPDATE card SET tags = ?1, updated_at = ?2 WHERE id = ?3",
            params![merged, now, id],
        )?;
        search::upsert(&tx, &id, &fields, &next)?;
        n += 1;
    }
    tx.commit()?;
    Ok(n)
}

/// 删掉一个标签：从所有卡上摘掉。返回被改动的卡片数。
pub fn delete_tag(conn: &Connection, tag: &str) -> rusqlite::Result<usize> {
    let tag = tag.trim().trim_start_matches('#').trim();
    if tag.is_empty() {
        return Ok(0);
    }

    let now = now_ms();
    let tx = conn.unchecked_transaction()?;
    let targets = cards_with_tag(&tx, tag)?;
    let mut n = 0;
    for (id, tags_json, fields_json) in targets {
        let tags: Vec<String> = serde_json::from_str(&tags_json).unwrap_or_default();
        let next: Vec<String> = tags.into_iter().filter(|t| t != tag).collect();
        let fields: serde_json::Value =
            serde_json::from_str(&fields_json).unwrap_or(serde_json::Value::Null);
        let merged = serde_json::to_string(&next).unwrap_or_else(|_| "[]".into());
        tx.execute(
            "UPDATE card SET tags = ?1, updated_at = ?2 WHERE id = ?3",
            params![merged, now, id],
        )?;
        search::upsert(&tx, &id, &fields, &next)?;
        n += 1;
    }
    tx.commit()?;
    Ok(n)
}

/// 复制一张卡：字段、标签、卡组、模板、配置都沿用，复习进度重置为 new。
pub fn duplicate_card(conn: &Connection, id: &str) -> rusqlite::Result<String> {
    let (deck_id, notetype_id, fields, tags, config): (String, String, String, String, String) =
        conn.query_row(
            "SELECT deck_id, notetype_id, fields, tags, config FROM card WHERE id = ?1 AND deleted = 0",
            params![id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )?;
    let new_id = uuid::Uuid::new_v4().to_string();
    let now = now_ms();
    let sort_key = key_after(card_max_key(conn, &deck_id)?.as_deref());

    let fields_val: serde_json::Value = serde_json::from_str(&fields).unwrap_or_default();
    let tags_val: Vec<String> = serde_json::from_str(&tags).unwrap_or_default();
    let gids = review_gids(conn, &notetype_id, &fields_val)?;
    let ords = template_ords(conn, &notetype_id)?;

    conn.execute(
        "INSERT INTO card (id, deck_id, notetype_id, fields, tags, config, sort_key, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)",
        params![new_id, deck_id, notetype_id, fields, tags, config, sort_key, now],
    )?;
    for ord in &ords {
        insert_review_units(conn, &new_id, *ord, &gids, now)?;
    }

    search::upsert(conn, &new_id, &fields_val, &tags_val)?;

    Ok(new_id)
}

/// 卡组内卡片按现有顺序重新分配均匀间隔的排序键。只在相邻键挤不下时兜底使用。
fn reindex_deck_cards(conn: &Connection, deck_id: &str) -> rusqlite::Result<()> {
    let mut ids: Vec<String> = Vec::new();
    {
        let mut stmt = conn.prepare(
            "SELECT id FROM card WHERE deleted = 0 AND deck_id = ?1 ORDER BY sort_key, id",
        )?;
        let rows = stmt.query_map(params![deck_id], |r| r.get(0))?;
        for row in rows {
            ids.push(row?);
        }
    }

    let mut prev: Option<String> = None;
    for id in ids {
        let key = match prev.as_deref() {
            Some(p) => key_after(Some(p)),
            None => sort_key_between(None, None).ok_or(rusqlite::Error::InvalidQuery)?,
        };
        conn.execute(
            "UPDATE card SET sort_key = ?2 WHERE id = ?1",
            params![id, key],
        )?;
        prev = Some(key);
    }
    Ok(())
}

/// 卡片在卡组内换位置：插到 `prev_id` 之后、`next_id` 之前。
///
/// 两个邻居都是目标位置「移除拖拽项之后」的两侧卡片；调用方负责算对。
/// 相邻键之间挤不下时自动把该卡组重排一次再算，避免前端遇到「拖不动」。
pub fn reorder_card(
    conn: &Connection,
    card_id: &str,
    prev_id: Option<&str>,
    next_id: Option<&str>,
) -> rusqlite::Result<String> {
    let deck_id: String = conn.query_row(
        "SELECT deck_id FROM card WHERE id = ?1 AND deleted = 0",
        params![card_id],
        |r| r.get(0),
    )?;

    fn key_of(conn: &Connection, id: &str) -> rusqlite::Result<Option<String>> {
        conn.query_row(
            "SELECT sort_key FROM card WHERE id = ?1 AND deleted = 0",
            params![id],
            |r| r.get(0),
        )
        .optional()
    }
    let pick = |id: Option<&str>| -> rusqlite::Result<Option<String>> {
        match id {
            Some(id) => key_of(conn, id),
            None => Ok(None),
        }
    };

    let mut lo = pick(prev_id)?;
    let mut hi = pick(next_id)?;

    let mut key = sort_key_between(lo.as_deref(), hi.as_deref());
    if key.is_none() {
        reindex_deck_cards(conn, &deck_id)?;
        lo = pick(prev_id)?;
        hi = pick(next_id)?;
        key = sort_key_between(lo.as_deref(), hi.as_deref());
    }
    let key = key.ok_or(rusqlite::Error::InvalidQuery)?;

    conn.execute(
        "UPDATE card SET sort_key = ?2, updated_at = ?3 WHERE id = ?1 AND deleted = 0",
        params![card_id, key, now_ms()],
    )?;
    Ok(key)
}

/// 卡片数量（供前端判断是否首次启动）
#[allow(dead_code)]
pub fn card_exists(conn: &Connection, id: &str) -> rusqlite::Result<bool> {
    let found: Option<i64> = conn
        .query_row("SELECT 1 FROM card WHERE id = ?1", params![id], |r| r.get(0))
        .optional()?;
    Ok(found.is_some())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 全库搜索的简写：筛选条件留空，只要命中的卡片
    fn search_cards(conn: &Connection, q: &str) -> Vec<CardSummary> {
        search::search(conn, q, &CardFilter::default(), 50)
            .unwrap()
            .cards
    }

    fn temp_db() -> (Db, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!("tiku-test-{}", uuid::Uuid::new_v4()));
        let path = dir.join("tiku.db");
        let db = Db::open(&path).expect("open db");
        (db, dir)
    }

    /// v10：暂停开关是幂等加列。重跑迁移不该炸，存量单元默认全部未暂停。
    #[test]
    fn migration_v10_adds_suspended_column() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        assert!(has_column(&conn, "review", "suspended").unwrap());
        // 上次迁移中断后重试的路径
        add_review_suspended(&conn).unwrap();
        assert!(has_column(&conn, "review", "suspended").unwrap());

        let deck = create_deck(&conn, "暂停迁移", None).unwrap();
        let nts = list_notetypes(&conn).unwrap();
        let qa = nts.iter().find(|n| n.r#type == "QA").unwrap();
        let cid = create_card(
            &conn,
            &deck.id,
            &qa.id,
            serde_json::json!({ "问题": "q", "答案": "a" }),
            vec![],
        )
        .unwrap();
        let flag: i64 = conn
            .query_row(
                "SELECT suspended FROM review WHERE card_id = ?1",
                params![cid],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(flag, 0, "新建的复习单元默认未暂停");

        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn bundled_sqlite_has_fts5() {
        let conn = Connection::open_in_memory().unwrap();
        let n: i64 = conn
            .query_row(
                "SELECT count(*) FROM pragma_compile_options WHERE compile_options LIKE '%FTS5%'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(n > 0, "FTS5 未编译进 bundled SQLite");
    }

    #[test]
    fn migrate_seeds_four_notetypes() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let nts = list_notetypes(&conn).unwrap();
        assert_eq!(nts.len(), 4);
        let types: Vec<&str> = nts.iter().map(|n| n.r#type.as_str()).collect();
        assert!(types.contains(&"CLOZE"), "CLOZE 类型缺失: {types:?}");
        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    /// v5 → v6：字段名中文化时，模板和存量卡片必须一起改，
    /// 只改一边的后果是模板占位符取不到值、复习界面一片空白。
    #[test]
    fn migration_localizes_legacy_english_fields() {
        let dir = std::env::temp_dir().join(format!("tiku-mig-{}", uuid::Uuid::new_v4()));
        let path = dir.join("tiku.db");
        let card_id;
        {
            let db = Db::open(&path).unwrap();
            let conn = db.0.lock().unwrap();
            // 还原成 v5 的样子：英文模板 + 英文键的卡片
            conn.execute(
                "UPDATE notetype SET fields = ?1, templates = ?2 WHERE type = 'QA'",
                params![
                    r#"[{"name":"Question","order":0},{"name":"Answer","order":1}]"#,
                    r#"[{"name":"Card 1","front":"{{Question}}","back":"{{Answer}}"}]"#
                ],
            )
            .unwrap();
            let nt_id: String = conn
                .query_row("SELECT id FROM notetype WHERE type = 'QA'", [], |r| r.get(0))
                .unwrap();
            let deck = create_deck(&conn, "旧库", None).unwrap();
            card_id = create_card(
                &conn,
                &deck.id,
                &nt_id,
                serde_json::json!({"Question": "旧问题", "Answer": "旧答案"}),
                vec![],
            )
            .unwrap();
            conn.pragma_update(None, "user_version", 5).unwrap();
        }

        let db = Db::open(&path).unwrap();
        let conn = db.0.lock().unwrap();
        let (fields_json, tpl_json): (String, String) = conn
            .query_row(
                "SELECT fields, templates FROM notetype WHERE type = 'QA'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert!(fields_json.contains("问题") && fields_json.contains("答案"), "{fields_json}");
        assert!(tpl_json.contains("{{问题}}") && tpl_json.contains("{{答案}}"), "{tpl_json}");

        let card_fields: String = conn
            .query_row("SELECT fields FROM card WHERE id = ?1", params![card_id], |r| {
                r.get(0)
            })
            .unwrap();
        let v: serde_json::Value = serde_json::from_str(&card_fields).unwrap();
        assert_eq!(v.get("问题").and_then(|x| x.as_str()), Some("旧问题"));
        assert!(v.get("Question").is_none(), "旧键应已改名: {card_fields}");

        // 复习单元不受影响，改完还能用
        let n: i64 = conn
            .query_row("SELECT count(*) FROM review WHERE card_id = ?1", params![card_id], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(n, 1);

        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    /// v6 → v7：选择题加「答案」、四类加「解析」、card 加 config 列。
    #[test]
    fn migration_adds_answer_analysis_and_config() {
        let dir = std::env::temp_dir().join(format!("tiku-mig7-{}", uuid::Uuid::new_v4()));
        let path = dir.join("tiku.db");
        {
            let db = Db::open(&path).unwrap();
            let conn = db.0.lock().unwrap();
            // 还原成 v6 的样子：字段没有 答案/解析，card 没有 config 列
            conn.execute(
                "UPDATE notetype SET fields = ?1 WHERE type = 'CHOICE'",
                params![r#"[{"name":"题干","order":0},{"name":"选项","order":1}]"#],
            )
            .unwrap();
            conn.execute(
                "UPDATE notetype SET fields = ?1 WHERE type = 'QA'",
                params![r#"[{"name":"问题","order":0},{"name":"答案","order":1}]"#],
            )
            .unwrap();
            conn.execute("ALTER TABLE card DROP COLUMN config", []).unwrap();
            conn.pragma_update(None, "user_version", 6).unwrap();
        }

        let db = Db::open(&path).unwrap();
        let conn = db.0.lock().unwrap();

        let f: String = conn
            .query_row("SELECT fields FROM notetype WHERE type = 'CHOICE'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert!(f.contains("答案") && f.contains("解析"), "CHOICE 缺字段: {f}");
        let v: serde_json::Value = serde_json::from_str(&f).unwrap();
        let names: Vec<&str> = v
            .as_array()
            .unwrap()
            .iter()
            .map(|x| x["name"].as_str().unwrap())
            .collect();
        assert_eq!(names, vec!["题干", "选项", "答案", "解析"], "{f}");

        let f: String = conn
            .query_row("SELECT fields FROM notetype WHERE type = 'QA'", [], |r| r.get(0))
            .unwrap();
        assert!(f.contains("解析"), "QA 缺解析字段: {f}");

        let has_config = conn
            .prepare("PRAGMA table_info(card)")
            .unwrap()
            .query_map([], |r| r.get::<_, String>(1))
            .unwrap()
            .filter_map(Result::ok)
            .any(|n| n == "config");
        assert!(has_config, "config 列应已加回");

        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }


    #[test]
    fn create_deck_and_card_flow() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let nts = list_notetypes(&conn).unwrap();
        let qa = nts.iter().find(|n| n.r#type == "QA").unwrap();

        let deck = create_deck(&conn, "资料分析", None).unwrap();
        assert_eq!(deck.depth, 0);
        assert_eq!(deck.path, format!("/{}/", deck.id));

        let child = create_deck(&conn, "速算", Some(&deck.id)).unwrap();
        assert_eq!(child.depth, 1);
        assert!(child.path.starts_with(&deck.path));

        let card_id = create_card(
            &conn,
            &child.id,
            &qa.id,
            serde_json::json!({"问题": "增长率公式?", "答案": "现期/基期-1"}),
            vec!["公式".to_string()],
        )
        .unwrap();

        let cards = list_cards(&conn, Some(&child.id)).unwrap();
        assert_eq!(cards.len(), 1);
        assert_eq!(cards[0].id, card_id);
        assert_eq!(cards[0].state.as_deref(), Some("new"));
        assert_eq!(cards[0].tags, vec!["公式".to_string()]);

        let stats = deck_stats(&conn).unwrap();
        assert_eq!(stats.total_cards, 1);
        assert_eq!(stats.total_decks, 2);
        assert_eq!(stats.new_cards, 1);

        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    fn cloze_doc(gids: &[i64]) -> serde_json::Value {
        let mut content = vec![serde_json::json!({ "type": "text", "text": "比重差 " })];
        for g in gids {
            content.push(serde_json::json!({
                "type": "cloze",
                "attrs": { "gid": g },
                "content": [{ "type": "text", "text": "小于" }]
            }));
        }
        serde_json::json!({ "type": "doc", "content": [{ "type": "paragraph", "content": content }] })
    }

    fn live_gids(conn: &Connection, card_id: &str) -> Vec<i64> {
        let mut stmt = conn
            .prepare("SELECT cloze_gid FROM review WHERE card_id = ?1 AND deleted = 0 ORDER BY cloze_gid")
            .unwrap();
        let rows = stmt.query_map(params![card_id], |r| r.get::<_, i64>(0)).unwrap();
        rows.map(|r| r.unwrap()).collect()
    }

    #[test]
    fn cloze_card_creates_one_review_unit_per_gid() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let nts = list_notetypes(&conn).unwrap();
        let cloze = nts.iter().find(|n| n.r#type == "CLOZE").unwrap();
        let deck = create_deck(&conn, "填空", None).unwrap();

        let id = create_card(
            &conn,
            &deck.id,
            &cloze.id,
            serde_json::json!({ "内容": cloze_doc(&[1, 2]) }),
            vec![],
        )
        .unwrap();
        assert_eq!(live_gids(&conn, &id), vec![1, 2], "两个填空组各占一个复习单元");

        // 删掉第 2 组：软删除，行还在
        update_card(&conn, &id, serde_json::json!({ "内容": cloze_doc(&[1]) }), vec![]).unwrap();
        assert_eq!(live_gids(&conn, &id), vec![1]);
        let rows: Vec<(i64, i64)> = conn
            .prepare("SELECT cloze_gid, deleted FROM review WHERE card_id = ?1 ORDER BY cloze_gid")
            .unwrap()
            .query_map(params![id], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();
        assert_eq!(rows, vec![(1, 0), (2, 1)], "删掉的组只置 deleted，不硬删");

        // 再加回来：复用原来那一行，调度历史不丢
        update_card(&conn, &id, serde_json::json!({ "内容": cloze_doc(&[1, 3]) }), vec![]).unwrap();
        assert_eq!(live_gids(&conn, &id), vec![1, 3]);

        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn non_cloze_card_keeps_sentinel_gid() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let nts = list_notetypes(&conn).unwrap();
        let qa = nts.iter().find(|n| n.r#type == "QA").unwrap();
        let deck = create_deck(&conn, "问答", None).unwrap();

        let doc = serde_json::json!({
            "type": "doc",
            "content": [{
                "type": "paragraph",
                "content": [
                    { "type": "text", "text": "增长率公式？" },
                    { "type": "cloze", "attrs": { "gid": 2 }, "content": [{ "type": "text", "text": "不该建组" }] }
                ]
            }]
        });
        let id = create_card(&conn, &deck.id, &qa.id, serde_json::json!({ "问题": doc }), vec![])
            .unwrap();
        assert_eq!(live_gids(&conn, &id), vec![-1], "非 cloze 类型只建 -1");

        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn deck_rename_and_cascade_delete() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let nts = list_notetypes(&conn).unwrap();

        let root = create_deck(&conn, "根", None).unwrap();
        let child = create_deck(&conn, "子", Some(&root.id)).unwrap();
        let grand = create_deck(&conn, "孙", Some(&child.id)).unwrap();
        create_card(&conn, &grand.id, &nts[0].id, serde_json::json!({"Q": "x"}), vec![]).unwrap();

        rename_deck(&conn, &root.id, "改过").unwrap();
        let decks = list_decks(&conn).unwrap();
        assert_eq!(decks.iter().find(|d| d.id == root.id).unwrap().name, "改过");

        // 删中间层：自身 + 子孙卡组，以及孙卡组下的卡片都要被软删除
        let removed = delete_deck(&conn, &child.id).unwrap();
        assert_eq!(removed, 1, "孙卡组下的卡片应被一并删除");

        let decks = list_decks(&conn).unwrap();
        assert!(decks.iter().all(|d| d.id != child.id && d.id != grand.id));
        assert!(decks.iter().any(|d| d.id == root.id), "上级卡组不应被牵连");
        assert!(list_cards(&conn, None).unwrap().is_empty());

        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn card_update_duplicate_delete() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let nts = list_notetypes(&conn).unwrap();
        let deck = create_deck(&conn, "d", None).unwrap();
        let id = create_card(
            &conn,
            &deck.id,
            &nts[0].id,
            serde_json::json!({"Q": "a"}),
            vec!["t".into()],
        )
        .unwrap();

        update_card(&conn, &id, serde_json::json!({"Q": "b"}), vec!["u".into()]).unwrap();
        let cards = list_cards(&conn, Some(&deck.id)).unwrap();
        assert_eq!(cards[0].fields["Q"], "b");
        assert_eq!(cards[0].tags, vec!["u".to_string()]);

        let dup = duplicate_card(&conn, &id).unwrap();
        assert_ne!(dup, id);
        let cards = list_cards(&conn, Some(&deck.id)).unwrap();
        assert_eq!(cards.len(), 2);
        assert!(cards.iter().all(|c| c.state.as_deref() == Some("new")));

        delete_card(&conn, &id).unwrap();
        let cards = list_cards(&conn, Some(&deck.id)).unwrap();
        assert_eq!(cards.len(), 1);
        assert_eq!(cards[0].id, dup);

        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn sort_key_appends_and_inserts() {
        // 首键固定为 "80"，追加时逐字节递增
        let a = key_after(None);
        assert_eq!(a, "80", "初始键应为 80");
        let b = key_after(Some(&a));
        let c = key_after(Some(&b));
        assert!(a < b && b < c, "追加键应单调递增: {a} {b} {c}");

        // 中间插入
        let mid = sort_key_between(Some(&a), Some(&b)).unwrap();
        assert!(a < mid && mid < b, "中间键应落在区间内: {a} {mid} {b}");

        // 同一区间连续插入 200 次仍保持有序，且键长有限
        let mut lo = a.clone();
        for _ in 0..200 {
            let m = sort_key_between(Some(&lo), Some(&b)).unwrap();
            assert!(lo < m && m < b);
            lo = m;
        }
        assert!(lo.len() < 40, "200 次同区间插入后键不应无限增长: {}", lo.len());
    }

    #[test]
    fn cards_follow_sort_key_order() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let nts = list_notetypes(&conn).unwrap();
        let deck = create_deck(&conn, "d", None).unwrap();

        let a = create_card(&conn, &deck.id, &nts[0].id, serde_json::json!({"Q": "1"}), vec![])
            .unwrap();
        let b = create_card(&conn, &deck.id, &nts[0].id, serde_json::json!({"Q": "2"}), vec![])
            .unwrap();
        let c = create_card(&conn, &deck.id, &nts[0].id, serde_json::json!({"Q": "3"}), vec![])
            .unwrap();

        let order: Vec<String> =
            list_cards(&conn, Some(&deck.id)).unwrap().into_iter().map(|x| x.id).collect();
        assert_eq!(order, vec![a.clone(), b.clone(), c.clone()]);

        // 把 c 排到 a 之前
        let first_key: String = conn
            .query_row("SELECT sort_key FROM card WHERE id = ?1", params![a], |r| r.get(0))
            .unwrap();
        let head = sort_key_between(None, Some(&first_key)).unwrap();
        conn.execute("UPDATE card SET sort_key = ?1 WHERE id = ?2", params![head, c]).unwrap();

        let order: Vec<String> =
            list_cards(&conn, Some(&deck.id)).unwrap().into_iter().map(|x| x.id).collect();
        assert_eq!(order, vec![c, a, b], "改键后顺序应即刻生效");

        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn reorder_card_moves_between_neighbors() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let nts = list_notetypes(&conn).unwrap();
        let deck = create_deck(&conn, "拖拽", None).unwrap();

        let a = create_card(&conn, &deck.id, &nts[0].id, serde_json::json!({"Q": "a"}), vec![]).unwrap();
        let b = create_card(&conn, &deck.id, &nts[0].id, serde_json::json!({"Q": "b"}), vec![]).unwrap();
        let c = create_card(&conn, &deck.id, &nts[0].id, serde_json::json!({"Q": "c"}), vec![]).unwrap();

        let order = |conn: &Connection| -> Vec<String> {
            list_cards(conn, Some(&deck.id)).unwrap().into_iter().map(|x| x.id).collect()
        };
        assert_eq!(order(&conn), vec![a.clone(), b.clone(), c.clone()]);

        // c 拖到最前
        reorder_card(&conn, &c, None, Some(&a)).unwrap();
        assert_eq!(order(&conn), vec![c.clone(), a.clone(), b.clone()]);

        // a 拖到最后
        reorder_card(&conn, &a, Some(&b), None).unwrap();
        assert_eq!(order(&conn), vec![c.clone(), b.clone(), a.clone()]);

        // b 拖到中间（c 与 a 之间）
        reorder_card(&conn, &b, Some(&c), Some(&a)).unwrap();
        assert_eq!(order(&conn), vec![c.clone(), b.clone(), a.clone()], "位置没变也不该出错");

        // 单卡场景：两侧都没有邻居
        let solo_deck = create_deck(&conn, "单卡", None).unwrap();
        let solo = create_card(&conn, &solo_deck.id, &nts[0].id, serde_json::json!({"Q": "x"}), vec![]).unwrap();
        reorder_card(&conn, &solo, None, None).unwrap();
        assert_eq!(
            list_cards(&conn, Some(&solo_deck.id)).unwrap().len(),
            1,
            "空列表里的唯一一张也能算键"
        );

        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn reorder_survives_exhausted_gap() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let nts = list_notetypes(&conn).unwrap();
        let deck = create_deck(&conn, "挤", None).unwrap();

        let a = create_card(&conn, &deck.id, &nts[0].id, serde_json::json!({"Q": "a"}), vec![]).unwrap();
        let b = create_card(&conn, &deck.id, &nts[0].id, serde_json::json!({"Q": "b"}), vec![]).unwrap();

        // 反复往 a 与 b 之间塞，把键的间隙榨干
        for i in 0..40 {
            let x = create_card(
                &conn,
                &deck.id,
                &nts[0].id,
                serde_json::json!({"Q": format!("x{i}")}),
                vec![],
            )
            .unwrap();
            reorder_card(&conn, &x, Some(&a), Some(&b)).unwrap();
        }

        let cards = list_cards(&conn, Some(&deck.id)).unwrap();
        assert_eq!(cards.len(), 42);
        assert_eq!(cards[0].id, a, "a 应始终在第一位");
        assert_eq!(cards.last().unwrap().id, b, "b 应始终在最后一位");

        let keys: Vec<&str> = cards.iter().map(|c| c.sort_key.as_str()).collect();
        let mut sorted = keys.clone();
        sorted.sort();
        assert_eq!(keys, sorted, "排序键必须严格递增，界面顺序才不会乱");

        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn reindex_preserves_legacy_order() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let nts = list_notetypes(&conn).unwrap();
        let deck = create_deck(&conn, "d", None).unwrap();

        // 手工塞入旧格式键（13 位时间戳 + 后缀）
        let mut ids = Vec::new();
        for i in 1..=3 {
            let id = format!("legacy-{i}");
            conn.execute(
                "INSERT INTO card (id, deck_id, notetype_id, fields, tags, sort_key,
                                   created_at, updated_at)
                 VALUES (?1, ?2, ?3, '{}', '[]', ?4, 0, 0)",
                params![id, &deck.id, &nts[0].id, format!("{i:013}-abc")],
            )
            .unwrap();
            ids.push(id);
        }

        reindex_sort_keys(&conn).unwrap();

        let cards = list_cards(&conn, Some(&deck.id)).unwrap();
        let order: Vec<&str> = cards.iter().map(|x| x.id.as_str()).collect();
        assert_eq!(order, ids.iter().map(|s| s.as_str()).collect::<Vec<_>>());
        for c in &cards {
            assert!(
                FractionalIndex::from_string(&c.sort_key).is_ok(),
                "迁移后的键应是合法 fractional index: {}",
                c.sort_key
            );
        }

        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn soft_deleted_card_is_hidden() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let nts = list_notetypes(&conn).unwrap();
        let deck = create_deck(&conn, "临时", None).unwrap();
        let id = create_card(&conn, &deck.id, &nts[0].id, serde_json::json!({"问题": "x"}), vec![])
            .unwrap();
        conn.execute("UPDATE card SET deleted = 1 WHERE id = ?1", params![id]).unwrap();
        assert!(list_cards(&conn, Some(&deck.id)).unwrap().is_empty());
        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn trash_lists_and_restores_cards_and_decks() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let qa = list_notetypes(&conn)
            .unwrap()
            .into_iter()
            .find(|n| n.r#type == "QA")
            .unwrap();
        let root = create_deck(&conn, "根", None).unwrap();
        let child = create_deck(&conn, "子", Some(&root.id)).unwrap();
        let other = create_deck(&conn, "别的", None).unwrap();
        let fields = serde_json::json!({ "问题": "人工智能定义是什么", "答案": "略" });
        let a = create_card(&conn, &child.id, &qa.id, fields.clone(), vec![]).unwrap();
        let b = create_card(&conn, &other.id, &qa.id, fields, vec![]).unwrap();

        delete_card(&conn, &b).unwrap();
        delete_deck(&conn, &child.id).unwrap();

        let trash = list_trash(&conn).unwrap();
        assert_eq!(trash.decks.len(), 1);
        assert_eq!(trash.decks[0].card_count, 1);
        assert_eq!(trash.cards.len(), 1, "跟卡组一起删的卡不重复出现在卡片区");
        let fts_count = |id: &str| -> i64 {
            conn.query_row(
                "SELECT COUNT(*) FROM card_fts WHERE card_id = ?1",
                params![id],
                |r| r.get(0),
            )
            .unwrap()
        };
        assert_eq!(fts_count(&a), 0, "整组软删没清 FTS，索引里留垃圾");
        assert_eq!(fts_count(&b), 0);

        restore_card(&conn, &b).unwrap();
        assert_eq!(list_trash(&conn).unwrap().cards.len(), 0);
        assert_eq!(list_cards(&conn, Some(&other.id)).unwrap().len(), 1);
        assert_eq!(fts_count(&b), 1, "恢复时要把 FTS 索引装回去");
        let hit = crate::search::search(
            &conn,
            "人工智能",
            &CardFilter::default(),
            10,
        )
        .unwrap();
        assert!(hit.cards.iter().any(|r| r.id == b));

        restore_deck(&conn, &child.id).unwrap();
        assert!(list_decks(&conn).unwrap().iter().any(|d| d.id == child.id));
        assert_eq!(list_cards(&conn, Some(&child.id)).unwrap().len(), 1);
        let reviews: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM review WHERE card_id = ?1 AND deleted = 0",
                params![a],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(reviews, 1, "恢复卡组时复习单元要一起复活");
        assert_eq!(fts_count(&a), 1);
        assert_eq!(list_trash(&conn).unwrap().decks.len(), 0);

        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A-2 验收：写入「人工智能」，查询「智能」「人工」「能」均能命中。
    #[test]
    fn search_hits_substrings_across_word_boundaries() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let nts = list_notetypes(&conn).unwrap();
        let qa = nts.iter().find(|n| n.r#type == "QA").unwrap();
        let deck = create_deck(&conn, "资料分析", None).unwrap();
        create_card(
            &conn,
            &deck.id,
            &qa.id,
            serde_json::json!({"问题": "人工智能的定义是什么", "答案": "略"}),
            vec![],
        )
        .unwrap();

        for q in ["智能", "人工", "能", "人工智能", "定义"] {
            let hits = search_cards(&conn, q);
            assert_eq!(hits.len(), 1, "查询「{q}」应命中 1 张卡，实际 {}", hits.len());
        }

        // 不相关的词不该命中
        assert!(search_cards(&conn, "增长率").is_empty());

        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    /// 查询侧用 AND：两个词只命中同时包含它们的卡片，不是 OR。
    #[test]
    fn search_uses_and_not_or() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let nts = list_notetypes(&conn).unwrap();
        let qa = nts.iter().find(|n| n.r#type == "QA").unwrap();
        let deck = create_deck(&conn, "混合", None).unwrap();
        create_card(
            &conn,
            &deck.id,
            &qa.id,
            serde_json::json!({"问题": "增长率公式", "答案": "现期/基期-1"}),
            vec![],
        )
        .unwrap();
        create_card(
            &conn,
            &deck.id,
            &qa.id,
            serde_json::json!({"问题": "比重公式", "答案": "部分/整体"}),
            vec![],
        )
        .unwrap();

        assert_eq!(search_cards(&conn, "增长率").len(), 1);
        assert_eq!(search_cards(&conn, "公式").len(), 2);
        // 「增长率」和「比重」不同时出现在任一卡片，AND 语义下应为空
        assert!(search_cards(&conn, "增长率 比重").is_empty());

        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    /// 索引与卡片写入同事务：改字段后旧索引失效，删卡后搜不到。
    #[test]
    fn search_index_follows_card_mutations() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let nts = list_notetypes(&conn).unwrap();
        let qa = nts.iter().find(|n| n.r#type == "QA").unwrap();
        let deck = create_deck(&conn, "索引", None).unwrap();
        let id = create_card(
            &conn,
            &deck.id,
            &qa.id,
            serde_json::json!({"问题": "隔年增长率", "答案": "略"}),
            vec![],
        )
        .unwrap();
        assert_eq!(search_cards(&conn, "隔年").len(), 1);

        update_card(
            &conn,
            &id,
            serde_json::json!({"问题": "年均增长率", "答案": "略"}),
            vec![],
        )
        .unwrap();
        assert!(search_cards(&conn, "隔年").is_empty(), "旧索引未清除");
        assert_eq!(search_cards(&conn, "年均").len(), 1, "新索引未写入");

        // 标签也进索引
        update_card(
            &conn,
            &id,
            serde_json::json!({"问题": "年均增长率", "答案": "略"}),
            vec!["速算".to_string()],
        )
        .unwrap();
        assert_eq!(search_cards(&conn, "速算").len(), 1, "标签未进索引");

        delete_card(&conn, &id).unwrap();
        assert!(search_cards(&conn, "年均").is_empty(), "删卡后仍可搜到");

        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    /// 卡组换父级得把整棵子树的 path / depth 一起搬，
    /// 并且拦住「移到自己的子孙下面」这种会成环的目标。
    #[test]
    fn move_deck_reparents_subtree_and_rejects_cycles() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();

        let a = create_deck(&conn, "A", None).unwrap();
        let b = create_deck(&conn, "B", Some(&a.id)).unwrap();
        let c = create_deck(&conn, "C", Some(&b.id)).unwrap();
        let other = create_deck(&conn, "另一个根", None).unwrap();

        // 移到另一个根下：B 与它的孙 C 一起走
        move_deck(&conn, &b.id, Some(&other.id)).unwrap();
        let decks = list_decks(&conn).unwrap();
        let get = |id: &str| decks.iter().find(|d| d.id == id).unwrap();
        assert_eq!(get(&b.id).path, format!("/{}/{}/", other.id, b.id));
        assert_eq!(get(&b.id).depth, 1);
        assert_eq!(get(&c.id).path, format!("/{}/{}/{}/", other.id, b.id, c.id));
        assert_eq!(get(&c.id).depth, 2, "孙卡组深度没跟着平移");
        assert_eq!(
            get(&c.id).parent_id.as_deref(),
            Some(b.id.as_str()),
            "后代的 parent_id 不该被动"
        );

        // 再移回根部：路径收回一层
        move_deck(&conn, &b.id, None).unwrap();
        let decks = list_decks(&conn).unwrap();
        let get = |id: &str| decks.iter().find(|d| d.id == id).unwrap();
        assert_eq!(get(&b.id).path, format!("/{}/", b.id));
        assert_eq!(get(&b.id).depth, 0);
        assert_eq!(get(&c.id).depth, 1);

        // 移到自己、移到自己的子孙：都报错，且失败时不改库
        assert!(move_deck(&conn, &b.id, Some(&b.id)).is_err());
        assert!(move_deck(&conn, &b.id, Some(&c.id)).is_err(), "允许成环了");
        let decks = list_decks(&conn).unwrap();
        assert_eq!(
            decks.iter().find(|d| d.id == b.id).unwrap().path,
            format!("/{}/", b.id),
            "失败的移动不该改库"
        );

        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    /// 批量移动 / 加标签 / 删除：整批一个事务，标签追加不覆盖、不重复。
    #[test]
    fn batch_move_tag_delete_work_together() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let src = create_deck(&conn, "来源", None).unwrap();
        let dst = create_deck(&conn, "目标", None).unwrap();
        let qa = list_notetypes(&conn)
            .unwrap()
            .into_iter()
            .find(|n| n.r#type == "QA")
            .unwrap();

        let mut ids = Vec::new();
        for i in 0..3 {
            ids.push(
                create_card_with_config(
                    &conn,
                    &src.id,
                    &qa.id,
                    serde_json::json!({"问题": format!("题{i}"), "答案": "答"}),
                    vec!["原有".to_string()],
                    serde_json::json!({}),
                )
                .unwrap(),
            );
        }

        // 移动：全部进目标卡组，顺序按传入顺序，键递增
        assert_eq!(move_cards(&conn, &ids, &dst.id).unwrap(), 3);
        let moved = list_cards(&conn, Some(dst.id.as_str())).unwrap();
        assert_eq!(moved.len(), 3);
        assert_eq!(
            moved.iter().map(|c| c.id.clone()).collect::<Vec<_>>(),
            ids,
            "移动后顺序与传入不一致"
        );
        assert!(
            moved.windows(2).all(|w| w[0].sort_key < w[1].sort_key),
            "移动后的排序键没有递增"
        );

        // 加标签：追加不覆盖，已存在的标签不会长两份
        assert_eq!(
            add_tags(&conn, &ids[..2], &["新标签".into(), "原有".into()]).unwrap(),
            2
        );
        let cards = list_cards(&conn, Some(dst.id.as_str())).unwrap();
        let first = cards.iter().find(|c| c.id == ids[0]).unwrap();
        assert_eq!(first.tags, vec!["原有".to_string(), "新标签".to_string()]);
        assert_eq!(
            cards.iter().find(|c| c.id == ids[2]).unwrap().tags,
            vec!["原有".to_string()],
            "没点名的卡不该被加标签"
        );
        assert_eq!(
            add_tags(&conn, &ids[..2], &["新标签".into()]).unwrap(),
            0,
            "重复标签又写了一遍"
        );

        // 批量删除：整批软删，列表与搜索都看不到
        assert_eq!(delete_cards(&conn, &ids[..2]).unwrap(), 2);
        let left = list_cards(&conn, Some(dst.id.as_str())).unwrap();
        assert_eq!(left.len(), 1);
        assert_eq!(left[0].id, ids[2]);
        assert!(
            search_cards(&conn, "题0").is_empty(),
            "删了还能搜到"
        );

        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }
    /// 折叠状态要落库：不是纯界面状态，换机器重装后应当跟着走。
    #[test]
    fn deck_collapsed_is_persisted() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();

        let parent = create_deck(&conn, "父", None).unwrap();
        let child = create_deck(&conn, "子", Some(&parent.id)).unwrap();
        assert!(!parent.collapsed && !child.collapsed, "新建的卡组默认展开");

        set_deck_collapsed(&conn, &parent.id, true).unwrap();
        let decks = list_decks(&conn).unwrap();
        let p = decks.iter().find(|d| d.id == parent.id).unwrap();
        assert!(p.collapsed, "折叠没写进库");
        // 折叠父级不该影响子级的记录
        assert!(!decks.iter().find(|d| d.id == child.id).unwrap().collapsed);

        set_deck_collapsed(&conn, &parent.id, false).unwrap();
        let decks = list_decks(&conn).unwrap();
        assert!(!decks.iter().find(|d| d.id == parent.id).unwrap().collapsed);

        // 不存在的 id 要报错，别静默成功
        assert!(set_deck_collapsed(&conn, "no-such-deck", true).is_err());

        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    /// 标签：聚合计数、改名（撞名要合并）、删除（从所有卡上摘掉），
    /// 三条都得同步刷新搜索索引，否则搜旧标签还能搜到。
    #[test]
    fn tags_aggregate_rename_and_delete() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();

        let deck = create_deck(&conn, "标签测试", None).unwrap();
        let qa: String = conn
            .query_row("SELECT id FROM notetype WHERE type = 'QA'", [], |r| r.get(0))
            .unwrap();
        let a = create_card(
            &conn,
            &deck.id,
            &qa,
            serde_json::json!({"问题": "甲的题", "答案": "甲的答"}),
            vec!["速算".into(), "易错".into()],
        )
        .unwrap();
        let b = create_card(
            &conn,
            &deck.id,
            &qa,
            serde_json::json!({"问题": "乙的题", "答案": "乙的答"}),
            vec!["易错".into()],
        )
        .unwrap();

        let tags = list_tags(&conn).unwrap();
        let get = |name: &str| tags.iter().find(|t| t.tag == name).map(|t| t.count);
        assert_eq!(get("易错"), Some(2));
        assert_eq!(get("速算"), Some(1));
        // 次数降序：易错(2) 在速算(1) 前面
        assert_eq!(tags[0].tag, "易错");

        // 改名：速算 → 易错，两张卡的标签合并去重
        assert_eq!(rename_tag(&conn, "速算", "易错").unwrap(), 1);
        assert_eq!(list_tags(&conn).unwrap().len(), 1, "旧标签没清干净");
        let cards = list_cards(&conn, Some(&deck.id)).unwrap();
        assert_eq!(cards.iter().find(|c| c.id == a).unwrap().tags, vec!["易错".to_string()]);
        // 改名后索引要重建：搜新标签能命中
        assert!(!search_cards(&conn, "易错").is_empty(), "改名后索引没重建");

        // 删除：两张卡的标签都摘掉
        assert_eq!(delete_tag(&conn, "易错").unwrap(), 2);
        assert!(list_tags(&conn).unwrap().is_empty());
        let cards = list_cards(&conn, Some(&deck.id)).unwrap();
        assert!(cards.iter().all(|c| c.tags.is_empty()), "还有卡留着标签");
        let _ = b;

        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    /// 列表按标签 / 类型筛选：标签用 json_each 精确匹配，不能把 `#公式推导` 当成 `#公式`。
    #[test]
    fn card_filter_by_tag_and_type() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();

        let deck = create_deck(&conn, "筛选", None).unwrap();
        let qa: String = conn
            .query_row("SELECT id FROM notetype WHERE type = 'QA'", [], |r| r.get(0))
            .unwrap();
        let note: String = conn
            .query_row("SELECT id FROM notetype WHERE type = 'NOTE'", [], |r| r.get(0))
            .unwrap();

        // 「公式」与「公式推导」两个长得很像的标签
        create_card(
            &conn,
            &deck.id,
            &qa,
            serde_json::json!({"问题": "问一", "答案": "答一"}),
            vec!["公式".into()],
        )
        .unwrap();
        create_card(
            &conn,
            &deck.id,
            &note,
            serde_json::json!({"正面": "正二", "背面": "背二"}),
            vec!["公式推导".into()],
        )
        .unwrap();
        create_card(
            &conn,
            &deck.id,
            &qa,
            serde_json::json!({"问题": "问三", "答案": "答三"}),
            vec![],
        )
        .unwrap();

        let only_tag = list_cards_filtered(
            &conn,
            &CardFilter { tag: Some("公式".into()), ..Default::default() },
        )
        .unwrap();
        assert_eq!(only_tag.len(), 1, "标签筛选串了：{only_tag:?}");

        let only_note = list_cards_filtered(
            &conn,
            &CardFilter { notetype_type: Some("NOTE".into()), ..Default::default() },
        )
        .unwrap();
        assert_eq!(only_note.len(), 1);
        assert_eq!(only_note[0].notetype_type, "NOTE");

        // 两个条件叠加
        let both = list_cards_filtered(
            &conn,
            &CardFilter {
                deck_id: Some(deck.id.clone()),
                tag: Some("公式推导".into()),
                notetype_type: Some("NOTE".into()),
                sort: None,
            },
        )
        .unwrap();
        assert_eq!(both.len(), 1);

        let none = list_cards_filtered(
            &conn,
            &CardFilter { tag: Some("不存在的标签".into()), ..Default::default() },
        )
        .unwrap();
        assert!(none.is_empty());

        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    /// 列表排序：手排 / 创建时间 / 到期 / 错误次数。
    ///
    /// 「到期」只认已学过的单元，没学过的卡排最后；未知排序值回落到手排。
    #[test]
    fn card_list_sort_options() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let deck = create_deck(&conn, "排序", None).unwrap();
        let qa: String = conn
            .query_row("SELECT id FROM notetype WHERE type = 'QA'", [], |r| r.get(0))
            .unwrap();

        let a = create_card(
            &conn,
            &deck.id,
            &qa,
            serde_json::json!({"问题": "甲", "答案": "1"}),
            vec![],
        )
        .unwrap();
        let b = create_card(
            &conn,
            &deck.id,
            &qa,
            serde_json::json!({"问题": "乙", "答案": "2"}),
            vec![],
        )
        .unwrap();
        let c = create_card(
            &conn,
            &deck.id,
            &qa,
            serde_json::json!({"问题": "丙", "答案": "3"}),
            vec![],
        )
        .unwrap();

        // 时间戳拉开，避免同毫秒导致顺序不稳
        for (id, created) in [(&a, 1_000i64), (&b, 2_000), (&c, 3_000)] {
            conn.execute(
                "UPDATE card SET created_at = ?2, updated_at = ?2 WHERE id = ?1",
                params![id, created],
            )
            .unwrap();
        }

        let ids = |sort: &str| -> Vec<String> {
            list_cards_filtered(
                &conn,
                &CardFilter { sort: Some(sort.into()), ..Default::default() },
            )
            .unwrap()
            .into_iter()
            .map(|c| c.id)
            .collect()
        };

        // 手排 = 建卡顺序（sort_key 递增）
        assert_eq!(ids("manual"), vec![a.clone(), b.clone(), c.clone()]);
        // 未知取值回落手排
        assert_eq!(ids("nonsense"), vec![a.clone(), b.clone(), c.clone()]);
        // 创建时间倒序
        assert_eq!(ids("created"), vec![c.clone(), b.clone(), a.clone()]);

        // 调度：a 最早到期，c 次之，b 没学过
        // （create_card 已为每张卡建好 review 行，这里只改字段，别重复插入）
        for (id, due, first_seen) in [
            (&a, 10_000i64, Some(1i64)),
            (&c, 20_000, Some(1)),
            (&b, 5_000, None), // 没学过：即使 due 更早也不参与到期排序
        ] {
            conn.execute(
                "UPDATE review SET due_date = ?2, first_seen_at = ?3, state = 'review'
                 WHERE card_id = ?1 AND cloze_gid = -1",
                params![id, due, first_seen],
            )
            .unwrap();
        }
        assert_eq!(ids("due"), vec![a.clone(), c.clone(), b.clone()]);

        // 错误次数降序：b 最多
        conn.execute("UPDATE review SET wrong_count = 3 WHERE card_id = ?1", params![b])
            .unwrap();
        conn.execute("UPDATE review SET wrong_count = 1 WHERE card_id = ?1", params![c])
            .unwrap();
        assert_eq!(ids("wrong"), vec![b.clone(), c.clone(), a.clone()]);

        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    /// 性能基线：造一批卡，逐项量耗时。手动跑，不进常规回归。
    ///
    /// 真实学习库长期只有几百张卡，看不出规模问题，所以这里自己造。
    /// 造卡必须走 `create_card` 同一路径（带 FTS 索引与 review 单元）——
    /// 裸 INSERT 不会更新索引，测出来的搜索耗时是假的。
    ///
    /// ```text
    /// CARGO_INCREMENTAL=0 CARGO_BUILD_JOBS=1 \
    ///   cargo test --release perf_baseline -- --ignored --nocapture
    /// ```
    ///
    /// 数量默认 10000，可临时调小：`TIKU_PERF_CARDS=2000`。
    #[test]
    #[ignore = "性能基线：造上万张卡，跑一两分钟，不是回归项"]
    fn perf_baseline() {
        use std::time::{Duration, Instant};

        fn ms(d: Duration) -> f64 {
            d.as_secs_f64() * 1000.0
        }

        /// 跑 3 次取最快：首次含缓存预热，取最小值最接近稳定能力
        fn bench(label: &str, mut f: impl FnMut()) {
            let mut best = f64::MAX;
            for _ in 0..3 {
                let t = Instant::now();
                f();
                best = best.min(ms(t.elapsed()));
            }
            println!("  {label:<30}{best:>9.1} ms");
        }

        let n: usize = std::env::var("TIKU_PERF_CARDS")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(10_000);
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();

        let nts = list_notetypes(&conn).unwrap();
        let qa = nts.iter().find(|x| x.r#type == "QA").unwrap().id.clone();
        let cloze = nts.iter().find(|x| x.r#type == "CLOZE").unwrap().id.clone();

        // 一个根卡组 + 4 个子卡组，卡片均摊，模拟真实的分层
        let root = create_deck(&conn, "性能根", None).unwrap();
        let kids: Vec<_> = (0..4)
            .map(|i| create_deck(&conn, &format!("性能子{i}"), Some(&root.id)).unwrap())
            .collect();

        let t = Instant::now();
        let mut ids = Vec::with_capacity(n);
        for i in 0..n {
            let deck = &kids[i % kids.len()];
            let tags = if i % 3 == 0 {
                vec!["性能".to_string(), "公式".to_string()]
            } else {
                vec!["性能".to_string()]
            };
            // 一半问答一半填空；正文里塞公式、中文长句与高频词，
            // 让 FTS 索引有实际体量，也让后面的「命中 / 降级」两条路径都能走到
            let fields = if i % 2 == 0 {
                serde_json::json!({
                    "问题": format!("第 {i} 题：现期比重与基期比重的差怎么算 $\\frac{{a-b}}{{b}}$，有没有速算口诀"),
                    "答案": format!("两期比重差，第 {i} 张。增长率与比重差是两个考点，别混"),
                })
            } else {
                serde_json::json!({ "内容": {
                    "type": "doc",
                    "content": [{ "type": "paragraph", "content": [
                        { "type": "text", "text": format!("第 {i} 组：比重差要先定基期，增长率") },
                        { "type": "cloze", "attrs": { "gid": 1 }, "content": [{ "type": "text", "text": "增长" }] },
                        { "type": "text", "text": "与" },
                        { "type": "cloze", "attrs": { "gid": 2 }, "content": [{ "type": "text", "text": "下降" }] },
                    ]}]
                }})
            };
            let nt = if i % 2 == 0 { &qa } else { &cloze };
            ids.push(create_card(&conn, &deck.id, nt, fields, tags).unwrap());
        }
        let build = t.elapsed();
        println!("\n── 造卡 ──");
        println!(
            "  {n} 张：{:.0} ms（每张 {:.2} ms，含 FTS 索引与 review 单元）",
            ms(build),
            ms(build) / n as f64
        );

        println!("\n── 读 ──");
        bench("list_cards 全库", || {
            assert_eq!(list_cards(&conn, None).unwrap().len(), n);
        });
        bench("list_cards 单个卡组", || {
            // 注意：`list_cards` 只按 `deck_id = ?` 取直属卡（不含子卡组），
            // 而配额与队列走 `subtree_prefix` 含子树——这里按直属卡数断言
            assert_eq!(list_cards(&conn, Some(&kids[0].id)).unwrap().len(), n / kids.len());
        });
        bench("list_cards 按标签（json_each）", || {
            let v = list_cards_filtered(
                &conn,
                &CardFilter { tag: Some("公式".into()), ..Default::default() },
            )
            .unwrap();
            assert!(!v.is_empty());
        });
        bench("deck_stats", || {
            deck_stats(&conn).unwrap();
        });
        bench("quota 全库", || {
            crate::review::quota(&conn, None).unwrap();
        });

        println!("\n── 搜索 ──");
        bench("搜索 高频词「比重差」", || {
            let r = crate::search::search(&conn, "比重差", &CardFilter::default(), 50).unwrap();
            assert!(!r.cards.is_empty());
        });
        bench("搜索 单字「差」", || {
            let r = crate::search::search(&conn, "差", &CardFilter::default(), 50).unwrap();
            assert!(!r.cards.is_empty());
        });
        bench("搜索 无命中（走降级）", || {
            crate::search::search(&conn, "量子纠缠态", &CardFilter::default(), 50).unwrap();
        });

        println!("\n── 队列 ──");
        bench("build_queue 全库 Mixed", || {
            crate::review::build_queue(&conn, None, crate::review::QueueMode::Mixed).unwrap();
        });
        bench("build_queue 单卡组 Review", || {
            crate::review::build_queue(&conn, Some(&root.id), crate::review::QueueMode::Review)
                .unwrap();
        });

        println!("\n── 导出 ──");
        let part = crate::backup::ExportOptions {
            card_ids: Some(ids.iter().take(1000).cloned().collect()),
            ..Default::default()
        };
        bench("export_csv 选中 1000 张", || {
            crate::backup::export_csv(&conn, &dir.join("perf-1000.csv"), &part).unwrap();
        });
        bench("export_csv 全库", || {
            crate::backup::export_csv(&conn, &dir.join("perf-all.csv"), &Default::default())
                .unwrap();
        });

        println!();
        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    /// 限额不只看数字，还要说清「这个数字是谁定的」——设置弹窗要显示来源
    #[test]
    fn limit_source_says_where_the_number_comes_from() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let parent = create_deck(&conn, "父组", None).unwrap();
        let child = create_deck(&conn, "子组", Some(&parent.id)).unwrap();

        let read = |deck: &str| {
            crate::review::resolve_limit_source(
                &conn,
                Some(deck),
                crate::review::LimitKind::New,
            )
            .unwrap()
        };

        // 谁都没设 → 全局默认
        let (v, src, who) = read(&child.id);
        assert_eq!(src, "global");
        assert!(who.is_none());
        assert!(v >= 0, "全局默认不该是负数");

        // 父组设 20 → 子组继承，并说出继承自谁
        conn.execute(
            "UPDATE deck SET daily_new_limit = 20 WHERE id = ?1",
            rusqlite::params![parent.id],
        )
        .unwrap();
        let (v, src, who) = read(&child.id);
        assert_eq!((v, src), (20, "inherited"));
        assert_eq!(who.as_deref(), Some("父组"));

        // 子组自己设 5 → 不再继承
        conn.execute(
            "UPDATE deck SET daily_new_limit = 5 WHERE id = ?1",
            rusqlite::params![child.id],
        )
        .unwrap();
        let (v, src, who) = read(&child.id);
        assert_eq!((v, src), (5, "self"));
        assert_eq!(who.as_deref(), Some("子组"));

        // 清空 → 回到继承
        conn.execute(
            "UPDATE deck SET daily_new_limit = NULL WHERE id = ?1",
            rusqlite::params![child.id],
        )
        .unwrap();
        let (v, src, _) = read(&child.id);
        assert_eq!((v, src), (20, "inherited"));

        // 不传卡组（全库视图）→ 全局默认
        let (_, src, who) =
            crate::review::resolve_limit_source(&conn, None, crate::review::LimitKind::New).unwrap();
        assert_eq!(src, "global");
        assert!(who.is_none());

        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    /// 拿真实库的**副本**跑一次 v9 迁移，核对数据一条不少。
    ///
    /// 不碰活库：调用方先把 `data/tiku.db` 复制到别处，再把路径塞进环境变量。
    ///   TIKU_DB_COPY=/d/tmp/tiku.db cargo test --lib migrate_real_db_copy -- --ignored --nocapture
    #[test]
    #[ignore = "需要一个真实库副本，路径走 TIKU_DB_COPY"]
    fn migrate_real_db_copy() {
        let Ok(p) = std::env::var("TIKU_DB_COPY") else {
            eprintln!("跳过：没设 TIKU_DB_COPY");
            return;
        };
        let path = std::path::PathBuf::from(p);
        // 迁移前先记数（用只读连接，别触发迁移）
        let read = |sql: &str| -> i64 {
            let c = Connection::open(&path).unwrap();
            c.query_row(sql, [], |r| r.get(0)).unwrap()
        };
        let before_version = read("PRAGMA user_version");
        let cards = read("SELECT COUNT(*) FROM card");
        let reviews = read("SELECT COUNT(*) FROM review");
        println!("迁移前：v{before_version}，{cards} 张卡，{reviews} 条复习单元");

        let db = Db::open(&path).unwrap();
        let conn = db.0.lock().unwrap();
        let after_version = guard::user_version(&conn).unwrap();
        let cards_after: i64 = conn
            .query_row("SELECT COUNT(*) FROM card", [], |r| r.get(0))
            .unwrap();
        let reviews_after: i64 = conn
            .query_row("SELECT COUNT(*) FROM review", [], |r| r.get(0))
            .unwrap();
        println!("迁移后：v{after_version}，{cards_after} 张卡，{reviews_after} 条复习单元");

        assert_eq!(after_version, guard::SCHEMA_VERSION);
        assert_eq!(cards_after, cards, "卡片不能增删");
        assert_eq!(reviews_after, reviews, "复习单元不能增删");

        // 全部落在 ord = 0，且调度值没被洗掉
        let nonzero: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM review WHERE template_ord <> 0",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(nonzero, 0, "存量单元应全部落在第一个模板下");

        let bad: i64 = conn
            .query_row("SELECT COUNT(*) FROM pragma_foreign_key_check('review')", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(bad, 0, "外键必须干净");

        let ok: String = conn
            .query_row("PRAGMA quick_check", [], |r| r.get(0))
            .unwrap();
        assert_eq!(ok, "ok");
    }

    #[test]
    fn search_reports_when_fallback_is_used() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let nts = list_notetypes(&conn).unwrap();
        let qa = nts.iter().find(|n| n.r#type == "QA").unwrap();
        let deck = create_deck(&conn, "检索", None).unwrap();
        create_card(
            &conn,
            &deck.id,
            &qa.id,
            serde_json::json!({"问题": "人工智能的定义", "答案": "略"}),
            vec![],
        )
        .unwrap();

        let direct = crate::search::search(
            &conn,
            "人工智能",
            &CardFilter::default(),
            10,
        )
        .unwrap();
        assert!(!direct.degraded, "主查询命中时不该报降级");
        let fallback = crate::search::search(
            &conn,
            "完全不存在的词",
            &CardFilter::default(),
            10,
        )
        .unwrap();
        assert!(fallback.degraded, "降级成单字 AND 后必须告诉界面");

        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    /// v8 → v9：`review` 主键从二元扩成三元，是「重建表 + 拷数据」的重活，
    /// 必须验证调度值原样搬过来、软删标记没被洗掉、外键还对得上。
    #[test]
    fn migration_v9_rebuilds_review_keeping_scheduling() {
        let dir = std::env::temp_dir().join(format!("tiku-mig9-{}", uuid::Uuid::new_v4()));
        let path = dir.join("tiku.db");
        let card_id;
        {
            let db = Db::open(&path).unwrap();
            let conn = db.0.lock().unwrap();
            let nts = list_notetypes(&conn).unwrap();
            let qa = nts.iter().find(|n| n.r#type == "QA").unwrap();
            let deck = create_deck(&conn, "旧库", None).unwrap();
            card_id = create_card(
                &conn,
                &deck.id,
                &qa.id,
                serde_json::json!({"问题": "问", "答案": "答"}),
                vec![],
            )
            .unwrap();
            // 造一份有历史的调度，迁移后要逐字段一致
            conn.execute(
                "UPDATE review SET interval = 7.5, ease_factor = 2.1, repetitions = 3,
                     state = 'review', wrong_count = 2, lapses = 1, first_seen_at = 12345
                 WHERE card_id = ?1",
                params![card_id],
            )
            .unwrap();

            // 把库手工还原成 v8：二元主键的 review
            conn.execute_batch(
                "BEGIN;
                 CREATE TABLE review_v8 (
                     card_id TEXT NOT NULL REFERENCES card(id) ON DELETE CASCADE,
                     cloze_gid INTEGER NOT NULL DEFAULT -1,
                     interval REAL NOT NULL DEFAULT 0,
                     ease_factor REAL NOT NULL DEFAULT 2.5,
                     due_date INTEGER NOT NULL,
                     repetitions INTEGER NOT NULL DEFAULT 0,
                     state TEXT NOT NULL DEFAULT 'new'
                          CHECK (state IN ('new', 'learning', 'review', 'relearning')),
                     wrong_count INTEGER NOT NULL DEFAULT 0,
                     lapses INTEGER NOT NULL DEFAULT 0,
                     last_wrong_at INTEGER,
                     first_seen_at INTEGER,
                     created_at INTEGER NOT NULL,
                     updated_at INTEGER NOT NULL,
                     sync_version INTEGER NOT NULL DEFAULT 0,
                     deleted INTEGER NOT NULL DEFAULT 0,
                     PRIMARY KEY (card_id, cloze_gid)
                 );
                 INSERT INTO review_v8 (
                     card_id, cloze_gid, interval, ease_factor, due_date, repetitions,
                     state, wrong_count, lapses, last_wrong_at, first_seen_at,
                     created_at, updated_at, sync_version, deleted
                 )
                 SELECT card_id, cloze_gid, interval, ease_factor, due_date, repetitions,
                        state, wrong_count, lapses, last_wrong_at, first_seen_at,
                        created_at, updated_at, sync_version, deleted
                 FROM review;
                 DROP TABLE review;
                 ALTER TABLE review_v8 RENAME TO review;
                 DROP INDEX IF EXISTS idx_review_due;
                 DROP INDEX IF EXISTS idx_review_state_first;
                 DROP INDEX IF EXISTS idx_review_wrong;
                 COMMIT;",
            )
            .unwrap();
            conn.pragma_update(None, "user_version", 8).unwrap();
        }

        let db = Db::open(&path).unwrap();
        let conn = db.0.lock().unwrap();
        assert_eq!(
            guard::user_version(&conn).unwrap(),
            guard::SCHEMA_VERSION,
            "重开后应升到最新版本"
        );

        let row: (i64, f64, f64, i64, String, i64, i64, Option<i64>) = conn
            .query_row(
                "SELECT template_ord, interval, ease_factor, repetitions, state,
                        wrong_count, lapses, first_seen_at
                 FROM review WHERE card_id = ?1",
                params![card_id],
                |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                        r.get(6)?,
                        r.get(7)?,
                    ))
                },
            )
            .unwrap();
        assert_eq!(row.0, 0, "存量单元落在第一个模板下");
        assert_eq!(row.1, 7.5);
        assert_eq!(row.2, 2.1);
        assert_eq!(row.3, 3);
        assert_eq!(row.4, "review");
        assert_eq!(row.5, 2);
        assert_eq!(row.6, 1);
        assert_eq!(row.7, Some(12345));

        // 新主键必须容得下同一张卡的第二个模板
        conn.execute(
            "INSERT INTO review (card_id, template_ord, cloze_gid, due_date, created_at, updated_at)
             VALUES (?1, 1, -1, 0, 0, 0)",
            params![card_id],
        )
        .unwrap();
        let n: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM review WHERE card_id = ?1",
                params![card_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(n, 2);

        // 索引被重建（否则按 due 查会退化成全表扫）
        let idx: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master
                 WHERE type = 'index'
                   AND name IN ('idx_review_due', 'idx_review_state_first', 'idx_review_wrong')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(idx, 3, "三条 review 索引都应存在");

        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }
}
