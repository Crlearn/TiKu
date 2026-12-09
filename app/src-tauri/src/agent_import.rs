//! Agent 制卡稿导入：让网页版 agent（或人）按固定规则写一份 Markdown / JSON，
//! 一键并进当前库。
//!
//! 与其它导入的分工：
//!   - `.tiku` 整库替换、JSON 导出合并、`.apkg` —— 都搬「已有的库」；
//!   - CSV 向导 —— 人工逐列映射，适合表格；
//!   - 这里 —— 源头是「按规则生成的文字稿」，解析成卡片后摊成
//!     `importer::Source`，合并、去重、卡组按名合并、整批事务全部复用内核。
//!
//! 两种格式，内容等价，agent 任选：
//!   1. **Markdown 制卡稿**（`.md`）：标题约定切卡，agent 最顺手，人也能直接读改；
//!   2. **JSON 制卡稿**（`.json`，`"format": "tiku-agent"`）：结构严格，程序化产出首选。
//!
//! 规则全文见 `导入模板/AGENT-IMPORT.md`（可直接贴给网页版 agent）。
//!
//! 硬性取舍：
//!   - 结构性错误（不认识的标题、选项不足 2 个、字母重复）→ **整份拒收**，
//!     报错列出全部问题让 agent 改完再导，不产出半份坏卡；
//!   - 非致命问题（没写答案、填空没有 `{{c1::}}` 标记）→ 照常导入，
//!     提示进预检 `notes`，确认框里能看到。

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

use rusqlite::Connection;
use serde_json::{json, Value};

use crate::anki::{MediaStore, Scratch};
use crate::importer::{Options, Outcome, Source};

pub const FORMAT_MD: &str = "tiku-agent-md";
pub const FORMAT_JSON: &str = "tiku-agent-json";
/// 制卡稿是文字，20 MB 足够装几千道题；再大就不是「稿」了
const MAX_BYTES: u64 = 20 * 1024 * 1024;
/// 制卡稿包（zip 带图片）放宽：稿子 20 MB + 图片若干
const MAX_ZIP_BYTES: u64 = 150 * 1024 * 1024;
/// 解压后的总字节上限：防 zip 炸弹。制卡稿包只该放用到的题目图片。
const MAX_ZIP_UNPACKED: u64 = 512 * 1024 * 1024;
/// 条目数上限：正常一份作业的图片远小于这个数。
const MAX_ZIP_ENTRIES: usize = 2000;

const ALPHA: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ";

// ------------------------------------------------------------
// 内部草稿结构
// ------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum QKind {
    Choice,
    Cloze,
    Qa,
    Note,
}

impl QKind {
    fn json(self) -> &'static str {
        match self {
            QKind::Choice => "CHOICE",
            QKind::Cloze => "CLOZE",
            QKind::Qa => "QA",
            QKind::Note => "NOTE",
        }
    }
    fn ext_id(self) -> &'static str {
        match self {
            QKind::Choice => "nt-choice",
            QKind::Cloze => "nt-cloze",
            QKind::Qa => "nt-qa",
            QKind::Note => "nt-note",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CardKind {
    Simple(QKind),
    Material,
}

#[derive(Debug, Clone)]
struct DraftQuestion {
    kind: QKind,
    stem: String,
    /// 选项（字母, 正文）。字母只用于查重与排序，落库时按顺序写、不带字母前缀
    options: Vec<(char, String)>,
    answer: String,
    analysis: String,
    front: String,
    back: String,
}

#[derive(Debug, Clone)]
struct DraftCard {
    /// 卡组名字路径（`行测/资料分析`）。None 落到「导入」卡组
    deck: Option<String>,
    tags: Vec<String>,
    kind: CardKind,
    /// 材料组正文（KNOWLEDGE 的「内容」）
    material: String,
    /// Simple 卡恰好 1 道；Material 卡 0..n 道
    questions: Vec<DraftQuestion>,
}

/// 解析全程收集的问题 / 提示 / 图片占位数
#[derive(Default)]
struct Ctx {
    problems: Vec<String>,
    notes: Vec<String>,
    images: usize,
}

impl Ctx {
    fn note(&mut self, msg: String) {
        if !self.notes.contains(&msg) {
            self.notes.push(msg);
        }
    }
}

// ------------------------------------------------------------
// 入口
// ------------------------------------------------------------

/// 是 agent 制卡稿就解析成 [`Source`]，否则返回 `None`（调用方走原有 JSON / `.apkg` 读取）。
pub fn read_if_agent(path: &Path) -> Result<Option<Source>, String> {
    let ext = path
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    let is_agent = match ext.as_str() {
        "md" | "markdown" => true,
        "json" => {
            // 只看文件头：本程序自己的导出 format 是 tiku-json，不能被误伤
            let mut buf = vec![0u8; 4096];
            let n = fs::File::open(path)
                .and_then(|mut f| f.read(&mut buf))
                .map_err(|e| format!("读不到文件 {}：{e}", path.display()))?;
            let head: String = buf[..n]
                .iter()
                .filter(|b| !b.is_ascii_whitespace())
                .map(|b| *b as char)
                .collect();
            head.contains("\"format\":\"tiku-agent\"")
        }
        _ => false,
    };
    if !is_agent {
        return Ok(None);
    }
    Ok(Some(read_source(path)?))
}

/// 读制卡稿并解析成 Source。结构性问题直接报错，一份卡都不进库。
pub fn read_source(path: &Path) -> Result<Source, String> {
    let meta =
        fs::metadata(path).map_err(|e| format!("读不到文件 {}：{e}", path.display()))?;
    if meta.len() > MAX_BYTES {
        return Err(format!(
            "制卡稿 {} MB，超过 {} MB 上限",
            meta.len() / 1024 / 1024,
            MAX_BYTES / 1024 / 1024
        ));
    }
    let bytes = meta.len();
    let text =
        fs::read_to_string(path).map_err(|e| format!("读文件失败（不是 UTF-8 文本？）：{e}"))?;

    let ext = path
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    let mut ctx = Ctx::default();
    let (format, cards) = parse_by_ext(&text, &ext, &mut ctx);
    finish(cards, ctx, format, path, bytes)
}

fn parse_by_ext(text: &str, ext: &str, ctx: &mut Ctx) -> (&'static str, Vec<DraftCard>) {
    if ext == "json" {
        (FORMAT_JSON, parse_json(text, ctx))
    } else {
        (FORMAT_MD, parse_md(text, ctx))
    }
}

/// 解析收尾：结构性问题整份拒收（报错列出全部问题）；软提示进 notes。
fn finish(
    cards: Vec<DraftCard>,
    mut ctx: Ctx,
    format: &'static str,
    path: &Path,
    bytes: u64,
) -> Result<Source, String> {
    if cards.is_empty() && ctx.problems.is_empty() {
        ctx.problems.push("制卡稿里没有解析出任何卡片".to_string());
    }
    if !ctx.problems.is_empty() {
        return Err(format!(
            "制卡稿有问题（{} 处），全部改好后再导入：\n{}",
            ctx.problems.len(),
            ctx.problems
                .iter()
                .enumerate()
                .map(|(i, p)| format!("{}. {p}", i + 1))
                .collect::<Vec<_>>()
                .join("\n")
        ));
    }
    let mut notes = ctx.notes;
    if ctx.images > 0 {
        notes.push(format!(
            "制卡稿里的 {} 处图片链接已换成「〔图〕」占位——没找到对应图片，导入后在编辑器里补",
            ctx.images
        ));
    }
    Ok(build_source(&cards, format, path, bytes, notes))
}

// ------------------------------------------------------------
// 制卡稿包（zip，可带图片）
// ------------------------------------------------------------

/// `.zip` 制卡稿包预检：图片按内容哈希算好 asset id，跑一遍合并内核，不写库不写媒体。
/// 不是 `.zip` 返回 None（调用方走 md / JSON / 导出文件读取）。
pub fn inspect_zip(
    conn: &Connection,
    path: &Path,
    opt: Options,
    media_dir: &Path,
) -> Result<Option<Outcome>, String> {
    let Some(lowered) = lower_zip(path, media_dir)? else {
        return Ok(None);
    };
    let mut out =
        crate::importer::inspect_with_media(conn, &lowered.source, opt, &lowered.store.assumed())?;
    decorate_zip(&mut out, &lowered);
    Ok(Some(out))
}

/// `.zip` 制卡稿包导入。库走一个事务，媒体写在事务外；任何一步失败连媒体一起清。
pub fn import_zip(
    conn: &Connection,
    path: &Path,
    opt: Options,
    media_dir: &Path,
) -> Result<Option<Outcome>, String> {
    let Some(mut lowered) = lower_zip(path, media_dir)? else {
        return Ok(None);
    };
    // 先预检：致命问题在写任何东西之前就拦住
    let pre =
        crate::importer::inspect_with_media(conn, &lowered.source, opt, &lowered.store.assumed())?;
    if !pre.plan.problems.is_empty() {
        return Err(pre.plan.problems.join("；"));
    }

    let mut out = if pre.plan.cards_new == 0 {
        // 一条都不会写：连图都别落盘
        pre
    } else {
        // 媒体先落盘：字段里的 asset id 已经算好，库里只存引用
        if let Err(e) = lowered.store.flush() {
            lowered.store.rollback();
            return Err(e);
        }
        let tx = match conn.unchecked_transaction() {
            Ok(tx) => tx,
            Err(e) => {
                lowered.store.rollback();
                return Err(format!("开事务失败：{e}"));
            }
        };
        let applied = crate::importer::apply_with_media(
            &tx,
            &lowered.source,
            opt,
            &lowered.store.assumed(),
        );
        match applied {
            Ok(v) => match tx.commit() {
                Ok(()) => v,
                Err(e) => {
                    lowered.store.rollback();
                    return Err(format!("提交失败，已回滚：{e}"));
                }
            },
            Err(e) => {
                // Transaction 在这里 drop → 自动回滚；媒体也要跟着清
                drop(tx);
                lowered.store.rollback();
                return Err(e);
            }
        }
    };
    decorate_zip(&mut out, &lowered);
    out.report.media_added = lowered.store.created_count();
    out.report.media_reused = lowered.store.stats().2;
    Ok(Some(out))
}

/// lower_zip 的产物。Scratch 必须跟着返回：flush 要从临时目录读图片字节。
struct ZipLowered {
    source: Source,
    store: MediaStore,
    _scratch: Scratch,
}

/// 解 zip 制卡稿包：根目录找制卡稿（`.md` 或 tiku-agent JSON），图片解到临时目录
/// 建内容索引，稿子里的图片引用换成 `asset:id`，再按普通 md / JSON 解析。
/// 不是 `.zip` 返回 None；包里没有制卡稿或稿子有问题返回 Err。
fn lower_zip(
    path: &Path,
    media_dir: &Path,
) -> Result<Option<ZipLowered>, String> {
    let ext = path
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    if ext != "zip" {
        return Ok(None);
    }
    let meta =
        fs::metadata(path).map_err(|e| format!("读不到文件 {}：{e}", path.display()))?;
    if meta.len() > MAX_ZIP_BYTES {
        return Err(format!(
            "压缩包 {} MB，超过 {} MB 上限",
            meta.len() / 1024 / 1024,
            MAX_ZIP_BYTES / 1024 / 1024
        ));
    }
    let file = fs::File::open(path).map_err(|e| format!("打开文件失败：{e}"))?;
    let mut ar =
        zip::ZipArchive::new(file).map_err(|e| format!("打不开 zip（包可能损坏）：{e}"))?;
    if ar.is_empty() {
        return Err("压缩包是空的".to_string());
    }
    if ar.len() > MAX_ZIP_ENTRIES {
        return Err(format!(
            "压缩包里有 {} 个文件，超过 {} 个上限；只放制卡稿和题目图片",
            ar.len(),
            MAX_ZIP_ENTRIES
        ));
    }

    // 找根目录的制卡稿：一个根级 .md，或根级 JSON 且文件头是 tiku-agent 格式
    let mut doc_name: Option<String> = None;
    for i in 0..ar.len() {
        let name = match ar.by_index(i) {
            Ok(f) => f.name().to_string(),
            Err(_) => continue,
        };
        if name.ends_with('/') || name.contains('/') || name.contains('\\') {
            continue;
        }
        let low = name.to_lowercase();
        if low.ends_with(".md") || low.ends_with(".markdown") {
            doc_name = Some(name);
            break;
        }
        if low.ends_with(".json") {
            let mut f = match ar.by_index(i) {
                Ok(f) => f,
                Err(_) => continue,
            };
            let want = 4096usize.min(f.size() as usize);
            let mut buf = vec![0u8; want];
            let n = f.read(&mut buf).unwrap_or(0);
            let head: String = buf[..n]
                .iter()
                .filter(|b| !b.is_ascii_whitespace())
                .map(|b| *b as char)
                .collect();
            if head.contains("\"format\":\"tiku-agent\"") {
                doc_name = Some(name);
                break;
            }
        }
    }
    let doc_name = doc_name.ok_or_else(|| {
        "压缩包里没有制卡稿：要在根目录放一份 .md 制卡稿（或 format 为 tiku-agent 的 JSON），图片放子文件夹（如 images/）并用相对路径引用".to_string()
    })?;

    // 全部解到临时目录。enclosed_name 挡住路径穿越（../、绝对路径）
    let scratch = Scratch::new("agent-zip")?;
    let mut entries: Vec<String> = Vec::new();
    let mut unpacked: u64 = 0;
    for i in 0..ar.len() {
        let mut f = match ar.by_index(i) {
            Ok(f) => f,
            Err(_) => continue,
        };
        if f.is_dir() {
            continue;
        }
        let Some(rel) = f.enclosed_name() else {
            continue; // 可疑路径直接跳过
        };
        let name = f.name().to_string();
        let is_doc = name == doc_name;
        if is_doc && f.size() > MAX_BYTES {
            return Err(format!(
                "制卡稿 {} MB，超过 {} MB 上限",
                f.size() / 1024 / 1024,
                MAX_BYTES / 1024 / 1024
            ));
        }
        if !is_doc && f.size() > crate::media::MAX_BYTES as u64 {
            continue; // 超大的不是卡图，跳过；引用解析不到自然落「〔图〕」占位
        }
        unpacked += f.size();
        if unpacked > MAX_ZIP_UNPACKED {
            return Err(format!(
                "压缩包解压后超过 {} MB 上限，请只放用到的图片",
                MAX_ZIP_UNPACKED / 1024 / 1024
            ));
        }
        let dst = scratch.path().join(&rel);
        if let Some(parent) = dst.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("建临时目录失败：{e}"))?;
        }
        let mut bytes = Vec::with_capacity(f.size() as usize);
        f.read_to_end(&mut bytes)
            .map_err(|e| format!("解出 {name} 失败：{e}"))?;
        fs::write(&dst, &bytes).map_err(|e| format!("写临时文件失败：{e}"))?;
        if !is_doc {
            entries.push(name);
        }
    }

    // 媒体索引 + 图片引用重写（按 zip 内相对路径匹配）
    let mut store = MediaStore::new(media_dir);
    store.index(
        scratch.path(),
        entries
            .iter()
            .cloned()
            .zip(entries.iter().cloned())
            .collect(),
    );
    let doc_path = scratch.path().join(
        PathBuf::from(&doc_name),
    );
    let doc_text =
        fs::read_to_string(&doc_path).map_err(|e| format!("读制卡稿失败（不是 UTF-8？）：{e}"))?;
    let doc_text = rewrite_images(&doc_text, &mut store);

    let ext = doc_name
        .rsplit_once('.')
        .map(|(_, e)| e.to_lowercase())
        .unwrap_or_default();
    let mut ctx = Ctx::default();
    let (format, cards) = parse_by_ext(&doc_text, &ext, &mut ctx);
    let bytes = doc_text.len() as u64;
    let source = finish(cards, ctx, format, path, bytes)?;
    Ok(Some(ZipLowered {
        source,
        store,
        _scratch: scratch,
    }))
}

/// 把稿子里的图片引用 `![alt](路径)` 解析成 `asset:id`。`asset:`、网络链接原样
/// 留下（网络链接随后被 strip_images 换成占位——离线导入不联网抓图）；包里没有的
/// 引用也原样留下，同样落占位并计数。
fn rewrite_images(text: &str, store: &mut MediaStore) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'!' && i + 1 < bytes.len() && bytes[i + 1] == b'[' {
            if let Some(close) = text[i + 2..].find("](") {
                let after = i + 2 + close + 2;
                if let Some(end) = text[after..].find(')') {
                    let url = &text[after..after + end];
                    let t = url.trim();
                    let resolvable = !t.starts_with("asset:")
                        && !t.starts_with("http://")
                        && !t.starts_with("https://")
                        && !t.starts_with("data:");
                    if resolvable {
                        if let Some(id) = store.resolve(t) {
                            out.push_str(&text[i..after]);
                            out.push_str("asset:");
                            out.push_str(&id);
                            out.push(')');
                            i = after + end + 1;
                            continue;
                        }
                    }
                    out.push_str(&text[i..after + end + 1]);
                    i = after + end + 1;
                    continue;
                }
            }
        }
        let ch = text[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// 补上「只有制卡稿包才知道」的媒体数字与提示。预检与执行走同一份，
/// 保证确认框里的数字与真正导进去的一致。
fn decorate_zip(out: &mut Outcome, lowered: &ZipLowered) {
    let (total, new, reused, unsupported) = lowered.store.stats();
    let plan = &mut out.plan;
    plan.media_total = total;
    plan.media_new = new;
    plan.media_reused = reused;
    plan.media_unsupported = unsupported;
    if new > 0 || reused > 0 {
        plan.notes
            .push(format!("图片：新增 {new} 张，复用本机已有 {reused} 张（按内容去重）"));
    }
    if unsupported > 0 {
        plan.notes.push(format!(
            "{} 个非图片文件不导入（媒体库只收 PNG / JPEG / GIF / WebP / BMP）",
            unsupported
        ));
    }
}

// ------------------------------------------------------------
// 共用校验
// ------------------------------------------------------------

/// 40 字预览，报错里指认是哪张卡
fn preview(s: &str) -> String {
    let t = s.trim();
    if t.chars().count() > 40 {
        format!("{}…", t.chars().take(40).collect::<String>())
    } else {
        t.to_string()
    }
}

/// 答案是不是「选字母」型：只含 A–Z 与分隔符，且至少有一个字母
fn is_letter_answer(s: &str) -> bool {
    let has_letter = s.chars().any(|c| c.is_ascii_alphabetic());
    let only_letters_or_sep = s
        .chars()
        .all(|c| c.is_ascii_alphabetic() || matches!(c, ' ' | ',' | '，' | '、' | '/' | ';'));
    has_letter && only_letters_or_sep
}

/// 统一校验并收掉一张草稿卡。`label` 形如「第 3 行」/「第 2 张卡」。
#[allow(clippy::too_many_arguments)]
fn validate_question(
    kind: QKind,
    stem: String,
    options: Vec<(char, String)>,
    answer: String,
    analysis: String,
    front: String,
    back: String,
    label: &str,
    ctx: &mut Ctx,
) -> Option<DraftQuestion> {
    match kind {
        QKind::Choice => {
            if options.len() < 2 {
                ctx.problems.push(format!(
                    "{label}的选择题「{}」选项少于 2 个",
                    preview(&stem)
                ));
                return None;
            }
            let mut opts = options;
            opts.sort_by(|a, b| a.0.cmp(&b.0));
            for w in opts.windows(2) {
                if w[0].0 == w[1].0 {
                    ctx.problems.push(format!(
                        "{label}的选择题「{}」有重复的选项字母 {}",
                        preview(&stem),
                        w[0].0
                    ));
                    return None;
                }
            }
            if answer.trim().is_empty() {
                ctx.note(format!(
                    "{label}的选择题「{}」没有写答案，导入后需人工判分",
                    preview(&stem)
                ));
            } else if !is_letter_answer(&answer) {
                ctx.note(format!(
                    "{label}的选择题「{}」答案不是 A–Z 字母型（{}），导入后不会自动判对错",
                    preview(&stem),
                    answer.trim()
                ));
            }
            Some(DraftQuestion {
                kind,
                stem: strip_images(&stem, &mut ctx.images),
                options: opts
                    .into_iter()
                    .map(|(l, t)| (l, strip_images(&t, &mut ctx.images)))
                    .collect(),
                answer: answer.trim().to_string(),
                analysis: strip_images(&analysis, &mut ctx.images),
                front: String::new(),
                back: String::new(),
            })
        }
        QKind::Cloze => {
            if !stem.contains("{{c") {
                ctx.note(format!(
                    "{label}的填空「{}」没有 {{{{c1::答案}}}} 标记，导入后整段直接显示、不会遮盖答案",
                    preview(&stem)
                ));
            }
            Some(DraftQuestion {
                kind,
                stem: strip_images(&stem, &mut ctx.images),
                options: Vec::new(),
                answer: String::new(),
                analysis: strip_images(&analysis, &mut ctx.images),
                front: String::new(),
                back: String::new(),
            })
        }
        QKind::Qa => {
            if answer.trim().is_empty() {
                ctx.note(format!("{label}的问答「{}」没有写答案", preview(&stem)));
            }
            Some(DraftQuestion {
                kind,
                stem: strip_images(&stem, &mut ctx.images),
                options: Vec::new(),
                answer: strip_images(&answer, &mut ctx.images),
                analysis: strip_images(&analysis, &mut ctx.images),
                front: String::new(),
                back: String::new(),
            })
        }
        QKind::Note => {
            if back.trim().is_empty() {
                ctx.problems
                    .push(format!("{label}的正反面卡「{}」缺少 背：", preview(&front)));
                return None;
            }
            Some(DraftQuestion {
                kind,
                stem: String::new(),
                options: Vec::new(),
                answer: String::new(),
                analysis: strip_images(&analysis, &mut ctx.images),
                front: strip_images(&front, &mut ctx.images),
                back: strip_images(&back, &mut ctx.images),
            })
        }
    }
}

// ------------------------------------------------------------
// Markdown 制卡稿
// ------------------------------------------------------------

#[derive(PartialEq, Clone, Copy)]
enum Field {
    None,
    Stem,
    Front,
    Answer,
    Analysis,
    Back,
}

impl Field {
    /// 提示文案里用的字段名
    fn name(self) -> &'static str {
        match self {
            Field::None => "",
            Field::Stem => "题干",
            Field::Front => "正面",
            Field::Answer => "答案",
            Field::Analysis => "解析",
            Field::Back => "背",
        }
    }
}

/// 一张卡（或一道小题）正在积累的正文
struct Body {
    stem: String,
    options: Vec<(char, String)>,
    answer: String,
    analysis: String,
    front: String,
    back: String,
    /// 普通文本行当前往哪个字段追加
    open: Field,
    /// 没有明确指向时的兜底字段（Note 卡是正面，其余是题干）
    default_field: Field,
    pending_nl: bool,
}

impl Body {
    fn for_kind(kind: QKind, initial: &str) -> Self {
        let default_field = if kind == QKind::Note {
            Field::Front
        } else {
            Field::Stem
        };
        let mut b = Body {
            stem: String::new(),
            options: Vec::new(),
            answer: String::new(),
            analysis: String::new(),
            front: String::new(),
            back: String::new(),
            open: default_field,
            default_field,
            pending_nl: false,
        };
        if !initial.is_empty() {
            b.put(default_field, initial);
        }
        b
    }

    fn put(&mut self, field: Field, text: &str) {
        if text.is_empty() {
            return;
        }
        let buf = match field {
            Field::Stem => &mut self.stem,
            Field::Front => &mut self.front,
            Field::Answer => &mut self.answer,
            Field::Analysis => &mut self.analysis,
            Field::Back => &mut self.back,
            Field::None => return,
        };
        if !buf.is_empty() && self.pending_nl {
            buf.push('\n');
        }
        self.pending_nl = false;
        buf.push_str(text);
    }

    fn dirty(&self) -> bool {
        !self.stem.is_empty()
            || !self.options.is_empty()
            || !self.answer.is_empty()
            || !self.analysis.is_empty()
            || !self.front.is_empty()
            || !self.back.is_empty()
    }
}

/// 普通文本行 / 字段行 / 选项行喂进正在积累的卡
fn feed_line(b: &mut Body, line: &str) {
    let t = line.trim_end();
    if t.trim().is_empty() {
        if b.dirty() {
            b.pending_nl = true;
        }
        return;
    }
    if let Some((letter, text)) = option_of(t) {
        b.options.push((letter, text));
        b.open = Field::None;
        return;
    }
    if let Some((field, rest)) = key_of(t) {
        b.open = field;
        b.put(field, &rest);
        return;
    }
    match b.open {
        Field::None => {
            // 选项后面接着的散文行：续到最近一个选项上（用空格接，别断行——
            // 选项字段按行拆选项，多一行就多出一个假选项）
            if let Some(last) = b.options.last_mut() {
                if !last.1.is_empty() {
                    last.1.push(' ');
                }
                last.1.push_str(t.trim());
            } else {
                b.open = b.default_field;
                b.put(b.default_field, t.trim());
            }
        }
        f => b.put(f, t.trim()),
    }
}

/// 选项行：`A. xxx` / `B、xxx` / `（C）xxx` / `D) xxx`，空格分隔的 `A xxx` 只在短行认
fn option_of(line: &str) -> Option<(char, String)> {
    let t = line.trim_start();
    let mut chars = t.chars();
    let first = chars.next()?;
    let (letter, after): (char, &str) = if first == '(' || first == '（' {
        let l = chars.next()?;
        if !l.is_ascii_alphabetic() {
            return None;
        }
        let close = chars.next()?;
        if close != ')' && close != '）' {
            return None;
        }
        (l.to_ascii_uppercase(), chars.as_str())
    } else if first.is_ascii_alphabetic() {
        (first.to_ascii_uppercase(), chars.as_str())
    } else {
        return None;
    };
    if !('A'..='Z').contains(&letter) {
        return None;
    }
    let rest = after.trim_start();
    if rest.is_empty() {
        return None;
    }
    let body = if first == '(' || first == '（' {
        // （A）后面直接跟正文
        rest
    } else {
        let sep = rest.chars().next().unwrap();
        if matches!(sep, '.' | '．' | '、' | ':' | '：' | ')' | '）' | ',' | '，') {
            rest[sep.len_utf8()..].trim()
        } else if sep.is_whitespace() && line.chars().count() <= 80 {
            rest.trim()
        } else {
            return None;
        }
    };
    if body.is_empty() {
        None
    } else {
        Some((letter, body.to_string()))
    }
}

/// 卡内字段行：`答案：B` / `解析：……` / `背：……`（必须有分隔符，否则当正文）
fn key_of(line: &str) -> Option<(Field, String)> {
    const CANDIDATES: [(&str, Field); 6] = [
        ("正确答案", Field::Answer),
        ("参考答案", Field::Answer),
        ("答案", Field::Answer),
        ("答", Field::Answer),
        ("解析", Field::Analysis),
        ("背面", Field::Back),
    ];
    for (name, field) in CANDIDATES {
        if let Some(rest) = line.strip_prefix(name) {
            let rest = rest.trim_start();
            let after = match rest.strip_prefix('：').or_else(|| rest.strip_prefix(':')) {
                Some(r) => r.trim(),
                None => continue,
            };
            return Some((field, after.to_string()));
        }
    }
    // 「背：」单字放最后，避免吃掉「背面」
    if let Some(rest) = line.strip_prefix("背") {
        let rest = rest.trim_start();
        if let Some(after) = rest.strip_prefix('：').or_else(|| rest.strip_prefix(':')) {
            return Some((Field::Back, after.trim().to_string()));
        }
    }
    None
}

/// `## 选：题干` → （标题层级, 「选」, 「题干」）；没有冒号返回 None（不认识的标题）
fn split_kv(rest: &str) -> Option<(String, String)> {
    let (i, colon) = rest
        .char_indices()
        .find(|(_, c)| *c == '：' || *c == ':')?;
    let key = rest[..i].trim();
    if key.is_empty() {
        return None;
    }
    Some((key.to_string(), rest[i + colon.len_utf8()..].trim().to_string()))
}

enum KeyKind {
    Material,
    Q(QKind),
}

/// 标题关键字 → 卡片种类。只认精确词，别做前缀匹配（「问题」和「问题背景」差很远）
fn kind_key(key: &str) -> Option<KeyKind> {
    match key {
        "材料" | "材料组" | "一带多" | "知识卡" => Some(KeyKind::Material),
        "问" | "问题" | "问答" | "简答" | "问答题" => Some(KeyKind::Q(QKind::Qa)),
        "选" | "选择" | "选择题" | "单选" | "多选" => Some(KeyKind::Q(QKind::Choice)),
        "填" | "填空" | "填空题" => Some(KeyKind::Q(QKind::Cloze)),
        "正" | "正面" | "正反面" | "两面" => Some(KeyKind::Q(QKind::Note)),
        _ => None,
    }
}

struct OpenMaterial {
    line: usize,
    deck: Option<String>,
    tags: Vec<String>,
    text: String,
    pending: bool,
    q: Option<(QKind, usize, Body)>,
    questions: Vec<DraftQuestion>,
}

fn parse_md(text: &str, ctx: &mut Ctx) -> Vec<DraftCard> {
    let mut deck: Option<String> = None;
    let mut tags: Vec<String> = Vec::new();
    let mut out: Vec<DraftCard> = Vec::new();
    // (kind, 起始行, body, deck 快照, tags 快照)
    let mut open_card: Option<(QKind, usize, Body, Option<String>, Vec<String>)> = None;
    let mut open_mat: Option<OpenMaterial> = None;

    macro_rules! close_card {
        () => {
            if let Some((kind, line, body, d, t)) = open_card.take() {
                if let Some(q) = validate_question(
                    kind,
                    body.stem,
                    body.options,
                    body.answer,
                    body.analysis,
                    body.front,
                    body.back,
                    &format!("第 {line} 行"),
                    ctx,
                ) {
                    out.push(DraftCard {
                        deck: d,
                        tags: t,
                        kind: CardKind::Simple(kind),
                        material: String::new(),
                        questions: vec![q],
                    });
                }
            }
        };
    }
    macro_rules! close_material {
        () => {
            if let Some(mut m) = open_mat.take() {
                if let Some((kind, line, body)) = m.q.take() {
                    if kind == QKind::Note {
                        ctx.problems.push(format!(
                            "第 {line} 行：材料组的小题不支持正反面卡，只收 选择 / 填空 / 问答"
                        ));
                    } else if let Some(q) = validate_question(
                        kind,
                        body.stem,
                        body.options,
                        body.answer,
                        body.analysis,
                        body.front,
                        body.back,
                        &format!("第 {line} 行"),
                        ctx,
                    ) {
                        m.questions.push(q);
                    }
                }
                let line = m.line;
                if m.questions.is_empty() {
                    ctx.note(format!(
                        "第 {line} 行开始的材料组没有小题（### 问 / 选 / 填），导入后只显示材料正文、不会进入材料模式"
                    ));
                }
                out.push(DraftCard {
                    deck: m.deck,
                    tags: m.tags,
                    kind: CardKind::Material,
                    material: strip_images(&m.text, &mut ctx.images),
                    questions: m.questions,
                });
            }
        };
    }

    for (idx, raw) in text.lines().enumerate() {
        let line = raw.trim_end_matches('\r');
        let lineno = idx + 1;
        let t = line.trim();

        let hashes = t.chars().take_while(|&c| c == '#').count();
        if hashes >= 1 && hashes <= 4 {
            let rest = t[hashes..].trim();
            if hashes == 1 {
                // 顶层指令：# 卡组：… / # 标签：…
                match split_kv(rest) {
                    Some((key, val)) if key == "卡组" || key == "牌组" || key == "deck" => {
                        deck = Some(val);
                    }
                    Some((key, val)) if key == "标签" || key == "tags" => {
                        tags = split_tags(&val);
                    }
                    _ => ctx.note(format!(
                        "第 {lineno} 行：顶层标题「#{rest}」不是「# 卡组：」或「# 标签：」，已忽略"
                    )),
                }
                continue;
            }
            // 2–4 级标题：卡片 / 材料组 / 小题
            let Some((key, val)) = split_kv(rest) else {
                ctx.problems.push(format!(
                    "第 {lineno} 行：标题「{t}」不认识。卡片标题要写成「## 问：…」「## 选：…」「## 填：…」「## 正：…」或「## 材料：…」"
                ));
                continue;
            };
            match kind_key(&key) {
                None => ctx.problems.push(format!(
                    "第 {lineno} 行：标题「{t}」不认识。小标题只认 问 / 选 / 填 / 正 / 材料"
                )),
                Some(KeyKind::Material) => {
                    close_card!();
                    close_material!();
                    open_mat = Some(OpenMaterial {
                        line: lineno,
                        deck: deck.clone(),
                        tags: tags.clone(),
                        text: val,
                        pending: false,
                        q: None,
                        questions: Vec::new(),
                    });
                }
                Some(KeyKind::Q(kind)) => {
                    // 只有 ###（及更深）才是材料组的小题；## 永远结束材料组，另起一张独立卡。
                    if hashes >= 3 {
                        if let Some(m) = open_mat.as_mut() {
                            if let Some((k, ln, body)) = m.q.take() {
                                if k == QKind::Note {
                                    ctx.problems.push(format!(
                                        "第 {ln} 行：材料组的小题不支持正反面卡，只收 选择 / 填空 / 问答"
                                    ));
                                } else if let Some(q) = validate_question(
                                    k,
                                    body.stem,
                                    body.options,
                                    body.answer,
                                    body.analysis,
                                    body.front,
                                    body.back,
                                    &format!("第 {ln} 行"),
                                    ctx,
                                ) {
                                    m.questions.push(q);
                                }
                            }
                            m.q = Some((kind, lineno, Body::for_kind(kind, &val)));
                            continue;
                        }
                    }
                    close_card!();
                    close_material!();
                    open_card = Some((
                        kind,
                        lineno,
                        Body::for_kind(kind, &val),
                        deck.clone(),
                        tags.clone(),
                    ));
                }
            }
            continue;
        }

        // 正文行：优先给正在积累的小题，其次材料正文，其次独立卡
        if let Some(m) = open_mat.as_mut() {
            if let Some((_, _, body)) = m.q.as_mut() {
                feed_line(body, line);
            } else {
                let tt = line.trim();
                if tt.is_empty() {
                    if !m.text.is_empty() {
                        m.pending = true;
                    }
                } else if option_of(tt).is_some() {
                    ctx.note(format!(
                        "第 {lineno} 行：材料正文里出现了选项行——材料组的小题要先写「### 选：题干」，选项紧跟在小题标题后面"
                    ));
                } else if let Some((key, _)) = key_of(tt) {
                    ctx.note(format!(
                        "第 {lineno} 行：材料正文里出现了「{}：」，这是小题字段——先写「### 问：」等小题标题再写内容",
                        key.name()
                    ));
                } else {
                    if !m.text.is_empty() && m.pending {
                        m.text.push('\n');
                    }
                    m.pending = false;
                    m.text.push_str(tt);
                }
            }
            continue;
        }
        if let Some((_, _, body, _, _)) = open_card.as_mut() {
            feed_line(body, line);
            continue;
        }
        if !t.is_empty() {
            ctx.note(format!(
                "第 {lineno} 行：「{}」不在任何卡片里，已忽略（卡片从「## 问：」等标题开始）",
                preview(t)
            ));
        }
    }

    close_card!();
    close_material!();
    out
}

fn split_tags(s: &str) -> Vec<String> {
    s.split(['、', '，', ',', ' ', '\u{3000}', ';', '；', '/'])
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
        .collect()
}

// ------------------------------------------------------------
// JSON 制卡稿
// ------------------------------------------------------------

fn jstr(v: &Value) -> Option<String> {
    v.as_str()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn pick_str(row: &Value, names: &[&str]) -> Option<String> {
    names.iter().find_map(|n| row.get(*n).and_then(jstr))
}

fn pick_options(row: &Value) -> Vec<String> {
    let raw = row.get("options").or_else(|| row.get("选项"));
    let lines: Vec<String> = match raw {
        Some(Value::Array(a)) => a
            .iter()
            .filter_map(jstr)
            .collect(),
        Some(Value::String(s)) => s
            .split('\n')
            .map(|l| l.trim().to_string())
            .filter(|l| !l.is_empty())
            .collect(),
        _ => Vec::new(),
    };
    // 去掉与位置一致的字母前缀（A、B、C…）：落库按顺序存，字母由位置决定。
    // 前缀字母跟位置对不上就原样保留——顺序错了该由 agent 改，不该静默重排。
    lines
        .into_iter()
        .enumerate()
        .map(|(i, s)| {
            let letter = ALPHA.get(i).map(|b| *b as char).unwrap_or('A');
            strip_position_prefix(&s, letter)
        })
        .collect()
}

fn strip_position_prefix(s: &str, letter: char) -> String {
    let t = s.trim_start();
    let mut chars = t.chars();
    let Some(first) = chars.next() else {
        return s.to_string();
    };
    let rest = if first == '(' || first == '（' {
        let Some(l) = chars.next() else {
            return t.to_string();
        };
        if !l.eq_ignore_ascii_case(&letter) {
            return t.to_string();
        }
        let Some(close) = chars.next() else {
            return t.to_string();
        };
        if close != ')' && close != '）' {
            return t.to_string();
        }
        chars.as_str()
    } else if first.eq_ignore_ascii_case(&letter) {
        chars.as_str()
    } else {
        return t.to_string();
    };
    let rest = rest.trim_start();
    match rest.chars().next() {
        Some(c) if matches!(c, '.' | '．' | '、' | ':' | '：' | ')' | '）' | ',' | '，') => {
            rest[c.len_utf8()..].trim().to_string()
        }
        _ => rest.to_string(),
    }
}

fn split_tags_value(v: &Value) -> Vec<String> {
    match v {
        Value::Array(a) => a.iter().filter_map(jstr).collect(),
        Value::String(s) => split_tags(s),
        _ => Vec::new(),
    }
}

/// kind 关键字 → 统一记号
fn norm_kind(s: &str) -> Option<CardKind> {
    let k = s.trim().to_ascii_lowercase();
    match k.as_str() {
        "material" | "knowledge" | "group" | "材料" | "材料组" | "一带多" | "知识卡" => {
            Some(CardKind::Material)
        }
        "qa" | "question" | "问答" | "简答" | "问答题" => Some(CardKind::Simple(QKind::Qa)),
        "choice" | "单选" | "多选" | "选择" | "选择题" => Some(CardKind::Simple(QKind::Choice)),
        "cloze" | "blank" | "填空" | "填空题" => Some(CardKind::Simple(QKind::Cloze)),
        "note" | "basic" | "正反面" | "两面" => Some(CardKind::Simple(QKind::Note)),
        _ => None,
    }
}

fn parse_json(text: &str, ctx: &mut Ctx) -> Vec<DraftCard> {
    let doc: Value = match serde_json::from_str(text) {
        Ok(d) => d,
        Err(e) => {
            ctx.problems.push(format!("不是合法的 JSON：{e}"));
            return Vec::new();
        }
    };
    let obj = match doc.as_object() {
        Some(o) => o,
        None => {
            ctx.problems.push("制卡稿顶层必须是 JSON 对象".to_string());
            return Vec::new();
        }
    };
    let fmt = obj.get("format").and_then(|v| v.as_str()).unwrap_or("");
    if fmt != "tiku-agent" {
        ctx.problems
            .push(format!("format 应为 \"tiku-agent\"，现在是「{fmt}」"));
    }
    // 版本：现在只有 1。未来格式变了，agent 在稿子里声明 version，旧程序能明确拒绝
    // 而不是解析出错位的卡。缺省按 1 处理；写了就必须是正整数。
    let ver = match obj.get("version") {
        None => 1,
        Some(v) => match v.as_i64() {
            Some(n) if n >= 1 => n,
            _ => {
                ctx.problems.push(
                    "version 必须是正整数（当前规范为 1），写成 \"1\" 这种字符串也不算"
                        .to_string(),
                );
                1
            }
        },
    };
    if ver > 1 {
        ctx.problems.push(format!(
            "制卡稿版本 version={ver}，本程序只认到 1；请让 agent 按 v1 规范重新生成，或先升级本程序"
        ));
    }
    let rows = match obj
        .get("cards")
        .or_else(|| obj.get("题卡"))
        .and_then(|v| v.as_array())
    {
        Some(r) => r,
        None => {
            ctx.problems.push("缺少 cards 数组".to_string());
            return Vec::new();
        }
    };

    let mut out = Vec::new();
    let mut no_deck = 0usize;
    for (i, row) in rows.iter().enumerate() {
        let no = i + 1;
        let label = format!("第 {no} 张卡");
        let deck = pick_str(row, &["deck", "卡组", "card_group", "group"]);
        if deck.is_none() {
            no_deck += 1;
        }
        let tags = row
            .get("tags")
            .or_else(|| row.get("标签"))
            .map(split_tags_value)
            .unwrap_or_default();

        let stem = pick_str(row, &["stem", "question", "题干", "问题", "题目", "text"]);
        let content = pick_str(row, &["content", "内容"]);
        let material = pick_str(row, &["material", "材料", "正文"]);
        let front = pick_str(row, &["front", "正面"]).unwrap_or_default();
        let back = pick_str(row, &["back", "背面"]).unwrap_or_default();
        let options = pick_options(row);

        let kind = match pick_str(row, &["kind", "type", "题型"])
            .and_then(|s| norm_kind(&s))
        {
            Some(k) => k,
            None => infer_kind(
                material.is_some(),
                !options.is_empty(),
                stem.as_deref()
                    .or(content.as_deref())
                    .map_or(false, |s| s.contains("{{c")),
                !front.is_empty() && !back.is_empty(),
            ),
        };

        match kind {
            CardKind::Material => {
                let Some(mat) = material else {
                    ctx.problems
                        .push(format!("{label}标成了材料组但没有 material 正文"));
                    continue;
                };
                let mut questions = Vec::new();
                let subs = row
                    .get("questions")
                    .or_else(|| row.get("附题"))
                    .or_else(|| row.get("小题"))
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();
                for (j, sub) in subs.iter().enumerate() {
                    let sub_label = format!("{label}的第 {} 道小题", j + 1);
                    let given = pick_str(sub, &["kind", "type", "题型"])
                        .and_then(|s| norm_kind(&s));
                    let has_opts = !pick_options(sub).is_empty();
                    let has_cloze = pick_str(
                        sub,
                        &["stem", "question", "题干", "问题", "content", "内容"],
                    )
                    .as_deref()
                    .map_or(false, |s| s.contains("{{c"));
                    let kind = match given {
                        Some(CardKind::Simple(k)) => k,
                        Some(CardKind::Material) | None if has_opts => QKind::Choice,
                        Some(CardKind::Material) | None if has_cloze => QKind::Cloze,
                        Some(CardKind::Material) | None => QKind::Qa,
                    };
                    if let Some(q) = json_question(sub, kind, &sub_label, ctx) {
                        questions.push(q);
                    }
                }
                if questions.is_empty() {
                    ctx.note(format!(
                        "{label}的材料组没有 questions 小题，导入后只显示材料正文、不会进入材料模式"
                    ));
                }
                out.push(DraftCard {
                    deck,
                    tags,
                    kind: CardKind::Material,
                    material: strip_images(&mat, &mut ctx.images),
                    questions,
                });
            }
            CardKind::Simple(kind) => {
                if let Some(q) = json_question(row, kind, &label, ctx) {
                    out.push(DraftCard {
                        deck,
                        tags,
                        kind: CardKind::Simple(kind),
                        material: String::new(),
                        questions: vec![q],
                    });
                }
            }
        }
    }
    if no_deck > 0 {
        ctx.note(format!("有 {no_deck} 张卡没写 deck，已放进「导入」卡组"));
    }
    out
}

fn infer_kind(
    has_material: bool,
    has_options: bool,
    has_cloze: bool,
    has_front_back: bool,
) -> CardKind {
    if has_material {
        CardKind::Material
    } else if has_options {
        CardKind::Simple(QKind::Choice)
    } else if has_cloze {
        CardKind::Simple(QKind::Cloze)
    } else if has_front_back {
        CardKind::Simple(QKind::Note)
    } else {
        CardKind::Simple(QKind::Qa)
    }
}

fn json_question(row: &Value, kind: QKind, label: &str, ctx: &mut Ctx) -> Option<DraftQuestion> {
    let stem = pick_str(row, &["stem", "question", "题干", "问题", "题目"])
        .or_else(|| pick_str(row, &["content", "内容"]))
        .unwrap_or_default();
    let options: Vec<(char, String)> = pick_options(row)
        .into_iter()
        .enumerate()
        .map(|(i, s)| {
            (
                ALPHA.get(i).map(|b| *b as char).unwrap_or('A'),
                s,
            )
        })
        .collect();
    let answer = pick_str(row, &["answer", "答案", "ans"]).unwrap_or_default();
    let analysis = pick_str(row, &["analysis", "解析", "说明"]).unwrap_or_default();
    let front = pick_str(row, &["front", "正面"]).unwrap_or_default();
    let back = pick_str(row, &["back", "背面"]).unwrap_or_default();
    validate_question(
        kind, stem, options, answer, analysis, front, back, label, ctx,
    )
}

// ------------------------------------------------------------
// 草稿 → Source
// ------------------------------------------------------------

/// 文本 → 富文本 doc。走 CSV 同一套标记反解：段落、`$…$` / `$$…$$` 公式、
/// 围栏代码块、`![alt](asset:id)` 图片、`{{cN::答案::提示}}` 填空（cloze=true 时）。
/// 以前用纯文本段落，填空标记落库是字面量、根本不会遮盖——已修。
fn doc_from_text(s: &str, cloze: bool) -> Value {
    crate::csv_import::marker_to_doc(s, cloze)
}

fn put_field(map: &mut serde_json::Map<String, Value>, name: &str, s: &str, cloze: bool) {
    if !s.trim().is_empty() {
        map.insert(name.to_string(), doc_from_text(s, cloze));
    }
}

fn simple_fields(kind: QKind, q: &DraftQuestion) -> Value {
    let mut m = serde_json::Map::new();
    match kind {
        QKind::Choice => {
            put_field(&mut m, "题干", &q.stem, false);
            let opts = q
                .options
                .iter()
                .map(|(_, t)| t.as_str())
                .collect::<Vec<_>>()
                .join("\n");
            put_field(&mut m, "选项", &opts, false);
            put_field(&mut m, "答案", &q.answer, false);
            put_field(&mut m, "解析", &q.analysis, false);
        }
        QKind::Cloze => {
            put_field(&mut m, "内容", &q.stem, true);
            put_field(&mut m, "解析", &q.analysis, false);
        }
        QKind::Qa => {
            put_field(&mut m, "问题", &q.stem, false);
            put_field(&mut m, "答案", &q.answer, false);
            put_field(&mut m, "解析", &q.analysis, false);
        }
        QKind::Note => {
            put_field(&mut m, "正面", &q.front, false);
            put_field(&mut m, "背面", &q.back, false);
            put_field(&mut m, "解析", &q.analysis, false);
        }
    }
    Value::Object(m)
}

fn question_fields(q: &DraftQuestion) -> Value {
    let mut m = serde_json::Map::new();
    match q.kind {
        QKind::Choice => {
            put_field(&mut m, "题干", &q.stem, false);
            let opts = q
                .options
                .iter()
                .map(|(_, t)| t.as_str())
                .collect::<Vec<_>>()
                .join("\n");
            put_field(&mut m, "选项", &opts, false);
            put_field(&mut m, "答案", &q.answer, false);
            put_field(&mut m, "解析", &q.analysis, false);
        }
        QKind::Cloze => {
            put_field(&mut m, "内容", &q.stem, true);
            put_field(&mut m, "解析", &q.analysis, false);
        }
        QKind::Qa => {
            put_field(&mut m, "问题", &q.stem, false);
            put_field(&mut m, "答案", &q.answer, false);
            put_field(&mut m, "解析", &q.analysis, false);
        }
        QKind::Note => {}
    }
    Value::Object(m)
}

/// 外部题型行：名字与内置题型一致，合并内核按「名字 + 类型」匹配就能复用本机的内置题型
fn nt_row(ext: &str) -> Value {
    match ext {
        "nt-qa" => json!({
            "id": "nt-qa", "name": "基础问答", "type": "QA",
            "fields": [
                { "name": "问题", "order": 0 },
                { "name": "答案", "order": 1 },
                { "name": "解析", "order": 2 },
            ],
            "templates": [{ "name": "Card 1", "front": "{{问题}}", "back": "{{答案}}" }],
        }),
        "nt-note" => json!({
            "id": "nt-note", "name": "正反面", "type": "NOTE",
            "fields": [
                { "name": "正面", "order": 0 },
                { "name": "背面", "order": 1 },
                { "name": "解析", "order": 2 },
            ],
            "templates": [{ "name": "Card 1", "front": "{{正面}}", "back": "{{背面}}" }],
        }),
        "nt-choice" => json!({
            "id": "nt-choice", "name": "选择题", "type": "CHOICE",
            "fields": [
                { "name": "题干", "order": 0 },
                { "name": "选项", "order": 1 },
                { "name": "答案", "order": 2 },
                { "name": "解析", "order": 3 },
            ],
            "templates": [
                { "name": "Card 1", "front": "{{题干}}", "back": "{{题干}}\n\n{{选项}}" }
            ],
        }),
        "nt-cloze" => json!({
            "id": "nt-cloze", "name": "填空", "type": "CLOZE",
            "fields": [
                { "name": "内容", "order": 0 },
                { "name": "解析", "order": 1 },
            ],
            "templates": [
                { "name": "Card 1", "front": "{{cloze:内容}}", "back": "{{cloze:内容}}" }
            ],
        }),
        "nt-know" => json!({
            "id": "nt-know", "name": "一带多", "type": "KNOWLEDGE",
            "fields": [{ "name": "内容", "order": 0 }],
            "templates": [{ "name": "Card 1", "front": "{{内容}}", "back": "{{内容}}" }],
        }),
        _ => unreachable!("未知题型 ext id {ext}"),
    }
}

fn build_source(
    cards: &[DraftCard],
    format: &str,
    path: &Path,
    bytes: u64,
    mut notes: Vec<String>,
) -> Source {
    // 1. 卡组：名字路径 → 逐级链。跨卡共享前缀只建一次，重复导入靠名字合并
    let mut deck_rows: Vec<Value> = Vec::new();
    let mut chain: HashMap<String, String> = HashMap::new();
    let mut deck_id_for_card: Vec<String> = Vec::with_capacity(cards.len());
    let mut next = 0usize;
    for card in cards {
        let raw = card.deck.as_deref().unwrap_or("");
        let segs: Vec<String> = raw
            .split(['/', '／', '\\'])
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
        let segs = if segs.is_empty() {
            vec!["导入".to_string()]
        } else {
            segs
        };
        let mut parent: Option<String> = None;
        let mut prefix = String::new();
        for seg in &segs {
            if !prefix.is_empty() {
                prefix.push('/');
            }
            prefix.push_str(seg);
            let id = match chain.get(&prefix) {
                Some(id) => id.clone(),
                None => {
                    next += 1;
                    let id = format!("deck-{next}");
                    deck_rows.push(json!({
                        "id": id,
                        "name": seg,
                        "parent_id": parent.clone(),
                    }));
                    chain.insert(prefix.clone(), id.clone());
                    id
                }
            };
            parent = Some(id);
        }
        deck_id_for_card
            .push(parent.unwrap_or_else(|| chain["导入"].clone()));
    }

    // 2. 题型：只挂用到的
    let mut used: Vec<&'static str> = Vec::new();
    let mut material_used = false;
    for card in cards {
        match card.kind {
            CardKind::Simple(k) => {
                if !used.contains(&k.ext_id()) {
                    used.push(k.ext_id());
                }
            }
            CardKind::Material => material_used = true,
        }
    }
    if material_used && !used.contains(&"nt-know") {
        used.push("nt-know");
    }
    let nt_rows: Vec<Value> = used.iter().map(|ext| nt_row(ext)).collect();

    // 3. 卡
    let mut card_rows = Vec::with_capacity(cards.len());
    for (i, card) in cards.iter().enumerate() {
        let (nt, fields, config) = match card.kind {
            CardKind::Simple(k) => (
                k.ext_id(),
                simple_fields(k, &card.questions[0]),
                json!({}),
            ),
            CardKind::Material => {
                let qs: Vec<Value> = card
                    .questions
                    .iter()
                    .enumerate()
                    .map(|(j, q)| {
                        json!({
                            "id": format!("q-{}", j + 1),
                            "kind": q.kind.json(),
                            "fields": question_fields(q),
                        })
                    })
                    .collect();
                (
                    "nt-know",
                    json!({ "内容": doc_from_text(&card.material, false) }),
                    json!({ "questions": qs }),
                )
            }
        };
        card_rows.push(json!({
            "id": format!("card-{}", i + 1),
            "deck_id": deck_id_for_card[i],
            "notetype_id": nt,
            "fields": fields,
            "tags": card.tags,
            "config": config,
        }));
    }

    let mut seen = HashSet::new();
    notes.retain(|n| seen.insert(n.clone()));

    Source::from_parts(
        path.to_string_lossy().into_owned(),
        bytes,
        format.to_string(),
        crate::guard::SCHEMA_VERSION,
        None,
        deck_rows,
        nt_rows,
        card_rows,
        notes,
    )
}

// ------------------------------------------------------------
// 图片占位
// ------------------------------------------------------------

/// `![alt](路径)` → 「〔图〕」。文字稿带不动图片文件，宁可留占位也别给坏图。
/// 已经是 `asset:` 的引用（制卡稿包解析好的）原样保留。
fn strip_images(text: &str, count: &mut usize) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'!' && i + 1 < bytes.len() && bytes[i + 1] == b'[' {
            if let Some(close) = text[i + 2..].find("](") {
                let after = i + 2 + close + 2;
                if let Some(end) = text[after..].find(')') {
                    let url = &text[after..after + end];
                    if url.trim_start().starts_with("asset:") {
                        out.push_str(&text[i..after + end + 1]);
                        i = after + end + 1;
                        continue;
                    }
                    out.push('〔');
                    out.push('图');
                    out.push('〕');
                    *count += 1;
                    i = after + end + 1;
                    continue;
                }
            }
        }
        let ch = text[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

// ------------------------------------------------------------
// 测试
// ------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::Db;

    fn parse_md_cards(text: &str) -> (Vec<DraftCard>, Ctx) {
        let mut ctx = Ctx::default();
        let cards = parse_md(text, &mut ctx);
        (cards, ctx)
    }

    #[test]
    fn md_full_document_parses_all_kinds() {
        let text = r#"# 卡组：行测/资料分析
# 标签：增长率、隔年增长

## 问：什么是隔年增长率？
答：隔年增长率是……
解析：记公式即可。

## 选：2024年GDP比去年增长了
A. 5.2%
B. 6.1%
C. 7.3%
D. 8.0%
答案：B
解析：基期 100。

## 填：基期量＝现期量÷{{c1::（1＋增长率）}}
解析：隔年同理。

## 材料：2024年某省经济运行情况
全省GDP同比增长6.1%。

### 选：该省GDP增量最接近
A. 5千亿
B. 6千亿
答案：A

### 问：增速放缓的原因可能是什么
答：外需走弱。
"#;
        let (cards, ctx) = parse_md_cards(text);
        assert!(ctx.problems.is_empty(), "{:?}", ctx.problems);
        assert_eq!(cards.len(), 4);
        assert_eq!(cards[0].deck.as_deref(), Some("行测/资料分析"));
        assert_eq!(cards[0].tags, vec!["增长率", "隔年增长"]);
        assert!(matches!(cards[0].kind, CardKind::Simple(QKind::Qa)));
        assert_eq!(cards[0].questions[0].answer, "隔年增长率是……");

        let choice = &cards[1].questions[0];
        assert_eq!(choice.kind, QKind::Choice);
        assert_eq!(
            choice.options.iter().map(|(l, _)| *l).collect::<Vec<_>>(),
            vec!['A', 'B', 'C', 'D']
        );
        assert_eq!(choice.options[1].1, "6.1%");
        assert_eq!(choice.answer, "B");

        let cloze = &cards[2].questions[0];
        assert_eq!(cloze.kind, QKind::Cloze);
        assert!(cloze.stem.contains("{{c1::"));

        assert!(matches!(cards[3].kind, CardKind::Material));
        assert!(cards[3].material.contains("2024年某省经济运行情况"));
        assert_eq!(cards[3].questions.len(), 2);
        assert_eq!(cards[3].questions[0].kind, QKind::Choice);
        assert_eq!(cards[3].questions[0].options[0].1, "5千亿");
        assert_eq!(cards[3].questions[1].kind, QKind::Qa);
        assert_eq!(cards[3].questions[1].answer, "外需走弱。");
    }

    #[test]
    fn md_deck_and_tags_switch_midway() {
        let text = "## 问：甲\n答：1\n\n# 卡组：言语/逻辑\n# 标签：词语\n\n## 问：乙\n答：2\n";
        let (cards, ctx) = parse_md_cards(text);
        assert!(ctx.problems.is_empty(), "{:?}", ctx.problems);
        assert_eq!(cards[0].deck.as_deref(), None);
        assert_eq!(cards[1].deck.as_deref(), Some("言语/逻辑"));
        assert_eq!(cards[1].tags, vec!["词语"]);
    }

    #[test]
    fn md_structural_errors_block_import() {
        // 不认识的标题
        let (cards, ctx) = parse_md_cards("## 说明：这个稿子不合法\n");
        assert!(cards.is_empty());
        assert!(ctx
            .problems
            .iter()
            .any(|p| p.contains("不认识")));

        // 选项不足
        let (_, ctx) = parse_md_cards("## 选：只有一项\nA. 甲\n答案：A\n");
        assert!(ctx.problems.iter().any(|p| p.contains("选项少于 2")));

        // 字母重复
        let (_, ctx) = parse_md_cards("## 选：重复字母\nA. 甲\nA. 乙\nB. 丙\n答案：A\n");
        assert!(ctx.problems.iter().any(|p| p.contains("重复的选项字母")));
    }

    #[test]
    fn md_soft_issues_become_notes() {
        let text = "## 选：没写答案\nA. 甲\nB. 乙\n\n## 材料：光有材料\n没有小题。\n";
        let (_, ctx) = parse_md_cards(text);
        assert!(ctx.problems.is_empty(), "{:?}", ctx.problems);
        assert!(ctx.notes.iter().any(|n| n.contains("没有写答案")));
        assert!(ctx.notes.iter().any(|n| n.contains("没有小题")));
    }

    #[test]
    fn md_option_prefix_and_paren_form() {
        let text = "## 选：前缀形式\n（A）甲\nB、乙\nC)丙\n答案：ABC\n";
        let (cards, ctx) = parse_md_cards(text);
        assert!(ctx.problems.is_empty(), "{:?}", ctx.problems);
        let q = &cards[0].questions[0];
        assert_eq!(q.options[0].1, "甲");
        assert_eq!(q.options[1].1, "乙");
        assert_eq!(q.options[2].1, "丙");
    }

    #[test]
    fn json_aliases_and_inference() {
        let text = r#"{
            "format": "tiku-agent",
            "cards": [
                {
                    "deck": "行测/数量关系",
                    "题型": "选择题",
                    "题干": "2+2 等于几",
                    "options": ["A. 3", "4", "5", "6"],
                    "答案": "B"
                },
                {
                    "deck": "行测",
                    "content": "增长率为 {{c1::12%}}",
                    "解析": "直接读数"
                },
                {
                    "deck": "行测",
                    "front": "正面",
                    "back": "背面"
                }
            ]
        }"#;
        let mut ctx = Ctx::default();
        let cards = parse_json(text, &mut ctx);
        assert!(ctx.problems.is_empty(), "{:?}", ctx.problems);
        assert_eq!(cards.len(), 3);
        // 选择题：位置前缀 A. 被剥掉，后续不带前缀
        assert_eq!(cards[0].questions[0].options[0].1, "3");
        assert_eq!(cards[0].questions[0].options[1].1, "4");
        // 没写 kind，靠内容猜：填空
        assert!(matches!(cards[1].kind, CardKind::Simple(QKind::Cloze)));
        assert!(matches!(cards[2].kind, CardKind::Simple(QKind::Note)));
    }

    #[test]
    fn json_material_group() {
        let text = r#"{
            "format": "tiku-agent",
            "cards": [{
                "deck": "行测/资料分析",
                "kind": "material",
                "material": "2024 年 GDP 增长 6.1%。",
                "questions": [
                    { "kind": "choice", "stem": "增速是多少", "options": ["5.1%", "6.1%"], "answer": "B", "analysis": "读数" },
                    { "kind": "qa", "question": "材料主旨", "answer": "经济增长" }
                ]
            }]
        }"#;
        let mut ctx = Ctx::default();
        let cards = parse_json(text, &mut ctx);
        assert!(ctx.problems.is_empty(), "{:?}", ctx.problems);
        assert!(matches!(cards[0].kind, CardKind::Material));
        assert_eq!(cards[0].questions.len(), 2);
        assert_eq!(cards[0].questions[0].kind, QKind::Choice);
        assert_eq!(cards[0].questions[1].answer, "经济增长");
    }

    #[test]
    fn json_wrong_format_is_rejected() {
        let mut ctx = Ctx::default();
        parse_json(r#"{"format": "tiku-json", "cards": []}"#, &mut ctx);
        assert!(ctx.problems.iter().any(|p| p.contains("tiku-agent")));
    }

    fn temp_db() -> (Db, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!(
            "tiku-agent-{}-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0),
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        let mut db = Db::open(&dir.join("tiku.db")).expect("open db");
        db.2 = Some(dir.clone());
        (db, dir)
    }

    fn count(conn: &rusqlite::Connection, sql: &str) -> i64 {
        conn.query_row(sql, [], |r| r.get(0)).unwrap()
    }

    /// 端到端：制卡稿 → Source → 合并内核 → 库里查得到；再导一次全部判重跳过
    #[test]
    fn md_import_merges_and_dedupes() {
        let text = "# 卡组：行测/资料分析\n\n## 选：增速是多少\nA. 5.1%\nB. 6.1%\n答案：B\n\n## 材料：材料正文\nGDP 数据如下。\n\n### 问：主旨是什么\n答：经济增长。\n";
        let (db, dir) = temp_db();
        let src_path = dir.join("cards.md");
        fs::write(&src_path, text).unwrap();
        let source = read_source(&src_path).unwrap();

        let conn = db.0.lock().unwrap();
        let pre = crate::importer::inspect(&conn, &source, crate::importer::Options::default())
            .unwrap();
        assert_eq!(pre.plan.cards_new, 2);
        assert_eq!(pre.plan.decks_new, 2, "行测 与 资料分析 各一个");
        assert!(pre.plan.problems.is_empty(), "{:?}", pre.plan.problems);
        assert_eq!(count(&conn, "SELECT count(*) FROM card"), 0, "预检不写库");

        let tx = conn.unchecked_transaction().unwrap();
        let out =
            crate::importer::apply(&tx, &source, crate::importer::Options::default()).unwrap();
        tx.commit().unwrap();
        assert_eq!(out.report.cards_added, 2);
        assert_eq!(count(&conn, "SELECT count(*) FROM card"), 2);

        // 材料卡的 config.questions 结构正确
        let raw: String = conn
            .query_row(
                "SELECT c.config FROM card c JOIN notetype n ON n.id = c.notetype_id
                  WHERE n.type = 'KNOWLEDGE'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let config: Value = serde_json::from_str(&raw).unwrap();
        let qs = config["questions"].as_array().unwrap();
        assert_eq!(qs.len(), 1);
        assert_eq!(qs[0]["kind"], "QA");
        assert_eq!(qs[0]["fields"]["答案"]["type"], "doc");

        // 再导一次同一份：内容一样 → 全部跳过，卡组按名复用
        let pre2 = crate::importer::inspect(&conn, &source, crate::importer::Options::default())
            .unwrap();
        assert_eq!(pre2.plan.cards_new, 0);
        assert_eq!(pre2.plan.cards_duplicate, 2);
        assert_eq!(pre2.plan.decks_new, 0);

        drop(conn);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn doc_from_text_makes_paragraphs() {
        let d = doc_from_text("第一行\n\n第三行", false);
        assert_eq!(d["content"].as_array().unwrap().len(), 2);
        assert_eq!(d["content"][0]["content"][0]["text"], "第一行");
        let empty = doc_from_text("  \n ", false);
        assert_eq!(
            empty["content"].as_array().unwrap().len(),
            1,
            "全空时 marker_to_doc 补一个空段落"
        );
    }

    /// 以前填空标记落库是字面文本，复习时根本不遮盖——现在必须转成 cloze 节点
    #[test]
    fn cloze_field_becomes_cloze_nodes() {
        let mut ctx = Ctx::default();
        let cards = parse_md("## 填：基期量＝现期量÷{{c1::（1＋增长率）}}\n解析：同上。", &mut ctx);
        assert!(ctx.problems.is_empty(), "{:?}", ctx.problems);
        let src = build_source(&cards, FORMAT_MD, Path::new("x.md"), 1, Vec::new());
        let blocks = src.parts().2[0]["fields"]["内容"]["content"]
            .as_array()
            .unwrap()
            .clone();
        let kinds: Vec<String> = blocks
            .iter()
            .flat_map(|b| {
                b["content"]
                    .as_array()
                    .cloned()
                    .unwrap_or_default()
                    .into_iter()
                    .map(|n| n["type"].as_str().unwrap_or("").to_string())
            })
            .collect();
        println!("DOC={}", serde_json::to_string(&blocks).unwrap());
        assert!(kinds.iter().any(|k| k == "cloze"), "要有 cloze 节点：{kinds:?}");
    }

    #[test]
    fn strip_images_keeps_asset_refs() {
        let mut n = 0;
        let s = strip_images("看![图](asset:a.png?w=60)和![图2](images/b.jpg)", &mut n);
        assert!(s.contains("![图](asset:a.png?w=60)"), "asset: 引用要保留：{s}");
        assert!(s.contains("〔图〕"));
        assert_eq!(n, 1);
    }

    #[test]
    fn strip_images_counts_placeholders() {
        let mut n = 0;
        let s = strip_images("前![图1](images/a.jpg)后", &mut n);
        assert_eq!(s, "前〔图〕后");
        assert_eq!(n, 1);
    }

    /// 1x1 PNG 的头，够魔数嗅探用
    const PNG: &[u8] = &[
        0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, b'I', b'H', b'D',
        b'R', 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00,
    ];

    fn write_zip(out: &Path, files: &[(String, Vec<u8>)]) {
        use std::io::Write;
        let f = fs::File::create(out).unwrap();
        let mut zw = zip::ZipWriter::new(f);
        for (name, body) in files {
            zw.start_file(name.as_str(), zip::write::SimpleFileOptions::default())
                .unwrap();
            zw.write_all(body).unwrap();
        }
        zw.finish().unwrap();
    }

    #[test]
    fn zip_draft_resolves_images_to_assets() {
        let dir = crate::testutil::TempDir::new("tiku-agent-zip");
        let zip_path = dir.path().join("制卡稿.zip");
        let md = "# 卡组：测试/带图\r\n\r\n## 选：图里是\r\n![图表](images/a.png)\r\nA. 柱状图\r\nB. 折线图\r\n答案：A\r\n\r\n## 问：缺的图\r\n答：看![丢失](images/none.png)。\r\n";
        write_zip(
            &zip_path,
            &[
                ("cards.md".into(), md.as_bytes().to_vec()),
                ("images/a.png".into(), PNG.to_vec()),
            ],
        );
        let media_dir = dir.path().join("media");
        let mut lowered = lower_zip(&zip_path, &media_dir)
            .unwrap_or_else(|e| panic!("{e}"))
            .expect("zip 应被识别");
        // 引用解析：a.png 换成 image 节点（attrs.asset 是落库 id），missing 的原样留给 strip_images
        let cards = lowered.source.parts().2;
        let id = lowered
            .store
            .assumed()
            .into_iter()
            .next()
            .expect("a.png 要解析出一个 asset id");
        let stem = serde_json::to_string(&cards[0]["fields"]["题干"]).unwrap();
        assert!(stem.contains("\"image\""), "题干里要有图片节点：{stem}");
        assert!(stem.contains(id.as_str()), "节点要引用落库 id：{stem}");
        assert!(!stem.contains("images/a.png"), "原路径要被换掉：{stem}");
        let answer = serde_json::to_string(&cards[1]["fields"]["答案"]).unwrap();
        assert!(answer.contains("〔图〕"), "缺图落「〔图〕」占位：{answer}");
        assert!(
            lowered
                .source
                .notes
                .iter()
                .any(|n| n.contains('1') && n.contains("〔图〕")),
            "占位提示要进 notes：{:?}",
            lowered.source.notes
        );
        // 媒体账目：解析到 1 张新图
        let (total, new, reused, unsupported) = lowered.store.stats();
        assert_eq!((total, new, reused, unsupported), (1, 1, 0, 0));
        // flush 真的落盘，id 与 content 对得上
        lowered.store.flush().unwrap();
        let assumed = lowered.store.assumed();
        assert_eq!(assumed.len(), 1);
        let id = assumed.iter().next().unwrap();
        assert!(crate::media::is_safe_id(id), "id 形如 uuid.png：{id}");
        assert!(media_dir.join(id).is_file(), "图片要落在媒体目录");
    }

    #[test]
    fn zip_without_doc_is_rejected() {
        let dir = crate::testutil::TempDir::new("tiku-agent-zip-bad");
        let zip_path = dir.path().join("乱打包.zip");
        write_zip(&zip_path, &[("data.bin".into(), vec![1, 2, 3])]);
        let err = lower_zip(&zip_path, &dir.path().join("media"))
            .err()
            .expect("没有制卡稿的 zip 要被拒收");
        assert!(err.contains("没有制卡稿"), "{err}");
    }

    /// 端到端：zip 包 → import_zip 真的把卡和图都写进库
    #[test]
    fn zip_e2e_import_writes_cards_and_media() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let zip_path = dir.join("稿.zip");
        let md = "## 问：GDP 增速\r\n答：6.1%。\r\n\r\n## 填：基期＝现期÷{{c1::（1＋r）}}\r\n解析：略。\r\n![图](images/p.png)\r\n";
        write_zip(
            &zip_path,
            &[
                ("cards.md".into(), md.as_bytes().to_vec()),
                ("images/p.png".into(), PNG.to_vec()),
            ],
        );
        let media_dir = dir.join("media");
        fs::create_dir_all(&media_dir).unwrap();
        let opt = crate::importer::Options {
            keep_duplicates: false,
            strict_notetype: false,
            alias_suffix: "（Anki）",
        };
        let out = import_zip(&conn, &zip_path, opt, &media_dir)
            .unwrap()
            .expect("zip 应被识别");
        assert_eq!(out.report.cards_added, 2, "两张卡都进来");
        assert_eq!(out.report.media_added, 1, "一张图落盘");
        // 库里真的有图片节点；媒体目录恰好一张图
        let n: i64 = conn
            .query_row(
                "SELECT count(*) FROM card WHERE deleted = 0 AND fields LIKE '%\"image\"%'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(n >= 1, "库里要有图片节点，实际 {n}");
        let media_files = fs::read_dir(&media_dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .count();
        assert_eq!(media_files, 1, "一张图落盘");
        // 重复导入：同一张图按内容复用，不落第二份
        let out2 = import_zip(&conn, &zip_path, opt, &media_dir)
            .unwrap()
            .expect("zip 应被识别");
        assert_eq!(out2.report.cards_added, 0, "重复的卡跳过");
        assert_eq!(out2.report.media_added, 0, "重复的图不落第二份");
        assert!(out2.report.media_reused >= 1, "图按内容命中已有");
    }

    #[test]
    fn json_version_too_new_is_rejected() {
        let mut ctx = Ctx::default();
        parse_json(
            r#"{"format":"tiku-agent","version":2,"cards":[{"stem":"甲","answer":"乙"}]}"#,
            &mut ctx,
        );
        assert!(
            ctx.problems.iter().any(|p| p.contains("version")),
            "要拒绝太新的版本：{:?}",
            ctx.problems
        );
        let mut ctx = Ctx::default();
        parse_json(
            r#"{"format":"tiku-agent","version":1,"cards":[{"stem":"甲","answer":"乙"}]}"#,
            &mut ctx,
        );
        assert!(ctx.problems.is_empty(), "v1 要照常收：{:?}", ctx.problems);
    }

    #[test]
    fn json_version_must_be_positive_integer() {
        for bad in [r#""1""#, "0", "-1", "1.5"] {
            let mut ctx = Ctx::default();
            parse_json(
                &format!(
                    r#"{{"format":"tiku-agent","version":{bad},"cards":[{{"stem":"甲","answer":"乙"}}]}}"#
                ),
                &mut ctx,
            );
            assert!(
                ctx.problems.iter().any(|p| p.contains("version")),
                "version={bad} 应被拒绝：{:?}",
                ctx.problems
            );
        }
    }

    #[test]
    fn h2_after_material_starts_a_simple_card() {
        let mut ctx = Ctx::default();
        let cards = parse_md(
            "## 材料：材料正文\n一段材料。\n\n### 问：小题\n答：A\n\n## 问：独立题\n答：B\n",
            &mut ctx,
        );
        assert!(ctx.problems.is_empty(), "{:?}", ctx.problems);
        assert_eq!(cards.len(), 2, "材料组 + 独立问答");
        assert!(matches!(cards[0].kind, CardKind::Material));
        assert_eq!(cards[0].questions.len(), 1);
        assert!(matches!(cards[1].kind, CardKind::Simple(_)));
    }
}
