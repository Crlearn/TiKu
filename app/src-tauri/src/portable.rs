//! `.tiku` 自包含题库包 —— 可携带、可校验、可导入的交换格式。
//!
//! 与「备份」的区别：
//!   - **备份**（`backup_now`）是给你自己在同一台机器上恢复用的文件夹，整库快照 + 图片；
//!   - **`.tiku`** 是给「换机器 / 发给别人 / 存网盘 / 以后手机端导入」用的**单个文件**，
//!     带 manifest 与逐文件 sha256，坏一个字节就能查出来。
//!
//! 包结构（zip）：
//!
//! ```text
//! manifest.json     格式标识、schema 版本、卡组/卡片/图片数量、生成时间
//! checksums.txt     每行 `<sha256>  <相对路径>`，覆盖 tiku.db 与 media/*
//! tiku.db           一致性快照（VACUUM INTO 出来，不是裸拷）
//! media/<id>        只带被「未删除卡片」引用到的图片
//! ```
//!
//! 导入语义是**整库替换**（不是合并）：校验 → 解到临时目录 → 复用
//! `backup::restore_from` 覆盖当前库。留退路、清旧 WAL、重开连接这些坑都在那里解决过了，
//! 这里不重写一遍。合并（id 映射、去重）留给后续的导入框架，那是另一件事。

use std::fs;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

use rusqlite::{params, Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::backup;
use crate::guard;
use crate::media;

/// manifest 里的格式标识。看到别的就当「不是我们的包」。
pub const FORMAT: &str = "tiku-package";
/// 包格式版本。将来改结构就 +1，旧程序据此拒绝新包。
pub const FORMAT_VERSION: i64 = 1;

const MANIFEST: &str = "manifest.json";
const CHECKSUMS: &str = "checksums.txt";
const DB_NAME: &str = "tiku.db";

/// 包里有什么。数字是导入前给用户确认用的，也是导入后对账的依据。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Counts {
    #[serde(default)]
    pub decks: i64,
    #[serde(default)]
    pub cards: i64,
    #[serde(default)]
    pub reviews: i64,
    #[serde(default)]
    pub media: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    pub format: String,
    pub format_version: i64,
    /// 打这个包时库的 schema 版本。比本程序支持的还新就拒绝导入。
    pub schema_version: i64,
    pub app_version: String,
    /// 生成时间（毫秒）
    pub created_at: i64,
    /// 生成时间（`YYYYMMDD-HHMMSS`，和备份文件夹同名格式）
    pub created_at_text: String,
    pub counts: Counts,
    pub media_bytes: u64,
    /// 同步握手令牌（P1-11）。旧包没有这个字段，按「不支持同步」处理。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sync_token: Option<crate::sync::VersionToken>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PackResult {
    pub path: String,
    pub bytes: u64,
    pub counts: Counts,
    pub media_bytes: u64,
    /// 卡片引用了、但磁盘上找不到的图片（打包时就不会带进去）
    pub missing_media: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PackInfo {
    pub path: String,
    pub bytes: u64,
    pub manifest: Manifest,
    /// 本程序当前支持的 schema 版本（前端据此提示「导入时会自动升级」）
    pub current_schema: i64,
    pub entries: usize,
    /// 名字层面的完整性问题（还没做哈希，真正校验发生在导入时）
    pub problems: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PackEntry {
    pub name: String,
    pub path: String,
    pub bytes: u64,
    /// 修改时间，毫秒
    pub modified_at: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportResult {
    pub counts: Counts,
    /// 从包里写回 media 目录的图片数
    pub media_files: usize,
    /// 卡片引用了、但包里没有的图片（导入后仍会缺图，逐个列出来）
    pub missing_media: Vec<String>,
    /// 替换前自动留下的那份备份
    pub safety_backup: String,
    pub db_bytes: u64,
    /// 包里的 schema 版本；比当前低就说明导入时做了迁移
    pub from_schema: i64,
}

// ---------------- 工具 ----------------

fn hex(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        s.push_str(&format!("{b:02x}"));
    }
    s
}

fn sha256_file(path: &Path) -> Result<String, String> {
    let mut f = fs::File::open(path).map_err(|e| format!("读 {} 失败：{e}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = f
            .read(&mut buf)
            .map_err(|e| format!("读 {} 失败：{e}", path.display()))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex(&hasher.finalize()))
}


/// 临时目录，离开作用域自动清掉（导入失败时也不留垃圾）。
struct Scratch(PathBuf);

impl Scratch {
    fn new(tag: &str) -> Result<Self, String> {
        let dir = std::env::temp_dir().join(format!("tiku-{tag}-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("media"))
            .map_err(|e| format!("建临时目录失败（{}）：{e}", dir.display()))?;
        Ok(Scratch(dir))
    }
    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn unique_file(dir: &Path, stem: &str, ext: &str) -> PathBuf {
    let mut p = dir.join(format!("{stem}.{ext}"));
    let mut n = 2;
    while p.exists() {
        p = dir.join(format!("{stem}-{n}.{ext}"));
        n += 1;
    }
    p
}

/// 递归列出目录下的文件，返回相对路径（`/` 分隔）。
fn walk_rel(root: &Path, dir: &Path, out: &mut Vec<String>) -> Result<(), String> {
    let rd = fs::read_dir(dir).map_err(|e| format!("读目录 {} 失败：{e}", dir.display()))?;
    for entry in rd.flatten() {
        let path = entry.path();
        if path.is_dir() {
            walk_rel(root, &path, out)?;
            continue;
        }
        let rel = path
            .strip_prefix(root)
            .map_err(|e| e.to_string())?
            .to_string_lossy()
            .replace('\\', "/");
        out.push(rel);
    }
    Ok(())
}

/// 包里不允许出现跳出解压目录的路径。zip 解压穿越是老牌漏洞，不能只靠「我们是自用工具」。
fn safe_rel(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with('/')
        && !name.starts_with('\\')
        && !name.contains("..")
        && !name.contains('\\')
        && !name.contains(':')
}

fn read_entry(zip: &mut zip::ZipArchive<fs::File>, name: &str) -> Result<Vec<u8>, String> {
    let mut f = zip
        .by_name(name)
        .map_err(|_| format!("包里缺少 {name}，不是完整的 .tiku"))?;
    let mut buf = Vec::new();
    f.read_to_end(&mut buf)
        .map_err(|e| format!("{name} 读不出来（包可能损坏、不完整或被改过）：{e}"))?;
    Ok(buf)
}

// ---------------- 导出 ----------------

/// 打一个 `.tiku` 包到 `<dir>/导出/`，返回产物路径。
///
/// 库必须健康：快照走 `VACUUM INTO`，只读保护或缺页的库会失败——
/// 那种情况下用户该做的是先恢复备份，而不是导出一个半坏的包。
pub fn export_pack(conn: &Connection, dir: &Path, media_dir: &Path) -> Result<PackResult, String> {
    let out_dir = dir.join("导出");
    fs::create_dir_all(&out_dir).map_err(|e| format!("建导出目录失败：{e}"))?;

    let scratch = Scratch::new("pack")?;
    let snapshot = scratch.path().join(DB_NAME);
    conn.execute(
        "VACUUM INTO ?1",
        params![snapshot.to_string_lossy().to_string()],
    )
    .map_err(|e| {
        format!("快照数据库失败：{e}（库处于只读保护或已损坏时无法打包，请先恢复备份）")
    })?;

    // 只带被未删除卡片引用的图片：回收站里的孤儿图不该跟着包走
    let referenced = media::referenced_ids(conn)?;
    let mut missing_media: Vec<String> = Vec::new();
    let mut media_bytes = 0u64;
    let mut media_count = 0i64;
    for id in &referenced {
        let src = media_dir.join(id);
        if !src.is_file() {
            missing_media.push(id.clone());
            continue;
        }
        let dst = scratch.path().join("media").join(id);
        let n = fs::copy(&src, &dst)
            .map_err(|e| format!("复制图片 {id} 失败：{e}"))?;
        media_bytes += n;
        media_count += 1;
    }
    missing_media.sort();

    let counts = Counts {
        decks: count_of(conn, "deck")?,
        cards: count_of(conn, "card")?,
        reviews: count_of(conn, "review")?,
        media: media_count,
    };

    let stamp = backup::stamp(conn);
    let manifest = Manifest {
        format: FORMAT.to_string(),
        format_version: FORMAT_VERSION,
        schema_version: conn
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .unwrap_or(0),
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        created_at: crate::db::now_ms(),
        created_at_text: stamp.clone(),
        counts: counts.clone(),
        media_bytes,
        sync_token: crate::sync::local_token(conn).ok(),
    };

    // 校验清单：覆盖 tiku.db 与 media/ 下每个文件
    let mut files: Vec<String> = Vec::new();
    walk_rel(scratch.path(), scratch.path(), &mut files)?;
    files.sort();
    let mut lines: Vec<String> = Vec::new();
    for rel in &files {
        let h = sha256_file(&scratch.path().join(rel))?;
        lines.push(format!("{h}  {rel}"));
    }
    let checksums = format!("{}\n", lines.join("\n"));
    fs::write(scratch.path().join(CHECKSUMS), checksums.as_bytes())
        .map_err(|e| format!("写校验清单失败：{e}"))?;

    let manifest_text =
        serde_json::to_string_pretty(&manifest).map_err(|e| format!("序列化 manifest 失败：{e}"))?;

    let out = unique_file(&out_dir, &format!("tiku-{stamp}"), "tiku");
    write_zip(&out, &manifest_text, &checksums, scratch.path(), &files)?;

    let bytes = fs::metadata(&out).map(|m| m.len()).unwrap_or(0);
    Ok(PackResult {
        path: out.to_string_lossy().into_owned(),
        bytes,
        counts,
        media_bytes,
        missing_media,
    })
}

fn count_of(conn: &Connection, table: &str) -> Result<i64, String> {
    conn.query_row(
        &format!("SELECT COUNT(*) FROM {table} WHERE deleted = 0"),
        [],
        |r| r.get(0),
    )
    .map_err(|e| e.to_string())
}

/// 写 zip。db 与文本走 Deflate（压缩率高），图片大多已经是压缩格式，Stored 省 CPU。
fn write_zip(
    out: &Path,
    manifest: &str,
    checksums: &str,
    root: &Path,
    files: &[String],
) -> Result<(), String> {
    use zip::write::SimpleFileOptions;
    use zip::{CompressionMethod, ZipWriter};

    let file = fs::File::create(out).map_err(|e| format!("建包文件失败：{e}"))?;
    let mut zw = ZipWriter::new(file);
    let text_opt = SimpleFileOptions::default()
        .compression_method(CompressionMethod::Deflated)
        .unix_permissions(0o644);
    let media_opt = SimpleFileOptions::default()
        .compression_method(CompressionMethod::Stored)
        .unix_permissions(0o644);

    zw.start_file(MANIFEST, text_opt)
        .map_err(|e| format!("写包失败：{e}"))?;
    zw.write_all(manifest.as_bytes())
        .map_err(|e| format!("写包失败：{e}"))?;
    zw.start_file(CHECKSUMS, text_opt)
        .map_err(|e| format!("写包失败：{e}"))?;
    zw.write_all(checksums.as_bytes())
        .map_err(|e| format!("写包失败：{e}"))?;

    for rel in files {
        let opt = if rel.starts_with("media/") { media_opt } else { text_opt };
        zw.start_file(rel.as_str(), opt)
            .map_err(|e| format!("写包失败（{rel}）：{e}"))?;
        let mut f = fs::File::open(root.join(rel)).map_err(|e| format!("读 {rel} 失败：{e}"))?;
        io::copy(&mut f, &mut zw).map_err(|e| format!("写包失败（{rel}）：{e}"))?;
    }

    zw.finish().map_err(|e| format!("收尾写包失败：{e}"))?;
    Ok(())
}

// ---------------- 读取 / 校验 ----------------

/// 解析 manifest，做格式与版本层面的硬校验。`None` 表示 zip 里没有这个文件。
fn parse_manifest(bytes: &[u8]) -> Result<Manifest, String> {
    let m: Manifest = serde_json::from_slice(bytes)
        .map_err(|e| format!("manifest.json 解析失败，可能不是 .tiku 包：{e}"))?;
    if m.format != FORMAT {
        return Err(format!(
            "不是 TiKu 题库包（format = {}，应为 {FORMAT}）",
            m.format
        ));
    }
    if m.format_version > FORMAT_VERSION {
        return Err(format!(
            "这个包用的是更新的包格式（v{}），本程序只认到 v{FORMAT_VERSION}，请升级后再导入",
            m.format_version
        ));
    }
    if m.schema_version <= 0 {
        return Err("manifest 里的 schemaVersion 无效（<=0）".into());
    }
    if m.schema_version > guard::SCHEMA_VERSION {
        return Err(format!(
            "这个包来自更新的版本（库结构 v{}，本程序支持到 v{}）。\
             用新版导出、或升级本程序后再导入，别硬导——旧程序认不全新表。",
            m.schema_version,
            guard::SCHEMA_VERSION
        ));
    }
    Ok(m)
}

/// 读 checksums.txt：每行 `<sha256>  <相对路径>`。
fn parse_checksums(text: &str) -> Result<Vec<(String, String)>, String> {
    let mut out = Vec::new();
    for (i, line) in text.lines().enumerate() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let Some((hash, name)) = line.split_once(char::is_whitespace) else {
            return Err(format!("checksums.txt 第 {} 行格式不对：{line}", i + 1));
        };
        let hash = hash.trim().to_ascii_lowercase();
        let name = name.trim();
        if hash.len() != 64 || !hash.chars().all(|c| c.is_ascii_hexdigit()) {
            return Err(format!("checksums.txt 第 {} 行不是 sha256：{line}", i + 1));
        }
        if !safe_rel(name) {
            return Err(format!("包里含有非法路径：{name}"));
        }
        out.push((hash, name.to_string()));
    }
    if out.is_empty() {
        return Err("checksums.txt 是空的，无法校验".into());
    }
    Ok(out)
}

/// 只看不动：够不够完整、是哪个版本、有多少内容。
///
/// 这里不逐文件哈希（几百 MB 的包会卡界面），只对名字做完整性检查；
/// 真正的哈希校验在导入时做，反正导入前还要再解一次。
pub fn inspect_pack(path: &Path) -> Result<PackInfo, String> {
    let file = fs::File::open(path).map_err(|e| format!("打开包失败：{e}"))?;
    let mut zip = zip::ZipArchive::new(file)
        .map_err(|e| format!("不是有效的 .tiku 包（无法按 zip 打开）：{e}"))?;

    let manifest = parse_manifest(&read_entry(&mut zip, MANIFEST)?)?;
    let checksums = parse_checksums(&String::from_utf8_lossy(&read_entry(&mut zip, CHECKSUMS)?))?;

    let mut names: Vec<String> = zip
        .file_names()
        .filter(|n| !n.ends_with('/'))
        .map(|n| n.to_string())
        .collect();
    names.sort();

    let mut problems = Vec::new();
    for (_, name) in &checksums {
        if !names.contains(name) {
            problems.push(format!("清单里登记了，但包里没有：{name}"));
        }
    }
    for name in &names {
        if name == MANIFEST || name == CHECKSUMS {
            continue;
        }
        if !checksums.iter().any(|(_, n)| n == name) {
            problems.push(format!("包里有，但清单没登记：{name}"));
        }
    }
    if !names.iter().any(|n| n == DB_NAME) {
        problems.push("包里没有 tiku.db，无法作为题库导入".to_string());
    }

    Ok(PackInfo {
        path: path.to_string_lossy().into_owned(),
        bytes: fs::metadata(path).map(|m| m.len()).unwrap_or(0),
        manifest,
        current_schema: guard::SCHEMA_VERSION,
        entries: names.len(),
        problems,
    })
}

/// 目录下已有的 `.tiku` 包，最新的排前面。
pub fn list_packs(dir: &Path) -> Vec<PackEntry> {
    let dir = dir.join("导出");
    let mut out = Vec::new();
    if let Ok(rd) = fs::read_dir(&dir) {
        for entry in rd.flatten() {
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            if !name.to_ascii_lowercase().ends_with(".tiku") {
                continue;
            }
            let meta = entry.metadata().ok();
            out.push(PackEntry {
                name,
                path: path.to_string_lossy().into_owned(),
                bytes: meta.as_ref().map(|m| m.len()).unwrap_or(0),
                modified_at: meta
                    .and_then(|m| m.modified().ok())
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as i64)
                    .unwrap_or(0),
            });
        }
    }
    out.sort_by(|a, b| b.modified_at.cmp(&a.modified_at));
    out
}

// ---------------- 导入（整库替换） ----------------

/// 导入一个 `.tiku`：校验 → 解到临时目录 → 复用 `restore_from` 整库替换。
///
/// 校验全部通过之前不碰现有库。任何一步失败，当前数据原样不动。
pub fn import_pack(
    conn: &mut Connection,
    db_path: &Path,
    pack: &Path,
    safety_base: &Path,
    media_dir: &Path,
) -> Result<ImportResult, String> {
    let file = fs::File::open(pack).map_err(|e| format!("打开包失败：{e}"))?;
    let mut zip = zip::ZipArchive::new(file)
        .map_err(|e| format!("不是有效的 .tiku 包（无法按 zip 打开）：{e}"))?;

    let manifest = parse_manifest(&read_entry(&mut zip, MANIFEST)?)?;
    let checksums = parse_checksums(&String::from_utf8_lossy(&read_entry(&mut zip, CHECKSUMS)?))?;

    // 清单与包内条目必须一一对应：少了是残缺，多了是「夹带」
    let mut names: Vec<String> = zip
        .file_names()
        .filter(|n| !n.ends_with('/'))
        .map(|n| n.to_string())
        .collect();
    names.sort();
    let mut problems = Vec::new();
    for (_, name) in &checksums {
        if !names.contains(name) {
            problems.push(format!("缺文件：{name}"));
        }
    }
    for name in &names {
        if name != MANIFEST && name != CHECKSUMS && !checksums.iter().any(|(_, n)| n == name) {
            problems.push(format!("未登记的文件：{name}"));
        }
    }
    if !problems.is_empty() {
        let shown = problems.iter().take(8).cloned().collect::<Vec<_>>().join("；");
        return Err(format!(
            "包不完整，导入已中止（现有数据未动）：{shown}{}",
            if problems.len() > 8 {
                format!("，另有 {} 项", problems.len() - 8)
            } else {
                String::new()
            }
        ));
    }

    // 解压并逐文件校验。边读边算哈希，不再二次读盘
    let scratch = Scratch::new("import")?;
    for (hash, name) in &checksums {
        let mut entry = zip
            .by_name(name)
            .map_err(|_| format!("包里缺少 {name}"))?;
        let dst = scratch.path().join(name);
        if let Some(parent) = dst.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("建临时目录失败：{e}"))?;
        }
        let mut out = fs::File::create(&dst).map_err(|e| format!("写临时文件失败：{e}"))?;
        let mut hasher = Sha256::new();
        let mut buf = [0u8; 64 * 1024];
        loop {
            // zip 自带 CRC：这里读失败基本就是「包被改过 / 下载不完整」，
            // 别把 `Invalid checksum` 这种底层字样直接甩给用户
            let n = entry
                .read(&mut buf)
                .map_err(|e| format!("{name} 读不出来（包可能损坏、不完整或被改过）：{e}"))?;
            if n == 0 {
                break;
            }
            hasher.update(&buf[..n]);
            out.write_all(&buf[..n])
                .map_err(|e| format!("写临时文件失败：{e}"))?;
        }
        let got = hex(&hasher.finalize());
        if &got != hash {
            return Err(format!(
                "{name} 校验不通过（清单 {}…，实际 {}…）。包可能下载不完整或被改过，导入已中止。",
                &hash[..8.min(hash.len())],
                &got[..8]
            ));
        }
    }

    // 快照本身得是个能读的 TiKu 库：版本、表、页完整性都查一遍
    let snap_db = scratch.path().join(DB_NAME);
    let from_schema = check_snapshot(&snap_db, manifest.schema_version)?;

    // 卡片引用了、包里没带的图片：不致命（卡还在，只是缺图），但要逐个说清楚
    let missing_media = missing_media(&snap_db, &scratch.path().join("media"))?;

    let restored = backup::restore_from(conn, db_path, scratch.path(), safety_base, media_dir)?;

    Ok(ImportResult {
        counts: manifest.counts,
        media_files: restored.media_files,
        missing_media,
        safety_backup: restored.safety_backup,
        db_bytes: restored.db_bytes,
        from_schema,
    })
}

/// 检查包里的库：能打开、有表、`quick_check` 过、版本不比 manifest 新。
fn check_snapshot(db: &Path, declared: i64) -> Result<i64, String> {
    if !db.is_file() {
        return Err("包里没有 tiku.db".into());
    }
    let conn = Connection::open_with_flags(db, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| format!("包里的数据库打不开：{e}"))?;

    let has_card: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'card'",
            [],
            |r| r.get(0),
        )
        .map_err(|e| format!("包里的数据库读不出表结构：{e}"))?;
    if has_card == 0 {
        return Err("包里的 tiku.db 不是 TiKu 题库（没有 card 表）".into());
    }

    guard::quick_check(&conn)?;

    let version = guard::user_version(&conn).unwrap_or(0);
    if version <= 0 {
        return Err("包里的数据库读不到 schema 版本，可能是坏库".into());
    }
    if version > guard::SCHEMA_VERSION {
        return Err(format!(
            "包里的库结构是 v{version}，本程序只支持到 v{}",
            guard::SCHEMA_VERSION
        ));
    }
    if version != declared {
        return Err(format!(
            "manifest 写的库结构是 v{declared}，包里的库实际是 v{version}，包被改过？"
        ));
    }
    Ok(version)
}

/// 库里引用到、但包里 `media/` 没有的图片 id（排序后返回）。
fn missing_media(db: &Path, media: &Path) -> Result<Vec<String>, String> {
    let conn = Connection::open_with_flags(db, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| format!("包里的数据库打不开：{e}"))?;
    let referenced = media::referenced_ids(&conn)?;
    let mut missing: Vec<String> = referenced
        .into_iter()
        .filter(|id| !media.join(id).is_file())
        .collect();
    missing.sort();
    Ok(missing)
}

// ---------------- 测试 ----------------

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_base(tag: &str) -> crate::testutil::TempDir {
        crate::testutil::TempDir::new(&format!("tiku-pack-{tag}"))
    }

    /// 造一个带图片引用的库，返回 (数据目录, 图片 id)。
    fn seed(dir: &Path) -> String {
        let db_path = dir.join("tiku.db");
        let db = crate::db::Db::open(&db_path).unwrap();
        let conn = db.0.lock().unwrap();

        let media = dir.join("media");
        fs::create_dir_all(&media).unwrap();
        let img = "11111111-1111-4111-8111-111111111111.png";
        // 内容随便，只要能原样带过去
        fs::write(media.join(img), b"\x89PNG\r\n\x1a\nfake").unwrap();

        let deck = crate::db::create_deck(&conn, "导入测试", None).unwrap();
        let nt: String = conn
            .query_row("SELECT id FROM notetype WHERE type = 'QA'", [], |r| {
                r.get(0)
            })
            .unwrap();
        crate::db::create_card(
            &conn,
            &deck.id,
            &nt,
            serde_json::json!({
                "问题": format!("找图 ![图](asset:{img})"),
                "答案": "在图里"
            }),
            vec!["打包".into()],
        )
        .unwrap();
        img.to_string()
    }

    /// 把导出的包原样重写一遍，允许改其中一个条目的字节（造「被篡改」的包）。
    fn rewrite_zip(src: &Path, dst: &Path, mutate: impl Fn(&str, &mut Vec<u8>)) {
        use zip::write::SimpleFileOptions;
        use zip::{CompressionMethod, ZipWriter};

        let mut zin = zip::ZipArchive::new(fs::File::open(src).unwrap()).unwrap();
        let out = fs::File::create(dst).unwrap();
        let mut zw = ZipWriter::new(out);
        let opt = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        for i in 0..zin.len() {
            let mut f = zin.by_index(i).unwrap();
            let name = f.name().to_string();
            let mut buf = Vec::new();
            f.read_to_end(&mut buf).unwrap();
            drop(f);
            mutate(&name, &mut buf);
            zw.start_file(name, opt).unwrap();
            zw.write_all(&buf).unwrap();
        }
        zw.finish().unwrap();
    }

    #[test]
    fn pack_round_trips_cards_and_media() {
        let src = temp_base("out");
        let img = seed(&src);
        let db = crate::db::Db::open(&src.join("tiku.db")).unwrap();
        let conn = db.0.lock().unwrap();

        let res = export_pack(&conn, &src, &src.join("media")).unwrap();
        assert!(res.counts.cards >= 1, "卡数不对：{:?}", res.counts);
        assert_eq!(res.counts.media, 1);
        assert!(res.missing_media.is_empty());
        assert!(Path::new(&res.path).is_file());
        drop(conn);
        drop(db);

        // 换一个空数据目录导入
        let dst = temp_base("in");
        let dst_db = crate::db::Db::open(&dst.join("tiku.db")).unwrap();
        let mut conn = dst_db.0.lock().unwrap();
        let imported = import_pack(
            &mut *conn,
            &dst.join("tiku.db"),
            Path::new(&res.path),
            &dst.join("backups"),
            &dst.join("media"),
        )
        .unwrap();

        assert_eq!(imported.counts.cards, res.counts.cards);
        assert!(imported.missing_media.is_empty(), "图片没带过来");
        assert_eq!(imported.media_files, 1);
        assert!(dst.join("media").join(&img).is_file(), "导入后图片不见了");

        let fields: String = conn
            .query_row("SELECT fields FROM card WHERE deleted = 0", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert!(fields.contains(&img), "卡里的图片引用丢了：{fields}");

        drop(conn);
        drop(dst_db);
        let _ = fs::remove_dir_all(&src);
        let _ = fs::remove_dir_all(&dst);
    }

    /// 编辑器保存的图片是 doc 节点（`attrs.asset`），不是 `![..](asset:..)` 字符串。
    /// 打包必须两种都认，否则换机会丢图（这条是 P0-6 期间补的回归）。
    #[test]
    fn pack_includes_images_inside_doc_json() {
        let dir = temp_base("docimg");
        let media = dir.join("media");
        fs::create_dir_all(&media).unwrap();
        let img = "22222222-2222-4222-8222-222222222222.png";
        fs::write(media.join(img), b"\x89PNG\r\n\x1a\nfake").unwrap();

        let db = crate::db::Db::open(&dir.join("tiku.db")).unwrap();
        let conn = db.0.lock().unwrap();
        let deck = crate::db::create_deck(&conn, "doc 图", None).unwrap();
        let nt: String = conn
            .query_row("SELECT id FROM notetype WHERE type = 'QA'", [], |r| r.get(0))
            .unwrap();
        crate::db::create_card(
            &conn,
            &deck.id,
            &nt,
            serde_json::json!({
                "问题": {
                    "type": "doc",
                    "content": [{
                        "type": "paragraph",
                        "content": [
                            { "type": "text", "text": "看图" },
                            { "type": "image", "attrs": { "asset": img, "alt": "图" } }
                        ]
                    }]
                },
                "答案": "在图里"
            }),
            vec![],
        )
        .unwrap();

        let res = export_pack(&conn, &dir, &media).unwrap();
        assert_eq!(res.counts.media, 1, "doc 里的图没被打进包");
        assert!(res.missing_media.is_empty());

        drop(conn);
        drop(db);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn pack_detects_tampered_payload() {
        let src = temp_base("tamper");
        seed(&src);
        let db = crate::db::Db::open(&src.join("tiku.db")).unwrap();
        let conn = db.0.lock().unwrap();
        let res = export_pack(&conn, &src, &src.join("media")).unwrap();
        drop(conn);
        drop(db);

        // 把 tiku.db 里改一个字节：哈希必须对不上
        let bad = src.join("bad.tiku");
        rewrite_zip(Path::new(&res.path), &bad, |name, buf| {
            if name == DB_NAME && !buf.is_empty() {
                let last = buf.len() - 1;
                buf[last] ^= 0xFF;
            }
        });

        let dst = temp_base("tamper-in");
        let dst_db = crate::db::Db::open(&dst.join("tiku.db")).unwrap();
        let mut conn = dst_db.0.lock().unwrap();
        let err = import_pack(
            &mut *conn,
            &dst.join("tiku.db"),
            &bad,
            &dst.join("backups"),
            &dst.join("media"),
        )
        .unwrap_err();
        assert!(err.contains("校验不通过"), "改字节没被拦住：{err}");
        // 失败不能动现有库
        let n: i64 = conn
            .query_row("SELECT COUNT(*) FROM card WHERE deleted = 0", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(n, 0, "导入失败却把数据写进去了");

        drop(conn);
        drop(dst_db);
        let _ = fs::remove_dir_all(&src);
        let _ = fs::remove_dir_all(&dst);
    }

    #[test]
    fn pack_rejects_other_formats_and_future_schema() {
        let dir = temp_base("bad");
        let good = seed(&dir);
        let db = crate::db::Db::open(&dir.join("tiku.db")).unwrap();
        let conn = db.0.lock().unwrap();
        let res = export_pack(&conn, &dir, &dir.join("media")).unwrap();
        drop(conn);
        drop(db);
        assert!(!good.is_empty());

        // 改 manifest：格式名不对
        let wrong_format = dir.join("wrong-format.tiku");
        rewrite_zip(Path::new(&res.path), &wrong_format, |name, buf| {
            if name == MANIFEST {
                let mut v: serde_json::Value = serde_json::from_slice(buf).unwrap();
                v["format"] = serde_json::json!("other-app");
                *buf = serde_json::to_vec(&v).unwrap();
            }
        });
        let err = inspect_pack(&wrong_format).unwrap_err();
        assert!(err.contains("不是 TiKu 题库包"), "{err}");

        // 改 manifest：schema 比本程序新
        let future = dir.join("future.tiku");
        rewrite_zip(Path::new(&res.path), &future, |name, buf| {
            if name == MANIFEST {
                let mut v: serde_json::Value = serde_json::from_slice(buf).unwrap();
                v["schemaVersion"] = serde_json::json!(guard::SCHEMA_VERSION + 1);
                *buf = serde_json::to_vec(&v).unwrap();
            }
        });
        let err = inspect_pack(&future).unwrap_err();
        assert!(err.contains("更新的版本"), "{err}");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn inspect_reports_counts_and_problems() {
        let dir = temp_base("inspect");
        seed(&dir);
        let db = crate::db::Db::open(&dir.join("tiku.db")).unwrap();
        let conn = db.0.lock().unwrap();
        let res = export_pack(&conn, &dir, &dir.join("media")).unwrap();
        drop(conn);
        drop(db);

        let info = inspect_pack(Path::new(&res.path)).unwrap();
        assert_eq!(info.manifest.format, FORMAT);
        assert_eq!(info.manifest.schema_version, guard::SCHEMA_VERSION);
        assert!(info.manifest.counts.cards >= 1);
        assert!(info.problems.is_empty(), "正常包不该有问题：{:?}", info.problems);
        assert!(info.entries >= 3, "至少 manifest + checksums + tiku.db");

        let listed = list_packs(&dir);
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].path, res.path);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn import_reports_missing_media_instead_of_silently_dropping() {
        let dir = temp_base("miss");
        let img = seed(&dir);
        let db = crate::db::Db::open(&dir.join("tiku.db")).unwrap();
        let conn = db.0.lock().unwrap();
        let res = export_pack(&conn, &dir, &dir.join("media")).unwrap();
        drop(conn);
        drop(db);

        // 重打一个「自洽但没有图片」的包：清单和数据一致，只是库里的引用找不到文件
        let stripped = dir.join("stripped.tiku");
        {
            use zip::write::SimpleFileOptions;
            use zip::{CompressionMethod, ZipWriter};

            let mut zin = zip::ZipArchive::new(fs::File::open(&res.path).unwrap()).unwrap();
            let mut kept: Vec<(String, Vec<u8>)> = Vec::new();
            let mut checks = String::new();
            for i in 0..zin.len() {
                let mut f = zin.by_index(i).unwrap();
                let name = f.name().to_string();
                let mut buf = Vec::new();
                f.read_to_end(&mut buf).unwrap();
                drop(f);
                if name == CHECKSUMS {
                    checks = String::from_utf8(buf).unwrap();
                } else if name == MANIFEST
                    || name == DB_NAME
                    || (name.starts_with("media/") && name != format!("media/{img}"))
                {
                    kept.push((name, buf));
                }
            }
            drop(zin);

            let filtered: Vec<String> = checks
                .lines()
                .filter(|l| !l.ends_with(&format!("media/{img}")))
                .map(|l| l.to_string())
                .collect();
            let out = fs::File::create(&stripped).unwrap();
            let mut zw = ZipWriter::new(out);
            let opt = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
            for (name, buf) in &kept {
                zw.start_file(name.as_str(), opt).unwrap();
                zw.write_all(buf).unwrap();
            }
            zw.start_file(CHECKSUMS, opt).unwrap();
            zw.write_all((filtered.join("\n") + "\n").as_bytes()).unwrap();
            zw.finish().unwrap();
        }

        let dst = temp_base("miss-in");
        let dst_db = crate::db::Db::open(&dst.join("tiku.db")).unwrap();
        let mut conn = dst_db.0.lock().unwrap();
        let imported = import_pack(
            &mut *conn,
            &dst.join("tiku.db"),
            &stripped,
            &dst.join("backups"),
            &dst.join("media"),
        )
        .unwrap();
        assert_eq!(imported.missing_media, vec![img.clone()], "缺图没报出来");
        // 卡片还在，只是没图——这是「给出明细」而不是「静默丢卡」
        assert!(imported.counts.cards >= 1);

        drop(conn);
        drop(dst_db);
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&dst);
    }
}
