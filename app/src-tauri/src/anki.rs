//! `.apkg`（Anki 牌组包）导入。
//!
//! 分工很明确：**本模块只负责「把 Anki 的东西摊成本程序认识的样子」**，
//! 之后一律交给 `importer` 的合并内核（去重指纹、卡组按名合并、整批一个事务）。
//!
//! ```text
//! .apkg(zip)
//!   ├ collection.anki2 / anki21  → SQLite（schema 11）
//!   │     col.models  → 题型（字段名、模板、是否 cloze）
//!   │     col.decks   → 卡组（名字用 :: 分层）
//!   │     notes       → 笔记（flds 用 \x1f 分隔）
//!   │     cards       → 卡片（nid / did / ord / queue）
//!   ├ media          → {"0":"cat.jpg", …} 数字文件名的映射
//!   └ 0,1,2…         → 媒体本体
//! ```
//!
//! 三条与「合并 JSON」不同的地方，也是本模块存在的理由：
//!
//! 1. **媒体要先落地**。Anki 的字段里是 `<img src="cat.jpg">`，本程序存
//!    `![alt](asset:<id>)`，所以必须先按内容哈希把图写进媒体库拿到 id，
//!    再改字段引用。媒体按内容寻址（id 由 sha256 推出），同一张图重复导入
//!    不会落第二份，预览与执行算出来的 id 也完全一致。
//! 2. **字段是 HTML**，要降维成 doc（见 `anki_html`）。
//! 3. **卡组是 `::` 路径**，要拆成父子层级；同一路径的卡组自动并成一个。
//!
//! 回滚：库在一个事务里，媒体在事务外。所以本模块自己记「这次新写了哪些
//! 文件」，任何一步失败（含提交失败）都把它们删掉，不留孤儿图。
//!
//! 只支持「支持旧版 Anki 版本」导出的包（`collection.anki2` / `anki21`，
//! schema 11）。新版 `collection.anki21b` 是 zstd + schema 18，模型和卡组
//! 存在 protobuf 里，这里明确拒绝并告诉用户怎么重新导出——猜着解析比拒绝更糟。

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

use rusqlite::{Connection, OpenFlags};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::anki_html;
use crate::guard;
use crate::importer::{self, Options, Outcome, Plan, Source};
use crate::media;

/// 包体积上限。再大就不是「牌组」，该考虑直接换库了
const MAX_BYTES: u64 = 1024 * 1024 * 1024;
/// zip 条目数上限（防「几万个空文件」把解包拖死）
const MAX_ENTRIES: usize = 20_000;
/// 解压后总大小上限（防 zip bomb）
const MAX_UNPACKED: u64 = 2 * 1024 * 1024 * 1024;
/// `media` 映射文件本身的上限
const MAX_MEDIA_MAP: usize = 32 * 1024 * 1024;
/// 卡组层级上限，与合并内核保持一致
const MAX_DEPTH: usize = 32;
/// 计划里显示的来源格式
const FORMAT: &str = "anki-apkg";

// ------------------------------------------------------------
// 媒体
// ------------------------------------------------------------

/// 包里的媒体怎么落到本机媒体库。
///
/// 不碰库，只在内存里算 id、记账；真正写盘由 [`MediaStore::flush`] 一次做，
/// 失败时 [`MediaStore::rollback`] 把这次写的全删掉。
/// agent 制卡稿包（`.zip`）也复用同一套：内容寻址、预检/执行 id 一致。
pub(crate) struct MediaStore {
    dir: PathBuf,
    /// 内容 sha256 → 本机已有的 asset id（导入前扫一遍媒体目录建起来）
    by_hash: HashMap<String, String>,
    /// 包里的文件名 → 解出来的临时文件
    by_name: HashMap<String, PathBuf>,
    by_lower: HashMap<String, PathBuf>,
    /// 这次解析过的名字 → id（`None` = 包里缺、不支持或坏图）
    cache: HashMap<String, Option<String>>,
    /// 待写盘（id, 临时文件）
    pending: Vec<(String, PathBuf)>,
    /// 已经写盘、失败时要删掉的文件
    created: Vec<PathBuf>,
    /// 本机原本没有、这次要新增的 id
    fresh: HashSet<String>,
    /// 命中了本机已有同内容文件的个数
    reused: usize,
    /// `media` 映射里的条目总数
    total: usize,
    /// 包里缺文件的名字
    missing: Vec<String>,
    /// 不是图片（音频、视频、PDF 等）的文件名
    unsupported: Vec<String>,
}

impl MediaStore {
    pub(crate) fn new(dir: &Path) -> Self {
        let mut by_hash = HashMap::new();
        // 先把本机已有媒体按内容建索引：别的地方粘贴进来的同名图用的是随机 uuid，
        // 只有比内容才知道是同一张。
        if let Ok(rd) = fs::read_dir(dir) {
            for entry in rd.flatten() {
                let name = entry.file_name().to_string_lossy().into_owned();
                if !media::is_safe_id(&name) {
                    continue;
                }
                if let Ok(bytes) = fs::read(entry.path()) {
                    by_hash.entry(sha256_hex(&bytes)).or_insert(name);
                }
            }
        }
        MediaStore {
            dir: dir.to_path_buf(),
            by_hash,
            by_name: HashMap::new(),
            by_lower: HashMap::new(),
            cache: HashMap::new(),
            pending: Vec::new(),
            created: Vec::new(),
            fresh: HashSet::new(),
            reused: 0,
            total: 0,
            missing: Vec::new(),
            unsupported: Vec::new(),
        }
    }

    /// 把包里 `media` 映射与解出来的文件对上号。
    pub(crate) fn index(&mut self, root: &Path, map: Vec<(String, String)>) {
        self.total = map.len();
        for (num, name) in map {
            let path = root.join(&num);
            if !path.is_file() {
                if !self.missing.contains(&name) {
                    self.missing.push(name);
                }
                continue;
            }
            self.by_lower
                .entry(name.to_lowercase())
                .or_insert_with(|| path.clone());
            self.by_name.insert(name, path);
        }
    }

    pub(crate) fn resolve(&mut self, name: &str) -> Option<String> {
        if let Some(hit) = self.cache.get(name) {
            return hit.clone();
        }
        let path = self
            .by_name
            .get(name)
            .or_else(|| self.by_lower.get(&name.to_lowercase()))
            .cloned();
        let out = path.and_then(|p| self.load(&p, name));
        self.cache.insert(name.to_string(), out.clone());
        out
    }

    fn load(&mut self, path: &Path, name: &str) -> Option<String> {
        let bytes = fs::read(path).ok()?;
        let Some(ext) = media::sniff_ext(&bytes) else {
            // 音频、视频、PDF：本程序的媒体库只收位图
            if !self.unsupported.contains(&name.to_string()) {
                self.unsupported.push(name.to_string());
            }
            return None;
        };
        if bytes.len() > media::MAX_BYTES {
            if !self.unsupported.contains(&name.to_string()) {
                self.unsupported.push(name.to_string());
            }
            return None;
        }
        let hash = sha256_hex(&bytes);
        if let Some(id) = self.by_hash.get(&hash) {
            self.reused += 1;
            return Some(id.clone());
        }
        // 内容寻址：id 只由内容决定。预览与执行算出同一个 id，
        // 同一张图第二次导入也直接命中，不会落第二份。
        let id = content_id(&hash, ext);
        self.by_hash.insert(hash, id.clone());
        self.fresh.insert(id.clone());
        self.pending.push((id.clone(), path.to_path_buf()));
        Some(id)
    }

    /// 执行时才会出现、但预检时还不在磁盘上的 id。
    pub(crate) fn assumed(&self) -> HashSet<String> {
        self.cache.values().flatten().cloned().collect()
    }

    pub(crate) fn flush(&mut self) -> Result<(), String> {
        fs::create_dir_all(&self.dir).map_err(|e| format!("建媒体目录失败：{e}"))?;
        // 先克隆一份清单，循环里还要往 created 里写
        let pending = std::mem::take(&mut self.pending);
        for (id, src) in pending {
            let dst = self.dir.join(&id);
            if dst.exists() {
                continue;
            }
            let bytes = fs::read(&src)
                .map_err(|e| format!("读包里的图 {} 失败：{e}", src.display()))?;
            if let Err(e) = fs::write(&dst, &bytes) {
                // 写一半失败：已经写的由调用方 rollback 清掉
                self.created.push(dst);
                return Err(format!("写入图片失败：{e}"));
            }
            self.created.push(dst);
        }
        Ok(())
    }

    /// 失败回滚：把这次新落的媒体文件删掉，别留孤儿图。
    pub(crate) fn rollback(&mut self) {
        for path in self.created.drain(..) {
            let _ = fs::remove_file(path);
        }
    }

    /// （成功解析的、要新增的、复用的、不支持的）四个计数，给预检 plan 用。
    /// 解析失败（包里缺、非图片）的条目不计入成功数。
    pub(crate) fn stats(&self) -> (usize, usize, usize, usize) {
        let resolved = self.cache.values().filter(|v| v.is_some()).count();
        (
            resolved,
            self.fresh.len(),
            self.reused,
            self.unsupported.len(),
        )
    }

    /// 这次真正落盘的文件数（执行完才有意义）
    pub(crate) fn created_count(&self) -> usize {
        self.created.len()
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

/// sha256 → 36 字符的伪 uuid（前 32 位十六进制按 8-4-4-4-12 断开）。
/// 只为了让 id 长得跟 `save_media` 生成的一致，走同一套校验。
fn content_id(hash_hex: &str, ext: &str) -> String {
    let h = hash_hex.as_bytes();
    let part = |a: usize, b: usize| String::from_utf8_lossy(&h[a..b]).into_owned();
    format!(
        "{}-{}-{}-{}-{}.{ext}",
        part(0, 8),
        part(8, 12),
        part(12, 16),
        part(16, 20),
        part(20, 32)
    )
}

// ------------------------------------------------------------
// 包
// ------------------------------------------------------------

/// 解包到临时目录的产物：库文件 + 媒体映射 + 媒体目录。
struct Pack {
    path: String,
    bytes: u64,
    db_path: PathBuf,
    media_root: PathBuf,
    media_map: Vec<(String, String)>,
    /// 只为持有临时目录：`Pack` 活着期间解出来的库和媒体不能被删
    _scratch: Scratch,
}

impl Pack {
    fn open(path: &Path) -> Result<Self, String> {
        let meta = fs::metadata(path).map_err(|e| format!("读不到文件 {}：{e}", path.display()))?;
        if meta.len() > MAX_BYTES {
            return Err(format!(
                "文件 {} MB，超过 {} MB 上限",
                meta.len() / 1024 / 1024,
                MAX_BYTES / 1024 / 1024
            ));
        }
        let bytes = meta.len();
        let file = fs::File::open(path).map_err(|e| format!("打开文件失败：{e}"))?;
        let mut zip = zip::ZipArchive::new(file)
            .map_err(|e| format!("不是有效的 .apkg（无法按 zip 打开）：{e}"))?;
        if zip.len() > MAX_ENTRIES {
            return Err(format!(
                "包里有 {} 个条目，超过 {MAX_ENTRIES} 上限，不像正常的 Anki 牌组",
                zip.len()
            ));
        }

        let scratch = Scratch::new("apkg")?;
        let media_root = scratch.path().join("media");
        fs::create_dir_all(&media_root).map_err(|e| format!("建临时目录失败：{e}"))?;

        let mut db_path: Option<PathBuf> = None;
        let mut media_map: Vec<(String, String)> = Vec::new();
        let mut saw_new_format = false;
        let mut unpacked: u64 = 0;

        for i in 0..zip.len() {
            let mut entry = zip
                .by_index(i)
                .map_err(|e| format!("读包内第 {} 个条目失败：{e}", i + 1))?;
            if entry.is_dir() {
                continue;
            }
            unpacked = unpacked.saturating_add(entry.size());
            if unpacked > MAX_UNPACKED {
                return Err("解压后体积超过 2 GB，拒收（不像正常的 Anki 牌组）".into());
            }
            let name = entry.name().to_string();
            let base = name
                .rsplit(['/', '\\'])
                .next()
                .unwrap_or(&name)
                .to_string();

            if base == "collection.anki21b" {
                saw_new_format = true;
                continue;
            }
            if base == "collection.anki21" || base == "collection.anki2" {
                // 两者都在时取 anki21（新版 Anki 优先读它）
                if db_path.is_none() || base == "collection.anki21" {
                    let p = scratch.path().join("collection.db");
                    let mut out =
                        fs::File::create(&p).map_err(|e| format!("写临时库失败：{e}"))?;
                    std::io::copy(&mut entry, &mut out)
                        .map_err(|e| format!("解出 collection 失败（包可能损坏）：{e}"))?;
                    db_path = Some(p);
                }
                continue;
            }
            if base == "media" {
                let mut buf = Vec::new();
                entry
                    .take((MAX_MEDIA_MAP + 1) as u64)
                    .read_to_end(&mut buf)
                    .map_err(|e| format!("读 media 映射失败：{e}"))?;
                if buf.len() > MAX_MEDIA_MAP {
                    return Err("media 映射文件超过 32 MB，拒收".into());
                }
                media_map = parse_media_map(&String::from_utf8_lossy(&buf));
                continue;
            }
            if !base.is_empty() && base.chars().all(|c| c.is_ascii_digit()) {
                let p = media_root.join(&base);
                let mut out = fs::File::create(&p)
                    .map_err(|e| format!("解出媒体文件 {base} 失败：{e}"))?;
                std::io::copy(&mut entry, &mut out)
                    .map_err(|e| format!("解出媒体文件 {base} 失败（包可能损坏）：{e}"))?;
            }
        }

        let Some(db_path) = db_path else {
            return Err(if saw_new_format {
                "这是新版 Anki 的导出格式（collection.anki21b）。请在 Anki 里导出时勾选\
                 「支持旧版 Anki 版本」，再拿新包导入"
                    .into()
            } else {
                "包里没有 collection.anki2 / collection.anki21，不是 Anki 导出的牌组".into()
            });
        };

        Ok(Pack {
            path: path.to_string_lossy().into_owned(),
            bytes,
            db_path,
            media_root,
            media_map,
            _scratch: scratch,
        })
    }

    /// 摊成合并内核认识的 `Source`。只读包、只算媒体 id，不写媒体库。
    fn lower(&self, store: &mut MediaStore) -> Result<Lowered, String> {
        store.index(&self.media_root, self.media_map.clone());

        let conn = Connection::open_with_flags(&self.db_path, OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(|e| format!("打开包里的 Anki 库失败：{e}"))?;

        // 先分清两种失败：库坏了，还是新版库结构。搞混会给出完全错误的建议
        // （让人去「重新导出」一个根本没坏的包，或反过来）。
        match conn.query_row("PRAGMA quick_check(1)", [], |r| r.get::<_, String>(0)) {
            Ok(v) if v == "ok" => {}
            Ok(v) => {
                return Err(format!(
                    "包里的 Anki 库损坏（{v}），读不出来。请在 Anki 里重新导出一次"
                ))
            }
            Err(e) => {
                return Err(format!(
                    "包里的 Anki 库损坏，读不出来（{e}）。请在 Anki 里重新导出一次"
                ))
            }
        }
        let has_col: i64 = conn
            .query_row(
                "SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name = 'col'",
                [],
                |r| r.get(0),
            )
            .unwrap_or(0);
        if has_col == 0 {
            return Err(
                "这个包的库结构不是旧版格式。请在 Anki 导出时勾选「支持旧版 Anki 版本」后重新导出"
                    .into(),
            );
        }

        let models_raw = cell_text(&conn, "SELECT models FROM col LIMIT 1")
            .map_err(|e| format!("读不出 Anki 的题型信息（{e}），包可能不完整"))?;
        let decks_raw = cell_text(&conn, "SELECT decks FROM col LIMIT 1")
            .map_err(|e| format!("读不出 Anki 的卡组信息（{e}），包可能不完整"))?;

        let models = parse_objects(&models_raw);
        let decks = parse_objects(&decks_raw);

        // ---- 卡组：:: 分层，路径本身当外部 id（同名自动并） ----
        let mut deck_rows: BTreeMap<String, (String, Option<String>)> = BTreeMap::new();
        let mut deck_by_id: HashMap<i64, String> = HashMap::new();
        for (key, value) in &decks {
            let id = value
                .get("id")
                .and_then(|v| v.as_i64())
                .or_else(|| key.parse::<i64>().ok())
                .unwrap_or(0);
            let name = value
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("未命名卡组");
            let ext = ensure_deck(name, &mut deck_rows);
            deck_by_id.insert(id, ext);
        }

        // ---- 题型 ----
        let mut note_rows: Vec<Value> = Vec::new();
        let mut model_of: HashMap<i64, Model> = HashMap::new();
        let mut note_ext_of: HashMap<i64, String> = HashMap::new();
        for (key, value) in &models {
            let mid = value
                .get("id")
                .and_then(|v| v.as_i64())
                .or_else(|| key.parse::<i64>().ok())
                .unwrap_or(0);
            let model = Model::from_json(value);
            let ext = format!("anki-note:{mid}");
            note_ext_of.insert(mid, ext.clone());
            note_rows.push(json!({
                "id": ext,
                "name": model.name,
                "type": if model.cloze { "CLOZE" } else { "QA" },
                "fields": model.fields.iter().enumerate()
                    .map(|(i, f)| json!({ "name": f, "order": i as i64 }))
                    .collect::<Vec<_>>(),
                "templates": model.templates.iter()
                    .map(|(name, front, back)| json!({
                        "name": name, "front": front, "back": back
                    }))
                    .collect::<Vec<_>>(),
            }));
            model_of.insert(mid, model);
        }

        // ---- 卡片：每张笔记只取 ord 最小的那张，定卡组、计多模板 ----
        let mut best: HashMap<i64, (i64, i64)> = HashMap::new(); // nid -> (ord, did)
        let mut card_count: HashMap<i64, usize> = HashMap::new();
        let mut suspended: HashMap<i64, bool> = HashMap::new(); // nid -> 有未暂停的卡
        {
            let mut stmt = conn
                .prepare("SELECT nid, did, ord, queue FROM cards")
                .map_err(|e| format!("读不出 Anki 的卡片表：{e}"))?;
            let rows = stmt
                .query_map([], |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, i64>(1)?,
                        r.get::<_, i64>(2)?,
                        r.get::<_, i64>(3)?,
                    ))
                })
                .map_err(|e| e.to_string())?;
            for row in rows {
                let (nid, did, ord, queue) = row.map_err(|e| e.to_string())?;
                *card_count.entry(nid).or_insert(0) += 1;
                let live = suspended.entry(nid).or_insert(false);
                if queue != -1 {
                    *live = true;
                }
                match best.get(&nid) {
                    Some((o, _)) if *o <= ord => {}
                    _ => {
                        best.insert(nid, (ord, did));
                    }
                }
            }
        }

        let multi_card_notes = card_count.values().filter(|n| **n > 1).count();
        let suspended_only = suspended.values().filter(|live| !**live).count();
        let mut without_cards = 0usize;
        // 模板数 > 1 的笔记：导入后会变成多张卡，报告里要说一声，
        // 否则用户会以为「导入的卡比预览里的多」。
        let mut multi_template_notes = 0usize;

        // ---- 笔记 ----
        let mut cards: Vec<Value> = Vec::new();
        let mut missing_images: Vec<String> = Vec::new();
        let mut field_mismatch: usize = 0;
        let mut unknown_model: usize = 0;
        {
            let mut stmt = conn
                .prepare("SELECT id, mid, tags, flds FROM notes")
                .map_err(|e| format!("读不出 Anki 的笔记表：{e}"))?;
            let rows = stmt
                .query_map([], |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, i64>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                    ))
                })
                .map_err(|e| e.to_string())?;
            for row in rows {
                let (nid, mid, tags_raw, flds) = row.map_err(|e| e.to_string())?;
                let Some(model) = model_of.get(&mid) else {
                    unknown_model += 1;
                    continue;
                };
                let Some((_, did)) = best.get(&nid) else {
                    without_cards += 1; // 没有卡的孤儿笔记
                    continue;
                };
                let mut values: Vec<&str> = flds.split('\u{1f}').collect();
                if values.len() != model.fields.len() {
                    field_mismatch += 1;
                    values.resize(model.fields.len(), "");
                }

                let mut fields = serde_json::Map::new();
                for (idx, name) in model.fields.iter().enumerate() {
                    let html = values.get(idx).copied().unwrap_or("");
                    // 填空组只在 cloze 题型里认：普通笔记里的 {{c1::}} 是字面量
                    let converted = anki_html::to_doc(html, model.cloze, &mut |file| {
                        store.resolve(file)
                    });
                    for name in converted.missing_images {
                        if !missing_images.contains(&name) {
                            missing_images.push(name);
                        }
                    }
                    fields.insert(name.clone(), converted.doc);
                }
                if model.templates.len() > 1 {
                    multi_template_notes += 1;
                }

                let deck_ext = deck_by_id
                    .get(did)
                    .cloned()
                    .unwrap_or_else(|| ensure_deck("未分组", &mut deck_rows));
                let note_ext = note_ext_of.get(&mid).cloned().unwrap_or_default();
                let tags: Vec<String> = tags_raw
                    .split_whitespace()
                    .map(|t| t.to_string())
                    .collect();

                cards.push(json!({
                    "id": format!("anki-card:{nid}"),
                    "deck_id": deck_ext,
                    "notetype_id": note_ext,
                    "fields": fields,
                    "tags": tags,
                    "config": {},
                }));
            }
        }

        // 空卡组也要算进「会新建几个」，但又不能把 Anki 自带的默认卡组也算进去：
        // 只算真的有笔记落进去的卡组（源里 decks 多几个空壳会虚报数字）。
        let used_decks: HashSet<String> = cards
            .iter()
            .filter_map(|c| c.get("deck_id").and_then(|v| v.as_str()))
            .map(|s| s.to_string())
            .collect();
        let mut keep_decks: HashSet<String> = HashSet::new();
        for ext in &used_decks {
            let mut cur = Some(ext.clone());
            while let Some(id) = cur {
                if !keep_decks.insert(id.clone()) {
                    break;
                }
                cur = deck_rows.get(&id).and_then(|(_, p)| p.clone());
            }
        }
        let decks: Vec<Value> = deck_rows
            .iter()
            .filter(|(ext, _)| keep_decks.contains(*ext))
            .map(|(ext, (name, parent))| {
                json!({ "id": ext, "name": name, "parent_id": parent })
            })
            .collect();

        let source = Source::from_parts(
            self.path.clone(),
            self.bytes,
            FORMAT.to_string(),
            guard::SCHEMA_VERSION,
            None,
            decks,
            note_rows,
            cards,
            Vec::new(),
        );

        Ok(Lowered {
            source,
            missing_images,
            multi_card_notes,
            multi_template_notes,
            suspended_only,
            without_cards,
            field_mismatch,
            unknown_model,
        })
    }
}

struct Lowered {
    source: Source,
    /// 字段里引用了、但包里没有的图片文件名
    missing_images: Vec<String>,
    /// Anki 里一张笔记对应多张卡（正反向 / 多模板）
    multi_card_notes: usize,
    /// 模板数 > 1 的笔记：导入后会生成多张卡
    multi_template_notes: usize,
    /// 所有卡都处于暂停状态（queue = -1）的笔记
    suspended_only: usize,
    without_cards: usize,
    field_mismatch: usize,
    unknown_model: usize,
}

struct Model {
    name: String,
    cloze: bool,
    fields: Vec<String>,
    /// (模板名, 正面, 背面)。每个 Anki 模板对应一个，数组下标就是 `template_ord`
    /// —— 正反向卡会在导入后生成两张独立的卡，复习进度互不影响。
    templates: Vec<(String, String, String)>,
}

impl Model {
    fn from_json(v: &Value) -> Self {
        let name = v
            .get("name")
            .and_then(|x| x.as_str())
            .unwrap_or("Anki 题型")
            .to_string();
        let cloze = v.get("type").and_then(|x| x.as_i64()).unwrap_or(0) == 1;

        let mut flds: Vec<(i64, String)> = v
            .get("flds")
            .and_then(|x| x.as_array())
            .map(|a| {
                a.iter()
                    .map(|f| {
                        (
                            f.get("ord").and_then(|o| o.as_i64()).unwrap_or(0),
                            f.get("name")
                                .and_then(|n| n.as_str())
                                .unwrap_or("字段")
                                .to_string(),
                        )
                    })
                    .collect()
            })
            .unwrap_or_default();
        flds.sort_by_key(|(ord, _)| *ord);
        let mut fields: Vec<String> = flds.into_iter().map(|(_, n)| n).collect();
        if fields.is_empty() {
            fields.push("内容".into());
        }

        let mut tmpls: Vec<(i64, Value)> = v
            .get("tmpls")
            .and_then(|x| x.as_array())
            .map(|a| {
                a.iter()
                    .map(|t| (t.get("ord").and_then(|o| o.as_i64()).unwrap_or(0), t.clone()))
                    .collect()
            })
            .unwrap_or_default();
        tmpls.sort_by_key(|(ord, _)| *ord);
        let templates = derive_templates(cloze, &fields, &tmpls);

        Model {
            name,
            cloze,
            fields,
            templates,
        }
    }
}

/// 把 Anki 的模板数组降维成本程序能渲染的 (名字, 正面, 背面)。
///
/// 每个模板都要保留：Anki 的「正反向」就是两个模板，丢掉第二个等于凭空少一半卡。
/// 填空题例外——本程序用 `{{cloze:字段}}` 自己逐组遮揭，多模板没有意义。
fn derive_templates(
    cloze: bool,
    fields: &[String],
    tmpls: &[(i64, Value)],
) -> Vec<(String, String, String)> {
    if cloze {
        // 填空题只能有一个正反面：`{{cloze:字段}}` 交给本程序的渲染器逐组遮
        let f = fields[0].clone();
        let name = tmpls
            .first()
            .and_then(|(_, t)| t.get("name"))
            .and_then(|n| n.as_str())
            .unwrap_or("Cloze")
            .to_string();
        return vec![(
            name,
            format!("{{{{cloze:{f}}}}}"),
            format!("{{{{cloze:{f}}}}}"),
        )];
    }

    let join = |list: &[String]| -> String {
        list.iter()
            .map(|f| format!("{{{{{f}}}}}"))
            .collect::<Vec<_>>()
            .join("\n\n")
    };

    let mut out: Vec<(String, String, String)> = Vec::new();
    for (_, t) in tmpls {
        let qfmt = t.get("qfmt").and_then(|x| x.as_str()).unwrap_or("");
        let afmt = t.get("afmt").and_then(|x| x.as_str()).unwrap_or("");
        let front = pick_fields(qfmt, fields, &[]);
        let front = if front.is_empty() {
            fields[..fields.len().saturating_sub(1).max(1)].to_vec()
        } else {
            front
        };
        let back = pick_fields(afmt, fields, &front);
        let back = if back.is_empty() {
            fields
                .iter()
                .filter(|f| !front.iter().any(|x| x == *f))
                .cloned()
                .collect::<Vec<_>>()
        } else {
            back
        };
        let back = if back.is_empty() {
            fields.to_vec()
        } else {
            back
        };
        let name = t
            .get("name")
            .and_then(|n| n.as_str())
            .unwrap_or("Card 1")
            .to_string();
        out.push((name, join(&front), join(&back)));
    }

    // 一个模板都解析不出来：至少给一张卡，别让笔记导入后凭空消失
    if out.is_empty() {
        out.push(("Card 1".into(), join(fields), join(fields)));
    }
    out
}

/// 模板里引用了哪些字段（按字段顺序，去重）。跳过 `FrontSide` / `Tags` 这类
/// Anki 内置占位符——本程序没有对应概念，硬塞会把卡片渲染成空白。
fn pick_fields(tpl: &str, fields: &[String], exclude: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut rest = tpl;
    while let Some(start) = rest.find("{{") {
        let after = &rest[start + 2..];
        let Some(end) = after.find("}}") else { break };
        let token = after[..end].trim();
        let key = token
            .strip_prefix("cloze:")
            .or_else(|| token.strip_prefix("text:"))
            .or_else(|| token.strip_prefix("hint:"))
            .unwrap_or(token)
            .trim_start_matches(['#', '^', '/'])
            .trim()
            .trim_end_matches('#')
            .trim_end_matches('/')
            .trim();
        if let Some(f) = fields.iter().find(|f| f.as_str() == key) {
            if !out.contains(f) && !exclude.contains(f) {
                out.push(f.clone());
            }
        }
        rest = &after[end + 2..];
    }
    out
}

/// 确保 `父::子::孙` 这条路径每一级都在，返回最深一级的外部 id。
fn ensure_deck(name: &str, rows: &mut BTreeMap<String, (String, Option<String>)>) -> String {
    let parts: Vec<&str> = name
        .split("::")
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .collect();
    if parts.is_empty() {
        let ext = "anki-deck:未分组".to_string();
        rows.entry(ext.clone())
            .or_insert_with(|| ("未分组".to_string(), None));
        return ext;
    }
    let mut acc = String::new();
    let mut parent: Option<String> = None;
    for part in parts.iter().take(MAX_DEPTH) {
        if acc.is_empty() {
            acc.push_str(part);
        } else {
            acc.push_str("::");
            acc.push_str(part);
        }
        let ext = format!("anki-deck:{acc}");
        rows.entry(ext.clone())
            .or_insert_with(|| (part.to_string(), parent.clone()));
        parent = Some(ext);
    }
    parent.unwrap_or_else(|| "anki-deck:未分组".to_string())
}

fn parse_objects(raw: &str) -> BTreeMap<String, Value> {
    serde_json::from_str::<BTreeMap<String, Value>>(raw).unwrap_or_default()
}

fn parse_media_map(raw: &str) -> Vec<(String, String)> {
    let Ok(Value::Object(map)) = serde_json::from_str::<Value>(raw) else {
        return Vec::new();
    };
    map.into_iter()
        .filter_map(|(k, v)| v.as_str().map(|s| (k, s.to_string())))
        .collect()
}

/// 单元格取文本：legacy 库里 `models`/`decks` 是 TEXT，个别工具会写成 BLOB。
fn cell_text(conn: &Connection, sql: &str) -> Result<String, String> {
    conn.query_row(sql, [], |r| {
        Ok(match r.get_ref(0)? {
            rusqlite::types::ValueRef::Text(t) => String::from_utf8_lossy(t).into_owned(),
            rusqlite::types::ValueRef::Blob(b) => String::from_utf8_lossy(b).into_owned(),
            _ => String::new(),
        })
    })
    .map_err(|e| e.to_string())
}

// ------------------------------------------------------------
// 对外：预检 / 导入
// ------------------------------------------------------------

/// 预检：解包、算媒体 id、跑一遍合并内核，不写库也不写媒体。
pub fn inspect(
    conn: &Connection,
    path: &Path,
    opt: Options,
    media_dir: &Path,
) -> Result<Outcome, String> {
    let pack = Pack::open(path)?;
    let mut store = MediaStore::new(media_dir);
    let low = pack.lower(&mut store)?;
    // Anki 的题型来自外部，同名不同字段时必须另建，不能复用后把内容清空
    let opt = Options {
        keep_duplicates: opt.keep_duplicates,
        strict_notetype: true,
        alias_suffix: "（Anki）",
    };
    let mut out = importer::inspect_with_media(conn, &low.source, opt, &store.assumed())?;
    decorate(&mut out, &low, &store);
    Ok(out)
}

/// 执行导入。库走一个事务，媒体写在事务外，失败时连媒体一起清掉。
pub fn import(
    conn: &Connection,
    path: &Path,
    opt: Options,
    media_dir: &Path,
) -> Result<Outcome, String> {
    let pack = Pack::open(path)?;
    let mut store = MediaStore::new(media_dir);
    let low = pack.lower(&mut store)?;
    let opt = Options {
        keep_duplicates: opt.keep_duplicates,
        strict_notetype: true,
        alias_suffix: "（Anki）",
    };

    // 先预检：结构问题在写任何东西之前就拦住
    let pre = importer::inspect_with_media(conn, &low.source, opt, &store.assumed())?;
    if !pre.plan.problems.is_empty() {
        return Err(pre.plan.problems.join("；"));
    }

    let mut out = if pre.plan.cards_new == 0 {
        // 一条都不会写：连图都别落盘
        pre
    } else {
        // 媒体先落盘：字段里的 asset id 已经算好，库里只存引用
        if let Err(e) = store.flush() {
            store.rollback();
            return Err(e);
        }
        let tx = match conn.unchecked_transaction() {
            Ok(tx) => tx,
            Err(e) => {
                store.rollback();
                return Err(format!("开事务失败：{e}"));
            }
        };
        let applied = importer::apply_with_media(&tx, &low.source, opt, &store.assumed());
        match applied {
            Ok(v) => match tx.commit() {
                Ok(()) => v,
                Err(e) => {
                    store.rollback();
                    return Err(format!("提交失败，已回滚：{e}"));
                }
            },
            Err(e) => {
                // Transaction 在这里 drop → 自动回滚；媒体也要跟着清
                drop(tx);
                store.rollback();
                return Err(e);
            }
        }
    };
    decorate(&mut out, &low, &store);
    out.report.media_added = store.created.len();
    out.report.media_reused = store.reused;
    Ok(out)
}

/// 补上「只有 Anki 来源才知道」的数字与提示。预检与执行走同一份，
/// 保证确认框里的数字与真正导进去的一致。
fn decorate(out: &mut Outcome, low: &Lowered, store: &MediaStore) {
    let plan: &mut Plan = &mut out.plan;
    // 只算「卡片真的引用到的」媒体：包里有但没人引用的文件本来就不会导入，
    // 算进总数只会让「新增 / 已有」加起来对不上
    plan.media_total = store.cache.len();
    plan.media_new = store.fresh.len();
    plan.media_reused = store.reused;
    plan.media_unsupported = store.unsupported.len();

    let mut notes: Vec<String> = Vec::new();
    if low.multi_template_notes > 0 {
        notes.push(format!(
            "{} 张笔记有多个模板（正反向等），已按模板各生成一张卡，复习进度彼此独立",
            low.multi_template_notes
        ));
    }
    if low.multi_card_notes > low.multi_template_notes {
        notes.push(format!(
            "{} 张笔记在 Anki 里的卡片数多于模板数（同一模板出多张卡），只按模板生成",
            low.multi_card_notes - low.multi_template_notes
        ));
    }
    if low.suspended_only > 0 {
        notes.push(format!(
            "{} 张笔记在 Anki 里处于暂停状态，导入后按普通新卡处理",
            low.suspended_only
        ));
    }
    if low.unknown_model > 0 {
        notes.push(format!(
            "{} 张笔记的题型在包里找不到定义，已跳过",
            low.unknown_model
        ));
    }
    if low.without_cards > 0 {
        notes.push(format!("{} 张笔记没有卡片，已跳过", low.without_cards));
    }
    if low.field_mismatch > 0 {
        notes.push(format!(
            "{} 张笔记的字段数与题型定义不一致，多出的内容被截掉、缺的留空",
            low.field_mismatch
        ));
    }
    if !store.unsupported.is_empty() {
        notes.push(format!(
            "{} 个音频/视频等非图片文件没有导入（本程序的媒体库只收图片）",
            store.unsupported.len()
        ));
    }
    if !store.missing.is_empty() {
        notes.push(format!(
            "media 清单里有 {} 个文件在包内缺失",
            store.missing.len()
        ));
    }
    if !low.missing_images.is_empty() {
        notes.push(format!(
            "字段里引用了 {} 张包里没有的图片，已用「［缺图：文件名］」占位",
            low.missing_images.len()
        ));
    }
    notes.push("Anki 的学习记录（复习历史）不导入，所有卡片从新卡开始".into());
    notes.push("上下标、颜色、字号、超链接、表格排版不在本程序的内容模型里，已拍平".into());
    for n in notes {
        if !plan.notes.contains(&n) {
            plan.notes.push(n);
        }
    }

    out.report.missing_media = low.missing_images.clone();
}

// ------------------------------------------------------------
// 临时目录
// ------------------------------------------------------------

/// 用完即删的临时目录。`.apkg` 与 agent 制卡稿包的解包共用。
pub(crate) struct Scratch(PathBuf);

impl Scratch {
    pub(crate) fn new(tag: &str) -> Result<Self, String> {
        let dir = std::env::temp_dir().join(format!("tiku-{tag}-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).map_err(|e| format!("建临时目录失败（{}）：{e}", dir.display()))?;
        Ok(Scratch(dir))
    }
    pub(crate) fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::Db;
    use serde_json::json;

    /// 1x1 PNG 的头，够魔数嗅探用
    const PNG: &[u8] = &[
        0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, b'I', b'H', b'D',
        b'R', 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00,
    ];

    fn temp_dir(tag: &str) -> crate::testutil::TempDir {
        crate::testutil::TempDir::new(&format!("tiku-{tag}"))
    }

    fn write_zip(out: &Path, files: &[(String, Vec<u8>)]) {
        use std::io::Write;
        use zip::write::SimpleFileOptions;
        let f = fs::File::create(out).unwrap();
        let mut zw = zip::ZipWriter::new(f);
        for (name, body) in files {
            zw.start_file(name.as_str(), SimpleFileOptions::default())
                .unwrap();
            zw.write_all(body).unwrap();
        }
        zw.finish().unwrap();
    }

    /// 一份最小的 legacy 牌组：两层卡组、一个两种字段的题型、两张笔记
    /// （其中一张有两个模板 → 多卡）、一张带图。
    fn build_pack(dir: &Path, with_media: bool) -> PathBuf {
        let db = dir.join("collection.anki2");
        {
            let conn = Connection::open(&db).unwrap();
            conn.execute_batch(
                "CREATE TABLE col (id integer primary key, models text, decks text);
                 CREATE TABLE notes (id integer primary key, mid integer, tags text, flds text);
                 CREATE TABLE cards (id integer primary key, nid integer, did integer,
                                     ord integer, queue integer);",
            )
            .unwrap();
            let models = json!({
                "100": {
                    "id": 100,
                    "name": "基础问答",
                    "type": 0,
                    "flds": [
                        { "name": "Front", "ord": 0 },
                        { "name": "Back", "ord": 1 }
                    ],
                    "tmpls": [{
                        "name": "Card 1",
                        "ord": 0,
                        "qfmt": "{{Front}}",
                        "afmt": "{{FrontSide}}<hr id=answer>{{Back}}"
                    }]
                }
            });
            let decks = json!({
                "1": { "id": 1, "name": "语言::英语" }
            });
            conn.execute(
                "INSERT INTO col (id, models, decks) VALUES (1, ?1, ?2)",
                rusqlite::params![models.to_string(), decks.to_string()],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO notes (id, mid, tags, flds) VALUES
                 (1001, 100, ' 数学 易错 ', '1+1 等于几？\u{1f}<b>2</b>'),
                 (1002, 100, '', '看图<img src=\"pic.png\">\u{1f}答案二')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO cards (id, nid, did, ord, queue) VALUES
                 (1, 1001, 1, 0, 0),
                 (2, 1001, 1, 1, 0),
                 (3, 1002, 1, 0, 0)",
                [],
            )
            .unwrap();
        }

        let mut files = vec![(
            "collection.anki2".to_string(),
            fs::read(&db).unwrap(),
        )];
        let media = if with_media {
            files.push(("0".to_string(), PNG.to_vec()));
            json!({ "0": "pic.png" })
        } else {
            // 清单里有、包里没有：走「缺图占位」分支
            json!({ "0": "pic.png" })
        };
        files.push(("media".to_string(), media.to_string().into_bytes()));

        let out = dir.join("deck.apkg");
        write_zip(&out, &files);
        out
    }

    fn cloze_pack(dir: &Path) -> PathBuf {
        let db = dir.join("cloze.anki2");
        {
            let conn = Connection::open(&db).unwrap();
            conn.execute_batch(
                "CREATE TABLE col (id integer primary key, models text, decks text);
                 CREATE TABLE notes (id integer primary key, mid integer, tags text, flds text);
                 CREATE TABLE cards (id integer primary key, nid integer, did integer,
                                     ord integer, queue integer);",
            )
            .unwrap();
            let models = json!({
                "200": {
                    "id": 200,
                    "name": "填空",
                    "type": 1,
                    "flds": [{ "name": "Text", "ord": 0 }],
                    "tmpls": [{
                        "name": "Cloze",
                        "ord": 0,
                        "qfmt": "{{cloze:Text}}",
                        "afmt": "{{cloze:Text}}"
                    }]
                }
            });
            let decks = json!({ "1": { "id": 1, "name": "资料分析" } });
            conn.execute(
                "INSERT INTO col (id, models, decks) VALUES (1, ?1, ?2)",
                rusqlite::params![models.to_string(), decks.to_string()],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO notes (id, mid, tags, flds) VALUES
                 (2001, 200, '', '比重差 {{c1::小于::符号}} 绝对值，增长率 {{c2::下降}}')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO cards (id, nid, did, ord, queue) VALUES (1, 2001, 1, 0, 0)",
                [],
            )
            .unwrap();
        }
        let out = dir.join("cloze.apkg");
        write_zip(
            &out,
            &[
                ("collection.anki2".to_string(), fs::read(&db).unwrap()),
                ("media".to_string(), b"{}".to_vec()),
            ],
        );
        out
    }

    fn count(conn: &Connection, sql: &str) -> i64 {
        conn.query_row(sql, [], |r| r.get(0)).unwrap()
    }

    fn media_files(dir: &Path) -> Vec<String> {
        fs::read_dir(dir)
            .map(|rd| {
                rd.flatten()
                    .map(|e| e.file_name().to_string_lossy().into_owned())
                    .collect()
            })
            .unwrap_or_default()
    }

    #[test]
    fn inspect_counts_decks_media_and_multi_template() {
        let dir = temp_dir("apkg-inspect");
        let pack = build_pack(&dir, true);
        let data = dir.join("data");
        let media = data.join("media");
        let db = Db::open(&data.join("tiku.db")).unwrap();
        let conn = db.0.lock().unwrap();

        let out = inspect(&conn, &pack, Options::default(), &media).unwrap();
        assert!(out.plan.problems.is_empty(), "{:?}", out.plan.problems);
        assert_eq!(out.plan.cards_new, 2);
        assert_eq!(out.plan.cards_total, 2);
        assert_eq!(out.plan.decks_new, 2, "「语言::英语」应拆成父子两层");
        assert_eq!(out.plan.notetypes_new, 1);
        assert_eq!(out.plan.media_total, 1);
        assert_eq!(out.plan.media_new, 1);
        assert_eq!(out.plan.media_reused, 0);
        // 包里 1 个模板却挂了 2 张卡——Anki 里不该出现，但真遇到要兜住并说明
        assert!(
            out.plan.notes.iter().any(|n| n.contains("多于模板数")),
            "{:?}",
            out.plan.notes
        );
        // 预检不能写库、不能写媒体
        assert_eq!(count(&conn, "SELECT count(*) FROM card"), 0);
        assert!(media_files(&media).is_empty());

        drop(conn);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn import_writes_cards_decks_and_media_once() {
        let dir = temp_dir("apkg-import");
        let pack = build_pack(&dir, true);
        let data = dir.join("data");
        let media = data.join("media");
        let db = Db::open(&data.join("tiku.db")).unwrap();
        let conn = db.0.lock().unwrap();

        let out = import(&conn, &pack, Options::default(), &media).unwrap();
        assert_eq!(out.report.cards_added, 2);
        assert_eq!(out.report.media_added, 1);
        assert_eq!(count(&conn, "SELECT count(*) FROM card"), 2);
        assert_eq!(count(&conn, "SELECT count(*) FROM deck WHERE deleted = 0"), 2);
        assert_eq!(media_files(&media).len(), 1);

        // 图确实被改成 image 节点，且能在媒体目录里找到
        let raw: String = conn
            .query_row(
                "SELECT fields FROM card WHERE fields LIKE '%\"image\"%' LIMIT 1",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let fields: Value = serde_json::from_str(&raw).unwrap();
        let id = fields["Front"]["content"][0]["content"][1]["attrs"]["asset"]
            .as_str()
            .unwrap_or_else(|| panic!("字段里没有图片节点：{raw}"))
            .to_string();
        assert!(media.join(&id).exists(), "媒体文件没落盘：{id}");

        // 卡组层级：子卡组的 path 以父卡组为前缀
        let ok: i64 = conn
            .query_row(
                "SELECT count(*) FROM deck c JOIN deck p ON c.parent_id = p.id
                  WHERE c.path LIKE p.path || '%'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(ok, 1);

        // 再导一次：内容全重复，媒体也不该再落一份
        let before = media_files(&media).len();
        let again = import(&conn, &pack, Options::default(), &media).unwrap();
        assert_eq!(again.report.cards_added, 0);
        assert_eq!(again.report.cards_skipped, 2);
        assert_eq!(again.plan.media_new, 0, "同一张图不该落第二份");
        assert_eq!(again.report.media_reused, 1);
        assert_eq!(media_files(&media).len(), before);

        drop(conn);
        let _ = fs::remove_dir_all(&dir);
    }

    /// 正反向卡：一个模型两个模板，导入后应该是两张卡、两条复习单元，
    /// 正反面各自按自己的模板渲染。这是 P1-8 之前做不到的事。
    #[test]
    fn two_templates_become_two_cards() {
        let dir = temp_dir("apkg-two-tpl");
        let db = dir.join("collection.anki2");
        {
            let conn = Connection::open(&db).unwrap();
            conn.execute_batch(
                "CREATE TABLE col (id integer primary key, models text, decks text);
                 CREATE TABLE notes (id integer primary key, mid integer, tags text, flds text);
                 CREATE TABLE cards (id integer primary key, nid integer, did integer,
                                     ord integer, queue integer);",
            )
            .unwrap();
            let models = json!({
                "200": {
                    "id": 200,
                    "name": "双向",
                    "type": 0,
                    "flds": [
                        { "name": "Front", "ord": 0 },
                        { "name": "Back", "ord": 1 }
                    ],
                    "tmpls": [
                        { "name": "正面", "ord": 0, "qfmt": "{{Front}}", "afmt": "{{Back}}" },
                        { "name": "反面", "ord": 1, "qfmt": "{{Back}}", "afmt": "{{Front}}" }
                    ]
                }
            });
            conn.execute(
                "INSERT INTO col (id, models, decks) VALUES (1, ?1, '{}')",
                rusqlite::params![models.to_string()],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO notes (id, mid, tags, flds) VALUES (2001, 200, '', '问\u{1f}答')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO cards (id, nid, did, ord, queue) VALUES
                 (1, 2001, 1, 0, 0),
                 (2, 2001, 1, 1, 0)",
                [],
            )
            .unwrap();
        }
        let mut files = vec![("collection.anki2".to_string(), fs::read(&db).unwrap())];
        files.push(("media".to_string(), b"{}".to_vec()));
        let pack = dir.join("two.apkg");
        write_zip(&pack, &files);

        let data = dir.join("data");
        let media = data.join("media");
        let db = Db::open(&data.join("tiku.db")).unwrap();
        let conn = db.0.lock().unwrap();

        let out = import(&conn, &pack, Options::default(), &media).unwrap();
        assert_eq!(out.report.cards_added, 1, "一张笔记");
        assert!(
            out.plan.notes.iter().any(|n| n.contains("按模板各生成一张卡")),
            "{:?}",
            out.plan.notes
        );

        let card_id: String = conn
            .query_row("SELECT id FROM card LIMIT 1", [], |r| r.get(0))
            .unwrap();
        let ords: Vec<i64> = {
            let mut stmt = conn
                .prepare("SELECT template_ord FROM review WHERE card_id = ?1 ORDER BY template_ord")
                .unwrap();
            stmt.query_map(rusqlite::params![card_id], |r| r.get(0))
                .unwrap()
                .collect::<rusqlite::Result<Vec<_>>>()
                .unwrap()
        };
        assert_eq!(ords, vec![0, 1], "两个模板各一条复习单元");

        // 队列里出两次，正反面确实不同
        let queue = crate::review::build_queue(
            &conn,
            None,
            crate::review::QueueMode::New,
        )
        .unwrap();
        assert_eq!(queue.len(), 2);
        let fwd = queue.iter().find(|q| q.template_ord == 0).unwrap();
        let rev = queue.iter().find(|q| q.template_ord == 1).unwrap();
        assert_ne!(fwd.front, rev.front, "正反向的正面不能一样");

        drop(conn);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn missing_media_becomes_placeholder_not_failure() {
        let dir = temp_dir("apkg-missing");
        let pack = build_pack(&dir, false);
        let data = dir.join("data");
        let media = data.join("media");
        let db = Db::open(&data.join("tiku.db")).unwrap();
        let conn = db.0.lock().unwrap();

        let out = import(&conn, &pack, Options::default(), &media).unwrap();
        assert_eq!(out.report.cards_added, 2, "缺图不该让整份导不进来");
        assert_eq!(out.plan.media_total, 1);
        assert_eq!(out.plan.media_new, 0);
        assert!(out.report.missing_media.contains(&"pic.png".to_string()));

        let raw: String = conn
            .query_row(
                "SELECT fields FROM card WHERE fields LIKE '%缺图%' LIMIT 1",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(raw.contains("［缺图：pic.png］"), "{raw}");

        drop(conn);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn cloze_note_maps_to_one_review_unit_per_group() {
        let dir = temp_dir("apkg-cloze");
        let pack = cloze_pack(&dir);
        let data = dir.join("data");
        let media = data.join("media");
        let db = Db::open(&data.join("tiku.db")).unwrap();
        let conn = db.0.lock().unwrap();

        import(&conn, &pack, Options::default(), &media).unwrap();
        let ty: String = conn
            .query_row(
                "SELECT n.type FROM card c JOIN notetype n ON n.id = c.notetype_id",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(ty, "CLOZE", "Anki 的 cloze 题型要映射成本程序的 CLOZE");
        assert_eq!(count(&conn, "SELECT count(*) FROM review WHERE cloze_gid = 1"), 1);
        assert_eq!(count(&conn, "SELECT count(*) FROM review WHERE cloze_gid = 2"), 1);
        assert_eq!(count(&conn, "SELECT count(*) FROM review WHERE cloze_gid = -1"), 0);

        // 模板必须用 {{cloze:字段}}，否则复习时不会遮空
        let tpl: String = conn
            .query_row(
                "SELECT n.templates FROM card c JOIN notetype n ON n.id = c.notetype_id",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(tpl.contains("{{cloze:Text}}"), "{tpl}");

        drop(conn);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn failure_rolls_back_media_too() {
        let dir = temp_dir("apkg-rollback");
        let pack = build_pack(&dir, true);
        let data = dir.join("data");
        let media = data.join("media");
        let db = Db::open(&data.join("tiku.db")).unwrap();
        let conn = db.0.lock().unwrap();

        // 让写库必然失败：媒体已经落盘，回滚时必须一并删掉
        conn.execute_batch("PRAGMA query_only=ON").unwrap();
        let err = import(&conn, &pack, Options::default(), &media).unwrap_err();
        assert!(!err.is_empty());
        assert!(
            media_files(&media).is_empty(),
            "回滚后不该留下孤儿图：{:?}",
            media_files(&media)
        );
        conn.execute_batch("PRAGMA query_only=OFF").unwrap();
        assert_eq!(count(&conn, "SELECT count(*) FROM card"), 0);

        drop(conn);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn corrupt_collection_says_damaged_not_new_format() {
        let dir = temp_dir("apkg-corrupt");
        let good = build_pack(&dir, true);
        let bad = dir.join("bad.apkg");
        {
            use std::io::Write;
            use zip::write::SimpleFileOptions;
            let mut zin = zip::ZipArchive::new(fs::File::open(&good).unwrap()).unwrap();
            let out = fs::File::create(&bad).unwrap();
            let mut zw = zip::ZipWriter::new(out);
            for i in 0..zin.len() {
                let mut e = zin.by_index(i).unwrap();
                let name = e.name().to_string();
                let mut buf = Vec::new();
                e.read_to_end(&mut buf).unwrap();
                if name == "collection.anki2" && buf.len() > 200 {
                    // 改坏页内容：sqlite 的头还在，但读表会报 malformed
                    for b in &mut buf[100..140] {
                        *b = b'X';
                    }
                }
                zw.start_file(name, SimpleFileOptions::default()).unwrap();
                zw.write_all(&buf).unwrap();
            }
            zw.finish().unwrap();
        }

        let data = dir.join("data");
        let db = Db::open(&data.join("tiku.db")).unwrap();
        let conn = db.0.lock().unwrap();
        let err = match inspect(&conn, &bad, Options::default(), &data.join("media")) {
            Ok(_) => panic!("坏库应当报错"),
            Err(e) => e,
        };
        assert!(err.contains("损坏"), "应明确指出包损坏而不是库结构问题：{err}");
        assert!(!err.contains("旧版 Anki"), "{err}");

        drop(conn);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn new_format_pack_is_rejected_with_hint() {
        let dir = temp_dir("apkg-new");
        let out = dir.join("new.apkg");
        write_zip(
            &out,
            &[
                ("collection.anki21b".to_string(), b"zstd-bytes".to_vec()),
                ("media".to_string(), b"{}".to_vec()),
            ],
        );
        let err = match Pack::open(&out) {
            Ok(_) => panic!("新版格式应当被拒绝"),
            Err(e) => e,
        };
        assert!(err.contains("旧版 Anki"), "{err}");
        let _ = fs::remove_dir_all(&dir);
    }
}
