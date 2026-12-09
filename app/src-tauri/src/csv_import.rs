//! CSV 手工映射导入。
//!
//! CSV 是给人看的宽表：一行一张卡，列名是中文，富文本被拍平成标记文本。
//! 所以这里不做任何「猜」，只做三件事：
//!
//! 1. 解析：BOM、CRLF、引号内逗号与换行、分隔符嗅探
//! 2. 映射：每一列由用户指定角色 —— 卡组 / 类型 / 标签 / 材料组 / 材料 / 字段 / 忽略
//! 3. 摊成 `importer::Source`，去重、卡组合并、整批事务全部白拿
//!
//! 平铺单题是一行一张卡；映射了「材料组」后，同组多行会合并成一张「一带多」，
//! 材料只写一次、每行按字段名落成一道小题（放 `card.config.questions`）。
//!
//! 标记载荷（`$x$`、`$$x$$`、`![alt](asset:id)`、`{{c1::答案}}`）会还原成
//! 对应的节点，所以「导出 CSV → 改内容 → 导回来」能闭环。拍平的是样式
//! （颜色 / 字号 / 上下标），这一点在导入报告里说清楚。
//!
//! 只认 UTF-8：Windows 上 Excel 默认存 GBK，读出来是乱码，宁可明确报错
//! 让用户另存为「CSV UTF-8」，也不要静默导入一堆问号。

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::fs;
use std::path::Path;

use crate::importer::{self, Options, Outcome, Source};

/// 导入来源标识。`importer` 只拿它区分富文本口径，不参与查重。
pub const FORMAT: &str = "tiku-csv";

const MAX_BYTES: u64 = 64 * 1024 * 1024;
/// 预览行数：够看清列对不对，又不至于把整个文件塞进界面
const SAMPLE_ROWS: usize = 20;

// ------------------------------------------------------------
// 列角色
// ------------------------------------------------------------

/// 一列在导入后扮演什么。
///
/// 序列化成 `{"role":"field","name":"问题"}`，前端按 `role` 分支渲染，
/// 不用记下标常量。
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "role", rename_all = "camelCase")]
pub enum Role {
    /// 不要这一列（导出附带的「状态 / 到期 / 间隔」等进度列都在这里）
    Ignore,
    /// 卡组，`父::子` 或「父 / 子」都认
    Deck,
    /// 题型名。含「填空」或 cloze 的按填空题处理
    Type,
    /// 标签，空格 / 逗号 / 顿号分隔
    Tags,
    /// 材料组：组号非空的行合并成一张「一带多」，同组多行各是一道小题
    Group,
    /// 材料正文（一带多的「内容」），只取同组第一段非空的
    Material,
    /// 正文字段。`name` 为空时退回列名
    Field {
        #[serde(default)]
        name: String,
    },
}

/// 前端提交的映射。
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Mapping {
    /// 分隔符，`,` / `;` / `\t` / `|`
    pub delimiter: String,
    pub has_header: bool,
    /// 与 CSV 列一一对应；比实际列短的部分按「忽略」处理
    pub columns: Vec<Role>,
    /// 没有卡组列时落到哪个卡组（`父::子` 也认）
    pub default_deck: Option<String>,
    /// 没有类型列时用哪个题型名
    pub default_notetype: Option<String>,
}

/// 读文件后的第一屏：列名、前 20 行、自动猜出来的映射。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snippet {
    pub path: String,
    pub file_name: String,
    pub bytes: u64,
    pub delimiter: String,
    pub has_header: bool,
    pub columns: Vec<String>,
    /// 数据行数（不含表头、不含全空行）
    pub total_rows: usize,
    /// 因为整行全空被跳过的行数
    pub skipped_rows: usize,
    pub sample: Vec<Vec<String>>,
    pub guess: Vec<Role>,
}

// ------------------------------------------------------------
// 入口
// ------------------------------------------------------------

/// 读文件并给出一份可改的初始映射。不碰库。
///
/// `delimiter` / `has_header` 有值时用用户指定的，否则按文件内容猜。
/// 界面改这两项都要重读列名（表头与「第 N 列」的字面量不同）。
pub fn snippet(
    path: &Path,
    delimiter: Option<&str>,
    has_header: Option<bool>,
) -> Result<Snippet, String> {
    let text = read_text(path)?;
    let delimiter = delimiter.map(delim_of).unwrap_or_else(|| sniff_delimiter(&text));
    let (rows, skipped_rows) = tidy(parse_csv(&text, delimiter));
    if rows.is_empty() {
        return Err("文件里没有数据行（只有空行或只有表头）".to_string());
    }

    let has_header = has_header.unwrap_or_else(|| looks_like_header(&rows[0]));
    let column_count = rows.iter().map(Vec::len).max().unwrap_or(0);
    let header: Vec<String> = if has_header {
        pad(&rows[0], column_count)
    } else {
        (1..=column_count).map(|i| format!("第 {i} 列")).collect()
    };

    let guess = if has_header {
        header.iter().map(|h| role_of_header(h)).collect()
    } else {
        // 没表头时按最常见的「问题, 答案」摆一个初始值，用户改起来比重选轻松
        (0..column_count)
            .map(|i| match i {
                0 => Role::Field {
                    name: "正面".to_string(),
                },
                1 => Role::Field {
                    name: "背面".to_string(),
                },
                _ => Role::Ignore,
            })
            .collect()
    };

    let data = if has_header { &rows[1..] } else { &rows[..] };
    let sample: Vec<Vec<String>> = data
        .iter()
        .take(SAMPLE_ROWS)
        .map(|r| pad(r, column_count))
        .collect();

    Ok(Snippet {
        path: path.to_string_lossy().into_owned(),
        file_name: path
            .file_name()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_default(),
        bytes: fs::metadata(path).map(|m| m.len()).unwrap_or(0),
        delimiter: delim_label(delimiter).to_string(),
        has_header,
        columns: header,
        total_rows: data.len(),
        skipped_rows,
        sample,
        guess,
    })
}

/// 按映射摊成 `importer::Source`。后续预检与执行共用这一份，预览不会骗人。
pub fn to_source(path: &Path, map: &Mapping) -> Result<Source, String> {
    let text = read_text(path)?;
    let delimiter = delim_of(&map.delimiter);
    let (rows, _) = tidy(parse_csv(&text, delimiter));
    if rows.is_empty() {
        return Err("文件里没有数据行（只有空行或只有表头）".to_string());
    }

    let width = rows.iter().map(Vec::len).max().unwrap_or(0);
    let header = if map.has_header {
        pad(&rows[0], width)
    } else {
        (1..=width).map(|i| format!("第 {i} 列")).collect()
    };
    let data: &[Vec<String>] = if map.has_header {
        if rows.len() <= 1 {
            return Err("勾了「首行是表头」，但表头下面没有数据".to_string());
        }
        &rows[1..]
    } else {
        &rows[..]
    };

    let cols: Vec<Role> = (0..width)
        .map(|i| map.columns.get(i).cloned().unwrap_or(Role::Ignore))
        .collect();

    let deck_col = cols.iter().position(|r| matches!(r, Role::Deck));
    let type_col = cols.iter().position(|r| matches!(r, Role::Type));
    let tags_col = cols.iter().position(|r| matches!(r, Role::Tags));
    let group_col = cols.iter().position(|r| matches!(r, Role::Group));
    let material_col = cols.iter().position(|r| matches!(r, Role::Material));

    let mut field_cols: Vec<(usize, String)> = Vec::new();
    for (i, role) in cols.iter().enumerate() {
        let Role::Field { name } = role else {
            continue;
        };
        let mut label = name.trim().to_string();
        if label.is_empty() {
            label = header.get(i).cloned().unwrap_or_else(|| format!("第 {} 列", i + 1));
        }
        // 同名列会互相覆盖（后者把前者挤掉），加序号保两份内容都在
        let base = label.clone();
        let mut n = 2;
        while field_cols.iter().any(|(_, x)| *x == label) {
            label = format!("{base}（{n}）");
            n += 1;
        }
        field_cols.push((i, label));
    }
    // 材料组可以只有材料正文、小题全空（导入后就是一段纯材料），
    // 没有材料组列时字段才是必需的。
    if field_cols.is_empty() && group_col.is_none() {
        return Err("至少要把一列映射成字段，否则导入的卡片没有内容".to_string());
    }

    let default_deck = map
        .default_deck
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("未分组");
    let default_notetype = map
        .default_notetype
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("CSV 导入");

    let mut decks = DeckBuilder::default();
    let mut notes: Vec<Value> = Vec::new();
    let mut note_index: HashMap<(String, String), String> = HashMap::new();
    let mut cards: Vec<Value> = Vec::new();
    let tag = short_hash(&path.to_string_lossy());
    // (卡组 id, 组号) → 卡片在 cards 里的下标；同组多行合并成一张「一带多」
    let mut groups: HashMap<(String, String), usize> = HashMap::new();

    for (row_no, row) in data.iter().enumerate() {
        let cell = |i: usize| row.get(i).map(String::as_str).unwrap_or("");

        let deck_raw = deck_col.map(cell).unwrap_or("").trim();
        let parts = deck_parts(if deck_raw.is_empty() {
            default_deck
        } else {
            deck_raw
        });
        let deck_id = decks.ensure(&parts);

        let tags: Vec<String> = tags_col
            .map(cell)
            .map(split_tags)
            .unwrap_or_default();

        // 组号非空 → 这一行属于某张「一带多」：新材料组就建卡，已出现过就续小题。
        // 不同卡组的同名组号不合并，所以键里带 deck_id。
        let group_raw = group_col.map(cell).unwrap_or("").trim();
        if !group_raw.is_empty() {
            let key = (deck_id.clone(), group_raw.to_string());
            let idx = match groups.get(&key) {
                Some(i) => *i,
                None => {
                    let notetype_id = knowledge_note(&mut note_index, &mut notes, &tag);
                    cards.push(json!({
                        "id": format!("csv-card:{tag}:g{}", groups.len()),
                        "deck_id": deck_id,
                        "notetype_id": notetype_id,
                        "fields": {},
                        "tags": [],
                        "config": { "questions": [] },
                    }));
                    let i = cards.len() - 1;
                    groups.insert(key, i);
                    i
                }
            };

            // 材料只取同组第一段非空的，避免重复组号行把正文覆盖掉
            if let Some(col) = material_col {
                let raw = cell(col).trim();
                if !raw.is_empty() && cards[idx]["fields"].get("内容").is_none() {
                    cards[idx]["fields"]["内容"] = marker_to_doc(raw, false);
                }
            }
            // 标签取并集
            if let Some(arr) = cards[idx]["tags"].as_array_mut() {
                for t in &tags {
                    if !arr.iter().any(|x| x.as_str() == Some(t.as_str())) {
                        arr.push(json!(t));
                    }
                }
            }
            // 这一行的小题：字段名决定归属，选项非空就是选择题
            if let Some(mut q) = question_of(&field_cols, row) {
                let arr = cards[idx]["config"]["questions"]
                    .as_array_mut()
                    .expect("材料组的 questions 一定是数组");
                q["id"] = json!(format!("q-{}", arr.len() + 1));
                arr.push(q);
            }
            continue;
        }

        let type_label = type_col.map(cell).unwrap_or("").trim();
        let type_name = if type_label.is_empty() {
            default_notetype.to_string()
        } else {
            type_label.to_string()
        };
        let ty = notetype_type(&type_name);
        // 类型写了「一带多 / 材料题」却没有组号，就无从合并成一张卡
        if ty == "KNOWLEDGE" {
            return Err(format!(
                "第 {} 行类型是「{type_name}」，但没有填「材料组」组号；同组每行请填同一个组号，并把一列映射成「材料组」",
                row_no + usize::from(map.has_header) + 1
            ));
        }
        let cloze = ty == "CLOZE";

        let mut fields = Map::new();
        let mut has_content = false;
        for (col, name) in &field_cols {
            let raw = cell(*col);
            if !raw.trim().is_empty() {
                has_content = true;
            }
            fields.insert(name.clone(), marker_to_doc(raw, cloze));
        }
        // 全空的行走不到建卡，也不该在源里留下一个空卡组
        if !has_content {
            continue;
        }

        if !note_index.contains_key(&(type_name.clone(), ty.to_string())) {
            let id = format!("csv-note:{tag}:{ty}:{type_name}");
            note_index.insert((type_name.clone(), ty.to_string()), id.clone());
            notes.push(json!({
                "id": id,
                "name": type_name,
                "type": ty,
                "fields": field_cols.iter().enumerate()
                    .map(|(i, (_, n))| json!({ "name": n, "order": i as i64 }))
                    .collect::<Vec<_>>(),
                "templates": templates_for(&field_cols, ty),
            }));
        }
        let notetype_id = note_index[&(type_name.clone(), ty.to_string())].clone();

        cards.push(json!({
            "id": format!("csv-card:{tag}:{row_no}"),
            "deck_id": deck_id,
            "notetype_id": notetype_id,
            "fields": fields,
            "tags": tags,
            "config": {},
        }));
    }

    if cards.is_empty() {
        return Err("所有行在映射成字段的列上都是空的，没有可导入的卡片".to_string());
    }

    Ok(Source::from_parts(
        path.to_string_lossy().into_owned(),
        fs::metadata(path).map(|m| m.len()).unwrap_or(0),
        FORMAT.to_string(),
        crate::guard::SCHEMA_VERSION,
        None,
        decks.rows,
        notes,
        cards,
        Vec::new(),
    ))
}

// ------------------------------------------------------------
// 预检 / 执行
// ------------------------------------------------------------

/// 干跑：算清楚会新建几个卡组、几题型、多少张卡、多少重复。不写库。
pub fn plan(
    conn: &rusqlite::Connection,
    path: &Path,
    map: &Mapping,
    keep_duplicates: bool,
) -> Result<Outcome, String> {
    let source = to_source(path, map)?;
    let opt = Options {
        keep_duplicates,
        // CSV 的字段名是用户自己映射出来的，本地同名题型的字段八成对不上
        // （本机的「填空」是「内容」，CSV 里是「正面 / 背面」），复用等于
        // 把整行内容倒进不存在的字段、导进去全是空白卡。宁可另建一个。
        strict_notetype: true,
        alias_suffix: "（CSV）",
    };
    let mut out = importer::inspect(conn, &source, opt)?;
    annotate(&mut out);
    Ok(out)
}

/// 真导入。整批一个事务，要么全进要么一条不进（CSV 没有媒体要落盘）。
pub fn import(
    conn: &rusqlite::Connection,
    path: &Path,
    map: &Mapping,
    keep_duplicates: bool,
) -> Result<Outcome, String> {
    let source = to_source(path, map)?;
    let opt = Options {
        keep_duplicates,
        // CSV 的字段名是用户自己映射出来的，本地同名题型的字段八成对不上
        // （本机的「填空」是「内容」，CSV 里是「正面 / 背面」），复用等于
        // 把整行内容倒进不存在的字段、导进去全是空白卡。宁可另建一个。
        strict_notetype: true,
        alias_suffix: "（CSV）",
    };
    let pre = importer::inspect(conn, &source, opt)?;
    if !pre.plan.problems.is_empty() {
        return Err(pre.plan.problems.join("；"));
    }
    // 一条都不会写时干脆别开事务，也别把「成功导入 0 张」说成一次写入
    if pre.plan.cards_new == 0 {
        let mut out = pre;
        annotate(&mut out);
        return Ok(out);
    }

    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("开事务失败：{e}"))?;
    let mut out = importer::apply(&tx, &source, opt)?;
    tx.commit()
        .map_err(|e| format!("提交失败，已回滚：{e}"))?;
    annotate(&mut out);
    Ok(out)
}

/// CSV 固有的信息损失，写进预检提示，别让用户以为是程序吞了内容。
fn annotate(out: &mut Outcome) {
    let note = "CSV 是拍平的宽表：公式、图片、填空按标记还原，颜色 / 字号 / 上下标会丢";
    if !out.plan.notes.iter().any(|n| n == note) {
        out.plan.notes.push(note.to_string());
    }
    let note = "导入的卡片一律从「新卡」开始，CSV 里的状态 / 到期 / 错误次数不会带过来";
    if !out.plan.notes.iter().any(|n| n == note) {
        out.plan.notes.push(note.to_string());
    }
}

// ------------------------------------------------------------
// 读文件
// ------------------------------------------------------------

fn read_text(path: &Path) -> Result<String, String> {
    let meta = fs::metadata(path).map_err(|e| format!("读不到文件 {}：{e}", path.display()))?;
    if meta.len() > MAX_BYTES {
        return Err(format!(
            "文件 {} MB，超过 {} MB 上限。上万张卡请拆成几个 CSV 分批导入",
            meta.len() / 1024 / 1024,
            MAX_BYTES / 1024 / 1024
        ));
    }
    let bytes = fs::read(path).map_err(|e| format!("读文件失败：{e}"))?;
    let body = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(&bytes);
    std::str::from_utf8(body).map(str::to_string).map_err(|_| {
        "这个 CSV 不是 UTF-8 编码（Windows 上 Excel 默认存成 GBK，读出来会是乱码）。\
         请在 Excel 里「另存为 → CSV UTF-8（逗号分隔）」，或用记事本另存为 UTF-8 再导入"
            .to_string()
    })
}

// ------------------------------------------------------------
// CSV 解析
// ------------------------------------------------------------

/// 按引号外的字符猜分隔符。逗号优先，其次是分号 / Tab / 竖线。
fn sniff_delimiter(text: &str) -> char {
    let first_line = text.lines().find(|l| !l.trim().is_empty()).unwrap_or("");
    let mut counts = [(',', 0usize), (';', 0), ('\t', 0), ('|', 0)];
    let mut in_quotes = false;
    for ch in first_line.chars() {
        match ch {
            '"' => in_quotes = !in_quotes,
            _ if in_quotes => {}
            _ => {
                if let Some(slot) = counts.iter_mut().find(|(d, _)| *d == ch) {
                    slot.1 += 1;
                }
            }
        }
    }
    // 数量相同（多为 0）时按表里的先后取，逗号天然优先
    counts
        .iter()
        .max_by_key(|(_, n)| *n)
        .filter(|(_, n)| *n > 0)
        .map(|(d, _)| *d)
        .unwrap_or(',')
}

/// 分隔符字符串 → 字符。空串与不认识的值一律当逗号。
fn delim_of(s: &str) -> char {
    match s {
        "" => ',',
        "\t" | "tab" | "\\t" => '\t',
        other => other.chars().next().unwrap_or(','),
    }
}

fn delim_label(d: char) -> &'static str {
    match d {
        '\t' => "\t",
        ';' => ";",
        '|' => "|",
        _ => ",",
    }
}

/// RFC 4180 风格解析：引号内的逗号、换行、成对双引号都是内容。
///
/// 容错优先：引号没闭合就把剩下全部当内容，不报错——用户在 Excel 里手写的
/// CSV 经常有半截引号，为此拒绝导入没有意义。
fn parse_csv(text: &str, delim: char) -> Vec<Vec<String>> {
    let mut rows: Vec<Vec<String>> = Vec::new();
    let mut row: Vec<String> = Vec::new();
    let mut cell = String::new();
    let mut in_quotes = false;
    let mut started = false;

    let chars: Vec<char> = text.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];

        if in_quotes {
            if c == '"' {
                if i + 1 < chars.len() && chars[i + 1] == '"' {
                    cell.push('"');
                    i += 2;
                    continue;
                }
                in_quotes = false;
                i += 1;
                continue;
            }
            // 引号内的换行是内容，统一成 \n（后面按行拆段）
            if c == '\r' {
                if i + 1 < chars.len() && chars[i + 1] == '\n' {
                    i += 1;
                }
                cell.push('\n');
                i += 1;
                continue;
            }
            cell.push(c);
            i += 1;
            continue;
        }

        match c {
            '"' if cell.trim().is_empty() => {
                // 单元格开头的引号才是包裹，中间的引号当字面量（Excel 有时这么写）
                cell.clear();
                in_quotes = true;
                started = true;
                i += 1;
            }
            _ if c == delim => {
                row.push(std::mem::take(&mut cell));
                started = true;
                i += 1;
            }
            '\r' | '\n' => {
                if c == '\r' && i + 1 < chars.len() && chars[i + 1] == '\n' {
                    i += 1;
                }
                row.push(std::mem::take(&mut cell));
                rows.push(std::mem::take(&mut row));
                started = false;
                i += 1;
            }
            _ => {
                cell.push(c);
                started = true;
                i += 1;
            }
        }
    }

    if !cell.is_empty() || !row.is_empty() || started {
        row.push(cell);
        rows.push(row);
    }
    rows
}

/// 去掉整行全空的，并把行宽补齐（引号里的换行不会让行错位，但手改的文件会）。
fn tidy(rows: Vec<Vec<String>>) -> (Vec<Vec<String>>, usize) {
    let width = rows.iter().map(Vec::len).max().unwrap_or(0);
    let before = rows.len();
    let kept: Vec<Vec<String>> = rows
        .into_iter()
        .filter(|r| !r.iter().all(|c| c.trim().is_empty()))
        .map(|r| pad(&r, width))
        .collect();
    let skipped = before.saturating_sub(kept.len());
    (kept, skipped)
}

fn pad(row: &[String], width: usize) -> Vec<String> {
    let mut out = row.to_vec();
    out.resize(width.max(row.len()), String::new());
    out
}

/// 首行像不像表头：只要有一个单元格是纯数字，就认为这是数据行。
fn looks_like_header(row: &[String]) -> bool {
    !row.iter().any(|c| {
        let t = c.trim();
        !t.is_empty() && t.parse::<f64>().is_ok()
    })
}

/// 按列名猜初始映射。认得出的角色直接对上，其余当字段。
fn role_of_header(name: &str) -> Role {
    let t = name.trim();
    let lower = t.to_lowercase();
    match t {
        "卡组" | "牌组" | "卡组路径" => Role::Deck,
        "类型" | "题型" | "笔记类型" => Role::Type,
        "标签" | "tag" | "tags" => Role::Tags,
        "材料组" | "材料分组" | "题组" => Role::Group,
        "材料" | "材料正文" | "大题干" => Role::Material,
        // 导出附带的进度列，导回来只会覆盖本地进度，默认不导；
        // 题号只用来给人看，材料组按「组号」合并，行内序号不参与建卡
        "状态" | "到期" | "间隔" | "间隔(天)" | "错误次数" | "复习次数" | "创建" | "更新"
        | "难度" | "评分" | "题号" | "序号" => Role::Ignore,
        _ if lower == "deck" => Role::Deck,
        _ if lower == "type" || lower == "notetype" => Role::Type,
        _ if t.is_empty() => Role::Ignore,
        _ => Role::Field {
            name: t.to_string(),
        },
    }
}

/// 题型名 → 本机的 notetype.type。
///
/// 认得出「填空 / 选择题 / 正反面」就用原生类型，其余按问答处理。
/// 这样 CSV 里写「选择题」能复用本机的选择题题型，而不是另建一个同名问答。
pub(crate) fn notetype_type(name: &str) -> &'static str {
    let lower = name.to_lowercase();
    if name.contains("填空") || lower.contains("cloze") {
        "CLOZE"
    } else if name.contains("选择") || lower.contains("choice") {
        "CHOICE"
    } else if name.contains("正反面") || name.contains("笔记") || lower == "note" {
        "NOTE"
    } else if name.contains("一带多") || name.contains("材料题") || lower == "knowledge" {
        "KNOWLEDGE"
    } else {
        "QA"
    }
}

fn split_tags(s: &str) -> Vec<String> {
    s.split(|c: char| c.is_whitespace() || c == ',' || c == '，' || c == '、' || c == ';')
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .map(|t| t.trim_start_matches('#').to_string())
        .filter(|t| !t.is_empty())
        .collect()
}

fn templates_for(field_cols: &[(usize, String)], ty: &str) -> Value {
    let first = &field_cols[0].1;
    if ty == "CLOZE" {
        // 填空题只有一套正反面：遮哪一组由复习单元决定，模板不用分
        return json!([{
            "name": "填空",
            "front": format!("{{{{cloze:{first}}}}}"),
            "back": format!("{{{{cloze:{first}}}}}"),
        }]);
    }
    // 选择题的原生背面只放「题干 + 选项」，答案与解析由界面按字段单独渲染；
    // 其余题型（问答 / 笔记）仍把后续字段依次拼到背面。
    let back = if ty == "CHOICE" && field_cols.len() > 1 {
        let options = &field_cols[1].1;
        format!("{{{{{first}}}}}\n\n{{{{{options}}}}}")
    } else {
        let names: Vec<String> = field_cols.iter().skip(1).map(|(_, n)| n.clone()).collect();
        let names = if names.is_empty() {
            vec![first.clone()]
        } else {
            names
        };
        names
            .iter()
            .map(|n| format!("{{{{{n}}}}}"))
            .collect::<Vec<_>>()
            .join("\n\n")
    };
    json!([{
        "name": "卡片 1",
        "front": format!("{{{{{first}}}}}"),
        "back": back,
    }])
}

fn short_hash(s: &str) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(s.as_bytes());
    digest[..6].iter().map(|b| format!("{b:02x}")).collect()
}

/// 「一带多」的题型定义：正文只有「内容」一个字段，小题放 `card.config.questions`。
///
/// 名字和字段与内置题型一致，CSV 的严格模式（同名同字段复用）会直接挂到本机
/// 那张「一带多」上，不会另建一个「一带多（CSV）」。
fn knowledge_note(
    note_index: &mut HashMap<(String, String), String>,
    notes: &mut Vec<Value>,
    tag: &str,
) -> String {
    let key = ("一带多".to_string(), "KNOWLEDGE".to_string());
    if let Some(id) = note_index.get(&key) {
        return id.clone();
    }
    let id = format!("csv-note:{tag}:KNOWLEDGE:一带多");
    note_index.insert(key, id.clone());
    notes.push(json!({
        "id": id,
        "name": "一带多",
        "type": "KNOWLEDGE",
        "fields": [{ "name": "内容", "order": 0 }],
        "templates": [{ "name": "卡片 1", "front": "{{内容}}", "back": "{{内容}}" }],
    }));
    id
}

/// 材料组的一行 → 一道小题。
///
/// 字段名决定内容归属：题干 / 问题 / 内容 / 题目 → 题干，选项 → 选项，
/// 答案 → 答案，解析 → 解析；选项非空即选择题，含 `{{c` 标记即填空，否则问答。
fn question_of(field_cols: &[(usize, String)], row: &[String]) -> Option<Value> {
    let get = |i: usize| row.get(i).map(String::as_str).unwrap_or("").trim();
    let mut stem = String::new();
    let mut options = String::new();
    let mut answer = String::new();
    let mut analysis = String::new();
    for (col, name) in field_cols {
        let raw = get(*col);
        if raw.is_empty() {
            continue;
        }
        match name.as_str() {
            "题干" | "问题" | "内容" | "题目" => {
                if stem.is_empty() {
                    stem = raw.to_string();
                }
            }
            "选项" => options = raw.to_string(),
            "答案" | "正确答案" => answer = raw.to_string(),
            "解析" | "分析" => analysis = raw.to_string(),
            _ => {
                if stem.is_empty() {
                    stem = raw.to_string();
                }
            }
        }
    }
    if stem.is_empty() && options.is_empty() && answer.is_empty() {
        return None;
    }

    let kind = if !options.is_empty() {
        "CHOICE"
    } else if stem.contains("{{c") {
        "CLOZE"
    } else {
        "QA"
    };
    let mut fields = Map::new();
    match kind {
        "CHOICE" => {
            put_marker(&mut fields, "题干", &stem, false);
            put_marker(&mut fields, "选项", &options, false);
            put_marker(&mut fields, "答案", &answer, false);
            put_marker(&mut fields, "解析", &analysis, false);
        }
        "CLOZE" => {
            put_marker(&mut fields, "内容", &stem, true);
            put_marker(&mut fields, "解析", &analysis, false);
        }
        _ => {
            put_marker(&mut fields, "问题", &stem, false);
            put_marker(&mut fields, "答案", &answer, false);
            put_marker(&mut fields, "解析", &analysis, false);
        }
    }
    Some(json!({ "id": "", "kind": kind, "fields": fields }))
}

fn put_marker(fields: &mut Map<String, Value>, name: &str, s: &str, cloze: bool) {
    if !s.trim().is_empty() {
        fields.insert(name.to_string(), marker_to_doc(s, cloze));
    }
}

// ------------------------------------------------------------
// 卡组树
// ------------------------------------------------------------

/// `父::子` 或「父 / 子」都拆成层级。`::` 优先（Anki 习惯）。
fn deck_parts(raw: &str) -> Vec<String> {
    let s = raw.trim();
    if s.is_empty() {
        return Vec::new();
    }
    let parts: Vec<String> = if s.contains("::") {
        s.split("::").map(|x| x.trim().to_string()).collect()
    } else if s.contains('/') {
        s.split('/').map(|x| x.trim().to_string()).collect()
    } else {
        vec![s.to_string()]
    };
    parts.into_iter().filter(|p| !p.is_empty()).collect()
}

/// 按名字路径建卡组行，祖先补齐（否则子卡组的名字拼不出来）。
///
/// 只留真被引用的：`ensure` 只在有行落到该路径时调用，空卡组不会进源。
#[derive(Default)]
struct DeckBuilder {
    rows: Vec<Value>,
    index: HashMap<String, String>,
}

impl DeckBuilder {
    fn ensure(&mut self, parts: &[String]) -> String {
        if parts.is_empty() {
            return self.ensure(&["未分组".to_string()]);
        }
        let mut parent: Option<String> = None;
        let mut path: Vec<String> = Vec::new();
        for part in parts {
            path.push(part.clone());
            let key = path.join("/");
            if let Some(id) = self.index.get(&key) {
                parent = Some(id.clone());
                continue;
            }
            let id = format!("csv-deck:{key}");
            self.rows.push(json!({
                "id": id,
                "name": part,
                "parent_id": parent,
            }));
            self.index.insert(key, id.clone());
            parent = Some(id);
        }
        parent.unwrap_or_default()
    }
}

// ------------------------------------------------------------
// 标记文本 → doc
// ------------------------------------------------------------

/// 把 `content::to_marker_source` 的输出还原成 doc。
///
/// 这是导出的逆运算，只覆盖导出会产出的那几种标记：段落（换行）、
/// `$…$` 行内公式、`$$…$$` 独立公式、` ``` ` 围栏代码块、
/// `![alt](asset:id?w=N)` 图片、`{{cN::答案::提示}}` 填空。样式（颜色/字号/
/// 上下标）在 CSV 里本来就已经没了，无从还原。
pub(crate) fn marker_to_doc(text: &str, cloze: bool) -> Value {
    let lines: Vec<&str> = text.split('\n').collect();
    let mut blocks: Vec<Value> = Vec::new();
    let mut i = 0;

    while i < lines.len() {
        let line = lines[i].trim_end_matches('\r').trim_end();
        if line.trim().is_empty() {
            i += 1;
            continue;
        }

        // 围栏代码块：导出时是「三个反引号 + 语言 → 原文 → 三个反引号」，
        // 里面的换行属于内容，不能按段落拆
        if let Some(lang) = fence_open(line) {
            let mut body: Vec<&str> = Vec::new();
            i += 1;
            while i < lines.len() {
                let l = lines[i].trim_end_matches('\r');
                if l.trim_end() == "```" {
                    i += 1;
                    break;
                }
                body.push(l);
                i += 1;
            }
            blocks.push(json!({
                "type": "code_block",
                "attrs": { "lang": lang },
                "content": [{ "type": "text", "text": body.join("\n") }],
            }));
            continue;
        }

        // 独立公式：单行 `$$…$$`，也容忍导出后被手工拆成多行
        if let Some(latex) = one_line_math(line) {
            blocks.push(json!({ "type": "math_block", "attrs": { "latex": latex } }));
            i += 1;
            continue;
        }
        if line.trim_start().starts_with("$$") {
            let mut body = vec![line.trim().trim_start_matches("$$").to_string()];
            i += 1;
            let mut closed = false;
            while i < lines.len() {
                let l = lines[i].trim_end_matches('\r').trim_end();
                if let Some(head) = l.strip_suffix("$$") {
                    body.push(head.to_string());
                    i += 1;
                    closed = true;
                    break;
                }
                body.push(l.to_string());
                i += 1;
            }
            let latex = body.join("\n").trim().to_string();
            // 只有开头没有结尾的 `$$` 多半是误用，按普通文字留着，别吞掉后半篇
            if closed && !latex.is_empty() {
                blocks.push(json!({ "type": "math_block", "attrs": { "latex": latex } }));
            } else {
                let content = inline_nodes(&format!("$${latex}"), cloze);
                if !content.is_empty() {
                    blocks.push(json!({ "type": "paragraph", "content": content }));
                }
            }
            continue;
        }

        let content = inline_nodes(line, cloze);
        if !content.is_empty() {
            blocks.push(json!({ "type": "paragraph", "content": content }));
        }
        i += 1;
    }

    if blocks.is_empty() {
        blocks.push(json!({ "type": "paragraph" }));
    }
    json!({ "type": "doc", "content": blocks })
}

/// 围栏开头 → 语言。不是围栏返回 `None`。
fn fence_open(line: &str) -> Option<String> {
    let t = line.trim_start();
    let rest = t.strip_prefix("```")?;
    // 四个反引号是「代码里含三个反引号」的写法，这里只认三个
    if rest.starts_with('`') {
        return None;
    }
    Some(rest.trim().to_string())
}

/// 整行就是 `$$…$$` 时当独立公式。混在文字里的 `$$` 不碰。
fn one_line_math(line: &str) -> Option<String> {
    let t = line.trim();
    if t.len() >= 4 && t.starts_with("$$") && t.ends_with("$$") {
        let inner = t[2..t.len() - 2].trim();
        if !inner.is_empty() && !inner.contains("$$") {
            return Some(inner.to_string());
        }
    }
    None
}

fn inline_nodes(s: &str, cloze: bool) -> Vec<Value> {
    let b: Vec<char> = s.chars().collect();
    let mut out: Vec<Value> = Vec::new();
    let mut buf = String::new();
    let mut i = 0;

    macro_rules! flush {
        () => {
            if !buf.is_empty() {
                out.push(json!({ "type": "text", "text": std::mem::take(&mut buf) }));
            }
        };
    }

    while i < b.len() {
        let c = b[i];

        // 转义：`\$`、`\!`、`{{` 之类都按字面量
        if c == '\\' && i + 1 < b.len() {
            buf.push(b[i + 1]);
            i += 2;
            continue;
        }

        if c == '!' && i + 1 < b.len() && b[i + 1] == '[' {
            if let Some((node, next)) = scan_image(&b, i) {
                flush!();
                out.push(node);
                i = next;
                continue;
            }
        }

        // 图片遮罩注解 `{{oi:gid,x,y,w,h,答案}}`：CSV 里带着也没法还原成遮罩，
        // 直接吃掉，别让它变成正文里的乱码
        if c == '{' && i + 3 < b.len() && b[i + 1] == '{' && b[i + 2] == 'o' && b[i + 3] == 'i' {
            if let Some(next) = scan_until_braces(&b, i) {
                i = next;
                continue;
            }
        }

        if cloze && c == '{' && i + 2 < b.len() && b[i + 1] == '{' && b[i + 2] == 'c' {
            if let Some((gid, ans, hint, next)) = scan_cloze(&b, i) {
                flush!();
                let inner = inline_nodes(&ans, false);
                out.push(json!({
                    "type": "cloze",
                    "attrs": { "gid": gid, "hint": hint },
                    "content": inner,
                }));
                i = next;
                continue;
            }
        }

        if c == '$' {
            if let Some(end) = find_closing_dollar(&b, i + 1) {
                if end > i + 1 {
                    flush!();
                    let latex: String = b[i + 1..end].iter().collect();
                    out.push(json!({ "type": "math_inline", "attrs": { "latex": latex } }));
                    i = end + 1;
                    continue;
                }
            }
        }

        buf.push(c);
        i += 1;
    }
    flush!();
    out
}

fn find_closing_dollar(b: &[char], from: usize) -> Option<usize> {
    let mut j = from;
    while j < b.len() {
        match b[j] {
            '\\' => j += 2,
            '$' => return Some(j),
            _ => j += 1,
        }
    }
    None
}

/// `![alt](asset:id?w=60)` → image 节点。不是 asset: 链接就返回 None（当普通文本）。
fn scan_image(b: &[char], start: usize) -> Option<(Value, usize)> {
    let mut j = start + 2;
    let alt_start = j;
    while j < b.len() && b[j] != ']' {
        j += 1;
    }
    if j >= b.len() || j + 1 >= b.len() || b[j + 1] != '(' {
        return None;
    }
    let alt: String = b[alt_start..j].iter().collect();

    let mut k = j + 2;
    let url_start = k;
    while k < b.len() && b[k] != ')' {
        k += 1;
    }
    if k >= b.len() {
        return None;
    }
    let url: String = b[url_start..k].iter().collect();
    let rest = url.trim().strip_prefix("asset:")?;

    let (asset, width) = match rest.split_once("?w=") {
        Some((a, w)) => (a.trim().to_string(), w.trim().parse::<i64>().ok()),
        None => (rest.trim().to_string(), None),
    };
    if asset.is_empty() {
        return None;
    }

    let mut attrs = json!({ "asset": asset, "alt": alt });
    if let Some(w) = width {
        attrs["width"] = json!(w.clamp(5, 100));
    }
    Some((json!({ "type": "image", "attrs": attrs }), k + 1))
}

/// `{{oi:…}}` 跳到结尾，返回 `}}` 之后的下标。
fn scan_until_braces(b: &[char], start: usize) -> Option<usize> {
    let mut j = start;
    while j + 1 < b.len() {
        if b[j] == '}' && b[j + 1] == '}' {
            return Some(j + 2);
        }
        j += 1;
    }
    None
}

/// `{{c1::答案::提示}}` → (gid, 答案, 提示, 结束下标)
fn scan_cloze(b: &[char], start: usize) -> Option<(i64, String, String, usize)> {
    let mut j = start + 3; // 跳过 `{{c`
    let gid_start = j;
    while j < b.len() && b[j].is_ascii_digit() {
        j += 1;
    }
    if j == gid_start {
        return None;
    }
    let gid: i64 = b[gid_start..j].iter().collect::<String>().parse().ok()?;
    if j + 1 >= b.len() || b[j] != ':' || b[j + 1] != ':' {
        return None;
    }
    j += 2;
    let body_start = j;
    let mut end = None;
    while j + 1 < b.len() {
        if b[j] == '}' && b[j + 1] == '}' {
            end = Some(j);
            break;
        }
        j += 1;
    }
    let end = end?;
    let body: String = b[body_start..end].iter().collect();
    // 提示用最后一个 `::` 分隔：答案里出现 `12::30` 这种才不会被拆错
    let (ans, hint) = match body.rfind("::") {
        Some(p) => (body[..p].to_string(), body[p + 2..].to_string()),
        None => (body, String::new()),
    };
    Some((gid.max(1), ans, hint, end + 2))
}

// ------------------------------------------------------------
// 测试
// ------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn row(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn quoted_fields_keep_commas_and_newlines() {
        let text = "a,\"b,c\",\"d\ne\"\n1,2,3\n";
        let rows = parse_csv(text, ',');
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0], row(&["a", "b,c", "d\ne"]));
        assert_eq!(rows[1], row(&["1", "2", "3"]));
    }

    #[test]
    fn doubled_quotes_become_one() {
        let rows = parse_csv("x,\"他说\"\"好\"\"\",y\n", ',');
        assert_eq!(rows[0][1], "他说\"好\"");
    }

    #[test]
    fn crlf_and_unclosed_quote_are_tolerated() {
        let rows = parse_csv("a,b\r\n\"没闭合,c\r\n", ',');
        assert_eq!(rows[0], row(&["a", "b"]));
        // 没闭合的引号按标准行为吞掉后面所有内容，不报错也不丢字
        assert_eq!(rows.len(), 2);
        assert!(rows[1][0].contains("没闭合,c"), "{:?}", rows[1]);
    }

    #[test]
    fn sniffs_delimiter_from_first_line() {
        assert_eq!(sniff_delimiter("a,b,c\n1,2,3"), ',');
        assert_eq!(sniff_delimiter("a;b;c\n1;2;3"), ';');
        assert_eq!(sniff_delimiter("a\tb\tc\n1\t2\t3"), '\t');
        // 引号里的逗号不算
        assert_eq!(sniff_delimiter("\"a,b\";c\n1;2"), ';');
        assert_eq!(sniff_delimiter("单列\n1"), ',');
    }

    #[test]
    fn header_guess_uses_numeric_first_row() {
        assert!(looks_like_header(&row(&["卡组", "类型", "正面"])));
        assert!(!looks_like_header(&row(&["1", "问答", "小于"])));
    }

    #[test]
    fn export_columns_map_to_expected_roles() {
        assert_eq!(role_of_header("卡组"), Role::Deck);
        assert_eq!(role_of_header("类型"), Role::Type);
        assert_eq!(role_of_header("标签"), Role::Tags);
        assert_eq!(role_of_header("材料组"), Role::Group);
        assert_eq!(role_of_header("材料"), Role::Material);
        assert_eq!(role_of_header("题号"), Role::Ignore);
        assert_eq!(role_of_header("状态"), Role::Ignore);
        assert_eq!(role_of_header("间隔(天)"), Role::Ignore);
        assert_eq!(
            role_of_header("正面"),
            Role::Field {
                name: "正面".into()
            }
        );
    }

    #[test]
    fn deck_path_splits_on_double_colon_and_slash() {
        assert_eq!(deck_parts("资料分析::速算"), vec!["资料分析", "速算"]);
        assert_eq!(deck_parts("资料分析 / 速算"), vec!["资料分析", "速算"]);
        assert_eq!(deck_parts("  单层  "), vec!["单层"]);
        assert!(deck_parts("   ").is_empty());
    }

    #[test]
    fn marker_text_round_trips_to_doc() {
        let doc = marker_to_doc("比重 $\\dfrac{A}{B}$ 见 ![图](asset:a1.png?w=60)\n第二段", false);
        assert_eq!(doc["type"], "doc");
        let blocks = doc["content"].as_array().unwrap();
        assert_eq!(blocks.len(), 2, "换行要成两段");
        let inline = blocks[0]["content"].as_array().unwrap();
        assert_eq!(inline[0]["type"], "text");
        assert_eq!(inline[1]["type"], "math_inline");
        assert_eq!(inline[1]["attrs"]["latex"], "\\dfrac{A}{B}");
        assert_eq!(inline[3]["type"], "image");
        assert_eq!(inline[3]["attrs"]["asset"], "a1.png");
        assert_eq!(inline[3]["attrs"]["width"], 60);
    }

    #[test]
    fn block_math_survives_manual_line_breaks() {
        // 导出是单行 `$$…$$`；手工在中间换行也要还原成一块
        let doc = marker_to_doc("$$\na=1\n$$", false);
        let blocks = doc["content"].as_array().unwrap();
        assert_eq!(blocks.len(), 1, "{blocks:?}");
        assert_eq!(blocks[0]["type"], "math_block");
        assert_eq!(blocks[0]["attrs"]["latex"], "a=1");

        let one = marker_to_doc("$$a=1$$", false);
        assert_eq!(one["content"][0]["type"], "math_block");
        assert_eq!(one["content"][0]["attrs"]["latex"], "a=1");
    }

    #[test]
    fn fenced_code_block_keeps_its_lines() {
        let doc = marker_to_doc("```rust\nfn main() {\n    let a = 1;\n}\n```", false);
        let blocks = doc["content"].as_array().unwrap();
        assert_eq!(blocks.len(), 1, "{blocks:?}");
        assert_eq!(blocks[0]["type"], "code_block");
        assert_eq!(blocks[0]["attrs"]["lang"], "rust");
        assert_eq!(
            blocks[0]["content"][0]["text"],
            "fn main() {\n    let a = 1;\n}"
        );

        // 围栏后面还能正常接段落
        let doc = marker_to_doc("```\nx\n```\n尾巴 $y$", false);
        let blocks = doc["content"].as_array().unwrap();
        assert_eq!(blocks.len(), 2);
        assert_eq!(blocks[1]["content"][1]["type"], "math_inline");
    }

    #[test]
    fn cloze_is_only_parsed_for_cloze_notetype() {
        let doc = marker_to_doc("小于 {{c1::小于等于::提示}} 多少", true);
        let inline = doc["content"][0]["content"].as_array().unwrap();
        assert_eq!(inline[1]["type"], "cloze");
        assert_eq!(inline[1]["attrs"]["gid"], 1);
        assert_eq!(inline[1]["attrs"]["hint"], "提示");
        assert_eq!(inline[1]["content"][0]["text"], "小于等于");

        let plain = marker_to_doc("小于 {{c1::小于等于}} 多少", false);
        let inline = plain["content"][0]["content"].as_array().unwrap();
        assert_eq!(inline[0]["text"], "小于 {{c1::小于等于}} 多少");
    }

    #[test]
    fn escaped_dollar_is_literal() {
        let doc = marker_to_doc("价格 \\$5 与 $x$", false);
        let inline = doc["content"][0]["content"].as_array().unwrap();
        assert_eq!(inline[0]["text"], "价格 $5 与 ");
        assert_eq!(inline[1]["type"], "math_inline");
    }

    #[test]
    fn empty_row_becomes_one_empty_paragraph() {
        let doc = marker_to_doc("   ", false);
        assert_eq!(doc["content"].as_array().unwrap().len(), 1);
        assert_eq!(doc["content"][0]["type"], "paragraph");
    }

    #[test]
    fn image_occlusion_annotation_is_dropped() {
        let doc = marker_to_doc("![图](asset:a.png){{oi:1,0,0,500,500,}}", false);
        let inline = doc["content"][0]["content"].as_array().unwrap();
        assert_eq!(inline.len(), 1, "遮罩注解不该变成文字");
        assert_eq!(inline[0]["type"], "image");
    }

    fn write_tmp(name: &str, body: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("tiku-csv-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let p = dir.join(name);
        fs::write(&p, body).unwrap();
        p
    }

    #[test]
    fn snippet_reads_bom_utf8_and_maps_columns() {
        let body = "\u{feff}卡组,类型,正面,背面,标签,状态\n\
                    资料分析 / 速算,问答,占比怎么算,比重=部分/整体,\"公考 资料\",新\n\
                    ,问答,,,,新\n";
        let p = write_tmp("a.csv", body);
        let s = snippet(&p, None, None).unwrap();
        assert_eq!(s.file_name, "a.csv");
        assert_eq!(s.delimiter, ",");
        assert!(s.has_header);
        assert_eq!(s.columns.len(), 6);
        assert_eq!(s.total_rows, 2);
        assert_eq!(s.guess[0], Role::Deck);
        assert_eq!(s.guess[5], Role::Ignore);
        assert_eq!(s.sample[0][2], "占比怎么算");
        let _ = fs::remove_dir_all(p.parent().unwrap());
    }

    #[test]
    fn source_builds_deck_tree_and_skips_empty_rows() {
        let body = "卡组,类型,正面,背面\n\
                    资料 / 速算,问答,Q1,A1\n\
                    ,问答,Q2,A2\n\
                    ,问答,,\n";
        let p = write_tmp("b.csv", body);
        let map = Mapping {
            delimiter: ",".to_string(),
            has_header: true,
            columns: vec![Role::Deck, Role::Type, Role::Field { name: "正面".into() }, Role::Field { name: "背面".into() }],
            default_deck: Some("收件箱".to_string()),
            default_notetype: None,
        };
        let src = to_source(&p, &map).unwrap();
        let (decks, notes, cards) = src.parts();
        // 顶层 + 子卡组 + 默认卡组
        assert_eq!(decks.len(), 3, "{decks:?}");
        assert_eq!(notes.len(), 1);
        assert_eq!(cards.len(), 2, "全空行不该建卡");
        assert_eq!(notes[0]["name"], "问答");
        assert_eq!(notes[0]["templates"][0]["front"], "{{正面}}");
        assert_eq!(notes[0]["templates"][0]["back"], "{{背面}}");
        let _ = fs::remove_dir_all(p.parent().unwrap());
    }

    #[test]
    fn cloze_notetype_uses_single_cloze_template() {
        let body = "卡组,题型,内容\n语文,填空,小于 {{c1::小于等于}}\n";
        let p = write_tmp("c.csv", body);
        let map = Mapping {
            delimiter: ",".to_string(),
            has_header: true,
            columns: vec![Role::Deck, Role::Type, Role::Field { name: "内容".into() }],
            default_deck: None,
            default_notetype: None,
        };
        let src = to_source(&p, &map).unwrap();
        let (_, notes, cards) = src.parts();
        let note = &notes[0];
        assert_eq!(note["type"], "CLOZE");
        assert_eq!(note["templates"][0]["front"], "{{cloze:内容}}");
        let doc = &cards[0]["fields"]["内容"];
        assert!(
            serde_json::to_string(doc).unwrap().contains("\"cloze\""),
            "{doc}"
        );
        let _ = fs::remove_dir_all(p.parent().unwrap());
    }

    #[test]
    fn choice_label_gets_native_choice_notetype() {
        let body = "卡组,类型,题干,选项,答案,解析\n\
                    A,选择题,Q,\"A. 1\nB. 2\",B,因为\n";
        let p = write_tmp("e.csv", body);
        let map = Mapping {
            delimiter: ",".to_string(),
            has_header: true,
            columns: vec![
                Role::Deck,
                Role::Type,
                Role::Field { name: "题干".into() },
                Role::Field { name: "选项".into() },
                Role::Field { name: "答案".into() },
                Role::Field { name: "解析".into() },
            ],
            default_deck: None,
            default_notetype: None,
        };
        let src = to_source(&p, &map).unwrap();
        let (_, notes, _) = src.parts();
        let note = &notes[0];
        assert_eq!(note["type"], "CHOICE");
        assert_eq!(note["templates"][0]["front"], "{{题干}}");
        assert_eq!(note["templates"][0]["back"], "{{题干}}\n\n{{选项}}");
        let _ = fs::remove_dir_all(p.parent().unwrap());
    }

    #[test]
    fn note_label_gets_native_note_notetype() {
        let body = "卡组,类型,正面,背面\nA,正反面,F,B\n";
        let p = write_tmp("f.csv", body);
        let map = Mapping {
            delimiter: ",".to_string(),
            has_header: true,
            columns: vec![
                Role::Deck,
                Role::Type,
                Role::Field { name: "正面".into() },
                Role::Field { name: "背面".into() },
            ],
            default_deck: None,
            default_notetype: None,
        };
        let src = to_source(&p, &map).unwrap();
        let (_, notes, _) = src.parts();
        let note = &notes[0];
        assert_eq!(note["type"], "NOTE");
        assert_eq!(note["templates"][0]["back"], "{{背面}}");
        let _ = fs::remove_dir_all(p.parent().unwrap());
    }

    #[test]
    fn material_group_merges_rows_into_one_knowledge_card() {
        let body = "卡组,类型,标签,材料组,材料,题号,题干,选项,答案,解析\n\
                    资料,一带多,资料 公考,G1,【材料】GDP 5.6 万亿,1,增速多少？,,5.2%,直接读\n\
                    资料,一带多,公考,G1,,2,下列说法正确？,\"A. 对\nB. 错\",A,逐项看\n\
                    资料,一带多,,G1,,3,约为 {{c1::5.6}} 万亿。,,,题干即答案\n";
        let p = write_tmp("group.csv", body);
        let map = Mapping {
            delimiter: ",".to_string(),
            has_header: true,
            columns: vec![
                Role::Deck,
                Role::Type,
                Role::Tags,
                Role::Group,
                Role::Material,
                Role::Ignore,
                Role::Field { name: "题干".into() },
                Role::Field { name: "选项".into() },
                Role::Field { name: "答案".into() },
                Role::Field { name: "解析".into() },
            ],
            default_deck: None,
            default_notetype: None,
        };
        let src = to_source(&p, &map).unwrap();
        let (_, notes, cards) = src.parts();
        assert_eq!(notes.len(), 1);
        assert_eq!(notes[0]["name"], "一带多");
        assert_eq!(notes[0]["type"], "KNOWLEDGE");
        assert_eq!(cards.len(), 1, "同组三行应合并成一张卡");

        let card = &cards[0];
        let material = serde_json::to_string(&card["fields"]["内容"]).unwrap();
        assert!(material.contains("GDP 5.6 万亿"), "{material}");
        let qs = card["config"]["questions"].as_array().unwrap();
        assert_eq!(qs.len(), 3, "{qs:?}");
        assert_eq!(qs[0]["kind"], "QA");
        assert_eq!(qs[1]["kind"], "CHOICE");
        assert_eq!(qs[2]["kind"], "CLOZE");
        assert_eq!(qs[1]["id"], "q-2");
        // 标签取并集
        let tags = card["tags"].as_array().unwrap();
        assert!(tags.iter().any(|t| t.as_str() == Some("资料")), "{tags:?}");
        assert!(tags.iter().any(|t| t.as_str() == Some("公考")), "{tags:?}");
        let _ = fs::remove_dir_all(p.parent().unwrap());
    }

    #[test]
    fn material_notetype_without_group_is_rejected() {
        let body = "卡组,类型,材料,题干\nA,一带多,材料正文,Q\n";
        let p = write_tmp("nogroup.csv", body);
        let map = Mapping {
            delimiter: ",".to_string(),
            has_header: true,
            columns: vec![
                Role::Deck,
                Role::Type,
                Role::Material,
                Role::Field { name: "题干".into() },
            ],
            default_deck: None,
            default_notetype: None,
        };
        let err = match to_source(&p, &map) {
            Err(e) => e,
            Ok(_) => panic!("一带多没有组号却建出了源"),
        };
        assert!(err.contains("材料组"), "{err}");
        let _ = fs::remove_dir_all(p.parent().unwrap());
    }

    #[test]
    fn duplicate_field_names_are_kept_apart() {
        let body = "卡组,正面,正面\nA,1,2\n";
        let p = write_tmp("d.csv", body);
        let map = Mapping {
            delimiter: ",".to_string(),
            has_header: true,
            columns: vec![
                Role::Deck,
                Role::Field { name: "正文".into() },
                Role::Field { name: "正文".into() },
            ],
            default_deck: None,
            default_notetype: None,
        };
        let src = to_source(&p, &map).unwrap();
        let (_, _, cards) = src.parts();
        let fields = cards[0]["fields"].as_object().unwrap();
        assert!(fields.contains_key("正文"));
        assert!(fields.contains_key("正文（2）"), "{fields:?}");
        let _ = fs::remove_dir_all(p.parent().unwrap());
    }

    #[test]
    fn non_utf8_file_is_rejected_with_actionable_hint() {
        let dir = crate::testutil::TempDir::new("tiku-csv");
        let p = dir.join("gbk.csv");
        // 「卡组」的 GBK 字节，不是合法 UTF-8
        fs::write(&p, [0xBF, 0xA8, 0xD7, 0xE9, b',', b'a', b'\n']).unwrap();
        let err = snippet(&p, None, None).unwrap_err();
        assert!(err.contains("UTF-8"), "{err}");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn mapping_without_field_column_is_rejected() {
        let p = write_tmp("e.csv", "卡组,标签\nA,x\n");
        let map = Mapping {
            delimiter: ",".to_string(),
            has_header: true,
            columns: vec![Role::Deck, Role::Tags],
            default_deck: None,
            default_notetype: None,
        };
        let err = match to_source(&p, &map) {
            Err(e) => e,
            Ok(_) => panic!("没映射字段却建出了源"),
        };
        assert!(err.contains("映射成字段"), "{err}");
        let _ = fs::remove_dir_all(p.parent().unwrap());
    }

    // ---------------- 端到端：真库 ----------------

    fn temp_db() -> (crate::db::Db, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!(
            "tiku-csv-db-{}-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0),
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        let mut db = crate::db::Db::open(&dir.join("tiku.db")).expect("open db");
        db.2 = Some(dir.clone());
        (db, dir)
    }

    fn map_of(cols: Vec<Role>) -> Mapping {
        Mapping {
            delimiter: ",".to_string(),
            has_header: true,
            columns: cols,
            default_deck: Some("CSV导入".to_string()),
            default_notetype: None,
        }
    }

    #[test]
    fn end_to_end_import_is_idempotent() {
        let body = "卡组,类型,正面,背面,标签\n\
                    CSV验证 / 子组,问答,占比怎么算,部分/整体,公考 资料\n\
                    ,问答,增长率怎么算,增量/基期,\n";
        let p = write_tmp("e2e.csv", body);
        let map = map_of(vec![
            Role::Deck,
            Role::Type,
            Role::Field {
                name: "正面".into(),
            },
            Role::Field {
                name: "背面".into(),
            },
            Role::Tags,
        ]);

        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();

        let pre = plan(&conn, &p, &map, false).unwrap();
        assert_eq!(pre.plan.cards_new, 2);
        assert_eq!(pre.plan.notes.len(), 2, "两条固定提示都要在");

        let out = import(&conn, &p, &map, false).unwrap();
        assert_eq!(out.report.cards_added, 2);

        let cards: Vec<(String, String)> = {
            let mut stmt = conn
                .prepare("SELECT fields, tags FROM card WHERE deleted = 0")
                .unwrap();
            let rows = stmt
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
                .unwrap()
                .collect::<Result<Vec<_>, _>>()
                .unwrap();
            rows
        };
        assert_eq!(cards.len(), 2);
        // 字段真的写进了 doc，不是一串空段落
        assert!(cards[0].0.contains("占比怎么算"), "{}", cards[0].0);
        assert!(cards[0].1.contains("公考"), "{}", cards[0].1);

        // 内容完全一样：第二次一张都不该写
        let again = import(&conn, &p, &map, false).unwrap();
        assert_eq!(again.report.cards_added, 0);
        assert_eq!(again.report.cards_skipped, 2);
        // 勾「保留两份」就真的写进去
        let twice = import(&conn, &p, &map, true).unwrap();
        assert_eq!(twice.report.cards_added, 2);

        drop(conn);
        drop(db);
        let _ = fs::remove_dir_all(dir);
        let _ = fs::remove_dir_all(p.parent().unwrap());
    }

    #[test]
    fn same_material_with_different_questions_are_two_cards() {
        // 两组的材料正文一模一样，只有小题不同：指纹必须带上 config，
        // 否则第二组会被当成第一组的重复直接跳过。
        let body = "卡组,类型,材料组,材料,题干,答案\n\
                    材料库,一带多,G1,同一段材料,Q1,A1\n\
                    材料库,一带多,G2,同一段材料,Q2,A2\n";
        let p = write_tmp("twogroups.csv", body);
        let map = map_of(vec![
            Role::Deck,
            Role::Type,
            Role::Group,
            Role::Material,
            Role::Field { name: "题干".into() },
            Role::Field { name: "答案".into() },
        ]);

        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();

        let out = import(&conn, &p, &map, false).unwrap();
        assert_eq!(out.report.cards_added, 2, "材料相同、小题不同应是两张卡");

        let again = import(&conn, &p, &map, false).unwrap();
        assert_eq!(again.report.cards_added, 0);
        assert_eq!(again.report.cards_skipped, 2);

        drop(conn);
        drop(db);
        let _ = fs::remove_dir_all(dir);
        let _ = fs::remove_dir_all(p.parent().unwrap());
    }

    #[test]
    fn local_notetype_with_different_fields_is_not_reused() {
        // 本机已有叫「填空」的题型，字段是「内容」；CSV 里的「填空」是
        // 「正面 / 背面」。复用会让整行内容落空变空白卡，必须另建一个。
        let body = "卡组,类型,正面,背面\nA,填空,小于 {{c1::小于等于}},提示\n";
        let p = write_tmp("clash.csv", body);
        let map = map_of(vec![
            Role::Deck,
            Role::Type,
            Role::Field {
                name: "正面".into(),
            },
            Role::Field {
                name: "背面".into(),
            },
        ]);

        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        conn.execute(
            "INSERT INTO notetype (id, name, type, fields, templates, created_at, updated_at)
             VALUES ('nt-local', '填空', 'CLOZE',
                     '[{\"name\":\"内容\",\"order\":0}]',
                     '[{\"name\":\"填空\",\"front\":\"{{cloze:内容}}\",\"back\":\"{{cloze:内容}}\"}]',
                     0, 0)",
            [],
        )
        .unwrap();

        let out = import(&conn, &p, &map, false).unwrap();
        assert_eq!(out.report.cards_added, 1);
        assert_eq!(out.report.notetypes_created, 1);

        let names: Vec<String> = {
            let mut stmt = conn
                .prepare("SELECT name FROM notetype WHERE deleted = 0 ORDER BY name")
                .unwrap();
            let rows = stmt.query_map([], |r| r.get::<_, String>(0)).unwrap();
            rows.map(|r| r.unwrap()).collect()
        };
        assert!(names.contains(&"填空（CSV）".to_string()), "{names:?}");

        // 内容落在自己的字段上，没丢
        let raw: String = conn
            .query_row(
                "SELECT fields FROM card WHERE deleted = 0 LIMIT 1",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(raw.contains("小于等于"), "{raw}");
        assert!(raw.contains("\"cloze\""), "{raw}");

        drop(conn);
        drop(db);
        let _ = fs::remove_dir_all(dir);
        let _ = fs::remove_dir_all(p.parent().unwrap());
    }

    #[test]
    fn choice_csv_reuses_native_notetype() {
        let body = "卡组,类型,题干,选项,答案,解析\n\
                    A,选择题,1+1=?,\"A. 1\nB. 2\",B,因为\n";
        let p = write_tmp("choice.csv", body);
        let map = map_of(vec![
            Role::Deck,
            Role::Type,
            Role::Field { name: "题干".into() },
            Role::Field { name: "选项".into() },
            Role::Field { name: "答案".into() },
            Role::Field { name: "解析".into() },
        ]);

        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let out = import(&conn, &p, &map, false).unwrap();
        assert_eq!(out.report.cards_added, 1);
        assert_eq!(out.report.notetypes_created, 0, "应复用本机的选择题题型");

        let ty: String = conn
            .query_row(
                "SELECT n.type FROM card c JOIN notetype n ON n.id = c.notetype_id
                  WHERE c.deleted = 0 LIMIT 1",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(ty, "CHOICE");

        drop(conn);
        drop(db);
        let _ = fs::remove_dir_all(dir);
        let _ = fs::remove_dir_all(p.parent().unwrap());
    }

    #[test]
    fn note_csv_reuses_native_notetype() {
        let body = "卡组,类型,正面,背面,解析\nA,正反面,标题,正文,备注\n";
        let p = write_tmp("note.csv", body);
        let map = map_of(vec![
            Role::Deck,
            Role::Type,
            Role::Field { name: "正面".into() },
            Role::Field { name: "背面".into() },
            Role::Field { name: "解析".into() },
        ]);

        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let out = import(&conn, &p, &map, false).unwrap();
        assert_eq!(out.report.cards_added, 1);
        assert_eq!(out.report.notetypes_created, 0, "应复用本机的正反面题型");

        let ty: String = conn
            .query_row(
                "SELECT n.type FROM card c JOIN notetype n ON n.id = c.notetype_id
                  WHERE c.deleted = 0 LIMIT 1",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(ty, "NOTE");

        drop(conn);
        drop(db);
        let _ = fs::remove_dir_all(dir);
        let _ = fs::remove_dir_all(p.parent().unwrap());
    }
}
