//! 按卡合并同步（P1-12）：把一份 `.tiku` 包里的库**逐行合并**进当前库。
//!
//! 与整库替换（`portable::import_pack`）的区别：
//!   - 整库替换：包覆盖本机，本机独有卡片消失；
//!   - 按卡合并：两边都保留，同一主键冲突时按 (lamport, device) 取较新。
//!
//! 合并粒度是行：notetype / deck / card / review / review_log / tag（按这个顺序，
//! review 的外键指向 card，不能先合）。删除走墓碑——`deleted=1` 也是一次带版本戳的
//! 改动，能正确覆盖旧的活跃行。
//!
//! 冲突的输家留一份快照到 `<备份目录>/同步冲突-<时间戳>/`，供事后排查。不这么做的话，
//! 「对方改动被覆盖」无从查证。事务边界：预检只读，执行单事务，失败整批回滚。

use std::collections::HashMap;
use std::fs;
use std::io::{Read, Write};
use std::path::Path;

use rusqlite::{params, types::Value as SqlValue, Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::sync::{self, Stamp};

const TABLES: [&str; 6] = ["notetype", "deck", "card", "review", "review_log", "tag"];

/// 复合主键（review 三元，其余单列 id）。
#[derive(Debug, Clone)]
enum Key {
    One(String),
    Review(String, i64, i64),
}

impl Key {
    fn text(&self) -> String {
        match self {
            Key::One(id) => id.clone(),
            Key::Review(id, ord, gid) => format!("{id}/{ord}/{gid}"),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TableStat {
    pub table: String,
    pub add: usize,
    pub update: usize,
    pub skip: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergePlan {
    pub path: String,
    pub from_device: String,
    pub from_lamport: i64,
    pub tables: Vec<TableStat>,
    /// 远端赢、本地旧行会被覆盖的行数
    pub conflicts: usize,
    pub problems: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeResult {
    pub plan: MergePlan,
    /// 输家快照目录（有冲突才有）
    pub loser_dir: Option<String>,
    pub applied: usize,
}

// ------------------------------------------------------------ 解包与校验

struct Scratch {
    dir: std::path::PathBuf,
}

impl Scratch {
    fn new(prefix: &str) -> Result<Self, String> {
        let dir = std::env::temp_dir().join(format!(
            "tiku-{}-{}",
            prefix,
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).map_err(|e| format!("建临时目录失败：{e}"))?;
        Ok(Scratch { dir })
    }
    fn path(&self) -> &Path {
        &self.dir
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// 解包到临时目录并校验。逻辑与 `portable::import_pack` 一致：
/// 清单 ↔ 条目一一对应 + 逐文件 sha256 + quick_check + 防 zip-slip。
fn unpack(pack: &Path) -> Result<(Scratch, sync::VersionToken), String> {
    let file = fs::File::open(pack).map_err(|e| format!("打开包失败：{e}"))?;
    let mut zip = zip::ZipArchive::new(file)
        .map_err(|e| format!("不是有效的 .tiku 包（无法按 zip 打开）：{e}"))?;

    let mut manifest_text = String::new();
    zip.by_name("manifest.json")
        .map_err(|_| "包里没有 manifest.json".to_string())?
        .read_to_string(&mut manifest_text)
        .map_err(|e| format!("读 manifest 失败：{e}"))?;
    let manifest: serde_json::Value = serde_json::from_str(&manifest_text)
        .map_err(|e| format!("manifest 不是合法 JSON：{e}"))?;
    let token: sync::VersionToken = serde_json::from_value(
        manifest
            .get("syncToken")
            .ok_or_else(|| "这个包没有同步版本信息（旧版本导出），请升级对方程序重新导出".to_string())?
            .clone(),
    )
    .map_err(|e| format!("同步版本信息格式不对：{e}"))?;

    let mut checksum_text = String::new();
    zip.by_name("checksums.txt")
        .map_err(|_| "包里没有 checksums.txt".to_string())?
        .read_to_string(&mut checksum_text)
        .map_err(|e| format!("读校验清单失败：{e}"))?;
    let mut checksums: Vec<(String, String)> = Vec::new();
    for line in checksum_text.lines() {
        let mut it = line.split_whitespace();
        if let (Some(h), Some(n)) = (it.next(), it.next()) {
            checksums.push((h.to_string(), n.to_string()));
        }
    }
    if checksums.is_empty() {
        return Err("校验清单是空的，包不完整".to_string());
    }

    let scratch = Scratch::new("sync-merge")?;
    for (hash, name) in &checksums {
        let rel = Path::new(name);
        if rel.is_absolute()
            || rel
                .components()
                .any(|c| matches!(c, std::path::Component::ParentDir))
        {
            return Err(format!("包里有越界路径：{name}"));
        }
        let mut entry = zip
            .by_name(name)
            .map_err(|_| format!("包里缺少 {name}"))?;
        let dst = scratch.path().join(rel);
        if let Some(parent) = dst.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("建临时目录失败：{e}"))?;
        }
        let mut out = fs::File::create(&dst).map_err(|e| format!("写临时文件失败：{e}"))?;
        let mut hasher = Sha256::new();
        let mut buf = [0u8; 64 * 1024];
        loop {
            let n = entry
                .read(&mut buf)
                .map_err(|e| format!("{name} 读不出来（包可能损坏或被改过）：{e}"))?;
            if n == 0 {
                break;
            }
            hasher.update(&buf[..n]);
            out.write_all(&buf[..n])
                .map_err(|e| format!("写临时文件失败：{e}"))?;
        }
        let got = hex(&hasher.finalize());
        if got != *hash {
            return Err(format!(
                "{name} 校验不通过（清单 {}…，实际 {}…）。包可能下载不完整或被改过。",
                &hash[..8.min(hash.len())],
                &got[..8]
            ));
        }
    }

    let snap = scratch.path().join("tiku.db");
    if !snap.is_file() {
        return Err("包里没有 tiku.db".to_string());
    }
    let probe = Connection::open_with_flags(&snap, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| format!("包里的库打不开：{e}"))?;
    let check: String = probe
        .query_row("PRAGMA quick_check", [], |r| r.get(0))
        .map_err(|e| format!("包里的库完整性检查失败：{e}"))?;
    if check != "ok" {
        return Err(format!("包里的库损坏：{check}"));
    }
    drop(probe);
    Ok((scratch, token))
}

// ------------------------------------------------------------ 行与差异

struct Row {
    key: Key,
    stamp: Stamp,
    /// 完整行内容（列名 → 值），用于 upsert 与 loser 快照
    values: Vec<(String, SqlValue)>,
}

fn column_names(conn: &Connection, table: &str) -> Result<Vec<String>, String> {
    let mut stmt = conn
        .prepare(&format!("PRAGMA table_info({table})"))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| r.get::<_, String>(1))
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}

fn key_of(table: &str, row: &[(String, SqlValue)]) -> Result<Key, String> {
    let get_text = |name: &str| -> Result<String, String> {
        row.iter()
            .find(|(c, _)| c == name)
            .and_then(|(_, v)| match v {
                SqlValue::Text(s) => Some(s.clone()),
                _ => None,
            })
            .ok_or_else(|| format!("行里缺少 {name}"))
    };
    let get_i64 = |name: &str| -> Result<i64, String> {
        row.iter()
            .find(|(c, _)| c == name)
            .and_then(|(_, v)| match v {
                SqlValue::Integer(n) => Some(*n),
                _ => None,
            })
            .ok_or_else(|| format!("行里缺少 {name}"))
    };
    if table == "review" {
        Ok(Key::Review(get_text("card_id")?, get_i64("template_ord")?, get_i64("cloze_gid")?))
    } else {
        Ok(Key::One(get_text("id")?))
    }
}

fn stamp_of(row: &[(String, SqlValue)]) -> Stamp {
    let v = row
        .iter()
        .find(|(c, _)| c == "sync_version")
        .and_then(|(_, x)| match x {
            SqlValue::Integer(n) => Some(*n),
            _ => None,
        })
        .unwrap_or(0);
    let d = row
        .iter()
        .find(|(c, _)| c == "sync_device")
        .and_then(|(_, x)| match x {
            SqlValue::Text(s) => Some(s.as_str()),
            _ => None,
        })
        .unwrap_or("");
    Stamp::of(v, d)
}

fn rows_of(conn: &Connection, table: &str) -> Result<Vec<Row>, String> {
    let cols = column_names(conn, table)?;
    let col_list = cols.join(", ");
    let mut stmt = conn
        .prepare(&format!("SELECT {col_list} FROM {table}"))
        .map_err(|e| format!("读 {table} 失败：{e}"))?;
    let raw = stmt
        .query_map([], |r| {
            (0..cols.len())
                .map(|i| r.get::<_, SqlValue>(i).map(|v| (cols[i].clone(), v)))
                .collect::<Result<Vec<_>, _>>()
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    raw.into_iter()
        .map(|values| {
            let key = key_of(table, &values)?;
            let stamp = stamp_of(&values);
            Ok(Row { key, stamp, values })
        })
        .collect()
}

/// 一次表的差异结果。
struct Diff {
    stat: TableStat,
    /// 远端赢：要写进本地的行
    winners: Vec<Row>,
    /// 本地输：要留快照的行
    losers: Vec<Row>,
}

fn diff_table(local: &Connection, remote: &Connection, table: &str) -> Result<Diff, String> {
    let mut stat = TableStat {
        table: table.to_string(),
        add: 0,
        update: 0,
        skip: 0,
    };
    let remote_rows = rows_of(remote, table)?;
    let local_rows = rows_of(local, table)?;
    let local_map: HashMap<String, Row> = local_rows
        .into_iter()
        .map(|r| (r.key.text(), r))
        .collect();

    let mut winners = Vec::new();
    let mut losers = Vec::new();
    for row in remote_rows {
        match local_map.get(&row.key.text()) {
            None => {
                stat.add += 1;
                winners.push(row);
            }
            Some(old) if row.stamp.newer_than(old.stamp) => {
                stat.update += 1;
                winners.push(row);
                losers.push(clone_row(old));
            }
            Some(_) => stat.skip += 1,
        }
    }
    Ok(Diff { stat, winners, losers })
}

fn clone_row(r: &Row) -> Row {
    Row {
        key: r.key.clone(),
        stamp: r.stamp,
        values: r.values.clone(),
    }
}

// ------------------------------------------------------------ 对外接口

/// 预检：只读，不写库、不留快照。
pub fn inspect(local: &Connection, pack: &Path) -> Result<MergePlan, String> {
    let (scratch, token) = unpack(pack)?;
    let remote = Connection::open(scratch.path().join("tiku.db")).map_err(|e| e.to_string())?;
    let hs = sync::check_handshake(local, &token).map_err(|e| e.to_string())?;
    if !hs.ok {
        return Err(hs.reason);
    }

    let mut plan = MergePlan {
        path: pack.to_string_lossy().into_owned(),
        from_device: token.device_id,
        from_lamport: token.lamport,
        tables: Vec::new(),
        conflicts: 0,
        problems: Vec::new(),
    };
    for table in TABLES {
        let diff = diff_table(local, &remote, table)?;
        plan.conflicts += diff.losers.len();
        plan.tables.push(diff.stat);
    }
    Ok(plan)
}

/// 执行合并。整个事务包住所有表；失败回滚，快照也不写。
pub fn apply(
    local: &mut Connection,
    pack: &Path,
    backup_dir: &Path,
) -> Result<MergeResult, String> {
    let (scratch, token) = unpack(pack)?;
    let remote = Connection::open(scratch.path().join("tiku.db")).map_err(|e| e.to_string())?;
    let hs = sync::check_handshake(local, &token).map_err(|e| e.to_string())?;
    if !hs.ok {
        return Err(hs.reason);
    }
    let now = crate::db::now_ms();

    let tx = local.unchecked_transaction().map_err(|e| e.to_string())?;
    let mut plan = MergePlan {
        path: pack.to_string_lossy().into_owned(),
        from_device: token.device_id.clone(),
        from_lamport: token.lamport,
        tables: Vec::new(),
        conflicts: 0,
        problems: Vec::new(),
    };
    let mut applied = 0usize;
    let mut all_losers: Vec<(String, Vec<Row>)> = Vec::new();

    for table in TABLES {
        let diff = diff_table(&tx, &remote, table)?;
        plan.conflicts += diff.losers.len();
        plan.tables.push(diff.stat.clone());
        if !diff.losers.is_empty() {
            all_losers.push((table.to_string(), diff.losers));
        }
        for row in &diff.winners {
            upsert_row(&tx, table, row, &token, now)?;
            applied += 1;
        }
    }
    sync::observe_remote(&tx, token.lamport).map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;

    // 快照在事务提交后才写：写失败不影响已经合并成功的数据，只记一条警告
    let loser_dir = if all_losers.is_empty() {
        None
    } else {
        write_losers(backup_dir, now, &all_losers)
            .ok()
            .or_else(|| {
                plan.problems
                    .push("冲突快照写入失败（数据合并本身成功）".to_string());
                None
            })
    };

    Ok(MergeResult {
        plan,
        loser_dir,
        applied,
    })
}

/// 显式带远端版本戳 upsert 一行。触发器看到 sync_version != 0 就不介入。
fn upsert_row(
    local: &Connection,
    table: &str,
    row: &Row,
    token: &sync::VersionToken,
    now: i64,
) -> Result<(), String> {
    let local_cols = column_names(local, table)?;
    // 远端缺的列（对方程序更旧）用 NULL/默认值，交给 SQLite 的 DEFAULT 处理：
    // 只写双方都有的列。
    let cols: Vec<String> = row
        .values
        .iter()
        .map(|(c, _)| c.clone())
        .filter(|c| local_cols.contains(c))
        .collect();
    let col_list = cols.join(", ");
    let placeholders = (0..cols.len()).map(|_| "?").collect::<Vec<_>>().join(", ");

    let mut values: Vec<SqlValue> = Vec::new();
    for c in &cols {
        if c == "sync_version" {
            values.push(SqlValue::Integer(token.lamport));
        } else if c == "sync_device" {
            values.push(SqlValue::Text(token.device_id.clone()));
        } else if c == "updated_at" {
            values.push(SqlValue::Integer(now));
        } else {
            let v = row
                .values
                .iter()
                .find(|(name, _)| name == c)
                .map(|(_, v)| v.clone())
                .unwrap_or(SqlValue::Null);
            values.push(v);
        }
    }

    let sql = format!(
        "INSERT OR REPLACE INTO {table} ({col_list}) VALUES ({placeholders})"
    );
    local
        .execute(&sql, rusqlite::params_from_iter(values.iter()))
        .map(|_| ())
        .map_err(|e| format!("合并 {table} 的一行失败：{e}"))
}

fn write_losers(
    backup_dir: &Path,
    now: i64,
    losers: &[(String, Vec<Row>)],
) -> Result<String, String> {
    // 时间戳用 SQLite 的 localtime，跟备份/导出保持同一种格式
    let probe = Connection::open_in_memory().map_err(|e| e.to_string())?;
    let stamp: String = probe
        .query_row(
            "SELECT strftime('%Y%m%d-%H%M%S', ?1 / 1000, 'unixepoch', 'localtime')",
            params![now],
            |r| r.get(0),
        )
        .unwrap_or_else(|_| "19700101-000000".to_string());
    let dir = backup_dir.join(format!("同步冲突-{stamp}"));
    fs::create_dir_all(&dir).map_err(|e| format!("建冲突目录失败：{e}"))?;
    for (table, rows) in losers {
        let mut text = String::new();
        for r in rows {
            let obj: serde_json::Map<String, serde_json::Value> = r
                .values
                .iter()
                .map(|(c, v)| {
                    let j = match v {
                        SqlValue::Null => serde_json::Value::Null,
                        SqlValue::Integer(n) => serde_json::json!(n),
                        SqlValue::Real(f) => serde_json::json!(f),
                        SqlValue::Text(s) => serde_json::json!(s),
                        SqlValue::Blob(b) => serde_json::json!(hex(b)),
                    };
                    (c.clone(), j)
                })
                .collect();
            text.push_str(&serde_json::to_string(&obj).map_err(|e| e.to_string())?);
            text.push('\n');
        }
        fs::write(dir.join(format!("{table}.jsonl")), text.as_bytes())
            .map_err(|e| format!("写冲突快照失败：{e}"))?;
    }
    Ok(crate::paths::show(&dir))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stamp_orders_by_lamport_then_device() {
        let a = Stamp::of(3, "aaaa");
        let b = Stamp::of(2, "ffff");
        assert!(a.newer_than(b));
        let c = Stamp::of(3, "bbbb");
        assert!(c.newer_than(a));
        assert!(!a.newer_than(a));
    }

    #[test]
    fn key_text_distinguishes_review_units() {
        let a = Key::Review("card1".into(), 0, -1);
        let b = Key::Review("card1".into(), 0, 2);
        assert_ne!(a.text(), b.text());
        assert_eq!(Key::One("card1".into()).text(), "card1");
    }

    /// 造两个独立设备：A 有卡 a，B 有卡 b；B 导出包，合并进 A。
    /// 期望 A 最终两张卡都在，且不是整库替换。
    #[test]
    fn merge_keeps_both_sides_cards() {
        let base = crate::testutil::TempDir::new("tiku-merge");
        let dir_a = base.join("A");
        let dir_b = base.join("B");
        fs::create_dir_all(&dir_a).unwrap();
        fs::create_dir_all(&dir_b).unwrap();

        let db_a = crate::db::Db::open(&dir_a.join("tiku.db")).unwrap();
        let db_b = crate::db::Db::open(&dir_b.join("tiku.db")).unwrap();
        {
            let a = db_a.0.lock().unwrap();
            let b = db_b.0.lock().unwrap();
            // 不同设备 id：B 的版本戳不会被 A 误判成自己的
            a.execute("INSERT OR REPLACE INTO app_setting (key,value,updated_at) VALUES ('sync_device_id','aaaaaaaa',0)", []).unwrap();
            b.execute("INSERT OR REPLACE INTO app_setting (key,value,updated_at) VALUES ('sync_device_id','bbbbbbbb',0)", []).unwrap();

            let nt_a = crate::db::list_notetypes(&a).unwrap();
            let nt_b = crate::db::list_notetypes(&b).unwrap();
            let deck_a = crate::db::create_deck(&a, "甲", None).unwrap();
            let deck_b = crate::db::create_deck(&b, "乙", None).unwrap();
            crate::db::create_card(&a, &deck_a.id, &nt_a[0].id, serde_json::json!({"问题":"A 独有"}), vec![]).unwrap();
            crate::db::create_card(&b, &deck_b.id, &nt_b[0].id, serde_json::json!({"问题":"B 独有"}), vec![]).unwrap();
        }

        // B 导出包
        {
            let b = db_b.0.lock().unwrap();
            crate::portable::export_pack(&b, &dir_b, &dir_b.join("media")).unwrap();
        }
        let packs: Vec<_> = fs::read_dir(dir_b.join("导出"))
            .unwrap()
            .filter_map(|e| e.ok().map(|e| e.path()))
            .filter(|p| p.extension().and_then(|x| x.to_str()) == Some("tiku"))
            .collect();
        assert_eq!(packs.len(), 1, "应该恰好有一个包");

        // 预检：只读，A 仍只有一张卡
        {
            let a = db_a.0.lock().unwrap();
            let plan = inspect(&a, &packs[0]).unwrap();
            assert!(plan.tables.iter().any(|t| t.table == "card" && t.add >= 1));
            assert_eq!(crate::db::list_cards(&a, None).unwrap().len(), 1);
        }

        // 执行合并
        {
            let mut a = db_a.0.lock().unwrap();
            let result = apply(&mut a, &packs[0], &base.join("backups")).unwrap();
            assert!(result.applied > 0);
        }
        {
            let a = db_a.0.lock().unwrap();
            let cards = crate::db::list_cards(&a, None).unwrap();
            assert_eq!(cards.len(), 2, "合并后 A 应有自己的卡 + B 的卡");
            let texts: Vec<String> = cards.iter().map(|c| c.fields.to_string()).collect();
            assert!(texts.iter().any(|t| t.contains("A 独有")));
            assert!(texts.iter().any(|t| t.contains("B 独有")));
        }

        drop(db_a);
        drop(db_b);
        let _ = fs::remove_dir_all(&base);
    }
}
