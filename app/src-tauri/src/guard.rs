//! 启动与迁移护栏。
//!
//! 三件事必须同时成立，库才不会在异常路径上被写坏：
//!
//!   1. 迁移前先留一份一致快照（`VACUUM INTO`），失败或中途断电都能回退；
//!   2. 打开后先 `PRAGMA quick_check`，坏库不迁移、不写入（`query_only`），
//!      只让用户读和导出；
//!   3. 连接显式配好 `busy_timeout` / WAL / 外键 / `synchronous`，不靠默认值。
//!
//! 快照与「待完成迁移」标记都放在库文件旁边的 `migrate-backup/`：
//! `pending.json` 存在就说明上次迁移没走完，下次打开先回退再重试。

use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// 与 `db::migrate` 的最高版本保持一致；加迁移必须同步改这里。
pub const SCHEMA_VERSION: i64 = 10;

/// 迁移前快照保留几份（按时间倒序，超出即删）。
const KEEP_SNAPSHOTS: usize = 3;

/// 对外暴露的护栏状态，前端据此显示提示条。
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GuardState {
    /// 已进入只读保护：完整性检查没过，或迁移失败且回退后仍不可写
    pub read_only: bool,
    /// 当前 `user_version`
    pub version: i64,
    /// 完整性检查失败明细（quick_check，只有失败才有值）
    pub integrity: Option<String>,
    /// 完整 `integrity_check` 输出：只在已进只读保护时才有值。
    /// quick_check 只看 B-tree 结构与页面，外键不一致这类逻辑问题它不管，
    /// 已经坏到要保护了，多花几秒把深层问题也翻出来。
    pub full_check: Option<String>,
    /// 迁移报错原文
    pub migration_error: Option<String>,
    /// 本次启动做过的回退说明（上次迁移没走完 / 本次迁移失败回退）
    pub rolled_back: Option<String>,
    /// 本次启动从哪个版本迁上来
    pub migrated_from: Option<i64>,
    /// 迁移前快照的文件名（在 `migrate-backup/` 下）
    pub snapshot: Option<String>,
}

/// 连接参数。WAL 是落盘设置，但每次打开显式写一遍最省心：
/// 万一库被别的工具改成 delete 模式，这里会立刻纠正回来。
pub fn configure(conn: &Connection) -> rusqlite::Result<()> {
    // 另一个进程（或调试时的第二个实例）写库时不至于立刻 SQLITE_BUSY
    conn.busy_timeout(Duration::from_millis(5000))?;
    conn.pragma_update(None, "foreign_keys", "ON")?;
    // 桌面工具，WAL + NORMAL 已经够安全，FULL 只会让每次评分多等一次 fsync
    conn.pragma_update(None, "synchronous", "NORMAL")?;
    // journal_mode 是少数会返回结果行的 pragma，必须 query_row；
    // 内存库会返回 "memory"，不报错，正好兼容测试与 detach 后的空连接。
    let _: String = conn.query_row("PRAGMA journal_mode=WAL", [], |r| r.get(0))?;
    Ok(())
}

/// `PRAGMA quick_check`：不比对索引与表的逐行一致性（那是 integrity_check 的活），
/// 只查页结构与 schema 能否解析，大库上也就几十毫秒到几百毫秒。
///
/// 返回 `Err(明细)` 表示库已经坏了：此时绝不能迁移，也绝不能写入。
pub fn quick_check(conn: &Connection) -> Result<(), String> {
    let mut stmt = conn
        .prepare("PRAGMA quick_check(20)")
        .map_err(|e| format!("无法执行完整性检查：{e}"))?;
    let rows = stmt
        .query_map([], |r| r.get::<_, String>(0))
        .map_err(|e| format!("无法执行完整性检查：{e}"))?;
    let mut msgs = Vec::new();
    for row in rows {
        match row {
            Ok(s) => msgs.push(s),
            Err(e) => return Err(format!("完整性检查中断：{e}")),
        }
    }
    if msgs.len() == 1 && msgs[0] == "ok" {
        return Ok(());
    }
    if msgs.is_empty() {
        return Err("完整性检查没有返回结果".to_string());
    }
    // 只留前几条，提示条不该被 20 行 "Page N is never used" 撑爆
    let brief: Vec<String> = msgs.iter().take(3).cloned().collect();
    let mut detail = brief.join("；");
    if msgs.len() > brief.len() {
        detail.push_str(&format!("（共 {} 条）", msgs.len()));
    }
    Err(detail)
}

/// 进只读保护：SQLite 层面拒绝一切写入（错误信息是 "attempt to write a readonly database"），
/// 读、搜索、导出仍然照常，用户有路可走。
pub fn lock_read_only(conn: &Connection) {
    let _ = conn.pragma_update(None, "query_only", "ON");
}

/// 解除只读保护。恢复备份前要用：恢复本身就是一次写。
pub fn unlock_read_only(conn: &Connection) {
    let _ = conn.pragma_update(None, "query_only", "OFF");
}

/// `PRAGMA integrity_check`：逐行比对表与索引、校验外键，比 `quick_check` 慢一个量级。
/// 只在「已经进只读保护」时才跑——库里本来就有问题，多等几秒换一份能查的明细值得。
///
/// 输出可能上千行，截断到前 30 行 / 4 KB：保护页要能读，不要变成日志倾倒。
pub fn full_check(conn: &Connection) -> String {
    let limit = 4_000usize;
    let mut lines: Vec<String> = Vec::new();
    if let Ok(mut stmt) = conn.prepare("PRAGMA integrity_check(200)") {
        if let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(0)) {
            for row in rows {
                match row {
                    Ok(s) => lines.push(s),
                    Err(e) => {
                        lines.push(format!("检查中断：{e}"));
                        break;
                    }
                }
            }
        }
    }
    if lines.is_empty() {
        return "完整性检查没有返回结果（库可能已无法读出）".to_string();
    }
    let total = lines.len();
    let mut out = lines.into_iter().take(30).collect::<Vec<_>>().join("\n");
    if total > 30 {
        out.push_str(&format!("\n…（共 {total} 行，已截断）"));
    }
    if out.len() > limit {
        out.truncate(limit);
        out.push_str("…（已截断）");
    }
    out
}

pub fn user_version(conn: &Connection) -> rusqlite::Result<i64> {
    conn.query_row("PRAGMA user_version", [], |r| r.get(0))
}

pub fn snapshot_dir(db_path: &Path) -> PathBuf {
    db_path
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join("migrate-backup")
}

fn stamp(conn: &Connection) -> String {
    conn.query_row(
        "SELECT strftime('%Y%m%d-%H%M%S', 'now', 'localtime')",
        [],
        |r| r.get::<_, String>(0),
    )
    .unwrap_or_else(|_| "19700101-000000".to_string())
}

/// `pending.json`：迁移开始前写下，成功后删掉。
///
/// 它的存在等价于「上次迁移没有走完」——进程被杀、断电、蓝屏都算。
/// 里面的 `from` 是当时库的版本，`snapshot` 是文件名。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Pending {
    pub from: i64,
    pub snapshot: String,
}

pub fn pending_path(dir: &Path) -> PathBuf {
    dir.join("pending.json")
}

pub fn read_pending(dir: &Path) -> Option<Pending> {
    let raw = fs::read_to_string(pending_path(dir)).ok()?;
    serde_json::from_str(&raw).ok()
}

pub fn clear_pending(dir: &Path) {
    let _ = fs::remove_file(pending_path(dir));
}

fn write_pending(dir: &Path, from: i64, snapshot: &str) -> Result<(), String> {
    let body = serde_json::to_string_pretty(&Pending {
        from,
        snapshot: snapshot.to_string(),
    })
    .map_err(|e| format!("写迁移标记失败：{e}"))?;
    fs::write(pending_path(dir), body).map_err(|e| format!("写迁移标记失败：{e}"))
}

/// 迁移前快照，并写下 pending 标记。返回快照路径。
///
/// 用 `VACUUM INTO`：一致快照，不受 WAL 未 checkpoint 与并发写影响。
pub fn pre_migrate_snapshot(
    conn: &Connection,
    db_path: &Path,
    from: i64,
) -> Result<PathBuf, String> {
    let dir = snapshot_dir(db_path);
    fs::create_dir_all(&dir).map_err(|e| format!("建迁移快照目录失败：{e}"))?;
    // 时间戳只到秒，同一秒内连开两次（比如回退后立刻重试）会撞名，补一段 uuid
    let tail = uuid::Uuid::new_v4().to_string();
    let name = format!("pre-migrate-v{from}-{}-{}.db", stamp(conn), &tail[..8]);
    let file = dir.join(&name);
    conn.execute(
        "VACUUM INTO ?1",
        rusqlite::params![file.to_string_lossy().to_string()],
    )
    .map_err(|e| format!("迁移前快照失败，已中止升级：{e}"))?;
    // 快照没写完就先写标记：宁可多回退一次，不可漏回退
    write_pending(&dir, from, &name)?;
    prune(&dir, &name);
    Ok(file)
}

/// 只保留最近 `KEEP_SNAPSHOTS` 份，当前这份无论如何不删。
fn prune(dir: &Path, keep_name: &str) {
    let Ok(rd) = fs::read_dir(dir) else { return };
    let mut all: Vec<(std::time::SystemTime, String)> = rd
        .flatten()
        .filter(|e| e.path().is_file())
        .filter(|e| {
            let n = e.file_name().to_string_lossy().into_owned();
            n.starts_with("pre-migrate-") && n.ends_with(".db")
        })
        .map(|e| {
            let mtime = e
                .metadata()
                .and_then(|m| m.modified())
                .unwrap_or(std::time::UNIX_EPOCH);
            (mtime, e.file_name().to_string_lossy().into_owned())
        })
        .collect();
    all.sort_by(|a, b| b.0.cmp(&a.0));
    for (_, name) in all.into_iter().skip(KEEP_SNAPSHOTS) {
        if name != keep_name {
            let _ = fs::remove_file(dir.join(name));
        }
    }
}

fn sidecar(db_path: &Path, suffix: &str) -> PathBuf {
    let mut s = db_path.as_os_str().to_os_string();
    s.push(suffix);
    PathBuf::from(s)
}

/// 回退到迁移前快照。
///
/// 顺序与「恢复备份」同理，不能反：先让出文件句柄 → 清掉 `-wal` / `-shm`
/// （旧 WAL 里的页重放到新库上会直接写坏它）→ 覆盖 → 重新打开。
/// 覆盖前把这份「迁到一半」的库另存一份 `failed-*`，现场不丢。
pub fn rollback(
    conn: &mut Connection,
    db_path: &Path,
    snapshot: &Path,
    from: i64,
) -> Result<(), String> {
    let dir = snapshot_dir(db_path);
    let failed = dir.join(format!("failed-v{from}-{}.db", stamp(conn)));
    // 现场：拷不动就算了，回退本身更要紧
    if db_path.is_file() {
        let _ = fs::copy(db_path, &failed);
    }

    crate::db::detach(conn).map_err(|e| format!("回退时释放数据库句柄失败：{e}"))?;
    for suffix in ["-wal", "-shm"] {
        let side = sidecar(db_path, suffix);
        if side.exists() {
            fs::remove_file(&side).map_err(|e| format!("回退时清理 {} 失败：{e}", side.display()))?;
        }
    }
    fs::copy(snapshot, db_path).map_err(|e| format!("回退时覆盖数据库失败：{e}"))?;
    crate::db::reopen_raw(conn, db_path).map_err(|e| format!("回退后重新打开数据库失败：{e}"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::Db;
    use rusqlite::params;

    fn temp_path() -> (PathBuf, PathBuf) {
        let dir = std::env::temp_dir().join(format!("tiku-guard-{}", uuid::Uuid::new_v4()));
        let path = dir.join("tiku.db");
        (path, dir)
    }

    fn deck_count(conn: &Connection) -> i64 {
        conn.query_row("SELECT count(*) FROM deck", [], |r| r.get(0))
            .unwrap()
    }

    #[test]
    fn fresh_open_configures_connection_and_reports_version() {
        let (path, dir) = temp_path();
        let db = Db::open(&path).expect("open");
        {
            let conn = db.0.lock().unwrap();
            let mode: String = conn
                .query_row("PRAGMA journal_mode", [], |r| r.get(0))
                .unwrap();
            assert_eq!(mode.to_lowercase(), "wal", "应当启用 WAL");
            let fk: i64 = conn
                .query_row("PRAGMA foreign_keys", [], |r| r.get(0))
                .unwrap();
            assert_eq!(fk, 1, "外键必须显式打开");
            let bt: i64 = conn
                .query_row("PRAGMA busy_timeout", [], |r| r.get(0))
                .unwrap();
            assert_eq!(bt, 5000);
            assert_eq!(user_version(&conn).unwrap(), SCHEMA_VERSION);
        }
        let st = db.1.lock().unwrap();
        assert!(!st.read_only);
        assert_eq!(st.version, SCHEMA_VERSION);
        assert!(st.migrated_from.is_none());
        drop(st);
        drop(db);
        let _ = fs::remove_dir_all(dir);
    }

    /// 老版本库打开时先落一份快照，迁完把 pending 标记清掉。
    #[test]
    fn upgrade_snapshots_before_migrating() {
        let (path, dir) = temp_path();
        {
            let db = Db::open(&path).expect("open");
            let conn = db.0.lock().unwrap();
            crate::db::create_deck(&conn, "资料分析", None).unwrap();
            // 退回 v7：再打开时 migrate 会重跑一遍 v8 的加列（幂等）
            conn.pragma_update(None, "user_version", 7i64).unwrap();
        }

        let db = Db::open(&path).expect("reopen");
        let st = db.1.lock().unwrap();
        assert_eq!(st.migrated_from, Some(7));
        assert!(!st.read_only);
        assert_eq!(st.version, SCHEMA_VERSION);
        let name = st.snapshot.clone().expect("应记录快照文件名");
        drop(st);
        assert!(snapshot_dir(&path).join(&name).is_file(), "快照没落盘");
        assert!(!pending_path(&snapshot_dir(&path)).exists(), "迁完要清标记");
        drop(db);
        let _ = fs::remove_dir_all(dir);
    }

    /// 迁到一半被 kill：pending 还在，下次打开先回退再重试。
    #[test]
    fn pending_marker_rolls_back_half_finished_upgrade() {
        let (path, dir) = temp_path();
        {
            let db = Db::open(&path).expect("open");
            let conn = db.0.lock().unwrap();
            crate::db::create_deck(&conn, "判断推理", None).unwrap();
            conn.pragma_update(None, "user_version", 7i64).unwrap();
        }
        {
            // 模拟「快照写完、迁移跑了半步就断电」：留下 pending 与快照，再把数据删掉
            let conn = Connection::open(&path).unwrap();
            configure(&conn).unwrap();
            pre_migrate_snapshot(&conn, &path, 7).expect("snapshot");
            conn.execute("DELETE FROM deck", []).unwrap();
            assert_eq!(deck_count(&conn), 0);
        }

        let db = Db::open(&path).expect("reopen");
        let st = db.1.lock().unwrap();
        assert!(st.rolled_back.is_some(), "应当报告回退");
        assert_eq!(st.version, SCHEMA_VERSION);
        drop(st);
        let conn = db.0.lock().unwrap();
        assert_eq!(deck_count(&conn), 1, "回退后卡组应当回来");
        drop(conn);
        assert!(!pending_path(&snapshot_dir(&path)).exists());
        drop(db);
        let _ = fs::remove_dir_all(dir);
    }

    /// 库文件被截断：能打开、能读，但进只读保护，写操作被 SQLite 拒绝。
    #[test]
    fn corrupt_db_opens_read_only() {
        let (path, dir) = temp_path();
        {
            let db = Db::open(&path).expect("open");
            let conn = db.0.lock().unwrap();
            crate::db::create_deck(&conn, "言语理解", None).unwrap();
        }
        let len = fs::metadata(&path).unwrap().len();
        assert!(len > 8192, "库太小，截断没有意义");
        let f = fs::OpenOptions::new().write(true).open(&path).unwrap();
        f.set_len(len / 2).unwrap();
        drop(f);

        let db = Db::open(&path).expect("坏库也要能打开");
        let st = db.1.lock().unwrap();
        assert!(st.read_only, "坏库必须进只读保护");
        assert!(st.integrity.is_some());
        drop(st);

        let conn = db.0.lock().unwrap();
        let err = conn
            .execute(
                "INSERT INTO deck (id, name, path, depth, sort_key, created_at, updated_at)
                 VALUES (?1, 'x', 'x', 0, 'a0', 0, 0)",
                params!["bad"],
            )
            .unwrap_err();
        let msg = err.to_string().to_lowercase();
        // 坏到读页失败时 SQLite 先报 malformed；结构还完整、只是校验没过时报 readonly。
        // 两种都算「写不进去」，这正是保护的目的。
        assert!(
            msg.contains("readonly")
                || msg.contains("read-only")
                || msg.contains("malformed"),
            "写入应被拒绝，实际：{msg}"
        );
        drop(conn);
        drop(db);
        let _ = fs::remove_dir_all(dir);
    }
}
