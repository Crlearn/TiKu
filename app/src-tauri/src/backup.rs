//! 数据出口：整库备份（快照 + 图片）与导出（CSV / JSON）。
//!
//! 三件事的定位不同，别混：
//!   - **备份**（`backup_now`）：`VACUUM INTO` 出一份一致快照，图片目录按需一起拷。
//!     产物是一个自包含文件夹 `<dir>/tiku-<时间戳>/`，恢复 = 拿它替换 data 目录。
//!   - **CSV 导出**：给 Excel / 人看。字段默认保留标记（`$x$`、`{{c1::…}}`），
//!     选了「纯文本」才拍平（公式只剩内容、图片只剩 alt）。
//!   - **JSON 导出**：给程序看。四张表原样 dump，`card.fields` 里的 doc JSON 不动。
//!
//! 网盘不做云 API：备份目录指到本机网盘同步文件夹（OneDrive / 坚果云 / 百度网盘…），
//! 由网盘客户端自己上传。这样不需要账号授权，也不会把资料发到第三方接口。

use std::fs;
use std::path::{Path, PathBuf};

use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use crate::db;

/// 本机探测到的网盘同步目录，界面上一键填入用。
#[derive(Debug, Clone, Serialize)]
pub struct SyncDir {
    /// 网盘名（OneDrive / 坚果云 …）
    pub name: String,
    pub path: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct BackupEntry {
    /// 文件夹名，同时也是排序依据（`tiku-20261201-170530`）
    pub name: String,
    pub path: String,
    pub db_bytes: u64,
    pub media_files: usize,
    pub media_bytes: u64,
    /// 修改时间，毫秒
    pub created_at: i64,
    /// 快照库通过 `PRAGMA quick_check`。新备份写完必查；旧备份只有用户点过「校验」才是 true。
    pub verified: bool,
}

#[derive(Debug, Serialize)]
pub struct BackupResult {
    pub entry: BackupEntry,
    /// 超出版数被删掉的旧备份
    pub removed: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct ExportResult {
    pub path: String,
    pub bytes: u64,
    pub rows: usize,
}

/// `tiku-YYYYMMDD-HHMMSS`。时间取自 SQLite 的本地时间，
/// 省得为格式化日期再引一个 chrono。
pub(crate) fn stamp(conn: &Connection) -> String {
    conn.query_row(
        "SELECT strftime('%Y%m%d-%H%M%S', 'now', 'localtime')",
        [],
        |r| r.get::<_, String>(0),
    )
    .unwrap_or_else(|_| "19700101-000000".to_string())
}

fn mtime_ms(path: &Path) -> i64 {
    fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 目录大小：文件数 + 总字节。目录不存在返回 (0, 0)。
fn dir_size(path: &Path) -> (usize, u64) {
    let mut files = 0usize;
    let mut bytes = 0u64;
    if let Ok(rd) = fs::read_dir(path) {
        for e in rd.flatten() {
            if let Ok(m) = e.metadata() {
                if m.is_file() {
                    files += 1;
                    bytes += m.len();
                }
            }
        }
    }
    (files, bytes)
}

/// 校验标记：写完快照跑过 quick_check 才落这个文件。
/// list 时只读标记，不重跑检查——大库每次列备份都校验一遍会卡住界面。
fn verified_marker(dir: &Path) -> PathBuf {
    dir.join(".verified")
}

fn entry_of(dir: &Path) -> Option<BackupEntry> {
    let db_path = dir.join("tiku.db");
    let meta = fs::metadata(&db_path).ok()?;
    let (media_files, media_bytes) = dir_size(&dir.join("media"));
    Some(BackupEntry {
        name: dir.file_name()?.to_string_lossy().into_owned(),
        path: dir.to_string_lossy().into_owned(),
        db_bytes: meta.len(),
        media_files,
        media_bytes,
        created_at: mtime_ms(&db_path),
        verified: fs::metadata(verified_marker(dir)).is_ok(),
    })
}

/// 备份根目录下已有的备份，按名字倒序（最新在前）。
pub fn list_backups(base: &Path) -> Vec<BackupEntry> {
    let mut out: Vec<BackupEntry> = Vec::new();
    if let Ok(rd) = fs::read_dir(base) {
        for e in rd.flatten() {
            let p = e.path();
            if !p.is_dir() {
                continue;
            }
            let name = e.file_name().to_string_lossy().into_owned();
            if !name.starts_with("tiku-") {
                continue;
            }
            if let Some(entry) = entry_of(&p) {
                out.push(entry);
            }
        }
    }
    out.sort_by(|a, b| b.name.cmp(&a.name));
    out
}

/// 同秒内重复备份会撞名，追加 `-2`、`-3`。
fn unique_dir(base: &Path, stem: &str) -> PathBuf {
    let mut p = base.join(stem);
    let mut n = 2;
    while p.exists() {
        p = base.join(format!("{stem}-{n}"));
        n += 1;
    }
    p
}

/// 公历日期 → 自 1970-01-01 起的天数（Howard Hinnant 的 days_from_civil）。
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

/// 解析云端时间串为 epoch 毫秒。两种来源格式：
/// WebDAV `getlastmodified`（RFC 1122，GMT，如 `Tue, 02 Dec 2026 05:00:00 GMT`）
/// 与百度网盘（东八区，如 `2026-12-02 13:45`）。解析不了返回 None。
pub fn parse_cloud_time(s: &str) -> Option<i64> {
    let s = s.trim();
    let secs: i64 = if s.contains(',') {
        // RFC 1122：星期, 日 月 年 时:分:秒 GMT
        let t: Vec<&str> = s.split([' ', ':']).filter(|t| !t.is_empty()).collect();
        if t.len() < 7 {
            return None;
        }
        let d: i64 = t[1].parse().ok()?;
        let m = match t[2] {
            "Jan" => 1,
            "Feb" => 2,
            "Mar" => 3,
            "Apr" => 4,
            "May" => 5,
            "Jun" => 6,
            "Jul" => 7,
            "Aug" => 8,
            "Sep" => 9,
            "Oct" => 10,
            "Nov" => 11,
            "Dec" => 12,
            _ => return None,
        };
        let y: i64 = t[3].parse().ok()?;
        let hh: i64 = t[4].parse().ok()?;
        let mm: i64 = t[5].parse().ok()?;
        let ss: i64 = t[6].parse().ok()?;
        days_from_civil(y, m, d) * 86400 + hh * 3600 + mm * 60 + ss
    } else {
        // 百度：东八区 `YYYY-MM-DD HH:MM`
        let t: Vec<&str> = s.split(['-', ' ', ':']).filter(|t| !t.is_empty()).collect();
        if t.len() < 5 {
            return None;
        }
        let y: i64 = t[0].parse().ok()?;
        let m: i64 = t[1].parse().ok()?;
        let d: i64 = t[2].parse().ok()?;
        let hh: i64 = t[3].parse().ok()?;
        let mm: i64 = t[4].parse().ok()?;
        // 字符串是东八区墙钟，换算 epoch 要减回 8 小时
        days_from_civil(y, m, d) * 86400 + hh * 3600 + mm * 60 - 8 * 3600
    };
    Some(secs * 1000)
}

/// 只保留最新的 `keep` 份，返回被删掉的目录名。`keep <= 0` 表示不清理。
fn prune(base: &Path, keep: usize) -> Vec<String> {
    let mut removed = Vec::new();
    if keep == 0 {
        return removed;
    }
    let all = list_backups(base);
    for old in all.into_iter().skip(keep) {
        if fs::remove_dir_all(&old.path).is_ok() {
            removed.push(old.name);
        }
    }
    removed
}

/// 整库备份：`<base>/tiku-<时间戳>/tiku.db`，`include_media` 时再拷一份 `media/`。
///
/// 用 `VACUUM INTO` 而不是直接拷文件：它会另起一份一致快照，
/// 不受 WAL 未落盘、以及「拷的过程中还有写入」的影响。
pub fn backup_now(
    conn: &Connection,
    base: &Path,
    include_media: bool,
    keep: usize,
) -> Result<BackupResult, String> {
    fs::create_dir_all(base).map_err(|e| format!("建备份目录失败：{e}"))?;

    let dir = unique_dir(base, &format!("tiku-{}", stamp(conn)));
    fs::create_dir_all(&dir).map_err(|e| format!("建备份文件夹失败：{e}"))?;

    let db_path = dir.join("tiku.db");
    let db_str = db_path.to_string_lossy().into_owned();
    conn.execute("VACUUM INTO ?1", params![db_str])
        .map_err(|e| format!("快照数据库失败：{e}"))?;

    if include_media {
        let src = crate::media::media_dir();
        if src.is_dir() {
            let dst = dir.join("media");
            fs::create_dir_all(&dst).map_err(|e| format!("建图片目录失败：{e}"))?;
            if let Ok(rd) = fs::read_dir(&src) {
                for e in rd.flatten() {
                    let from = e.path();
                    if from.is_file() {
                        if let Some(name) = from.file_name() {
                            // 单个文件失败不该毁掉整次备份，跳过即可
                            let _ = fs::copy(&from, dst.join(name));
                        }
                    }
                }
            }
        }
    }

    // 写完立刻验一遍：VACUUM INTO 很少出错，但磁盘满 / 断电 / 网盘同步冲突都可能
    // 留下一个打不开的「备份」。坏了就删掉这份现场并报错，绝不留着骗人。
    if let Err(detail) = verify_backup_dir(&dir) {
        let _ = fs::remove_dir_all(&dir);
        return Err(format!("备份已写出但完整性检查没过，已删除这份坏备份：{detail}"));
    }
    let _ = fs::write(verified_marker(&dir), b"ok");

    let entry = entry_of(&dir).ok_or_else(|| "备份写完却读不到文件".to_string())?;
    let removed = prune(base, keep);
    Ok(BackupResult { entry, removed })
}

/// 打开一份备份目录里的库跑 quick_check，顺带确认能查到卡片数。
pub fn verify_backup_dir(dir: &Path) -> Result<(), String> {
    let db_path = dir.join("tiku.db");
    let conn = Connection::open_with_flags(&db_path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| format!("备份库打不开：{e}"))?;
    crate::guard::quick_check(&conn)?;
    let _: i64 = conn
        .query_row("SELECT COUNT(*) FROM card", [], |r| r.get(0))
        .map_err(|e| format!("备份库读不出卡片：{e}"))?;
    Ok(())
}

/// 对已有的旧备份补做校验：通过就落标记，界面下次 list 时显示已校验。
pub fn verify_backup(base: &Path, name: &str) -> Result<(), String> {
    // name 来自界面列表（就是目录名），仍要防 `..` 越界
    if name.is_empty() || name.contains('/') || name.contains('\\') || name.contains("..") {
        return Err("备份名不合法".to_string());
    }
    let dir = base.join(name);
    if !dir.is_dir() {
        return Err("找不到这份备份".to_string());
    }
    verify_backup_dir(&dir)?;
    fs::write(verified_marker(&dir), b"ok").map_err(|e| format!("写校验标记失败：{e}"))?;
    Ok(())
}

// ---------------- 导出 ----------------

/// CSV 单元格：含引号 / 逗号 / 换行时整体加引号，内部引号翻倍（RFC 4180）。
pub(crate) fn csv_cell(s: &str) -> String {
    if s.contains(['"', ',', '\n', '\r']) {
        format!("\"{}\"", s.replace('"', "\"\""))
    } else {
        s.to_string()
    }
}

fn state_cn(s: &str) -> &str {
    match s {
        "new" => "待学",
        "learning" => "学习中",
        "review" => "复习中",
        "relearning" => "重学",
        other => other,
    }
}

/// 毫秒时间戳 → 本地 `YYYY-MM-DD`。0 视为空。
fn fmt_day(conn: &Connection, ms: i64) -> String {
    if ms <= 0 {
        return String::new();
    }
    conn.query_row(
        "SELECT strftime('%Y-%m-%d', ?1 / 1000, 'unixepoch', 'localtime')",
        params![ms],
        |r| r.get::<_, String>(0),
    )
    .unwrap_or_default()
}

/// 卡组 id → 层级名（`父 / 子`），靠 `deck.path` 里的 id 链还原。
fn deck_label(decks: &[db::DeckNode], deck_id: &str) -> String {
    let by_id = |id: &str| decks.iter().find(|d| d.id == id);
    let Some(deck) = by_id(deck_id) else {
        return String::new();
    };
    let ids: Vec<&str> = deck
        .path
        .split('/')
        .filter(|s| !s.is_empty())
        .collect();
    if ids.is_empty() {
        return deck.name.clone();
    }
    let names: Vec<String> = ids
        .iter()
        .map(|id| by_id(id).map(|d| d.name.clone()).unwrap_or_else(|| (*id).to_string()))
        .collect();
    names.join(" / ")
}

fn field_names(notetypes: &[db::NotetypeInfo]) -> Vec<String> {
    let mut cols: Vec<String> = Vec::new();
    for nt in notetypes {
        for name in ordered_field_names(nt) {
            if !cols.contains(&name) {
                cols.push(name);
            }
        }
    }
    cols
}

/// 某笔记类型的字段名，按模板里定义的 `order` 排。
///
/// 不能直接遍历 `card.fields` 的键：serde_json 的 Map 是 BTreeMap，
/// 中文键按 Unicode 排，会变成「答案」在前、「问题」在后——
/// 导成「正面 / 背面」时正好反了。
fn ordered_field_names(nt: &db::NotetypeInfo) -> Vec<String> {
    let mut fs: Vec<(i64, String)> = Vec::new();
    if let Some(arr) = nt.fields.as_array() {
        for f in arr {
            let name = f.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let order = f.get("order").and_then(|v| v.as_i64()).unwrap_or(0);
            if !name.is_empty() {
                fs.push((order, name.to_string()));
            }
        }
    }
    fs.sort_by_key(|(o, _)| *o);
    fs.into_iter().map(|(_, n)| n).collect()
}

/// 导出的五个开关。
///
/// 计划书里只写了「导出五开关」，这里落成五个具体参数：
///   1. 范围：`card_ids`（选中的卡片）> `deck_id`（当前卡组）> 全库
///   2. 筛选：`types`（按笔记类型）与 `tags`（按标签，命中任一即可）
///   3. `include_tags`：CSV 多一列「标签」，JSON 里保留 tags 字段
///   4. `include_progress`：CSV 多「状态 / 到期 / 间隔 / 错误次数」，JSON 带 reviews
///   5. `rich_text`：true 保留标记语法（`$x$`、`{{c1::…}}`、图片引用原样），
///      false 转纯文本（公式只剩内容、图片只剩 alt）
///
/// 默认值取「最全」那一档：导出本来就是给备份/迁移用的，少东西比多东西危险。
///
/// 必须带 `rename_all = "camelCase"`：前端传的是 `deckId` / `includeTags`，
/// 少了这行 serde 会把它们当陌生字段默默丢掉、全部落回默认值，开关点了等于没点。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportOptions {
    #[serde(default)]
    pub deck_id: Option<String>,
    #[serde(default)]
    pub card_ids: Option<Vec<String>>,
    #[serde(default)]
    pub types: Vec<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default = "yes")]
    pub include_tags: bool,
    #[serde(default = "yes")]
    pub include_progress: bool,
    #[serde(default = "yes")]
    pub rich_text: bool,
    /// 是否带「解析」：cloze 提示、公式源码、`解析` / `备注` 字段。
    /// 打印成卷子时关掉，备份迁移时保持开。
    #[serde(default = "yes")]
    pub include_analysis: bool,
    /// 范围是否连子卡组一起导（对 `deck_id` 生效）
    #[serde(default)]
    pub include_subdecks: bool,
    /// 答案位置（只影响 CSV）：
    ///   split = 各字段各一列（默认，和以前一样）
    ///   back  = 只出「正面 / 背面」两列，其余字段并进背面
    ///   front = 只出「正面」一列，背面也并进去
    ///   none  = 只出「正面」，答案类字段整列不出
    #[serde(default = "default_answer")]
    pub answer: String,
    /// 选择题选项顺序（只影响 CSV 的「选项」列）：keep / shuffle / alphabet
    #[serde(default = "default_choice_order")]
    pub choice_order: String,
}

fn default_answer() -> String {
    "split".into()
}

fn default_choice_order() -> String {
    "keep".into()
}

fn yes() -> bool {
    true
}

impl Default for ExportOptions {
    fn default() -> Self {
        Self {
            deck_id: None,
            card_ids: None,
            types: Vec::new(),
            tags: Vec::new(),
            include_tags: true,
            include_progress: true,
            rich_text: true,
            include_analysis: true,
            include_subdecks: false,
            answer: default_answer(),
            choice_order: default_choice_order(),
        }
    }
}

impl ExportOptions {
    /// 按开关挑出要导出的卡片，顺序沿用库里的 `sort_key`。
    fn pick(&self, conn: &Connection) -> Result<Vec<db::CardSummary>, String> {
        // 含子卡组时先拿全库再按 path 前缀筛：`list_cards` 只认直属卡，不会往下走
        let cards = db::list_cards(
            conn,
            // 选中的卡片可能跨卡组，这时不能再按卡组筛
            if self.card_ids.is_some() || self.include_subdecks {
                None
            } else {
                self.deck_id.as_deref()
            },
        )
        .map_err(|e| e.to_string())?;

        let subtree = match (self.include_subdecks, self.deck_id.as_ref()) {
            (true, Some(id)) => Some(subtree_deck_ids(conn, id)?),
            _ => None,
        };

        let ids = self.card_ids.as_ref();
        Ok(cards
            .into_iter()
            .filter(|c| {
                subtree
                    .as_ref()
                    .map(|list| list.contains(&c.deck_id))
                    .unwrap_or(true)
            })
            .filter(|c| ids.map(|list| list.contains(&c.id)).unwrap_or(true))
            .filter(|c| self.types.is_empty() || self.types.contains(&c.notetype_type))
            .filter(|c| self.tags.is_empty() || self.tags.iter().any(|t| c.tags.contains(t)))
            .collect())
    }

    fn scope_json(&self) -> serde_json::Value {
        json!({
            "deck_id": self.deck_id,
            "card_ids": self.card_ids,
            "types": self.types,
            "tags": self.tags,
            "include_subdecks": self.include_subdecks,
            "answer": self.answer,
            "choice_order": self.choice_order,
        })
    }
}

/// 一个卡组连同它整棵子树的 id。按 `path` 前缀判断——
/// `path` 形如 `/父id/子id/`，带尾部斜杠，所以 `/a/` 不会误配 `/ab/`。
fn subtree_deck_ids(conn: &Connection, deck_id: &str) -> Result<Vec<String>, String> {
    let path: String = conn
        .query_row(
            "SELECT path FROM deck WHERE id = ?1 AND deleted = 0",
            params![deck_id],
            |r| r.get(0),
        )
        .map_err(|_| "卡组不存在".to_string())?;
    let mut stmt = conn
        .prepare("SELECT id FROM deck WHERE deleted = 0 AND path LIKE ?1 || '%'")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![path], |r| r.get::<_, String>(0))
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

/// 去掉给用户看的「解析」信息：cloze 提示、`$…$` 里的 LaTeX 源码、
/// `{{blank:N|提示}}` 的提示。只处理导出文本，不改库里的 doc。
fn strip_analysis(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut i = 0;
    while i < s.len() {
        let rest = &s[i..];
        if let Some(body) = rest.strip_prefix("{{c") {
            if let Some(end) = body.find("}}") {
                let inner = &body[..end];
                let number = inner.split("::").next().unwrap_or("");
                let answer = inner.split("::").nth(1).unwrap_or("").split("::").next().unwrap_or("");
                out.push_str("{{c");
                out.push_str(number);
                out.push_str("::");
                out.push_str(answer);
                out.push_str("}}");
                i += 3 + end + 2;
                continue;
            }
        }
        if let Some(body) = rest.strip_prefix("{{blank:") {
            if let Some(end) = body.find("}}") {
                let inner = &body[..end];
                let width = inner.split('|').next().unwrap_or("");
                out.push_str("{{blank:");
                out.push_str(width);
                out.push_str("}}");
                i += 8 + end + 2;
                continue;
            }
        }
        // 代码块是全库唯一「不解析」区，里面的 `$` 是字面量，不能当公式源码剥掉
        if rest.starts_with("```") {
            if let Some(end) = rest[3..].find("```") {
                out.push_str(&rest[..3 + end + 3]);
                i += 3 + end + 3;
                continue;
            }
        }
        // to_marker 会把正文里的 `$` 转义成 `\$`，这是公式的另一种写法
        if rest.starts_with("\\$") {
            if let Some(end) = rest[2..].find("\\$") {
                out.push_str("〔公式〕");
                i += 2 + end + 2;
                continue;
            }
        }
        if rest.starts_with("$$") {
            if let Some(end) = rest[2..].find("$$") {
                out.push_str("〔公式〕");
                i += 2 + end + 2;
                continue;
            }
        }
        if rest.starts_with('$') {
            if let Some(end) = rest[1..].find('$') {
                out.push_str("〔公式〕");
                i += 1 + end + 1;
                continue;
            }
        }
        let ch = rest.chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// 「解析 / 备注」是给人看的答案说明，关闭解析时不进导出。
fn is_analysis_field(name: &str) -> bool {
    matches!(name, "解析" | "备注")
}

/// 单元格里的正文：按 `rich_text` 决定保留标记还是拍平，
/// 「带解析」关掉时去掉提示、公式源码和解析字段，
/// 选择题的「选项」再按 `choice_order` 重排。
fn cell_text(c: &db::CardSummary, name: &str, opt: &ExportOptions) -> String {
    if !opt.include_analysis && is_analysis_field(name) {
        return String::new();
    }
    let v = c.fields.get(name).cloned().unwrap_or(Value::Null);
    let mut s = if opt.rich_text {
        crate::content::to_marker_source(&v)
    } else {
        crate::content::to_plain(&v)
    };
    if !opt.include_analysis {
        s = strip_analysis(&s);
    }
    if name == "选项" && opt.choice_order != "keep" {
        return reorder_options(&s, &opt.choice_order, seed_of(&c.id));
    }
    s
}

/// 一带多的附题导出成一列可读文本。按「第 N 题【题型】字段：内容」逐题列出，
/// 每道题之间换行（CSV 单元格内的换行会被引号包住，Excel 里正常显示）。
/// 用 `to_marker_source` 保留公式 / 图片 / 填空标记，但受「带解析」开关约束；
/// 这一列是给人看的，不是回灌格式（回灌请用 JSON / .tiku）。
fn questions_text(c: &db::CardSummary, opt: &ExportOptions) -> String {
    let arr = match c.config.get("questions").and_then(|v| v.as_array()) {
        Some(a) if !a.is_empty() => a,
        _ => return String::new(),
    };
    let mut out = String::new();
    for (i, q) in arr.iter().enumerate() {
        let kind = match q.get("kind").and_then(|v| v.as_str()).unwrap_or("") {
            "CHOICE" => "选择题",
            "CLOZE" => "填空",
            "QA" => "问答",
            other => other,
        };
        out.push_str(&format!("第{}题【{}】", i + 1, kind));
        if let Some(map) = q.get("fields").and_then(|v| v.as_object()) {
            // 固定顺序，跟界面上 KNOWLEDGE_FIELDS 的展示顺序一致
            for name in ["题干", "选项", "内容", "问题", "答案", "解析"] {
                let v = match map.get(name) {
                    Some(v) => v,
                    None => continue,
                };
                if !opt.include_analysis && name == "解析" {
                    continue;
                }
                let s = if opt.rich_text {
                    crate::content::to_marker_source(v)
                } else {
                    crate::content::to_plain(v)
                };
                if s.trim().is_empty() {
                    continue;
                }
                out.push_str(&format!("\n{name}：{s}"));
            }
        }
        if i + 1 < arr.len() {
            out.push('\n');
        }
    }
    out
}

/// 一个字段的预览：完整版 vs 按当前开关导出版。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewRow {
    pub label: String,
    pub full: String,
    pub exported: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportPreview {
    pub rows: Vec<PreviewRow>,
    /// 当前开关是否会丢解析内容，前端据此给「带解析」开关加警示
    pub loses_analysis: bool,
}

/// 导出预览。用一段固定的示例卡走**和真实导出完全相同**的 `cell_text`，
/// 给出「完整」与「当前开关导出后」两栏，让用户关掉「带解析」之前就能
/// 看见会丢什么，而不是导出完才发现解析没了。
pub fn export_preview(opt: &ExportOptions) -> ExportPreview {
    let sample = db::CardSummary {
        id: "preview".to_string(),
        deck_id: String::new(),
        notetype_id: String::new(),
        notetype_name: "问答".to_string(),
        notetype_type: "qa".to_string(),
        fields: json!({
            "问题": "已知 $s = vt$，求时间 $t$。",
            "答案": "由 $t = \\frac{s}{v}$ 可得，{{c1::匀速直线运动::提示：v 恒定}}中 $v$ 为常数。",
            "解析": "把 $s = vt$ 两边同除以 $v$，注意 $v \\neq 0$。",
            "备注": "易错点：单位先统一成 m/s。",
        }),
        tags: Vec::new(),
        sort_key: String::new(),
        created_at: 0,
        updated_at: 0,
        due: None,
        state: None,
        config: json!({}),
        suspended: false,
    };

    let mut full = opt.clone();
    full.rich_text = true;
    full.include_analysis = true;
    full.choice_order = "keep".to_string();

    let labels = ["问题", "答案", "解析", "备注"];
    let rows = labels
        .iter()
        .map(|name| PreviewRow {
            label: (*name).to_string(),
            full: cell_text(&sample, name, &full),
            exported: cell_text(&sample, name, opt),
        })
        .collect::<Vec<_>>();
    let loses_analysis = !opt.include_analysis || !opt.rich_text;
    ExportPreview {
        rows,
        loses_analysis,
    }
}

/// 按字段定义顺序取「正面 / 背面」两段文本。
///
/// 正面 = 第一个字段（问题 / 题干 / 正面 / 内容），背面 = 其余字段按顺序拼起来。
/// 不走模板渲染：模板里有条件与 HTML，导出成给人看或导入别家软件的表反而难读。
fn front_back_text(
    c: &db::CardSummary,
    notetypes: &[db::NotetypeInfo],
    opt: &ExportOptions,
) -> (String, String) {
    let order = notetypes
        .iter()
        .find(|n| n.id == c.notetype_id)
        .map(ordered_field_names)
        .unwrap_or_default();
    let mut names = order.iter().filter(|k| c.fields.get(*k).is_some());
    let front = names.next().map(|k| cell_text(c, k, opt)).unwrap_or_default();
    let back = names
        .map(|k| cell_text(c, k, opt))
        .filter(|s| !s.trim().is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    (front, back)
}

/// 去掉 `A.` / `A、` / `A)` / `A．` / `A）` 这类自带前缀。
/// 只认「大写字母 + 分隔符」，不做「首字母是 A 就剥」——
/// 那样 `ABC 三点` 会被剥成 `BC 三点`。
fn strip_option_prefix(line: &str) -> &str {
    let t = line.trim_start();
    let b = t.as_bytes();
    if b.len() >= 2 && b[0].is_ascii_uppercase() {
        let rest = &t[1..];
        if let Some(ch) = rest.chars().next() {
            if matches!(ch, '.' | '、' | ')' | '．' | '）') {
                return rest[ch.len_utf8()..].trim_start();
            }
        }
    }
    t
}

fn option_letter(i: usize) -> String {
    if i < 26 {
        ((b'A' + i as u8) as char).to_string()
    } else {
        (i + 1).to_string()
    }
}

/// 固定种子的 Fisher-Yates。LCG 足够用，不值得为导出引一个 rand。
/// 种子取自卡片 id，所以同一张卡两次导出的乱序结果一致——
/// 否则对比两次导出会以为数据被动过。
fn shuffle_with_seed(items: &mut [String], seed: u64) {
    let mut s = seed | 1;
    for i in (1..items.len()).rev() {
        s = s
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        let j = ((s >> 33) as usize) % (i + 1);
        items.swap(i, j);
    }
}

fn seed_of(id: &str) -> u64 {
    id.bytes()
        .fold(1469598103934665603u64, |h, b| {
            (h ^ b as u64).wrapping_mul(1099511628211)
        })
}

/// 选择题选项重排：「选项」字段一行一个，这里改顺序并重新编号。
fn reorder_options(text: &str, mode: &str, seed: u64) -> String {
    if mode == "keep" || text.trim().is_empty() {
        return text.to_string();
    }
    let mut items: Vec<String> = text
        .lines()
        .map(|l| strip_option_prefix(l).to_string())
        .filter(|s| !s.trim().is_empty())
        .collect();
    if items.len() < 2 {
        return text.to_string();
    }
    match mode {
        "shuffle" => shuffle_with_seed(&mut items, seed),
        "alphabet" => items.sort(),
        _ => {}
    }
    items
        .iter()
        .enumerate()
        .map(|(i, s)| format!("{}. {}", option_letter(i), s))
        .collect::<Vec<_>>()
        .join("\n")
}

/// 导出一张卡片表。列由开关决定：
///   - `answer == "split"`（默认）：宽表，各类型的字段各占一列，和以前一样
///   - `back` / `front` / `none`：窄表，只出「正面 / 背面」，方便导进别家软件或打印
/// 进度与元信息（状态 / 到期 / 间隔 / 错误次数 / 复习次数 / 创建 / 更新）整体受
/// `include_progress` 控制——计划书里「是否带元信息」就是这一组。
/// 首行加 UTF-8 BOM：不加的话 Excel 会把中文读成乱码。
///
/// 不带进度回调的便捷版：命令层与界面都用 `export_csv_with`，这里留给
/// 测试与将来不需要进度的调用方，故允许暂未使用。
#[allow(dead_code)]
pub fn export_csv(
    conn: &Connection,
    path: &Path,
    opt: &ExportOptions,
) -> Result<ExportResult, String> {
    export_csv_with(conn, path, opt, |_, _, _| {})
}

/// 与 `export_csv` 相同，但在逐行写出时回调进度 `(阶段, 已完成, 总数)`。
pub fn export_csv_with(
    conn: &Connection,
    path: &Path,
    opt: &ExportOptions,
    mut progress: impl FnMut(&str, usize, usize),
) -> Result<ExportResult, String> {
    let cards = opt.pick(conn)?;
    let notetypes = db::list_notetypes(conn).map_err(|e| e.to_string())?;
    let decks = db::list_decks(conn).map_err(|e| e.to_string())?;

    let split = opt.answer == "split";
    // 只有范围内真有一带多附题时才加「附题」列——普通库的表头保持不变
    let has_questions = cards.iter().any(|c| {
        c.config
            .get("questions")
            .and_then(|v| v.as_array())
            .map_or(false, |a| !a.is_empty())
    });

    // 宽表：字段列取各笔记类型的并集；再补卡片里出现、但类型定义里没有的键（历史脏数据）
    let mut cols = field_names(&notetypes);
    if split {
        for c in &cards {
            if let Some(map) = c.fields.as_object() {
                for k in map.keys() {
                    if !cols.contains(k) {
                        cols.push(k.clone());
                    }
                }
            }
        }
    }
    if !opt.include_analysis {
        cols.retain(|k| !is_analysis_field(k));
    }

    let mut out = String::from("\u{feff}");
    let mut header = vec!["卡组".to_string(), "类型".to_string()];
    if has_questions {
        header.push("附题".to_string());
    }
    if split {
        header.extend(cols.iter().cloned());
    } else {
        header.push("正面".to_string());
        if opt.answer == "back" {
            header.push("背面".to_string());
        }
    }
    if opt.include_tags {
        header.push("标签".to_string());
    }
    if opt.include_progress {
        for h in ["状态", "到期", "间隔(天)", "错误次数", "复习次数", "创建", "更新"] {
            header.push(h.to_string());
        }
    }
    out.push_str(&header.iter().map(|h| csv_cell(h)).collect::<Vec<_>>().join(","));
    out.push('\n');

    for (idx, c) in cards.iter().enumerate() {
        progress("写入卡片", idx + 1, cards.len());
        let mut row = vec![deck_label(&decks, &c.deck_id), c.notetype_name.clone()];
        if has_questions {
            row.push(questions_text(c, opt));
        }
        if split {
            for name in &cols {
                row.push(cell_text(c, name, opt));
            }
        } else {
            let (front, back) = front_back_text(c, &notetypes, opt);
            match opt.answer.as_str() {
                // 只出正面：答案类字段整列不出现
                "none" => row.push(front),
                // 正面一列，背面并进去（打印成一页时不用翻）
                "front" => row.push(if back.trim().is_empty() {
                    front
                } else {
                    format!("{front}\n{back}")
                }),
                // 其余（含 back）给「正 / 背」两列
                _ => {
                    row.push(front);
                    row.push(back);
                }
            }
        }
        if opt.include_tags {
            row.push(c.tags.join(" "));
        }
        if opt.include_progress {
            let (interval, wrong, reps) = card_progress(conn, &c.id);
            row.push(state_cn(c.state.as_deref().unwrap_or("")).to_string());
            row.push(fmt_day(conn, c.due.unwrap_or(0)));
            row.push(interval.to_string());
            row.push(wrong.to_string());
            row.push(reps.to_string());
            row.push(fmt_day(conn, c.created_at));
            row.push(fmt_day(conn, c.updated_at));
        }
        out.push_str(&row.iter().map(|v| csv_cell(v)).collect::<Vec<_>>().join(","));
        out.push('\n');
    }

    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| format!("建导出目录失败：{e}"))?;
    }
    fs::write(path, out.as_bytes()).map_err(|e| format!("写文件失败：{e}"))?;

    Ok(ExportResult {
        path: path.to_string_lossy().into_owned(),
        bytes: out.len() as u64,
        rows: cards.len(),
    })
}

/// 一张卡的进度摘要：最早到期那一行的间隔、所有复习单元的错误次数之和，
/// 以及总复习次数（`review_log` 里评过多少回；`review.repetitions` 是连续答对次数，
/// 不是总数，别混）。
fn card_progress(conn: &Connection, card_id: &str) -> (i64, i64, i64) {
    let (interval, wrong) = conn
        .query_row(
            "SELECT COALESCE(MIN(interval), 0), COALESCE(SUM(wrong_count), 0)
             FROM review WHERE card_id = ?1 AND deleted = 0",
            params![card_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap_or((0, 0));
    let reps: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM review_log WHERE card_id = ?1",
            params![card_id],
            |r| r.get(0),
        )
        .unwrap_or(0);
    (interval, wrong, reps)
}

/// 单表 dump。列名走 `PRAGMA table_info`，以后加列不用改这里。
///
/// `json_cols` 里的列在库里存的是 JSON 字符串（`card.fields` / `card.tags` 之类），
/// 导出时要摊成真正的对象/数组——否则下游拿到的是一坨转义过的字符串，
/// 等于把「解析 JSON」这件事推给了每个读文件的人。
fn dump_table(
    conn: &Connection,
    table: &str,
    json_cols: &[&str],
    where_clause: Option<&str>,
) -> rusqlite::Result<Vec<Value>> {
    let cols: Vec<String> = {
        let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})"))?;
        stmt.query_map([], |r| r.get::<_, String>(1))?
            .collect::<rusqlite::Result<_>>()?
    };
    let sql = match where_clause {
        Some(w) => format!("SELECT * FROM {table} WHERE {w}"),
        None => format!("SELECT * FROM {table}"),
    };
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map([], |r| {
        let mut m = Map::new();
        for (i, c) in cols.iter().enumerate() {
            let v = match r.get_ref(i)? {
                rusqlite::types::ValueRef::Null => Value::Null,
                rusqlite::types::ValueRef::Integer(n) => json!(n),
                rusqlite::types::ValueRef::Real(f) => json!(f),
                rusqlite::types::ValueRef::Text(t) => {
                    let s = String::from_utf8_lossy(t).into_owned();
                    if json_cols.contains(&c.as_str()) {
                        serde_json::from_str(&s).unwrap_or(Value::String(s))
                    } else {
                        Value::String(s)
                    }
                }
                // 库里没有 blob 列；真出现了也不往 JSON 里塞二进制
                rusqlite::types::ValueRef::Blob(b) => json!(format!("<blob {} bytes>", b.len())),
            };
            m.insert(c.clone(), v);
        }
        Ok(Value::Object(m))
    })?;
    rows.collect()
}

/// 结构导出：decks / notetypes / cards / reviews，内容由五个开关决定。
///
/// `card.fields` 里的 doc JSON 原样保留，将来要写导入时靠它还原富内容；
/// 只有用户选了「纯文本」才把 fields 换成 `to_plain` 的结果（那份导出是给人看的，
/// 不再是可回灌的备份，所以 `format` 也跟着标成 `tiku-json-flat`）。
///
/// 不带进度回调的便捷版：命令层与界面都用 `export_json_with`。
#[allow(dead_code)]
pub fn export_json(
    conn: &Connection,
    path: &Path,
    opt: &ExportOptions,
) -> Result<ExportResult, String> {
    export_json_with(conn, path, opt, |_, _, _| {})
}

/// 与 `export_json` 相同；整表 dump 没法按行报数，按阶段回调进度。
pub fn export_json_with(
    conn: &Connection,
    path: &Path,
    opt: &ExportOptions,
    mut progress: impl FnMut(&str, usize, usize),
) -> Result<ExportResult, String> {
    progress("读取卡片", 1, 4);
    let picked = opt.pick(conn)?;
    let keep: Vec<String> = picked.iter().map(|c| c.id.clone()).collect();

    let mut cards = dump_table(
        conn,
        "card",
        &["fields", "tags", "config"],
        Some("deleted = 0"),
    )
    .map_err(|e| e.to_string())?;
    cards.retain(|c| {
        c.get("id")
            .and_then(|v| v.as_str())
            .map(|id| keep.iter().any(|k| k == id))
            .unwrap_or(false)
    });
    progress("整理结构", 2, 4);
    if !opt.rich_text || !opt.include_analysis {
        for c in cards.iter_mut() {
            if let Some(map) = c.get_mut("fields").and_then(|f| f.as_object_mut()) {
                if !opt.include_analysis {
                    map.retain(|k, _| !is_analysis_field(k));
                }
                for v in map.values_mut() {
                    // 富文本 + 带解析时原样保留 doc JSON，那份才可用于回灌；
                    // 只要关了其中一项就得拍平成给人类读的文本。
                    let mut s = if opt.rich_text {
                        crate::content::to_marker_source(v)
                    } else {
                        crate::content::to_plain(v)
                    };
                    if !opt.include_analysis {
                        s = strip_analysis(&s);
                    }
                    *v = json!(s);
                }
            }
        }
    }
    if !opt.include_tags {
        for c in cards.iter_mut() {
            if let Some(m) = c.as_object_mut() {
                m.remove("tags");
            }
        }
    }

    let decks = dump_table(conn, "deck", &[], Some("deleted = 0")).map_err(|e| e.to_string())?;
    let notetypes = dump_table(conn, "notetype", &["fields", "templates"], Some("deleted = 0"))
        .map_err(|e| e.to_string())?;
    // 复习记录跟着卡片走：软删的单元留着没有意义，导入时也不该复活
    progress("读取复习记录", 3, 4);
    let reviews = if opt.include_progress {
        let mut rows =
            dump_table(conn, "review", &[], Some("deleted = 0")).map_err(|e| e.to_string())?;
        rows.retain(|r| {
            r.get("card_id")
                .and_then(|v| v.as_str())
                .map(|id| keep.iter().any(|k| k == id))
                .unwrap_or(false)
        });
        json!(rows)
    } else {
        json!(null)
    };

    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap_or(0);

    let doc = json!({
        "format": if opt.rich_text { "tiku-json" } else { "tiku-json-flat" },
        "format_version": 1,
        "schema_version": version,
        "exported_at": db::now_ms(),
        "exported_at_text": stamp(conn),
        "scope": opt.scope_json(),
        "decks": decks,
        "notetypes": notetypes,
        "cards": cards,
        "reviews": reviews,
    });

    progress("写文件", 4, 4);
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| format!("建导出目录失败：{e}"))?;
    }
    let text = serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())?;
    fs::write(path, text.as_bytes()).map_err(|e| format!("写文件失败：{e}"))?;

    let rows = doc["cards"].as_array().map(|a| a.len()).unwrap_or(0);
    Ok(ExportResult {
        path: path.to_string_lossy().into_owned(),
        bytes: text.len() as u64,
        rows,
    })
}

/// 本机常见的网盘同步目录。只报真实存在的，界面上一键填入。
///
/// 不做云 API：把备份目录指到这些文件夹，网盘客户端会自己同步上去。
pub fn detect_sync_dirs() -> Vec<SyncDir> {
    fn push_if_dir(out: &mut Vec<SyncDir>, name: &str, p: PathBuf) {
        if !p.is_dir() {
            return;
        }
        let path = p.to_string_lossy().into_owned();
        if out.iter().any(|d| d.path == path) {
            return;
        }
        let label = if out.iter().any(|d| d.name == name) {
            // 同一网盘可能有好几个同步目录，标个序号免得分不清
            format!("{name} {}", out.iter().filter(|d| d.name.starts_with(name)).count() + 1)
        } else {
            name.to_string()
        };
        out.push(SyncDir { name: label, path });
    }

    let home = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from);

    let mut out: Vec<SyncDir> = Vec::new();
    for key in ["OneDrive", "OneDriveConsumer", "OneDriveCommercial"] {
        if let Some(p) = std::env::var_os(key) {
            push_if_dir(&mut out, "OneDrive", PathBuf::from(p));
        }
    }
    if let Some(h) = home {
        push_if_dir(&mut out, "OneDrive", h.join("OneDrive"));
        push_if_dir(&mut out, "坚果云", h.join("Nutstore Files").join("我的坚果云"));
        push_if_dir(&mut out, "坚果云", h.join("Nutstore").join("我的坚果云"));
        push_if_dir(&mut out, "百度网盘", h.join("BaiduSyncdisk"));
        push_if_dir(&mut out, "Dropbox", h.join("Dropbox"));
        push_if_dir(&mut out, "iCloud 云盘", h.join("iCloudDrive"));
    }

    // 同步盘不一定在用户目录下：C 盘紧张时把坚果云/百度网盘改到 D 盘是常见做法，
    // 而坚果云设置里允许把同步文件夹指到任意位置。逐个盘符探一遍（只 stat 不遍历），
    // 比让用户每次手填目录省事，也不把这台机器的路径写死在代码里。
    for letter in b'C'..=b'Z' {
        let root = PathBuf::from(format!("{}:\\", letter as char));
        push_if_dir(&mut out, "坚果云", root.join("Nutstore").join("我的坚果云"));
        push_if_dir(&mut out, "坚果云", root.join("Nutstore"));
        push_if_dir(&mut out, "百度网盘", root.join("BaiduSyncdisk"));
    }
    out
}

#[derive(Debug, Serialize)]
pub struct RestoreResult {
    pub db_bytes: u64,
    /// 恢复前自动存下的那一份（完整路径）。恢复错了还能再换回来
    pub safety_backup: String,
    /// 从备份里补回来的图片张数
    pub media_files: usize,
}

/// SQLite 的附属文件名：`tiku.db` → `tiku.db-wal`。
///
/// 不能用 `with_extension`——它替换掉最后一个 `.` 之后的部分，得到 `tiku-wal`。
fn sidecar_path(db_path: &Path, suffix: &str) -> PathBuf {
    let mut s = db_path.as_os_str().to_os_string();
    s.push(suffix);
    PathBuf::from(s)
}

/// 用一份备份文件夹覆盖当前库。
///
/// 顺序不能换：**先给现在的库留一份** → 让出文件句柄 → 清旧 WAL → 覆盖 → 重新打开。
/// 反过来就成了「恢复前先毁掉现在」。图片只覆盖同名文件、不删现有的——
/// 备份可能勾了「不带图片」，那种情况下不该把本地图片清空。
pub fn restore_from(
    conn: &mut Connection,
    db_path: &Path,
    src_dir: &Path,
    safety_base: &Path,
    media_dir: &Path,
) -> Result<RestoreResult, String> {
    let src_db = src_dir.join("tiku.db");
    if !src_db.is_file() {
        return Err("这个文件夹里没有 tiku.db，可能选错了备份目录".into());
    }

    // 1. 恢复前先把现在的库快照一份。失败就中止——没有退路的恢复不做
    let stamp_now = stamp(&*conn);
    let safety_dir = unique_dir(safety_base, &format!("恢复前-{stamp_now}"));
    fs::create_dir_all(&safety_dir).map_err(|e| format!("建恢复前备份目录失败：{e}"))?;
    let safety_db = safety_dir.join("tiku.db");
    let vacuum_failed = conn
        .execute(
            "VACUUM INTO ?1",
            params![safety_db.to_string_lossy().to_string()],
        )
        .is_err();
    if vacuum_failed {
        // 当前库已经坏了（唯一需要恢复的场景），VACUUM 必然失败。
        // 不能因为「存不下现场」把唯一出路堵死：退化成原样拷贝，坏库本身也是证据。
        fs::copy(db_path, &safety_db)
            .map_err(|e| format!("恢复前留存现场失败（VACUUM 与拷贝都失败），已中止：{e}"))?;
    }

    // 2. 让出句柄 → 清掉旧 WAL → 覆盖 → 重新打开
    //
    //    顺序不能反。连接还指着 `tiku.db` 时覆盖，Windows 上会报「文件正被另一个
    //    程序使用」（SQLite 的共享模式偶尔能过，那是运气，不是保证）。
    //    更要紧的是 `-wal` / `-shm` 必须删掉：旧 WAL 里存着还没 checkpoint 的页，
    //    留着它去打开新库，SQLite 会把那些页重放到新库上，恢复完的库直接是坏的。
    db::detach(conn).map_err(|e| format!("释放数据库句柄失败，已中止：{e}"))?;
    for suffix in ["-wal", "-shm"] {
        let side = sidecar_path(db_path, suffix);
        if side.exists() {
            fs::remove_file(&side)
                .map_err(|e| format!("清理 {} 失败，已中止：{e}", side.display()))?;
        }
    }
    if let Err(e) = fs::copy(&src_db, db_path) {
        // 别把界面留在空的内存库上：能开回原库就开回去
        let _ = db::reopen(conn, db_path);
        return Err(format!("覆盖数据库失败：{e}"));
    }
    db::reopen(conn, db_path).map_err(|e| format!("重新打开数据库失败：{e}"))?;

    // 3. 图片：只补不删
    let mut media_files = 0usize;
    let src_media = src_dir.join("media");
    if src_media.is_dir() {
        let _ = fs::create_dir_all(media_dir);
        if let Ok(rd) = fs::read_dir(&src_media) {
            for e in rd.flatten() {
                let from = e.path();
                if from.is_file() {
                    if let Some(name) = from.file_name() {
                        if fs::copy(&from, media_dir.join(name)).is_ok() {
                            media_files += 1;
                        }
                    }
                }
            }
        }
    }

    let db_bytes = fs::metadata(db_path).map(|m| m.len()).unwrap_or(0);
    Ok(RestoreResult {
        db_bytes,
        safety_backup: safety_dir.to_string_lossy().into_owned(),
        media_files,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_base(tag: &str) -> crate::testutil::TempDir {
        crate::testutil::TempDir::new(&format!("tiku-backup-{tag}"))
    }

    #[test]
    fn csv_cell_quotes_only_when_needed() {
        assert_eq!(csv_cell("abc"), "abc");
        assert_eq!(csv_cell("a,b"), "\"a,b\"");
        assert_eq!(csv_cell("a\"b"), "\"a\"\"b\"");
        assert_eq!(csv_cell("a\nb"), "\"a\nb\"");
        assert_eq!(csv_cell("中文"), "中文");
    }

    #[test]
    fn backup_produces_openable_snapshot() {
        let dir = temp_base("snap");
        let db_path = dir.join("tiku.db");
        let db = db::Db::open(&db_path).unwrap();
        let conn = db.0.lock().unwrap();

        let base = dir.join("backups");
        let res = backup_now(&conn, &base, false, 5).unwrap();

        assert!(Path::new(&res.entry.path).join("tiku.db").is_file());
        assert!(res.entry.db_bytes > 0);
        assert!(res.entry.verified, "新备份写完应该已校验");
        assert!(verify_backup(&base, &res.entry.name).is_ok());
        // 快照本身要能打开，且带着 schema 里的表
        let snap = Connection::open(Path::new(&res.entry.path).join("tiku.db")).unwrap();
        let n: i64 = snap
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='card'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(n, 1);
        // 不包含图片时不该有 media 目录
        assert!(!Path::new(&res.entry.path).join("media").exists());

        drop(conn);
        drop(db);
        let _ = fs::remove_dir_all(&dir);
    }

    /// 坏备份不能被当成有效的：校验要报错，旧备份没标记时 verified=false。
    #[test]
    fn broken_backup_fails_verification_and_is_not_marked() {
        let dir = temp_base("broken");
        let db_path = dir.join("tiku.db");
        let db = db::Db::open(&db_path).unwrap();
        let conn = db.0.lock().unwrap();
        let base = dir.join("backups");
        let res = backup_now(&conn, &base, false, 5).unwrap();
        assert!(res.entry.verified);
        drop(conn);
        drop(db);

        // 把快照截断，模拟断电写坏
        let snap = Path::new(&res.entry.path).join("tiku.db");
        let len = fs::metadata(&snap).unwrap().len();
        let f = fs::OpenOptions::new().write(true).open(&snap).unwrap();
        f.set_len(len / 2).unwrap();
        drop(f);
        let _ = fs::remove_file(Path::new(&res.entry.path).join(".verified"));

        assert!(verify_backup(&base, &res.entry.name).is_err(), "坏快照应该校验失败");
        let list = list_backups(&base);
        assert!(!list[0].verified, "没标记的旧备份不该显示已校验");
        assert!(verify_backup(&base, "../逃逸").is_err(), "目录穿越要被拒");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn backup_keeps_only_latest_n() {
        let dir = temp_base("prune");
        let db_path = dir.join("tiku.db");
        let db = db::Db::open(&db_path).unwrap();
        let conn = db.0.lock().unwrap();
        let base = dir.join("backups");

        // 造 4 份备份（名字手工造，避开同秒撞名）
        for i in 1..=4 {
            let p = base.join(format!("tiku-2026010{i}-000000"));
            fs::create_dir_all(&p).unwrap();
            fs::write(p.join("tiku.db"), b"x").unwrap();
        }
        let res = backup_now(&conn, &base, false, 3).unwrap();
        let left = list_backups(&base);
        assert_eq!(left.len(), 3, "留 3 份，实际 {:?}", left);
        assert_eq!(res.removed.len(), 2, "新建一份后又超了 2 份");
        // 最新的在前
        assert!(left[0].name > left[1].name);

        drop(conn);
        drop(db);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn export_csv_has_bom_and_plain_fields() {
        let dir = temp_base("csv");
        let db_path = dir.join("tiku.db");
        let db = db::Db::open(&db_path).unwrap();
        let conn = db.0.lock().unwrap();

        let deck = db::create_deck(&conn, "公考, 行测", None).unwrap();
        let nt: String = conn
            .query_row("SELECT id FROM notetype WHERE type = 'QA'", [], |r| r.get(0))
            .unwrap();
        let fields = json!({
            "问题": { "type": "doc", "content": [
                { "type": "paragraph", "content": [
                    { "type": "text", "text": "增长率的「现期\"大于\"基期」说法对不对？" }
                ]}
            ]},
            "答案": { "type": "doc", "content": [
                { "type": "paragraph", "content": [
                    { "type": "math_inline", "attrs": { "latex": "r>0" } }
                ]}
            ]}
        });
        db::create_card(&conn, &deck.id, &nt, fields, vec!["速算".into()]).unwrap();

        let out = dir.join("导出").join("a.csv");
        let res = export_csv(&conn, &out, &ExportOptions::default()).unwrap();
        assert_eq!(res.rows, 1);

        let text = fs::read_to_string(&out).unwrap();
        assert!(text.starts_with('\u{feff}'), "缺 BOM，Excel 会乱码");
        // v14 起每个库都内置「一带多」题型，宽表字段取各题型并集。
        // 题型改名会改变 ORDER BY name 的顺序，所以这里按列名核对，不写死排列。
        let header = text.lines().next().unwrap_or("");
        assert!(header.starts_with("\u{feff}卡组,类型,"), "表头不对：{header}");
        for name in ["内容", "问题", "答案"] {
            assert!(header.split(',').any(|h| h == name), "表头缺 {name}：{header}");
        }
        // 逗号触发整体加引号，内部引号翻倍
        assert!(
            text.contains("\"公考, 行测\""),
            "含逗号的卡组名没加引号：{text}"
        );
        assert!(text.contains("\"\"大于\"\""), "内部引号没翻倍：{text}");
        // 公式留 LaTeX 原文
        assert!(text.contains("r>0"), "行内公式丢了：{text}");
        assert!(text.contains("待学"), "状态没中文化：{text}");

        drop(conn);
        drop(db);
        let _ = fs::remove_dir_all(&dir);
    }

    /// 一带多的附题不能被 CSV 静默丢掉：有附题时多出一列，题目与答案都在；
    /// 普通卡的表头不受影响（见 export_csv_has_bom_and_plain_fields）。
    #[test]
    fn export_csv_keeps_material_questions() {
        let dir = temp_base("csv-questions");
        let db_path = dir.join("tiku.db");
        let db = db::Db::open(&db_path).unwrap();
        let conn = db.0.lock().unwrap();
        let deck = db::create_deck(&conn, "材料题", None).unwrap();
        let nt: String = conn
            .query_row("SELECT id FROM notetype WHERE type = 'KNOWLEDGE'", [], |r| r.get(0))
            .unwrap();
        let cfg = json!({"questions": [
            {"id":"q1","kind":"QA","fields":{
                "问题":"材料说明了什么",
                "答案":"说明了镉污染",
                "解析":"结合上下文"
            }},
            {"id":"q2","kind":"CHOICE","fields":{
                "题干":"下列说法正确的是",
                "选项":"A. 甲\nB. 乙",
                "答案":"B"
            }}
        ]});
        db::create_card_with_config(
            &conn, &deck.id, &nt,
            json!({"内容":{"type":"doc","content":[
                {"type":"paragraph","content":[{"type":"text","text":"材料正文"}]}
            ]}}),
            vec![], cfg.clone(),
        ).unwrap();

        let out = dir.join("导出").join("q.csv");
        let res = export_csv(&conn, &out, &ExportOptions::default()).unwrap();
        assert_eq!(res.rows, 1);
        let text = fs::read_to_string(&out).unwrap();
        assert!(text.contains("类型,附题,内容"), "表头没有附题列：{text}");
        assert!(text.contains("第1题【问答】"), "附题序号/题型丢了：{text}");
        assert!(text.contains("镉污染"), "附题答案丢了：{text}");
        assert!(text.contains("第2题【选择题】"), "第二道附题丢了：{text}");
        assert!(text.contains("解析：结合上下文"), "附题解析丢了：{text}");

        // 关掉「带解析」时，附题里的解析同样不出现
        let mut opt = ExportOptions::default();
        opt.include_analysis = false;
        let out2 = dir.join("导出").join("q-no-analysis.csv");
        export_csv(&conn, &out2, &opt).unwrap();
        let text2 = fs::read_to_string(&out2).unwrap();
        assert!(!text2.contains("结合上下文"), "关掉带解析后附题解析还在：{text2}");

        drop(conn); drop(db);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn export_json_keeps_every_table() {
        let dir = temp_base("json");
        let db_path = dir.join("tiku.db");
        let db = db::Db::open(&db_path).unwrap();
        let conn = db.0.lock().unwrap();

        let deck = db::create_deck(&conn, "测试", None).unwrap();
        let nt: String = conn
            .query_row("SELECT id FROM notetype WHERE type = 'NOTE'", [], |r| r.get(0))
            .unwrap();
        db::create_card(&conn, &deck.id, &nt, json!({ "正面": "甲", "背面": "乙" }), vec![]).unwrap();

        let out = dir.join("a.json");
        let res = export_json(&conn, &out, &ExportOptions::default()).unwrap();
        assert_eq!(res.rows, 1);

        let v: Value = serde_json::from_str(&fs::read_to_string(&out).unwrap()).unwrap();
        assert_eq!(v["format"], "tiku-json");
        assert_eq!(v["cards"].as_array().unwrap().len(), 1);
        assert_eq!(v["decks"].as_array().unwrap().len(), 1);
        assert_eq!(v["notetypes"].as_array().unwrap().len(), 5);
        assert!(!v["reviews"].as_array().unwrap().is_empty(), "复习记录没带出来");
        // 字段原样保留（字符串形态的旧数据也不动）
        assert_eq!(v["cards"][0]["fields"]["正面"], "甲");

        drop(conn);
        drop(db);
        let _ = fs::remove_dir_all(&dir);
    }
    /// 导出的五个开关：范围、筛选、标签列、复习进度、富文本处理。
    #[test]
    fn export_respects_the_five_switches() {
        let dir = temp_base("switch");
        let db_path = dir.join("tiku.db");
        let db = db::Db::open(&db_path).unwrap();
        let conn = db.0.lock().unwrap();

        let deck = db::create_deck(&conn, "开关", None).unwrap();
        let other = db::create_deck(&conn, "别处", None).unwrap();
        let qa: String = conn
            .query_row("SELECT id FROM notetype WHERE type = 'QA'", [], |r| r.get(0))
            .unwrap();
        let rich = json!({
            "问题": { "type": "doc", "content": [
                { "type": "paragraph", "content": [{ "type": "text", "text": "问题正文" }] }
            ]},
            "答案": { "type": "doc", "content": [
                { "type": "paragraph", "content": [
                    { "type": "math_inline", "attrs": { "latex": "x^2" } }
                ]}
            ]}
        });
        let a = db::create_card(&conn, &deck.id, &qa, rich, vec!["速算".into()]).unwrap();
        db::create_card(&conn, &other.id, &qa, json!({"问题": "别处的", "答案": "答"}), vec!["别的".into()])
            .unwrap();

        // ① 范围：只导当前卡组
        let out = dir.join("导出").join("deck.csv");
        let res = export_csv(
            &conn,
            &out,
            &ExportOptions { deck_id: Some(deck.id.clone()), ..Default::default() },
        )
        .unwrap();
        assert_eq!(res.rows, 1, "卡组范围没生效");

        // ② 范围：选中的卡片（跨卡组）
        let out = dir.join("导出").join("picked.csv");
        let res = export_csv(
            &conn,
            &out,
            &ExportOptions { card_ids: Some(vec![a.clone()]), ..Default::default() },
        )
        .unwrap();
        assert_eq!(res.rows, 1);

        // ② 筛选：类型 + 标签，两个都不匹配就 0 行
        let out = dir.join("导出").join("filter.csv");
        let res = export_csv(
            &conn,
            &out,
            &ExportOptions {
                types: vec!["CLOZE".into()],
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(res.rows, 0, "类型筛选没生效");
        let res = export_csv(
            &conn,
            &out,
            &ExportOptions { tags: vec!["速算".into()], ..Default::default() },
        )
        .unwrap();
        assert_eq!(res.rows, 1, "标签筛选没生效");

        // ③④ 关掉标签列与进度列
        let out = dir.join("导出").join("lean.csv");
        export_csv(
            &conn,
            &out,
            &ExportOptions {
                include_tags: false,
                include_progress: false,
                ..Default::default()
            },
        )
        .unwrap();
        let text = fs::read_to_string(&out).unwrap();
        let header = text.lines().next().unwrap();
        assert!(!header.contains("标签"), "标签列没关掉：{header}");
        assert!(!header.contains("状态"), "进度列没关掉：{header}");
        // 「创建 / 更新 / 复习次数」现在归进元信息组，跟着这个开关一起走。
        // 以前「创建」是常驻列，那会儿没有「是否带元信息」这个概念。
        assert!(!header.contains("创建"), "创建列属于元信息，应当一起关：{header}");
        assert!(!header.contains("更新"), "更新列属于元信息，应当一起关：{header}");
        assert!(!header.contains("复习次数"), "复习次数属于元信息，应当一起关：{header}");

        // ⑤ 富文本：默认保留标记，选纯文本后公式只剩内容
        let out = dir.join("导出").join("rich.csv");
        export_csv(&conn, &out, &ExportOptions::default()).unwrap();
        let rich_csv = fs::read_to_string(&out).unwrap();
        assert!(rich_csv.contains("$x^2$"), "标记语法没保留：{rich_csv}");

        let out = dir.join("导出").join("plain.csv");
        export_csv(
            &conn,
            &out,
            &ExportOptions { rich_text: false, ..Default::default() },
        )
        .unwrap();
        let plain_csv = fs::read_to_string(&out).unwrap();
        assert!(!plain_csv.contains("$x^2$"), "纯文本模式还带着标记：{plain_csv}");
        assert!(plain_csv.contains("x^2"), "公式内容不该丢：{plain_csv}");

        // JSON：关掉进度就没有 reviews，纯文本模式换 format 名
        let out = dir.join("导出").join("a.json");
        export_json(
            &conn,
            &out,
            &ExportOptions { deck_id: Some(deck.id.clone()), ..Default::default() },
        )
        .unwrap();
        let v: Value = serde_json::from_str(&fs::read_to_string(&out).unwrap()).unwrap();
        assert_eq!(v["format"], "tiku-json");
        assert_eq!(v["cards"].as_array().unwrap().len(), 1, "JSON 卡组范围没生效");
        assert_eq!(v["scope"]["deck_id"], deck.id);
        // 复习记录只剩这张卡的
        let reviews = v["reviews"].as_array().unwrap();
        assert!(reviews.iter().all(|r| r["card_id"] == a));

        let out = dir.join("导出").join("b.json");
        export_json(
            &conn,
            &out,
            &ExportOptions {
                include_progress: false,
                include_tags: false,
                rich_text: false,
                ..Default::default()
            },
        )
        .unwrap();
        let v: Value = serde_json::from_str(&fs::read_to_string(&out).unwrap()).unwrap();
        assert_eq!(v["format"], "tiku-json-flat");
        assert!(v["reviews"].is_null(), "关掉进度还带 reviews");
        assert!(v["cards"][0].get("tags").is_none(), "关掉标签还带 tags");
        assert!(
            v["cards"][0]["fields"]["答案"].as_str().unwrap().contains("x^2"),
            "纯文本模式没保留公式内容"
        );

        drop(conn);
        drop(db);
        let _ = fs::remove_dir_all(&dir);
    }

    // ─────────────── 恢复备份：换库、清旧 WAL、留退路 ───────────────

    #[test]
    fn restore_replaces_db_and_clears_stale_wal() {
        let dir = temp_base("restore");
        let live = dir.join("tiku.db");
        let db = db::Db::open(&live).unwrap();
        let mut conn = db.0.lock().unwrap();

        let nt: String = conn
            .query_row("SELECT id FROM notetype WHERE type = 'QA'", [], |r| r.get(0))
            .unwrap();
        let deck = db::create_deck(&conn, "现有", None).unwrap();
        db::create_card(
            &conn,
            &deck.id,
            &nt,
            json!({ "问题": "旧卡", "答案": "旧的" }),
            vec![],
        )
        .unwrap();

        // 备份目录：另建一个库，装「新卡」，用完即关（关连接会把 WAL 合回主库）
        let bak = dir.join("备份");
        fs::create_dir_all(&bak).unwrap();
        {
            let b = db::Db::open(&bak.join("tiku.db")).unwrap();
            let bc = b.0.lock().unwrap();
            let d2 = db::create_deck(&bc, "备份里", None).unwrap();
            db::create_card(
                &bc,
                &d2.id,
                &nt,
                json!({ "问题": "新卡", "答案": "新的" }),
                vec![],
            )
            .unwrap();
        }

        // 在活库旁边放一个假的 WAL。恢复后它必须消失——
        // 留着的话，SQLite 下次打开会拿里面的旧页去覆盖新库，恢复完的库直接是坏的
        let stale = sidecar_path(&live, "-wal");
        fs::write(&stale, b"not a real wal").unwrap();
        assert!(stale.exists());

        let res = restore_from(
            &mut *conn,
            &live,
            &bak,
            &dir.join("safety"),
            &dir.join("media"),
        )
        .unwrap();

        assert!(res.db_bytes > 0);
        // 不能断言文件不存在：库是 WAL 模式，`reopen` 一打开就会新建一个空的 -wal。
        // 这段假 WAL 只是「兜底清理」的探针——留下来时 SQLite 会把它当空 WAL 忽略，
        // 所以这里验的是「垃圾内容没留在那儿」。真正的保障是下面两条数据断言：
        // 恢复后库里只能有备份里那张卡，旧卡一张都不能剩。
        let now = fs::read(&stale).unwrap_or_default();
        assert!(
            !now.starts_with(b"not a real wal"),
            "旧 WAL 的内容还在，恢复后的库有被重放污染的风险"
        );

        // 库真的换成备份里那份了
        let n: i64 = conn
            .query_row("SELECT COUNT(*) FROM card WHERE deleted = 0", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 1, "恢复后卡数不对");
        let f: String = conn
            .query_row("SELECT fields FROM card WHERE deleted = 0", [], |r| r.get(0))
            .unwrap();
        assert!(f.contains("新卡"), "恢复后还是旧数据：{f}");

        // 恢复前那一份要留着，且里面是旧数据——恢复错了还能换回来
        let safety = Connection::open(Path::new(&res.safety_backup).join("tiku.db")).unwrap();
        let old: String = safety
            .query_row("SELECT fields FROM card WHERE deleted = 0", [], |r| r.get(0))
            .unwrap();
        assert!(old.contains("旧卡"), "恢复前的快照里不是旧数据：{old}");

        drop(safety);
        drop(conn);
        drop(db);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn restore_refuses_folder_without_db_and_leaves_live_db_alone() {
        let dir = temp_base("restore-bad");
        let live = dir.join("tiku.db");
        let db = db::Db::open(&live).unwrap();
        let mut conn = db.0.lock().unwrap();
        let deck = db::create_deck(&conn, "现有", None).unwrap();

        let empty = dir.join("空目录");
        fs::create_dir_all(&empty).unwrap();
        let err = restore_from(
            &mut *conn,
            &live,
            &empty,
            &dir.join("safety"),
            &dir.join("media"),
        )
        .unwrap_err();
        assert!(err.contains("tiku.db"), "报错得说清缺什么：{err}");

        // 失败不能动现有库：连接还指着原来那个，卡组还在
        let n: i64 = conn
            .query_row("SELECT COUNT(*) FROM deck WHERE deleted = 0", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 1);
        assert!(live.is_file());
        assert_eq!(deck.name, "现有");

        drop(conn);
        drop(db);
        let _ = fs::remove_dir_all(&dir);
    }

    // ─────── 计划书那套导出开关：含子卡组 / 答案位置 / 选项顺序 ───────

    #[test]
    fn export_subdecks_answer_position_and_option_order() {
        let dir = temp_base("export-extra");
        let db_path = dir.join("tiku.db");
        let db = db::Db::open(&db_path).unwrap();
        let conn = db.0.lock().unwrap();

        let parent = db::create_deck(&conn, "父", None).unwrap();
        let child = db::create_deck(&conn, "子", Some(&parent.id)).unwrap();
        let qa: String = conn
            .query_row("SELECT id FROM notetype WHERE type = 'QA'", [], |r| r.get(0))
            .unwrap();
        db::create_card(&conn, &parent.id, &qa, json!({ "问题": "父卡", "答案": "甲的答案" }), vec![])
            .unwrap();
        db::create_card(&conn, &child.id, &qa, json!({ "问题": "子卡", "答案": "乙的答案" }), vec![])
            .unwrap();

        // ① 范围：默认只导本卡组，勾了才带子卡组
        let out = dir.join("scope.csv");
        let r = export_csv(
            &conn,
            &out,
            &ExportOptions { deck_id: Some(parent.id.clone()), ..Default::default() },
        )
        .unwrap();
        assert_eq!(r.rows, 1, "没勾「含子卡组」却把子卡组的卡也导了");
        let r = export_csv(
            &conn,
            &out,
            &ExportOptions {
                deck_id: Some(parent.id.clone()),
                include_subdecks: true,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(r.rows, 2, "勾了「含子卡组」还是只导了本卡组");

        // ② 答案位置四档
        let text_of = |answer: &str| {
            let p = dir.join(format!("ans-{answer}.csv"));
            export_csv(
                &conn,
                &p,
                &ExportOptions { answer: answer.to_string(), ..Default::default() },
            )
            .unwrap();
            fs::read_to_string(&p).unwrap()
        };

        let split = text_of("split");
        assert!(split.lines().next().unwrap().contains("答案"), "split 档该有答案列");
        assert!(split.contains("甲的答案") && split.contains("乙的答案"));

        let back = text_of("back");
        let bh = back.lines().next().unwrap();
        assert!(bh.contains("正面") && bh.contains("背面"), "back 档该出正背两列：{bh}");
        assert!(!bh.contains("问题"), "back 档不该再出原始字段列：{bh}");

        let front = text_of("front");
        let fh = front.lines().next().unwrap();
        assert!(fh.contains("正面") && !fh.contains("背面"), "front 档只该有一列：{fh}");
        assert!(front.contains("甲的答案"), "front 档把答案并进了正面，应当还能看到");

        let none = text_of("none");
        let nh = none.lines().next().unwrap();
        assert!(!nh.contains("背面"), "none 档不该出现答案列：{nh}");
        assert!(!none.contains("甲的答案"), "none 档把答案也导出去了：{none}");

        // ③ 选项顺序：乱序要可复现，字母序要真按字母排
        let choice: String = conn
            .query_row("SELECT id FROM notetype WHERE type = 'CHOICE'", [], |r| r.get(0))
            .unwrap();
        db::create_card(
            &conn,
            &parent.id,
            &choice,
            json!({ "题干": "选一个", "选项": "甲选项\n乙选项\n丙选项\n丁选项", "答案": "A", "解析": "" }),
            vec![],
        )
        .unwrap();

        let shuffled = |name: &str| {
            let p = dir.join(name);
            export_csv(
                &conn,
                &p,
                &ExportOptions { choice_order: "shuffle".into(), ..Default::default() },
            )
            .unwrap();
            fs::read_to_string(&p).unwrap()
        };
        let s1 = shuffled("s1.csv");
        let s2 = shuffled("s2.csv");
        assert_eq!(s1, s2, "同一张卡两次乱序导出结果不同，没法对比两版导出");
        for letter in ["A. ", "B. ", "C. ", "D. "] {
            assert!(s1.contains(letter), "乱序后字母前缀没重排：缺 {letter}");
        }

        let p = dir.join("alpha.csv");
        export_csv(
            &conn,
            &p,
            &ExportOptions { choice_order: "alphabet".into(), ..Default::default() },
        )
        .unwrap();
        let alpha = fs::read_to_string(&p).unwrap();
        let pos = |s: &str| alpha.find(s).unwrap_or(usize::MAX);
        assert!(
            pos("丁选项") < pos("丙选项")
                && pos("丙选项") < pos("乙选项")
                && pos("乙选项") < pos("甲选项"),
            "字母序没排上：{} {} {} {}",
            pos("丁选项"),
            pos("丙选项"),
            pos("乙选项"),
            pos("甲选项")
        );

        drop(conn);
        drop(db);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn export_without_analysis_and_progress_callback() {
        let dir = temp_base("analysis");
        let db = db::Db::open(&dir.join("tiku.db")).unwrap();
        let conn = db.0.lock().unwrap();
        let deck = db::create_deck(&conn, "卷子", None).unwrap();
        let nt: String = conn
            .query_row("SELECT id FROM notetype WHERE type = 'QA'", [], |r| r.get(0))
            .unwrap();
        let fields = json!({
            "问题": { "type": "doc", "content": [{ "type": "paragraph", "content": [
                { "type": "cloze", "attrs": { "gid": 1, "hint": "提示文本" },
                  "content": [{ "type": "text", "text": "答案" }] },
                { "type": "text", "text": " 与 $x+y$ " }
            ]}]},
            "答案": { "type": "doc", "content": [{ "type": "paragraph",
                "content": [{ "type": "text", "text": "答" }] }]},
            "解析": "这段是解析",
            "备注": "这段是备注"
        });
        // 两张卡，进度回调应该报两次，最后 done == total
        db::create_card(&conn, &deck.id, &nt, fields.clone(), vec![]).unwrap();
        db::create_card(&conn, &deck.id, &nt, fields, vec![]).unwrap();

        let full = dir.join("full.csv");
        export_csv(&conn, &full, &ExportOptions::default()).unwrap();
        let full_text = fs::read_to_string(&full).unwrap();
        // 导出要源形态：`{{blank:2|提示文本}}` 是复习界面的遮罩写法，答案不在里面，
        // 拿它导出等于把填空内容写成了一片占位符
        assert!(
            full_text.contains("{{c1::答案::提示文本}}"),
            "完整导出正文：{full_text}"
        );
        assert!(full_text.contains("\\$x+y\\$"));
        assert!(full_text.contains("这段是解析"));
        assert!(full_text.contains("解析,备注") || full_text.contains("解析"));

        let lean = dir.join("lean.csv");
        let mut seen = Vec::new();
        export_csv_with(
            &conn,
            &lean,
            &ExportOptions { include_analysis: false, ..Default::default() },
            |label, done, total| seen.push((label.to_string(), done, total)),
        )
        .unwrap();
        let lean_text = fs::read_to_string(&lean).unwrap();
        assert!(
            lean_text.contains("{{c1::答案}}"),
            "提示没剥掉（应只留下答案）：{lean_text}"
        );
        assert!(lean_text.contains("〔公式〕"), "公式源码没剥掉：{lean_text}");
        assert!(!lean_text.contains("提示文本"));
        assert!(!lean_text.contains("\\$x+y\\$"));
        assert!(!lean_text.contains("这段是解析"), "解析字段还在：{lean_text}");
        assert!(!lean_text.contains("这段是备注"), "备注字段还在：{lean_text}");
        assert_eq!(seen.len(), 2);
        assert!(seen.iter().all(|(label, done, total)| label == "写入卡片" && done <= total));
        assert_eq!(seen.last().unwrap().1, 2);

        drop(conn);
        drop(db);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn export_preview_matches_real_export() {
        let full = export_preview(&ExportOptions::default());
        assert!(!full.loses_analysis);
        let answer = full.rows.iter().find(|r| r.label == "答案").unwrap();
        assert_eq!(answer.full, answer.exported);
        assert!(answer.full.contains("提示：v 恒定"));
        assert!(answer.full.contains("\\frac"));

        let lean = export_preview(&ExportOptions {
            include_analysis: false,
            ..Default::default()
        });
        assert!(lean.loses_analysis);
        let answer = lean.rows.iter().find(|r| r.label == "答案").unwrap();
        assert!(answer.full.contains("提示：v 恒定"));
        assert!(!answer.exported.contains("提示：v 恒定"));
        assert!(!answer.exported.contains("\\frac"));
        assert!(answer.exported.contains("{{c1::匀速直线运动}}"));
        let analysis = lean.rows.iter().find(|r| r.label == "解析").unwrap();
        assert_eq!(analysis.exported, "");
        assert!(analysis.full.contains("两边同除以"));
        let note = lean.rows.iter().find(|r| r.label == "备注").unwrap();
        assert_eq!(note.exported, "");

        // 纯文本档也视为会丢源码，前端据此提示
        let plain = export_preview(&ExportOptions {
            rich_text: false,
            ..Default::default()
        });
        assert!(plain.loses_analysis);
    }

    #[test]
    fn parse_cloud_time_both_formats() {
        // 2026-12-01 00:00:00 UTC = 1796083200 秒。两个格式都得回到同一个时刻
        let ms = 1_796_083_200_000i64;
        assert_eq!(
            parse_cloud_time("Tue, 01 Dec 2026 00:00:00 GMT"),
            Some(ms)
        );
        // 百度是东八区墙钟，同一时刻在字符串里是 08:00
        assert_eq!(parse_cloud_time("2026-12-01 08:00"), Some(ms));
        // 带秒的完整时间串（部分 WebDAV 服务器会给）
        assert_eq!(
            parse_cloud_time("Mon, 30 Mar 2026 12:30:45 GMT"),
            Some(days_from_civil(2026, 3, 30) * 86_400_000 + (12 * 3600 + 30 * 60 + 45) * 1000)
        );
        // 解析不了的原样 None，调用方当作「比不出来」处理
        assert_eq!(parse_cloud_time(""), None);
        assert_eq!(parse_cloud_time("garbage"), None);
    }
}
