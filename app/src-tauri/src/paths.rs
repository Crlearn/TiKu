//! 数据目录解析 —— 全项目只有一个入口 `data_dir()`。
//!
//! 优先级（先命中先用）：
//!
//!   1. 环境变量 `TIKU_DATA_DIR`：测试、E2E、绿色便携版都靠它；
//!   2. 移动端（Android / iOS）：`app_data_dir()`，系统给的沙箱私有目录，没得选；
//!   3. 桌面端：`<系统数据目录>/com.tiku.desktop/` 下的 `data-location.txt` 指向哪就用哪；
//!   4. 桌面端且没有位置文件：Windows 上如果旧路径 `D:\Develop\TiKu\data` 里有库，
//!      继续用它（首次启动时把位置写进 `data-location.txt` 钉住），否则用标准目录下的 `data/`。
//!
//! 为什么桌面端不是直接搬去 `%APPDATA%`：这是自用工具，库和源码一起放 D 盘，
//! 「复制整个 TiKu 文件夹即备份」这条约定才成立；搬到 C 盘既违背习惯，也平白多一份
//! 系统盘占用。位置文件让「默认规范」和「这台机器的实际位置」各归各位。
//!
//! 为什么 `data_dir()` 要缓存：它在每个命令、媒体读写、云同步里都会被调用，
//! 每次都读文件系统没必要；而且解析结果在一次运行里必须是同一个，否则会写出两份库。

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

/// 桌面端标准目录的组织名（与 `tauri.conf.json` 的 identifier 一致）
const APP_DIR: &str = "com.tiku.desktop";
/// 位置文件：一行路径，`#` 开头是注释
const PIN_FILE: &str = "data-location.txt";

/// 旧版写死的路径。只在 Windows 上、且里面确实有库时才作为候选。
#[cfg(windows)]
const LEGACY_DIR: &str = r"D:\Develop\TiKu\data";

static DATA_DIR: OnceLock<PathBuf> = OnceLock::new();

/// 启动时调一次，把结果钉住。失败只可能是「连目录都建不出来」。
pub fn init(app: &tauri::App) -> Result<PathBuf, String> {
    let dir = pick(app)?;
    fs::create_dir_all(&dir).map_err(|e| format!("建数据目录 {} 失败：{e}", dir.display()))?;
    if let Err(e) = ensure_pin(&dir) {
        // 位置文件写不下不该拦住启动：下次还会再试一次，库的位置没变就行
        eprintln!("[tiku] 写数据目录位置文件失败：{e}");
    }
    let _ = DATA_DIR.set(dir.clone());
    Ok(dir)
}

/// 当前数据目录。`init` 之前调用会现场解析一次（测试与老代码路径用）。
pub fn current() -> PathBuf {
    DATA_DIR.get().cloned().unwrap_or_else(|| {
        #[cfg(desktop)]
        {
            pick_desktop()
        }
        #[cfg(mobile)]
        {
            PathBuf::from(".")
        }
    })
}

fn pick(app: &tauri::App) -> Result<PathBuf, String> {
    if let Some(dir) = env_dir() {
        return Ok(dir);
    }
    platform_pick(app)
}

fn env_dir() -> Option<PathBuf> {
    let raw = std::env::var_os("TIKU_DATA_DIR")?;
    let s = raw.to_string_lossy().trim().to_string();
    if s.is_empty() {
        None
    } else {
        Some(PathBuf::from(s))
    }
}

#[cfg(desktop)]
fn platform_pick(_app: &tauri::App) -> Result<PathBuf, String> {
    Ok(pick_desktop())
}

#[cfg(mobile)]
fn platform_pick(app: &tauri::App) -> Result<PathBuf, String> {
    use tauri::Manager;
    // 安卓/iOS 只能待在系统给的沙箱里，这里没有「用户自己选目录」这回事
    app.path()
        .app_data_dir()
        .map_err(|e| format!("取应用数据目录失败：{e}"))
}

#[cfg(desktop)]
fn pick_desktop() -> PathBuf {
    pick_from(&desktop_base(), legacy_dir())
}

/// 纯逻辑：位置文件 > 旧路径 > 标准目录下的 `data/`。可单测。
fn pick_from(base: &Path, legacy: Option<PathBuf>) -> PathBuf {
    if let Some(dir) = read_pin(&base.join(PIN_FILE)) {
        return dir;
    }
    match legacy {
        Some(dir) => dir,
        None => base.join("data"),
    }
}

/// 系统的应用数据根（不含 `data/`）。
#[cfg(desktop)]
fn desktop_base() -> PathBuf {
    #[cfg(windows)]
    let root = std::env::var_os("APPDATA")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("USERPROFILE").map(|p| PathBuf::from(p).join("AppData/Roaming")));

    #[cfg(target_os = "macos")]
    let root = std::env::var_os("HOME").map(|h| PathBuf::from(h).join("Library/Application Support"));

    #[cfg(all(unix, not(target_os = "macos")))]
    let root = std::env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local/share")));

    root.unwrap_or_else(|| PathBuf::from(".")).join(APP_DIR)
}

/// 旧路径只在「里面确实有库」时才算候选，免得凭空造出一个空目录。
#[cfg(windows)]
fn legacy_dir() -> Option<PathBuf> {
    let dir = PathBuf::from(LEGACY_DIR);
    dir.join("tiku.db").is_file().then_some(dir)
}

#[cfg(not(windows))]
fn legacy_dir() -> Option<PathBuf> {
    None
}

/// 读位置文件：跳过注释与空行，取第一行有效路径。
///
/// 不做「路径不存在就忽略」的判断：位置文件是显式指令，静默忽略会让用户
/// 以为库空了。指向不存在的盘时，`Db::open` 会给出建目录/打开失败的明确报错。
fn read_pin(path: &Path) -> Option<PathBuf> {
    let raw = fs::read_to_string(path).ok()?;
    let line = raw
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty() && !l.starts_with('#'))?;
    Some(PathBuf::from(line))
}

fn write_pin(path: &Path, dir: &Path) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let body = format!(
        "# TiKu 数据目录。首次启动自动写入，之后每次启动都按这里找库。\n\
         # 要搬库：把 tiku.db（连同 -wal / -shm）、media/、backups/ 一起挪过去，\n\
         # 再改下面这一行；只改这一行而不搬文件，等于让程序在空目录上新建一个空库。\n{}\n",
        dir.display()
    );
    fs::write(path, body)
}

/// 如果当前用的不是标准位置，就把位置写进位置文件钉住。
#[cfg(desktop)]
fn ensure_pin(dir: &Path) -> std::io::Result<()> {
    let base = desktop_base();
    let pin = base.join(PIN_FILE);
    if pin.exists() || dir == base.join("data") {
        return Ok(());
    }
    write_pin(&pin, dir)
}

#[cfg(mobile)]
fn ensure_pin(_dir: &Path) -> std::io::Result<()> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_base(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("tiku-paths-{tag}-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn pin_file_round_trips_and_skips_comments() {
        let base = temp_base("pin");
        let target = base.join("库 在 这里");
        fs::create_dir_all(&target).unwrap();

        assert!(read_pin(&base.join(PIN_FILE)).is_none(), "还没写过");
        write_pin(&base.join(PIN_FILE), &target).unwrap();
        assert_eq!(read_pin(&base.join(PIN_FILE)).as_deref(), Some(target.as_path()));

        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn pick_prefers_pin_then_legacy_then_standard() {
        let base = temp_base("pick");
        let legacy = base.join("legacy");
        let pinned = base.join("pinned");

        // 三者都在：位置文件最大
        fs::create_dir_all(&legacy).unwrap();
        fs::create_dir_all(&pinned).unwrap();
        write_pin(&base.join(PIN_FILE), &pinned).unwrap();
        assert_eq!(
            pick_from(&base, Some(legacy.clone())),
            pinned,
            "位置文件应当优先于旧路径"
        );

        // 去掉位置文件：退回旧路径
        fs::remove_file(base.join(PIN_FILE)).unwrap();
        assert_eq!(pick_from(&base, Some(legacy.clone())), legacy);

        // 旧路径也没有：用标准目录下的 data/
        assert_eq!(pick_from(&base, None), base.join("data"));

        fs::remove_dir_all(base).unwrap();
    }
}
