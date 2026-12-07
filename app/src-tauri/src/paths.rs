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

use serde::Serialize;

/// 桌面端标准目录的组织名（与 `tauri.conf.json` 的 identifier 一致）
const APP_DIR: &str = "com.tiku.desktop";
/// 位置文件：一行路径，`#` 开头是注释
const PIN_FILE: &str = "data-location.txt";

/// 旧版写死的路径。只在 Windows 上、且里面确实有库时才作为候选。
#[cfg(windows)]
const LEGACY_DIR: &str = r"D:\Develop\TiKu\data";

/// 这一次的数据目录是怎么定下来的。**必须让用户看得见**：
/// 「位置文件丢了 → 悄悄用回旧路径」和「数据丢了」在界面上长得一模一样。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Source {
    /// 环境变量 `TIKU_DATA_DIR`
    Env,
    /// 移动端沙箱目录（桌面构建用不到，安卓/iOS 才构造）
    #[allow(dead_code)]
    Mobile,
    /// 位置文件指定的目录
    Pin,
    /// Windows 旧路径（位置文件不存在时的兜底）
    Legacy,
    /// 标准目录下的 `data/`
    Standard,
}

impl Source {
    pub fn label(self) -> &'static str {
        match self {
            Source::Env => "环境变量 TIKU_DATA_DIR",
            Source::Mobile => "应用沙箱目录",
            Source::Pin => "位置文件",
            Source::Legacy => "旧的默认路径（回退）",
            Source::Standard => "标准目录",
        }
    }
}

/// 显示用路径：Windows 上统一成反斜杠。
///
/// `APPDATA` 之类环境变量可能带着正斜杠，`display()` 会把两种分隔符混在一行里，
/// 提示条上看着像两个不同的路径。
pub(crate) fn show(p: &Path) -> String {
    let s = p.to_string_lossy().into_owned();
    #[cfg(windows)]
    {
        s.replace('/', "\\")
    }
    #[cfg(not(windows))]
    {
        s.replace('\\', "/")
    }
}

/// 解析结果。`warning` 只在「本该看位置文件却没看到」时才有值。
#[derive(Debug, Clone)]
pub struct Choice {
    pub dir: PathBuf,
    pub source: Source,
    pub warning: Option<String>,
    pub pin_file: Option<PathBuf>,
}

/// 给前端看的数据目录信息。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirInfo {
    pub path: String,
    pub source: Source,
    /// 中文说明，界面直接显示
    pub source_label: String,
    /// 非空时界面要挂一条提示条：数据源不是按「正常路径」定的
    pub warning: Option<String>,
    pub pin_file: Option<String>,
}

static CHOICE: OnceLock<Choice> = OnceLock::new();

/// 启动时调一次，把结果钉住。失败只可能是「连目录都建不出来」。
pub fn init(app: &tauri::App) -> Result<PathBuf, String> {
    let choice = pick(app)?;
    let dir = choice.dir.clone();
    fs::create_dir_all(&dir).map_err(|e| format!("建数据目录 {} 失败：{e}", dir.display()))?;
    // 先记账再写位置文件：写失败也要让用户知道这次数据是从哪来的
    if let Some(w) = choice.warning.as_deref() {
        eprintln!("[tiku] {w}");
    }
    if let Err(e) = ensure_pin(&dir) {
        // 位置文件写不下不该拦住启动：下次还会再试一次，库的位置没变就行
        eprintln!("[tiku] 写数据目录位置文件失败：{e}");
    }
    let _ = CHOICE.set(choice);
    Ok(dir)
}

/// 当前数据目录。`init` 之前调用会现场解析一次（测试与老代码路径用）。
pub fn current() -> PathBuf {
    if let Some(c) = CHOICE.get() {
        return c.dir.clone();
    }
    #[cfg(desktop)]
    {
        pick_desktop().dir
    }
    #[cfg(mobile)]
    {
        PathBuf::from(".")
    }
}

/// 数据目录来源，给界面显示与排查用。
pub fn info() -> DirInfo {
    let choice = CHOICE.get().cloned().unwrap_or_else(|| {
        #[cfg(desktop)]
        {
            pick_desktop()
        }
        #[cfg(mobile)]
        {
            Choice {
                dir: PathBuf::from("."),
                source: Source::Mobile,
                warning: None,
                pin_file: None,
            }
        }
    });
    DirInfo {
        path: show(&choice.dir),
        source: choice.source,
        source_label: choice.source.label().to_string(),
        warning: choice.warning,
        pin_file: choice.pin_file.as_deref().map(show),
    }
}

fn pick(app: &tauri::App) -> Result<Choice, String> {
    if let Some(dir) = env_dir() {
        return Ok(Choice {
            dir,
            source: Source::Env,
            warning: None,
            pin_file: None,
        });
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
fn platform_pick(_app: &tauri::App) -> Result<Choice, String> {
    Ok(pick_desktop())
}

#[cfg(mobile)]
fn platform_pick(app: &tauri::App) -> Result<Choice, String> {
    use tauri::Manager;
    // 安卓/iOS 只能待在系统给的沙箱里，这里没有「用户自己选目录」这回事
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("取应用数据目录失败：{e}"))?;
    Ok(Choice {
        dir,
        source: Source::Mobile,
        warning: None,
        pin_file: None,
    })
}

#[cfg(desktop)]
fn pick_desktop() -> Choice {
    let base = desktop_base();
    let legacy = legacy_dir();
    let (dir, source, warning) = pick_from(&base, legacy);
    Choice {
        dir,
        source,
        warning,
        pin_file: Some(base.join(PIN_FILE)),
    }
}

/// 纯逻辑：位置文件 > 旧路径 > 标准目录下的 `data/`。可单测。
///
/// 后两条都是「没按位置文件走」，必须给出 warning——
/// 用户删掉位置文件（换硬盘、挪目录）时，静默回退会让他以为数据丢了。
fn pick_from(base: &Path, legacy: Option<PathBuf>) -> (PathBuf, Source, Option<String>) {
    let pin = base.join(PIN_FILE);
    if let Some(dir) = read_pin(&pin) {
        return (dir, Source::Pin, None);
    }

    let (dir, source) = match legacy {
        Some(dir) => (dir, Source::Legacy),
        None => (base.join("data"), Source::Standard),
    };

    let warning = if pin.exists() {
        // 文件在、却读不出一行有效路径：手改坏了、或被别的程序截断了
        Some(format!(
            "数据目录位置文件 {} 里没有可用的路径，已回退到 {}。\
             请检查这个文件，或确认现在的数据是不是你要用的那一份。",
            show(&pin),
            show(&dir)
        ))
    } else if source == Source::Legacy {
        // 第一次启动写位置文件之前会走这里，所以这条只会出现一次；
        // 若用户主动删了位置文件（比如换了硬盘），每次启动都会提醒
        Some(format!(
            "未找到数据目录位置文件 {}，已回退到旧路径 {}。\
             如果最近换过硬盘或挪过数据目录，请确认这里是不是你要用的库。",
            show(&pin),
            show(&dir)
        ))
    } else {
        None
    };

    (dir, source, warning)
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

    fn temp_base(tag: &str) -> crate::testutil::TempDir {
        crate::testutil::TempDir::new(&format!("tiku-paths-{tag}"))
    }

    /// Windows 上刚建完就递归删除，偶尔会撞上「目录不是空的」（杀毒 / 索引器短暂持有句柄）。
    /// 这不是被测行为，重试几次，别让环境噪声把断言弄红。
    fn cleanup(dir: &Path) {
        for _ in 0..5 {
            if fs::remove_dir_all(dir).is_ok() {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        panic!("清理临时目录失败：{}", dir.display());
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

        // 三者都在：位置文件最大，且这种情况不该有警告
        fs::create_dir_all(&legacy).unwrap();
        fs::create_dir_all(&pinned).unwrap();
        write_pin(&base.join(PIN_FILE), &pinned).unwrap();
        let (dir, source, warning) = pick_from(&base, Some(legacy.clone()));
        assert_eq!(dir, pinned, "位置文件应当优先于旧路径");
        assert_eq!(source, Source::Pin);
        assert!(warning.is_none(), "按位置文件走不该报警");

        // 去掉位置文件：退回旧路径，但**必须**明确告诉用户「回退了」
        fs::remove_file(base.join(PIN_FILE)).unwrap();
        let (dir, source, warning) = pick_from(&base, Some(legacy.clone()));
        assert_eq!(dir, legacy);
        assert_eq!(source, Source::Legacy);
        let w = warning.expect("回退到旧路径必须给警告");
        assert!(w.contains("未找到数据目录位置文件"), "警告得说清原因：{w}");
        assert!(w.contains(&legacy.to_string_lossy().into_owned()), "警告得说清回退到哪：{w}");

        // 旧路径也没有：用标准目录下的 data/，首次安装属于正常情况，不报警
        let (dir, source, warning) = pick_from(&base, None);
        assert_eq!(dir, base.join("data"));
        assert_eq!(source, Source::Standard);
        assert!(warning.is_none(), "没有旧库、没有位置文件是首次安装，不该报警");

        cleanup(&base);
    }

    #[test]
    fn broken_pin_file_warns_instead_of_silent_fallback() {
        let base = temp_base("badpin");
        // 文件在，但内容只有注释：读不出路径
        fs::write(base.join(PIN_FILE), "# 我手改坏了\n\n").unwrap();

        let (dir, _, warning) = pick_from(&base, None);
        assert_eq!(dir, base.join("data"));
        let w = warning.expect("位置文件内容无效必须报警，不能静默回退");
        assert!(w.contains("没有可用的路径"), "{w}");

        fs::remove_dir_all(base).unwrap();
    }
}
