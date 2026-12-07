//! 可观测性（P2-16）：文件日志、panic hook 与诊断包。
//!
//! 没有引 `tauri-plugin-log`：那要新增 cargo + npm 两份依赖、还要扩 capabilities，
//! 而这里需要的只是「出错时磁盘上有据可查」。用项目已有的 `rusqlite` 取本地时间、
//! 已有的 `zip` 打诊断包，零新增依赖，行为也更好控制。
//!
//! 三条纪律：
//!   1. 日志不记题目内容——只记级别、模块、时间和一句摘要，诊断包才能放心发给别人；
//!   2. 日志写失败不能影响主流程——所有 IO 错误都吞掉，程序照常跑；
//!   3. 轮转只留最近 3 份，避免日志自己把磁盘吃满。

use std::collections::VecDeque;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use rusqlite::{params, Connection};
use serde::Serialize;

const MAX_LOG_BYTES: u64 = 1024 * 1024;
const KEEP_FILES: usize = 3;
const MAX_RECENT_ERRORS: usize = 50;

struct LogState {
    dir: PathBuf,
    /// 内存 SQLite 只用来把毫秒转成「本地时间」字符串，不引 chrono。
    clock: Connection,
    recent_errors: VecDeque<String>,
}

static LOG_STATE: OnceLock<Mutex<LogState>> = OnceLock::new();

/// 启动时调用一次（在 `paths::init` 之后，数据目录已经定下来）。
pub fn init() -> Result<(), String> {
    let dir = crate::data_dir().join("logs");
    fs::create_dir_all(&dir).map_err(|e| format!("建日志目录失败：{e}"))?;
    let clock = Connection::open_in_memory().map_err(|e| e.to_string())?;
    let state = LogState {
        dir,
        clock,
        recent_errors: VecDeque::new(),
    };
    LOG_STATE
        .set(Mutex::new(state))
        .map_err(|_| "日志已经初始化过".to_string())?;

    // release 是 panic=abort，hook 仍会在 abort 前跑完，能留下现场。
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let payload = info
            .payload()
            .downcast_ref::<&str>()
            .map(|s| s.to_string())
            .or_else(|| info.payload().downcast_ref::<String>().cloned())
            .unwrap_or_else(|| "未知 panic".to_string());
        let where_ = info
            .location()
            .map(|l| format!("{}:{}", l.file(), l.line()))
            .unwrap_or_default();
        error("panic", &format!("{payload} @ {where_}"));
        previous(info);
    }));

    info("obs", "应用启动");
    Ok(())
}

/// 写一条日志。日志系统本身出问题一律静默，绝不把主流程带崩。
pub fn log(level: &str, target: &str, message: &str) {
    let Some(cell) = LOG_STATE.get() else { return };
    let Ok(mut state) = cell.lock() else { return };

    let stamp: String = state
        .clock
        .query_row(
            "SELECT strftime('%Y-%m-%d %H:%M:%f', ?1 / 1000, 'unixepoch', 'localtime')",
            params![crate::db::now_ms()],
            |r| r.get(0),
        )
        .unwrap_or_else(|_| "时间未知".to_string());
    let line = format!("{stamp} [{level:<5}] {target}: {message}");

    if level == "ERROR" || level == "FATAL" {
        state.recent_errors.push_back(line.clone());
        if state.recent_errors.len() > MAX_RECENT_ERRORS {
            state.recent_errors.pop_front();
        }
    }

    let path = state.dir.join("tiku.log");
    if let Ok(meta) = fs::metadata(&path) {
        if meta.len() > MAX_LOG_BYTES {
            for i in (1..KEEP_FILES).rev() {
                let from = state.dir.join(format!("tiku-{i}.log"));
                let to = state.dir.join(format!("tiku-{}.log", i + 1));
                let _ = fs::rename(from, to);
            }
            let _ = fs::rename(&path, state.dir.join("tiku-1.log"));
        }
    }
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(file, "{line}");
    }
}

pub fn info(target: &str, message: &str) {
    log("INFO", target, message);
}

pub fn warn(target: &str, message: &str) {
    log("WARN", target, message);
}

pub fn error(target: &str, message: &str) {
    log("ERROR", target, message);
}

/// 诊断包里的人类可读说明。不含题库内容：只有版本、schema、时间与错误摘要。
pub fn summary_text(schema_version: i64, stamp: &str) -> String {
    format!(
        "TiKu 诊断包\r\n\
         生成时间：{stamp}\r\n\
         应用版本：{}\r\n\
         库结构版本：v{schema_version}\r\n\
         内容：日志 + 最近错误摘要。不包含题目、卡片、标签等题库内容。\r\n",
        env!("CARGO_PKG_VERSION")
    )
}

#[derive(Debug, Serialize)]
pub struct DiagnosticsResult {
    pub path: String,
    pub bytes: u64,
}

/// 把日志与最近错误打成 zip 放到 `<dir>/导出/`。`dir` 是用户设的备份目录。
pub fn export_diagnostics(dir: &str, schema_version: i64) -> Result<DiagnosticsResult, String> {
    let out_dir = Path::new(dir).join("导出");
    fs::create_dir_all(&out_dir).map_err(|e| format!("建导出目录失败：{e}"))?;

    let stamp = {
        let conn = Connection::open_in_memory().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT strftime('%Y%m%d-%H%M%S', 'now', 'localtime')",
            [],
            |r| r.get::<_, String>(0),
        )
        .unwrap_or_else(|_| "19700101-000000".to_string())
    };
    let path = out_dir.join(format!("诊断包-{stamp}.zip"));

    let file = File::create(&path).map_err(|e| format!("建诊断包失败：{e}"))?;
    let mut zip = zip::ZipWriter::new(file);
    let options = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated);
    zip.start_file("说明.txt", options)
        .map_err(|e| e.to_string())?;
    zip.write_all(summary_text(schema_version, &stamp).as_bytes())
        .map_err(|e| e.to_string())?;

    // 日志文件逐个塞进去（当前 + 轮转），单个读不出来就跳过，不影响整包
    let log_dir = crate::data_dir().join("logs");
    let names = ["tiku.log", "tiku-1.log", "tiku-2.log"];
    for name in names {
        let from = log_dir.join(name);
        match fs::read(&from) {
            Ok(bytes) => {
                if let Err(e) = zip.start_file(name, options) {
                    warn("obs", &format!("诊断包跳过 {name}：{e}"));
                    continue;
                }
                let _ = zip.write_all(&bytes);
            }
            Err(_) => continue,
        }
    }

    zip.start_file("最近错误.txt", options)
        .map_err(|e| e.to_string())?;
    if let Some(cell) = LOG_STATE.get() {
        if let Ok(state) = cell.lock() {
            for line in &state.recent_errors {
                let _ = writeln!(zip, "{line}");
            }
        }
    }
    zip.finish().map_err(|e| e.to_string())?;

    let bytes = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
    Ok(DiagnosticsResult {
        path: crate::paths::show(&path),
        bytes,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn summary_has_no_card_content() {
        let text = summary_text(11, "20261204-170000");
        assert!(text.contains("库结构版本：v11"));
        assert!(text.contains("不包含题目"));
        assert!(text.contains(env!("CARGO_PKG_VERSION")));
        assert!(!text.contains("fields"));
    }
}
