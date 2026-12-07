//! 同步版本语言（P1-11）：设备身份、逻辑时钟与版本握手。
//!
//! 不用墙钟判新旧：两台机器时区不同、系统时间被改过、甚至仅仅相差几秒，
//! 都会让「谁更新」变成掷骰子。这里统一用 (lamport, device_id) 二元组：
//!
//! - `sync_version`：本地单调计数，每次改动 +1；合并远端时取 `max(本地, 远端) + 1`
//! - `sync_device`：最后改动设备的 id（UUID 前 8 位），只用来打破计数相同的平局
//!
//! 比较时先比 lamport，相等再比 device 的字典序。结果全序、可复现。
//!
//! 握手阶段交换 schema 版本与应用版本：不兼容直接拒绝，绝不做静默降级合并——
//! 旧程序读到新字段会丢数据，而且丢得无声无息。

use std::path::Path;

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::guard;

const KEY_DEVICE: &str = "sync_device_id";
const KEY_LAMPORT: &str = "sync_lamport";

/// 握手包里的版本信息，双方各发一份。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VersionToken {
    pub device_id: String,
    pub schema_version: i64,
    pub app_version: String,
    pub lamport: i64,
}

/// 握手结果。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Handshake {
    pub ok: bool,
    pub local: VersionToken,
    pub remote: Option<VersionToken>,
    pub reason: String,
}

/// 一行记录的版本戳。`clock` 比较用于冲突判定。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Stamp {
    pub lamport: i64,
    pub device: u64,
}

impl Stamp {
    /// 从行上的 (sync_version, sync_device) 造版本戳。
    pub fn of(lamport: i64, device: &str) -> Self {
        Stamp {
            lamport,
            device: device_key(device),
        }
    }

    /// 全序比较：lamport 大者新；相同则按 device 字典序（转成 u64 便于快速比较）。
    pub fn newer_than(self, other: Stamp) -> bool {
        (self.lamport, self.device) > (other.lamport, other.device)
    }
}

fn device_key(device: &str) -> u64 {
    // 只取前 8 个十六进制字符，u64 足够；空串（老数据没有设备标记）排最小
    let s: String = device.chars().take(8).collect();
    u64::from_str_radix(&s, 16).unwrap_or(0)
}

/// 首次调用生成 device_id 并存进 app_setting；之后一直读同一个。
pub fn device_id(conn: &Connection) -> rusqlite::Result<String> {
    let existing: Option<String> = conn
        .query_row(
            "SELECT value FROM app_setting WHERE key = ?1",
            params![KEY_DEVICE],
            |r| r.get(0),
        )
        .optional()?;
    if let Some(v) = existing {
        if !v.is_empty() {
            return Ok(v);
        }
    }
    // v12 迁移先塞了空串占位，首次用到时换成真 UUID。
    // 存纯文本而不是 JSON 字符串：触发器直接取这个值写进 sync_device。
    let id = uuid::Uuid::new_v4().to_string();
    conn.execute(
        "INSERT OR REPLACE INTO app_setting (key, value, updated_at) VALUES (?1, ?2, ?3)",
        params![KEY_DEVICE, id, crate::db::now_ms()],
    )?;
    Ok(id)
}

/// 读当前 lamport 计数。
pub fn lamport(conn: &Connection) -> rusqlite::Result<i64> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT value FROM app_setting WHERE key = ?1",
            params![KEY_LAMPORT],
            |r| r.get(0),
        )
        .optional()?;
    Ok(raw
        .and_then(|s| serde_json::from_str::<i64>(&s).ok())
        .unwrap_or(0))
}

/// 本地发生一次改动：lamport +1。调用方随后把返回值写进该行的 sync_version。
pub fn bump(conn: &Connection) -> rusqlite::Result<i64> {
    let next = lamport(conn)? + 1;
    conn.execute(
        "INSERT OR REPLACE INTO app_setting (key, value, updated_at) VALUES (?1, ?2, ?3)",
        params![KEY_LAMPORT, next.to_string(), crate::db::now_ms()],
    )?;
    Ok(next)
}

/// 合并远端版本后把本地 lamport 抬到至少 remote+1，确保后续本地改动一定更新。
pub fn observe_remote(conn: &Connection, remote_lamport: i64) -> rusqlite::Result<i64> {
    let next = lamport(conn)?.max(remote_lamport) + 1;
    conn.execute(
        "INSERT OR REPLACE INTO app_setting (key, value, updated_at) VALUES (?1, ?2, ?3)",
        params![KEY_LAMPORT, next.to_string(), crate::db::now_ms()],
    )?;
    Ok(next)
}

/// 本机的握手令牌。
pub fn local_token(conn: &Connection) -> rusqlite::Result<VersionToken> {
    Ok(VersionToken {
        device_id: device_id(conn)?,
        schema_version: guard::SCHEMA_VERSION,
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        lamport: lamport(conn)?,
    })
}

/// 校验远端令牌。返回 `Handshake`，不兼容时 `ok=false` 并写明原因。
pub fn check_handshake(conn: &Connection, remote: &VersionToken) -> rusqlite::Result<Handshake> {
    let local = local_token(conn)?;
    let mut reason = String::new();

    if remote.schema_version > local.schema_version {
        reason = format!(
            "远端库结构 v{} 比本机的 v{} 新，请先升级本程序；不会用旧程序去合并新库",
            remote.schema_version, local.schema_version
        );
    } else if remote.schema_version < local.schema_version {
        reason = format!(
            "远端库结构 v{} 比本机的 v{} 旧，请在对方设备上升级后再同步",
            remote.schema_version, local.schema_version
        );
    } else if remote.app_version > local.app_version {
        reason = format!(
            "对方程序 {} 比本机的 {} 新，建议先升级本程序再同步",
            remote.app_version, local.app_version
        );
    } else if remote.device_id.is_empty() {
        reason = "远端没有设备标识，可能是旧版本生成的包，拒绝合并".to_string();
    }

    Ok(Handshake {
        ok: reason.is_empty(),
        local,
        remote: Some(remote.clone()),
        reason,
    })
}

/// 从 `.tiku` 包里读版本握手令牌。
/// 包的 manifest.json 里若有 `syncToken` 就直接用；没有就说明是旧包，明确拒绝。
pub fn token_from_pack(pack: &Path) -> Result<VersionToken, String> {
    use std::io::Read;
    use zip::ZipArchive;

    let file = std::fs::File::open(pack).map_err(|e| format!("打不开包：{e}"))?;
    let mut archive = ZipArchive::new(file).map_err(|e| format!("不是 zip 包：{e}"))?;
    let mut entry = archive
        .by_name("manifest.json")
        .map_err(|_| "包里没有 manifest.json".to_string())?;
    let mut text = String::new();
    entry
        .read_to_string(&mut text)
        .map_err(|e| format!("读 manifest 失败：{e}"))?;
    let manifest: serde_json::Value =
        serde_json::from_str(&text).map_err(|e| format!("manifest 不是合法 JSON：{e}"))?;
    let token = manifest
        .get("syncToken")
        .ok_or_else(|| "这个包没有同步版本信息（旧版本导出），请先升级对方程序重新导出".to_string())?;
    serde_json::from_value(token.clone()).map_err(|e| format!("同步版本信息无法解析：{e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_db() -> (Connection, crate::testutil::TempDir) {
        let dir = crate::testutil::TempDir::new("tiku-sync");
        let p = dir.join("t.db");
        let c = Connection::open(&p).unwrap();
        c.execute_batch(
            "CREATE TABLE app_setting (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);",
        )
        .unwrap();
        (c, dir)
    }

    #[test]
    fn device_id_is_stable_across_calls() {
        let (conn, dir) = temp_db();
        let a = device_id(&conn).unwrap();
        let b = device_id(&conn).unwrap();
        assert_eq!(a, b);
        assert!(!a.is_empty());
        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn lamport_bumps_and_observe_remote_jumps() {
        let (conn, dir) = temp_db();
        assert_eq!(lamport(&conn).unwrap(), 0);
        assert_eq!(bump(&conn).unwrap(), 1);
        assert_eq!(bump(&conn).unwrap(), 2);
        assert_eq!(observe_remote(&conn, 10).unwrap(), 11);
        assert_eq!(bump(&conn).unwrap(), 12);
        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn stamp_compares_lamport_then_device() {
        let a = Stamp { lamport: 2, device: 1 };
        let b = Stamp { lamport: 1, device: 999 };
        assert!(a.newer_than(b));
        let c = Stamp { lamport: 2, device: 2 };
        assert!(c.newer_than(a));
        assert!(!a.newer_than(a));
    }

    #[test]
    fn handshake_rejects_schema_mismatch() {
        let (conn, dir) = temp_db();
        let mut remote = local_token(&conn).unwrap();
        remote.schema_version += 1;
        let h = check_handshake(&conn, &remote).unwrap();
        assert!(!h.ok);
        assert!(h.reason.contains("升级"));
        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn handshake_accepts_same_version() {
        let (conn, dir) = temp_db();
        let remote = local_token(&conn).unwrap();
        let h = check_handshake(&conn, &remote).unwrap();
        assert!(h.ok);
        assert_eq!(h.local.device_id, remote.device_id);
        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }
}
