//! 合并导入（P0-4 框架）：把一份 JSON 导出**合并**进当前库。
//!
//! 与 `.tiku` 的分工：
//!   - `.tiku`（`portable.rs`）是**整库替换**——换机器、发给别人，图省事；
//!   - 这里是**合并**——把别处的题并进来，不能动现有数据。
//!
//! 一次合并只做四件事，顺序不能换：
//!
//! ```text
//! 解析 → 预检（不写库，算出「会新建什么、哪些重复」）→ 用户在界面上确认 → 一个事务内写
//! ```
//!
//! 合并的四条硬规则（改之前先想清楚）：
//!
//! 1. **外部 id 一律不用**。卡片、卡组、题型都换新 UUID，源文件里的 id 只当分组键用。
//!    直接复用外部 id 会让「导入」变成「静默覆盖」。
//! 2. **卡组按名字路径合并**，不新建「卡组(1)」。本地已有同名同级的卡组就挂进去。
//! 3. **重复按内容指纹判**，不看 id：`卡组名字路径 + 各字段纯文本`。跨机器导出来的
//!    id 必然不同，只有内容能认出「这是同一张卡」。
//! 4. **整批一个事务**。中途任何一条失败全部回滚，媒体也不留半份。
//!
//! 本模块只管「合并在哪一步失败」，事务边界在命令层开——回滚要连着媒体文件一起做。

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::Path;

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::content;
use crate::db;
use crate::guard;
use crate::media;

/// 带富文本的导出（字段是 ProseMirror doc JSON），可以无损回灌
pub const FORMAT_RICH: &str = "tiku-json";
/// 关掉富文本的导出（字段已拍平成纯文本），能导但公式与加粗会丢
pub const FORMAT_FLAT: &str = "tiku-json-flat";
/// 认识的最高导出格式版本
const FORMAT_VERSION: i64 = 1;
/// 单个文件体积上限。再大就不是「题库」，该走 `.tiku` 整库替换
const MAX_BYTES: u64 = 200 * 1024 * 1024;
/// 卡组层级上限，兼作外部 `parent_id` 成环时的护栏
const MAX_DEPTH: usize = 32;

// ------------------------------------------------------------
// 源文件
// ------------------------------------------------------------

/// 解析好的一份导出。三张表保持原始行结构——列会随 schema 版本增删
/// （v7 加了 `card.config`），强类型反而更脆。
pub struct Source {
    pub path: String,
    pub bytes: u64,
    pub format: String,
    pub schema_version: i64,
    pub exported_at_text: Option<String>,
    /// 解析器想带给用户的非致命提示（agent 制卡稿的「没写答案」之类），
    /// 会并进预检 plan.notes 在确认框里显示
    pub notes: Vec<String>,
    decks: Vec<Value>,
    notetypes: Vec<Value>,
    cards: Vec<Value>,
}

impl Source {
    /// 由别的来源（`.apkg`）在内存里拼出一份等价结构。
    ///
    /// 合并的四条硬规则全部实现在 `Merger` 里，来源只要能把内容摊成
    /// 「卡组 / 题型 / 卡片」三张表，就能白拿去重、卡组按名合并与整批事务。
    /// 这也是 `.apkg` 不另写一套合并逻辑的原因。
    pub(crate) fn from_parts(
        path: String,
        bytes: u64,
        format: String,
        schema_version: i64,
        exported_at_text: Option<String>,
        decks: Vec<Value>,
        notetypes: Vec<Value>,
        cards: Vec<Value>,
        notes: Vec<String>,
    ) -> Self {
        Source {
            path,
            bytes,
            format,
            schema_version,
            exported_at_text,
            notes,
            decks,
            notetypes,
            cards,
        }
    }

    /// 三张表只读看一眼。给「造源」的模块自测用，合并逻辑不该绕过 `Merger`。
    #[cfg(test)]
    pub(crate) fn parts(&self) -> (&[Value], &[Value], &[Value]) {
        (&self.decks, &self.notetypes, &self.cards)
    }

    /// 读文件 + 解析 + 结构层面的硬校验。这一步不碰库。
    pub fn read(path: &Path) -> Result<Self, String> {
        let meta =
            fs::metadata(path).map_err(|e| format!("读不到文件 {}：{e}", path.display()))?;
        if meta.len() > MAX_BYTES {
            return Err(format!(
                "文件 {} MB，超过 {} MB 上限。这么大的库请用 .tiku 题库包整库替换",
                meta.len() / 1024 / 1024,
                MAX_BYTES / 1024 / 1024
            ));
        }
        let bytes = meta.len();
        let text =
            fs::read_to_string(path).map_err(|e| format!("读文件失败（不是 UTF-8 文本？）：{e}"))?;
        let doc: Value = serde_json::from_str(&text).map_err(|e| format!("不是合法的 JSON：{e}"))?;

        let format = doc
            .get("format")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        if format != FORMAT_RICH && format != FORMAT_FLAT {
            return Err(format!(
                "不是本程序导出的 JSON（format = {}）。支持：{FORMAT_RICH} / {FORMAT_FLAT}",
                if format.is_empty() { "缺失" } else { &format }
            ));
        }
        let format_version = doc
            .get("format_version")
            .and_then(|v| v.as_i64())
            .unwrap_or(0);
        if format_version > FORMAT_VERSION {
            return Err(format!(
                "导出格式版本 {format_version} 比本程序支持的 {FORMAT_VERSION} 新，请先升级程序"
            ));
        }

        let take = |key: &str| -> Vec<Value> {
            doc.get(key)
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default()
        };

        Ok(Source {
            path: path.to_string_lossy().into_owned(),
            bytes,
            format,
            schema_version: doc
                .get("schema_version")
                .and_then(|v| v.as_i64())
                .unwrap_or(0),
            exported_at_text: doc
                .get("exported_at_text")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string()),
            notes: Vec::new(),
            decks: take("decks"),
            notetypes: take("notetypes"),
            cards: take("cards"),
        })
    }
}

// ------------------------------------------------------------
// 预检结果
// ------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeckPlan {
    /// 「父 / 子」形式的名字路径
    pub label: String,
    pub new_cards: usize,
    pub duplicate_cards: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Plan {
    pub path: String,
    pub bytes: u64,
    pub format: String,
    /// 字段被拍平过：公式与富文本会丢
    pub is_flat: bool,
    pub schema_version: i64,
    pub exported_at_text: Option<String>,

    pub decks_total: usize,
    pub decks_new: usize,
    pub decks_reused: usize,
    pub notetypes_new: usize,

    pub cards_total: usize,
    pub cards_new: usize,
    pub cards_duplicate: usize,

    /// 带媒体的来源（`.apkg`）才有：包里的媒体文件总数 / 需要落盘的新文件 /
    /// 本地已有同内容可复用 / 不支持的类型（音频、视频、PDF 等）
    pub media_total: usize,
    pub media_new: usize,
    pub media_reused: usize,
    pub media_unsupported: usize,

    /// 按卡组拆开的新卡 / 重复数，确认框里展开用
    pub per_deck: Vec<DeckPlan>,
    /// 致命问题：非空就不允许导入
    pub problems: Vec<String>,
    /// 非致命提示：导进去会缺什么
    pub notes: Vec<String>,
}

/// 报告里的一行明细。`status` 只有两种：新增 / 重复跳过——
/// 真正失败会整批回滚，根本不会走到出报告这一步。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportItem {
    /// 源文件里的顺序，从 1 起
    pub seq: usize,
    pub status: String,
    /// 「父 / 子」形式的卡组路径
    pub deck: String,
    /// 首字段纯文本预览，截断到 60 字
    pub preview: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub cards_added: usize,
    pub cards_skipped: usize,
    pub decks_created: usize,
    pub notetypes_created: usize,
    /// 逐条结果，供导出 txt 用；界面上只显示汇总
    pub items: Vec<ReportItem>,
    /// 卡片引用了、但媒体目录里没有的图片（导进去会缺图）
    pub missing_media: Vec<String>,
    /// 这次实际落盘的新媒体文件数 / 复用本地同内容文件数
    pub media_added: usize,
    pub media_reused: usize,
}

/// 导入选项。
#[derive(Debug, Clone, Copy)]
pub struct Options {
    /// 重复的卡片也照样导入（用户明确要「保留两份」时的行为）
    pub keep_duplicates: bool,
    /// 题型字段对不上时，宁可另建一个题型也不复用同名的。
    ///
    /// 本程序自己的 JSON 导出里，同名同类型题型的字段一定一致，复用是对的；
    /// 但 `.apkg` / CSV 来自外部，对方的「填空」和本机的「填空」完全可能字段
    /// 不同，复用会让所有内容落在不存在的字段上、整张卡变空白。
    pub strict_notetype: bool,
    /// 严格模式下另建题型时加的后缀，让人一眼看出「这份内容来自哪」。
    pub alias_suffix: &'static str,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            keep_duplicates: false,
            strict_notetype: false,
            alias_suffix: "（Anki）",
        }
    }
}

// ------------------------------------------------------------
// 内部
// ------------------------------------------------------------

struct ExtDeck {
    name: String,
    parent: Option<String>,
}

struct ExtNote {
    name: String,
    ty: String,
    fields: Value,
    templates: Value,
}

/// 干跑时表示「这个节点本地没有，执行时会新建」的占位 id。
/// UUID 里不可能出现 U+0001，不会跟真实 id 撞。
const VIRTUAL: char = '\u{1}';

fn virtual_id(ext_id: &str) -> String {
    format!("{VIRTUAL}{ext_id}")
}

fn is_virtual(id: &str) -> bool {
    id.starts_with(VIRTUAL)
}

/// 内容指纹：卡组名字路径 + 全部字段的纯文本（键名与内容都去掉所有空白）。
///
/// 不按字段顺序拼：题型字段顺序在不同版本可能不同，按 key 排序后
/// 「本地卡」与「导入卡」算出来才永远一致。也不含题型名——同一段内容
/// 换了题型还是同一段内容，重复就该认出来。
/// 报告明细用的首字段预览，最多 60 字。
fn preview_text(fields: &Value) -> String {
    let mut s = fields
        .as_object()
        .and_then(|m| {
            m.values().find_map(|v| {
                let t = content::to_plain(v);
                let t = t.trim();
                if t.is_empty() {
                    None
                } else {
                    Some(t.to_string())
                }
            })
        })
        .unwrap_or_default();
    if s.chars().count() > 60 {
        s = format!("{}…", s.chars().take(60).collect::<String>());
    }
    s
}

fn fingerprint(deck_label: &str, fields: &Value, config: &Value) -> String {
    let mut items: Vec<(String, String)> = match fields.as_object() {
        Some(map) => map
            .iter()
            .map(|(k, v)| (k.clone(), squash(&content::to_plain(v))))
            .collect(),
        None => Vec::new(),
    };
    items.sort_by(|a, b| a.0.cmp(&b.0));

    let mut hasher = Sha256::new();
    hasher.update(deck_label.as_bytes());
    for (k, v) in items {
        hasher.update(b"\x01");
        hasher.update(k.as_bytes());
        hasher.update(b"\x02");
        hasher.update(v.as_bytes());
    }
    // 一带多的材料正文在 fields、小题在 config.questions：只看 fields 会把
    // 「同一段材料、不同小题」误判成重复。空对象不算，普通卡不受影响。
    if config.as_object().map_or(false, |m| !m.is_empty()) {
        hasher.update(b"\x03");
        hasher.update(config.to_string().as_bytes());
    }
    let digest = hasher.finalize();
    digest[..16].iter().map(|b| format!("{b:02x}")).collect()
}

/// 去掉所有空白字符。软换行、行尾空格、全角空格都不该影响「是不是同一张卡」。
fn squash(s: &str) -> String {
    s.chars().filter(|c| !c.is_whitespace()).collect()
}

/// 本地所有未删卡组 id → 名字路径（「父 / 子」）。递归求，带记忆化。
fn local_deck_labels(conn: &Connection) -> Result<HashMap<String, String>, String> {
    let mut rows: Vec<(String, String, Option<String>)> = Vec::new();
    {
        let mut stmt = conn
            .prepare("SELECT id, name, parent_id FROM deck WHERE deleted = 0")
            .map_err(|e| e.to_string())?;
        let iter = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .map_err(|e| e.to_string())?;
        for row in iter {
            rows.push(row.map_err(|e| e.to_string())?);
        }
    }
    let base: HashMap<String, (String, Option<String>)> = rows
        .into_iter()
        .map(|(id, name, parent)| (id, (name, parent)))
        .collect();

    let mut out: HashMap<String, String> = HashMap::new();
    let ids: Vec<String> = base.keys().cloned().collect();
    for id in ids {
        label_of(&base, &mut out, &id, 0);
    }
    Ok(out)
}

fn label_of(
    base: &HashMap<String, (String, Option<String>)>,
    out: &mut HashMap<String, String>,
    id: &str,
    depth: usize,
) -> String {
    if let Some(v) = out.get(id) {
        return v.clone();
    }
    let Some((name, parent)) = base.get(id) else {
        return String::new();
    };
    let label = match parent {
        Some(p) if depth < MAX_DEPTH && base.contains_key(p) => {
            format!("{} / {name}", label_of(base, out, p, depth + 1))
        }
        _ => name.clone(),
    };
    out.insert(id.to_string(), label.clone());
    label
}

/// 本地已有卡片的内容指纹集合。
fn local_fingerprints(conn: &Connection) -> Result<HashSet<String>, String> {
    let labels = local_deck_labels(conn)?;
    let mut out = HashSet::new();
    let mut stmt = conn
        .prepare("SELECT fields, config, deck_id FROM card WHERE deleted = 0")
        .map_err(|e| e.to_string())?;
    let iter = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })
        .map_err(|e| e.to_string())?;
    for row in iter {
        let (raw, raw_config, deck_id) = row.map_err(|e| e.to_string())?;
        let fields: Value = serde_json::from_str(&raw).unwrap_or(Value::Null);
        let config: Value = serde_json::from_str(&raw_config).unwrap_or(Value::Null);
        let label = labels.get(&deck_id).cloned().unwrap_or_default();
        out.insert(fingerprint(&label, &fields, &config));
    }
    Ok(out)
}

/// 字段名顺序（题型定义里的 `order`），只用于「字段不一致」的提示。
fn field_names(fields: &Value) -> Vec<String> {
    let mut v: Vec<(i64, String)> = fields
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|f| {
                    Some((
                        f.get("order").and_then(|o| o.as_i64()).unwrap_or(0),
                        f.get("name")?.as_str()?.to_string(),
                    ))
                })
                .collect()
        })
        .unwrap_or_default();
    v.sort_by_key(|(o, _)| *o);
    v.into_iter().map(|(_, n)| n).collect()
}

/// 外部字段里有、本地没有的那些（会导致内容显示为空）。
fn lost_fields<'a>(ext: &'a [String], local: &[String]) -> Vec<&'a str> {
    ext.iter()
        .filter(|n| !local.contains(n))
        .map(|s| s.as_str())
        .collect()
}

/// 纯文本字段补成最小 doc。关掉富文本导出的文件长这样，直接插字符串
/// 编辑器打开是空白的，所以至少得包成一个段落。
fn as_doc(v: &Value) -> Value {
    match v {
        Value::String(s) => json!({
            "type": "doc",
            "content": [{
                "type": "paragraph",
                "content": [{ "type": "text", "text": s }]
            }]
        }),
        other => other.clone(),
    }
}

/// 数组或 JSON 字符串两种形态都接（老导出把 tags 存成字符串）。
fn as_array(v: Option<&Value>) -> Vec<Value> {
    match v {
        Some(Value::Array(a)) => a.clone(),
        Some(Value::String(s)) => serde_json::from_str(s).unwrap_or_default(),
        _ => Vec::new(),
    }
}

/// 数组或 JSON 字符串两种形态都接，返回对象；其余当空对象。
fn as_object(v: Option<&Value>) -> Value {
    match v {
        Some(Value::Object(_)) => v.cloned().unwrap_or_else(|| json!({})),
        Some(Value::String(s)) => serde_json::from_str(s).unwrap_or_else(|_| json!({})),
        _ => json!({}),
    }
}

struct Merger<'a> {
    conn: &'a Connection,
    /// true = 真写库；false = 只算计划
    create: bool,
    opt: Options,

    ext_decks: HashMap<String, ExtDeck>,
    ext_notes: HashMap<String, ExtNote>,

    /// 外部卡组 id → 本地卡组 id（干跑时可能是占位符）
    deck_map: HashMap<String, String>,
    /// 外部卡组 id → 名字路径，用于指纹与展示
    deck_label: HashMap<String, String>,
    /// 外部题型 id → 本地题型 id
    note_map: HashMap<String, String>,

    local_fp: HashSet<String>,
    /// 本批已用过的指纹：同一份文件内部重复也算重复
    used_fp: HashSet<String>,
    /// 本地媒体目录里已有的文件名
    media_have: HashSet<String>,
    /// 本次导入会落盘、但干跑时还不在磁盘上的媒体 id（`.apkg` 用内容哈希
    /// 预先算出确定 id，所以预览与执行两张名单完全一致，不会误报缺图）
    assumed_media: HashSet<String>,

    plan: Plan,
    per_deck: BTreeMap<String, (usize, usize)>,
    created_decks: usize,
    created_notes: usize,
    added: usize,
    skipped: usize,
    items: Vec<ReportItem>,
    missing_media: HashSet<String>,
}

impl<'a> Merger<'a> {
    fn new(
        conn: &'a Connection,
        source: &Source,
        opt: Options,
        create: bool,
        assumed_media: &HashSet<String>,
    ) -> Result<Self, String> {
        let mut ext_decks = HashMap::new();
        for d in &source.decks {
            let id = d.get("id").and_then(|v| v.as_str()).unwrap_or_default();
            if id.is_empty() {
                continue;
            }
            ext_decks.insert(
                id.to_string(),
                ExtDeck {
                    name: d
                        .get("name")
                        .and_then(|v| v.as_str())
                        .unwrap_or("未命名卡组")
                        .to_string(),
                    parent: d
                        .get("parent_id")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string()),
                },
            );
        }

        let mut ext_notes = HashMap::new();
        for n in &source.notetypes {
            let id = n.get("id").and_then(|v| v.as_str()).unwrap_or_default();
            if id.is_empty() {
                continue;
            }
            ext_notes.insert(
                id.to_string(),
                ExtNote {
                    name: n
                        .get("name")
                        .and_then(|v| v.as_str())
                        .unwrap_or("未命名题型")
                        .to_string(),
                    ty: n
                        .get("type")
                        .and_then(|v| v.as_str())
                        .unwrap_or("QA")
                        .to_string(),
                    fields: n.get("fields").cloned().unwrap_or_else(|| json!([])),
                    templates: n.get("templates").cloned().unwrap_or_else(|| json!([])),
                },
            );
        }

        let media_have = fs::read_dir(media::media_dir())
            .map(|rd| {
                rd.filter_map(|e| e.ok())
                    .map(|e| e.file_name().to_string_lossy().into_owned())
                    .collect()
            })
            .unwrap_or_default();

        let is_flat = source.format == FORMAT_FLAT;
        let mut plan = Plan {
            path: source.path.clone(),
            bytes: source.bytes,
            format: source.format.clone(),
            is_flat,
            schema_version: source.schema_version,
            exported_at_text: source.exported_at_text.clone(),
            decks_total: source.decks.len(),
            decks_new: 0,
            decks_reused: 0,
            notetypes_new: 0,
            cards_total: source.cards.len(),
            cards_new: 0,
            cards_duplicate: 0,
            media_total: 0,
            media_new: 0,
            media_reused: 0,
            media_unsupported: 0,
            per_deck: Vec::new(),
            problems: Vec::new(),
            notes: Vec::new(),
        };
        if source.schema_version > guard::SCHEMA_VERSION {
            plan.problems.push(format!(
                "文件来自更新的库结构（v{}），本程序只到 v{}；请先升级程序，否则会读错字段",
                source.schema_version,
                guard::SCHEMA_VERSION
            ));
        }
        if is_flat {
            plan.notes.push(
                "这份导出关掉了富文本，字段是纯文本：公式会变成字面文字、加粗/斜体/图片都会丢。要无损请用默认设置重新导出"
                    .to_string(),
            );
        }
        // 解析器带来的提示（agent 制卡稿的「没写答案」等）在确认框里一起亮出来
        plan.notes.extend(source.notes.iter().cloned());

        Ok(Merger {
            conn,
            create,
            opt,
            ext_decks,
            ext_notes,
            deck_map: HashMap::new(),
            deck_label: HashMap::new(),
            note_map: HashMap::new(),
            local_fp: local_fingerprints(conn)?,
            used_fp: HashSet::new(),
            media_have,
            assumed_media: assumed_media.clone(),
            plan,
            per_deck: BTreeMap::new(),
            created_decks: 0,
            created_notes: 0,
            added: 0,
            skipped: 0,
            items: Vec::new(),
            missing_media: HashSet::new(),
        })
    }

    /// 外部卡组 → 本地卡组。逐级按名字匹配，找不到才建。
    fn deck_for(&mut self, ext_id: &str, depth: usize) -> Result<String, String> {
        if let Some(v) = self.deck_map.get(ext_id) {
            return Ok(v.clone());
        }
        if depth > MAX_DEPTH {
            return Err(format!(
                "卡组层级超过 {MAX_DEPTH} 层或 parent_id 成环，无法确定层次结构"
            ));
        }
        let Some(d) = self.ext_decks.get(ext_id) else {
            return Err(format!("卡片引用了文件里没有的卡组 {ext_id}"));
        };
        let (name, parent) = (d.name.clone(), d.parent.clone());

        let parent_local = match parent.as_deref() {
            Some(p) if self.ext_decks.contains_key(p) => Some(self.deck_for(p, depth + 1)?),
            _ => None,
        };

        // 父是新卡组 → 子必然是新的，不用查库：新卡组底下不可能有本地已有的卡
        let found = if parent_local.as_deref().map_or(false, is_virtual) {
            None
        } else {
            match parent_local.as_deref() {
                Some(p) => self
                    .conn
                    .query_row(
                        "SELECT id FROM deck
                          WHERE deleted = 0 AND parent_id = ?1 AND name = ?2
                          ORDER BY created_at LIMIT 1",
                        params![p, name],
                        |r| r.get::<_, String>(0),
                    )
                    .optional()
                    .map_err(|e| e.to_string())?,
                None => self
                    .conn
                    .query_row(
                        "SELECT id FROM deck
                          WHERE deleted = 0 AND parent_id IS NULL AND name = ?1
                          ORDER BY created_at LIMIT 1",
                        params![name],
                        |r| r.get::<_, String>(0),
                    )
                    .optional()
                    .map_err(|e| e.to_string())?,
            }
        };

        let local = match found {
            Some(id) => {
                self.plan.decks_reused += 1;
                id
            }
            None => {
                self.plan.decks_new += 1;
                if self.create {
                    let node = db::create_deck(self.conn, &name, parent_local.as_deref())
                        .map_err(|e| format!("新建卡组「{name}」失败：{e}"))?;
                    self.created_decks += 1;
                    node.id
                } else {
                    virtual_id(ext_id)
                }
            }
        };

        let label = match parent.as_deref().and_then(|p| self.deck_label.get(p)) {
            Some(parent_label) => format!("{parent_label} / {name}"),
            None => name.clone(),
        };
        self.deck_label.insert(ext_id.to_string(), label);
        self.deck_map.insert(ext_id.to_string(), local.clone());
        Ok(local)
    }

    /// 外部题型 → 本地题型。按「名字 + 类型」匹配，对不上就新建一个。
    fn note_for(&mut self, ext_id: &str) -> Result<String, String> {
        if let Some(v) = self.note_map.get(ext_id) {
            return Ok(v.clone());
        }
        let Some(n) = self.ext_notes.get(ext_id) else {
            return Err(format!("卡片引用了文件里没有的题型 {ext_id}"));
        };
        let (name, ty) = (n.name.clone(), n.ty.clone());
        let ext_names = field_names(&n.fields);
        let ext_fields = n.fields.clone();
        let ext_templates = n.templates.clone();

        // 先按名字 + 类型找本地的。
        // 字段对不上会让内容显示为空，所以要比字段名；但只报「外部有、本地没有」这一种：
        // 本地多出的字段（常见是导出时关掉了「解析」）只是这张卡缺解析，
        // 拿它去警告用户等于每次导入都吵一句没用的。
        let mut create_name = name.clone();
        let mut reuse: Option<String> = None;
        if let Some((id, local_names)) = self.query_notetype(&name, &ty)? {
            let lost = lost_fields(&ext_names, &local_names);
            if lost.is_empty() {
                reuse = Some(id);
            } else if !self.opt.strict_notetype {
                let note = format!(
                    "题型「{name}」里本机没有字段 [{}]，这些内容导入后会显示为空",
                    lost.join("、")
                );
                if !self.plan.notes.contains(&note) {
                    self.plan.notes.push(note);
                }
                reuse = Some(id);
            } else {
                // 严格模式（`.apkg`）：名字撞了但字段对不上 → 另建一个，
                // 别把整份内容灌到不存在的字段里变成空白卡
                create_name = format!("{name}{}", self.opt.alias_suffix);
                if let Some((alt_id, alt_names)) = self.query_notetype(&create_name, &ty)? {
                    if lost_fields(&ext_names, &alt_names).is_empty() {
                        reuse = Some(alt_id);
                    }
                }
            }
        }

        let local = match reuse {
            Some(id) => id,
            None => {
                self.plan.notetypes_new += 1;
                if self.create {
                    match self.insert_notetype(&create_name, &ty, &ext_fields, &ext_templates) {
                        Ok(id) => {
                            self.created_notes += 1;
                            id
                        }
                        Err(e) => return Err(e),
                    }
                } else {
                    virtual_id(ext_id)
                }
            }
        };

        self.note_map.insert(ext_id.to_string(), local.clone());
        Ok(local)
    }

    /// 按名字 + 类型查本地题型，返回（id, 字段名）。
    fn query_notetype(&self, name: &str, ty: &str) -> Result<Option<(String, Vec<String>)>, String> {
        let found: Option<(String, String)> = self
            .conn
            .query_row(
                "SELECT id, fields FROM notetype
                  WHERE deleted = 0 AND name = ?1 AND type = ?2
                  ORDER BY created_at LIMIT 1",
                params![name, ty],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        Ok(found.map(|(id, raw)| {
            let fields: Value = serde_json::from_str(&raw).unwrap_or(Value::Null);
            (id, field_names(&fields))
        }))
    }

    fn insert_notetype(
        &self,
        name: &str,
        ty: &str,
        fields: &Value,
        templates: &Value,
    ) -> Result<String, String> {
        let id = uuid::Uuid::new_v4().to_string();
        let now = db::now_ms();
        self.conn
            .execute(
                "INSERT INTO notetype (id, name, type, fields, templates, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)",
                params![
                    id,
                    name,
                    ty,
                    serde_json::to_string(fields).unwrap_or_else(|_| "[]".into()),
                    serde_json::to_string(templates).unwrap_or_else(|_| "[]".into()),
                    now
                ],
            )
            .map_err(|e| format!("新建题型「{name}」失败：{e}"))?;
        Ok(id)
    }

    /// 这张图「导进去就会有」吗：本机已有，或本次会按确定 id 落盘。
    fn has_media(&self, id: &str) -> bool {
        self.media_have.contains(id) || self.assumed_media.contains(id)
    }

    fn one_card(&mut self, row: &Value, now: i64) -> Result<(), String> {
        let deck_ext = row
            .get("deck_id")
            .and_then(|v| v.as_str())
            .unwrap_or_default();
        let note_ext = row
            .get("notetype_id")
            .and_then(|v| v.as_str())
            .unwrap_or_default();
        if deck_ext.is_empty() || note_ext.is_empty() {
            return Err("有卡片缺少 deck_id / notetype_id，文件不完整".to_string());
        }

        let deck_local = self.deck_for(deck_ext, 0)?;
        let note_local = self.note_for(note_ext)?;
        let label = self.deck_label.get(deck_ext).cloned().unwrap_or_default();

        let raw_fields = row.get("fields").cloned().unwrap_or_else(|| json!({}));
        let raw_config = row.get("config").cloned().unwrap_or_else(|| json!({}));
        let fp = fingerprint(&label, &raw_fields, &raw_config);
        let dup = self.local_fp.contains(&fp) || self.used_fp.contains(&fp);

        let slot = self.per_deck.entry(label.clone()).or_insert((0, 0));
        if dup {
            self.plan.cards_duplicate += 1;
            if !self.opt.keep_duplicates {
                self.skipped += 1;
                slot.1 += 1;
                self.items.push(ReportItem {
                    seq: self.plan.cards_new + self.plan.cards_duplicate,
                    status: "skipped".into(),
                    deck: label.clone(),
                    preview: preview_text(&raw_fields),
                    reason: "与库里已有卡片内容重复".into(),
                });
                return Ok(());
            }
        }

        self.plan.cards_new += 1;
        slot.0 += 1;
        self.used_fp.insert(fp);

        if !self.create {
            // 干跑到这里就够了：数字算完，不碰库、也不碰媒体
            let mut ids = HashSet::new();
            media::collect_asset_ids(&raw_fields, &mut ids);
            // 一带多的小题在 config 里，图片也要一起算进预检
            media::collect_asset_ids(&raw_config, &mut ids);
            for id in ids {
                if !self.has_media(&id) {
                    self.missing_media.insert(id);
                }
            }
            return Ok(());
        }

        // 字段逐个过 as_doc：关富文本导出的值是字符串，得包成段落
        let fields = match raw_fields.as_object() {
            Some(map) => {
                let mut obj = serde_json::Map::new();
                for (k, v) in map {
                    obj.insert(k.clone(), as_doc(v));
                }
                Value::Object(obj)
            }
            None => json!({}),
        };

        let tags: Vec<String> = as_array(row.get("tags"))
            .into_iter()
            .filter_map(|v| v.as_str().map(|s| s.to_string()))
            .collect();
        let config = as_object(row.get("config"));

        // 图片：包里有就写，没有就记下来（不因为缺图放弃整张卡）
        let mut ids = HashSet::new();
        media::collect_asset_ids(&fields, &mut ids);
        media::collect_asset_ids(&config, &mut ids);
        for id in ids {
            if !self.has_media(&id) {
                self.missing_media.insert(id);
            }
        }

        let id = uuid::Uuid::new_v4().to_string();
        db::insert_card_row(
            self.conn,
            &id,
            &deck_local,
            &note_local,
            &fields,
            &tags,
            &config,
            now,
        )
        .map_err(|e| format!("写入卡片失败：{e}"))?;
        self.added += 1;
        self.items.push(ReportItem {
            seq: self.plan.cards_new + self.plan.cards_duplicate,
            status: "added".into(),
            deck: label.clone(),
            preview: preview_text(&raw_fields),
            reason: String::new(),
        });
        Ok(())
    }

    fn run(mut self, source: &Source) -> Result<Outcome, String> {
        // 先把卡组全部解析一遍：没有卡的空卡组也要算进「会新建几个」
        let deck_ids: Vec<String> = self.ext_decks.keys().cloned().collect();
        for id in deck_ids {
            self.deck_for(&id, 0)?;
        }

        let now = db::now_ms();
        for row in &source.cards {
            let row = row.clone();
            self.one_card(&row, now)?;
        }

        self.plan.per_deck = self
            .per_deck
            .iter()
            .map(|(label, (new, dup))| DeckPlan {
                label: label.clone(),
                new_cards: *new,
                duplicate_cards: *dup,
            })
            .collect();

        let mut missing_media: Vec<String> = self.missing_media.iter().cloned().collect();
        missing_media.sort();

        Ok(Outcome {
            plan: self.plan,
            report: Report {
                cards_added: self.added,
                cards_skipped: self.skipped,
                decks_created: self.created_decks,
                notetypes_created: self.created_notes,
                items: self.items,
                missing_media,
                // 媒体统计只有带媒体的来源（`.apkg`）知道，由那一层回填
                media_added: 0,
                media_reused: 0,
            },
        })
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Outcome {
    pub plan: Plan,
    pub report: Report,
}

/// 把导入结果拍成给人看的 txt。失败不在这里出现——任一条失败整批回滚，
/// 根本走不到出报告这一步；写明这点免得用户以为漏记了。
pub fn report_text(report: &Report, source: &str, stamp: &str) -> String {
    let mut lines = vec![
        "TiKu 导入报告".to_string(),
        String::new(),
        format!("来源文件：{source}"),
        format!("导入时间：{stamp}"),
        String::new(),
        "汇总".to_string(),
        format!("  新增卡片：{}", report.cards_added),
        format!("  重复跳过：{}", report.cards_skipped),
        format!("  新建卡组：{}", report.decks_created),
        format!("  新建题型：{}", report.notetypes_created),
        format!("  失败：0（任一条失败整批回滚，不会产生半份报告）"),
    ];

    if !report.items.is_empty() {
        lines.push(String::new());
        lines.push("明细".to_string());
        for item in &report.items {
            let action = match item.status.as_str() {
                "added" => "新增",
                "skipped" => "跳过",
                other => other,
            };
            let deck = if item.deck.is_empty() {
                "".to_string()
            } else {
                format!("[{}] ", item.deck)
            };
            let preview = if item.preview.is_empty() {
                "(空)".to_string()
            } else {
                item.preview.clone()
            };
            let reason = if item.reason.is_empty() {
                String::new()
            } else {
                format!(" — {}", item.reason)
            };
            lines.push(format!(
                "  {}. {}{}{}{}",
                item.seq, action, deck, preview, reason
            ));
        }
    }

    if !report.missing_media.is_empty() {
        lines.push(String::new());
        lines.push(format!("缺图 {} 张（卡片已导入，图片需要另外补）", report.missing_media.len()));
        for id in &report.missing_media {
            lines.push(format!("  - {id}"));
        }
    }

    if report.media_added > 0 || report.media_reused > 0 {
        lines.push(String::new());
        lines.push(format!(
            "媒体：新增 {} 张，复用本地已有 {} 张",
            report.media_added, report.media_reused
        ));
    }

    lines.push(String::new());
    lines.join("\r\n")
}

/// 预检：不写库，只算「会发生什么」。界面据此弹确认框。
pub fn inspect(conn: &Connection, source: &Source, opt: Options) -> Result<Outcome, String> {
    inspect_with_media(conn, source, opt, &HashSet::new())
}

/// 预检，并告诉合并内核「这些媒体 id 执行时会出现」。
pub fn inspect_with_media(
    conn: &Connection,
    source: &Source,
    opt: Options,
    assumed_media: &HashSet<String>,
) -> Result<Outcome, String> {
    Merger::new(conn, source, opt, false, assumed_media)?.run(source)
}

/// 执行合并。**调用方负责开事务**——整批要么全进，要么一个字节不进。
pub fn apply(conn: &Connection, source: &Source, opt: Options) -> Result<Outcome, String> {
    apply_with_media(conn, source, opt, &HashSet::new())
}

/// 执行合并，媒体名单同 [`inspect_with_media`]。
pub fn apply_with_media(
    conn: &Connection,
    source: &Source,
    opt: Options,
    assumed_media: &HashSet<String>,
) -> Result<Outcome, String> {
    Merger::new(conn, source, opt, true, assumed_media)?.run(source)
}

// ------------------------------------------------------------
// 目录里已有的导出文件
// ------------------------------------------------------------

/// 列出 `<dir>/导出/` 下可导入的文件（本程序导出的 JSON、Anki 牌组 `.apkg`、
/// agent 制卡稿 `.md` / `.zip` 包），给界面选。
pub fn list_exports(dir: &Path) -> Vec<crate::portable::PackEntry> {
    list_files(dir, &["json", "apkg", "md", "zip"])
}

/// `导出/` 目录里的表格文件，给「导入 CSV」向导当快捷来源。
///
/// 场景很实在：用户刚在「数据与备份」里导出一份 CSV，改完想导回来，
/// 犯不着再走系统文件框去翻目录。
pub fn list_csv_files(dir: &Path) -> Vec<crate::portable::PackEntry> {
    list_files(dir, &["csv", "txt", "tsv"])
}

fn list_files(dir: &Path, exts: &[&str]) -> Vec<crate::portable::PackEntry> {
    let out_dir = dir.join("导出");
    let Ok(rd) = fs::read_dir(&out_dir) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for e in rd.flatten() {
        let path = e.path();
        if !path.is_file() {
            continue;
        }
        let Some(ext) = path.extension().and_then(|x| x.to_str()) else {
            continue;
        };
        let ext = ext.to_ascii_lowercase();
        if !exts.contains(&ext.as_str()) {
            continue;
        }
        let meta = match e.metadata() {
            Ok(m) => m,
            Err(_) => continue,
        };
        let modified_at = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        out.push(crate::portable::PackEntry {
            name: e.file_name().to_string_lossy().into_owned(),
            path: path.to_string_lossy().into_owned(),
            bytes: meta.len(),
            modified_at,
        });
    }
    // 新的排前面，跟备份列表一个习惯
    out.sort_by(|a, b| b.modified_at.cmp(&a.modified_at));
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::Db;

    fn temp_db() -> (Db, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!(
            "tiku-import-{}-{}",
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

    fn doc(text: &str) -> Value {
        json!({
            "type": "doc",
            "content": [{ "type": "paragraph", "content": [{ "type": "text", "text": text }] }]
        })
    }

    /// 一份最小的导出：一个卡组、一个本机没有的题型、若干张卡。
    /// `cards` 给的是 (问题, 答案) 纯文本，字段包成 doc。
    /// 题型特意不用内置的「基础问答」：那会走「复用本地题型」分支，
    /// 这里要测的是「本地没有就新建一个」。
    fn sample(format: &str, schema: i64, cards: &[(&str, &str)]) -> Value {
        let rows: Vec<Value> = cards
            .iter()
            .enumerate()
            .map(|(i, (q, a))| {
                json!({
                    "id": format!("ext-card-{i}"),
                    "deck_id": "ext-deck",
                    "notetype_id": "ext-note",
                    "fields": if format == FORMAT_FLAT {
                        json!({ "问题": q, "答案": a })
                    } else {
                        json!({ "问题": doc(q), "答案": doc(a) })
                    },
                    "tags": ["导入"],
                    "config": {},
                })
            })
            .collect();
        json!({
            "format": format,
            "format_version": 1,
            "schema_version": schema,
            "exported_at_text": "20261203-120000",
            "decks": [{ "id": "ext-deck", "name": "数学", "parent_id": null }],
            "notetypes": [{
                "id": "ext-note",
                "name": "导入专用题型",
                "type": "QA",
                "fields": [{ "name": "问题", "order": 0 }, { "name": "答案", "order": 1 }],
                "templates": [{ "name": "Card 1", "front": "{{问题}}", "back": "{{答案}}" }]
            }],
            "cards": rows,
        })
    }

    fn source(dir: &Path, doc: &Value) -> Source {
        let p = dir.join("src.json");
        fs::write(&p, serde_json::to_string_pretty(doc).unwrap()).unwrap();
        Source::read(&p).expect("read source")
    }

    fn count(conn: &Connection, sql: &str) -> i64 {
        conn.query_row(sql, [], |r| r.get(0)).unwrap()
    }

    #[test]
    fn fingerprint_ignores_order_and_whitespace() {
        let a = json!({ "问题": "1+1 等于几？", "答案": "2" });
        let b = json!({ "答案": " 2\n", "问题": "1+1  等于几 ？" });
        let empty = json!({});
        // 空白被压掉、键序无关 → 同一张卡
        assert_eq!(
            fingerprint("数学 / 算术", &a, &empty),
            fingerprint("数学 / 算术", &b, &empty),
            "字段顺序与空白不该影响指纹"
        );
        // 换了卡组就是另一张卡
        assert_ne!(
            fingerprint("数学 / 算术", &a, &empty),
            fingerprint("数学 / 几何", &a, &empty)
        );
        // 一带多：材料相同、小题不同 → 不是同一张卡
        let q1 = json!({ "questions": [{ "id": "q-1", "kind": "QA", "fields": {} }] });
        let q2 = json!({ "questions": [{ "id": "q-1", "kind": "QA", "fields": {} },
                                        { "id": "q-2", "kind": "QA", "fields": {} }] });
        assert_ne!(
            fingerprint("数学 / 算术", &a, &q1),
            fingerprint("数学 / 算术", &a, &q2),
            "附题不同就该认成两张卡"
        );
        // 空 config 与不带 config 的普通卡指纹一致
        assert_eq!(
            fingerprint("数学 / 算术", &a, &empty),
            fingerprint("数学 / 算术", &a, &json!({}))
        );
    }

    #[test]
    fn as_doc_wraps_plain_text() {
        let d = as_doc(&json!("sin^2+cos^2=1"));
        assert_eq!(d["type"], "doc");
        assert_eq!(d["content"][0]["type"], "paragraph");
        assert_eq!(d["content"][0]["content"][0]["text"], "sin^2+cos^2=1");
        let already = json!({ "type": "doc", "content": [] });
        assert_eq!(as_doc(&already), already);
    }

    #[test]
    fn merge_then_duplicates_are_skipped() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let src = source(&dir, &sample(FORMAT_RICH, guard::SCHEMA_VERSION, &[("1+1?", "2")]));

        let pre = inspect(&conn, &src, Options::default()).unwrap();
        assert_eq!(pre.plan.cards_new, 1);
        assert_eq!(pre.plan.cards_duplicate, 0);
        assert_eq!(pre.plan.decks_new, 1);
        assert_eq!(pre.plan.notetypes_new, 1);
        assert!(pre.plan.problems.is_empty(), "{:?}", pre.plan.problems);
        // 预检不能写库
        assert_eq!(count(&conn, "SELECT count(*) FROM card"), 0);

        let tx = conn.unchecked_transaction().unwrap();
        let out = apply(&tx, &src, Options::default()).unwrap();
        tx.commit().unwrap();
        assert_eq!(out.report.cards_added, 1);
        assert_eq!(count(&conn, "SELECT count(*) FROM card"), 1);

        // 再导一次同一份：内容一样，应当全部跳过，且不新建第二个「数学」
        let pre2 = inspect(&conn, &src, Options::default()).unwrap();
        assert_eq!(pre2.plan.cards_new, 0);
        assert_eq!(pre2.plan.cards_duplicate, 1);
        assert_eq!(pre2.plan.decks_new, 0, "同名卡组应复用，不该建「数学(1)」");
        assert_eq!(pre2.plan.notetypes_new, 0, "同名同类型题型应复用");

        let tx = conn.unchecked_transaction().unwrap();
        let out = apply(&tx, &src, Options::default()).unwrap();
        tx.commit().unwrap();
        assert_eq!(out.report.cards_added, 0);
        assert_eq!(out.report.cards_skipped, 1);
        assert_eq!(count(&conn, "SELECT count(*) FROM card"), 1);
        assert_eq!(count(&conn, "SELECT count(*) FROM deck WHERE deleted = 0"), 1);

        drop(conn);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn keep_duplicates_adds_second_copy() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let src = source(&dir, &sample(FORMAT_RICH, guard::SCHEMA_VERSION, &[("同一张", "卡")]));

        let tx = conn.unchecked_transaction().unwrap();
        apply(&tx, &src, Options::default()).unwrap();
        tx.commit().unwrap();

        let keep = Options {
            keep_duplicates: true,
            ..Default::default()
        };
        let tx = conn.unchecked_transaction().unwrap();
        let out = apply(&tx, &src, keep).unwrap();
        tx.commit().unwrap();
        assert_eq!(out.report.cards_added, 1);
        assert_eq!(count(&conn, "SELECT count(*) FROM card"), 2);
        // 两张卡 id 必须不同：外部 id 不参与，全换新
        assert_eq!(
            count(&conn, "SELECT count(DISTINCT id) FROM card"),
            2,
            "复用外部 id 会变成静默覆盖"
        );

        drop(conn);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn deck_merged_by_name_path_not_new_copy() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        // 本地已有「数学」，且下面还有一层「算术」
        let math = db::create_deck(&conn, "数学", None).unwrap();
        let _sub = db::create_deck(&conn, "算术", Some(&math.id)).unwrap();

        let src = source(&dir, &sample(FORMAT_RICH, guard::SCHEMA_VERSION, &[("a", "b")]));
        let tx = conn.unchecked_transaction().unwrap();
        let out = apply(&tx, &src, Options::default()).unwrap();
        tx.commit().unwrap();

        assert_eq!(out.report.decks_created, 0, "应当挂到已有的「数学」下");
        assert_eq!(count(&conn, "SELECT count(*) FROM deck WHERE deleted = 0"), 2);
        // 卡确实落在原来那个「数学」里
        assert_eq!(
            count(
                &conn,
                "SELECT count(*) FROM card c JOIN deck d ON d.id = c.deck_id WHERE d.name = '数学'"
            ),
            1
        );

        drop(conn);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn flat_format_is_wrapped_and_flagged() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let src = source(&dir, &sample(FORMAT_FLAT, guard::SCHEMA_VERSION, &[("纯文本", "也能导")]));

        let pre = inspect(&conn, &src, Options::default()).unwrap();
        assert!(pre.plan.is_flat);
        assert!(
            pre.plan.notes.iter().any(|n| n.contains("富文本")),
            "必须提示格式会丢：{:?}",
            pre.plan.notes
        );

        let tx = conn.unchecked_transaction().unwrap();
        apply(&tx, &src, Options::default()).unwrap();
        tx.commit().unwrap();

        // 存进去的必须是 doc，不是裸字符串（裸字符串在编辑器里是空白）
        let raw: String = conn
            .query_row("SELECT fields FROM card LIMIT 1", [], |r| r.get(0))
            .unwrap();
        let fields: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(fields["问题"]["type"], "doc");
        assert_eq!(
            fields["问题"]["content"][0]["content"][0]["text"],
            Value::String("纯文本".into())
        );

        drop(conn);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn newer_schema_is_rejected() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let src = source(
            &dir,
            &sample(FORMAT_RICH, guard::SCHEMA_VERSION + 1, &[("x", "y")]),
        );
        let pre = inspect(&conn, &src, Options::default()).unwrap();
        assert!(
            pre.plan.problems.iter().any(|p| p.contains("更新的库结构")),
            "更高 schema 必须拦住：{:?}",
            pre.plan.problems
        );

        drop(conn);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn mid_batch_failure_rolls_back_everything() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();

        // 第二张卡指向文件里不存在的题型：第一张已经插进去了，事务必须整体回滚
        let mut doc = sample(FORMAT_RICH, guard::SCHEMA_VERSION, &[("第一张", "ok"), ("第二张", "坏")]);
        doc["cards"][1]["notetype_id"] = json!("no-such-notetype");
        let src = source(&dir, &doc);

        let tx = conn.unchecked_transaction().unwrap();
        let out = apply(&tx, &src, Options::default());
        assert!(out.is_err(), "坏引用应当报错");
        drop(tx); // 不 commit → 自动回滚

        assert_eq!(
            count(&conn, "SELECT count(*) FROM card"),
            0,
            "回滚后不该留下半批卡"
        );
        assert_eq!(
            count(&conn, "SELECT count(*) FROM deck WHERE deleted = 0"),
            0,
            "回滚后不该留下新建的卡组"
        );

        drop(conn);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn nested_new_decks_are_created_once() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();

        // 两层新卡组，两张卡分别落在父与子：父必须只建一次
        let mut doc = sample(FORMAT_RICH, guard::SCHEMA_VERSION, &[("a", "1"), ("b", "2")]);
        doc["decks"] = json!([
            { "id": "ext-deck", "name": "数学", "parent_id": null },
            { "id": "ext-child", "name": "算术", "parent_id": "ext-deck" }
        ]);
        doc["cards"][1]["deck_id"] = json!("ext-child");
        let src = source(&dir, &doc);

        let pre = inspect(&conn, &src, Options::default()).unwrap();
        assert_eq!(pre.plan.decks_new, 2, "父与子各算一个新建");
        assert_eq!(pre.plan.per_deck.len(), 2, "按卡组拆开统计");

        let tx = conn.unchecked_transaction().unwrap();
        let out = apply(&tx, &src, Options::default()).unwrap();
        tx.commit().unwrap();
        assert_eq!(out.report.decks_created, 2);
        assert_eq!(count(&conn, "SELECT count(*) FROM deck WHERE deleted = 0"), 2);
        // 子卡组的 path 应当以父卡组的 path 开头（物化路径没写错）
        let ok: i64 = conn
            .query_row(
                "SELECT count(*) FROM deck c JOIN deck p ON c.parent_id = p.id
                  WHERE c.path LIKE p.path || '%'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(ok, 1, "子卡组 path 应以父 path 为前缀");

        drop(conn);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn report_text_lists_every_card_and_explains_failure() {
        let report = Report {
            cards_added: 1,
            cards_skipped: 1,
            decks_created: 1,
            notetypes_created: 0,
            items: vec![
                ReportItem {
                    seq: 1,
                    status: "added".into(),
                    deck: "资料分析".into(),
                    preview: "1+1 等于几".into(),
                    reason: String::new(),
                },
                ReportItem {
                    seq: 2,
                    status: "skipped".into(),
                    deck: "资料分析".into(),
                    preview: "1+1 等于几".into(),
                    reason: "与库里已有卡片内容重复".into(),
                },
            ],
            missing_media: vec!["abc123".into()],
            media_added: 0,
            media_reused: 0,
        };
        let text = report_text(&report, "cards.csv", "20261204-170000");
        assert!(text.contains("来源文件：cards.csv"));
        assert!(text.contains("新增卡片：1"));
        assert!(text.contains("重复跳过：1"));
        assert!(text.contains("1. 新增[资料分析] 1+1 等于几"));
        assert!(text.contains("2. 跳过[资料分析] 1+1 等于几 — 与库里已有卡片内容重复"));
        assert!(text.contains("缺图 1 张"));
        assert!(text.contains("失败：0"));
    }
}
