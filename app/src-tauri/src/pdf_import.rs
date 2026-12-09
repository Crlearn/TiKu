//! MinerU 转出的 Markdown → 卡片。
//!
//! 这里只做「切题 + 归类 + 摊成 Source」，合并、去重、事务全部复用 `importer`。
//!  deliberately 不做无人工确认的全自动：MinerU 把答案表经常抽成一行乱码，
//! 所以答案解析默认留空，预检里把「没识别到答案」的题数列出来给人核对。

use std::fs;
use std::path::Path;

use rusqlite::Connection;
use serde::Serialize;
use serde_json::json;
use serde_json::Value;

use crate::csv_import;
use crate::importer::{self, Options, Source};

const FORMAT: &str = "tiku-pdf-md";
const MAX_BYTES: u64 = 80 * 1024 * 1024;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfQuestionPreview {
    pub no: i64,
    pub kind: String,
    pub stem: String,
    pub options: Vec<String>,
    pub answer: String,
    pub analysis: String,
    /// true = 没找到答案，或选项是从题干里硬拆出来的，导入后要人工核对
    pub low_confidence: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfPlan {
    pub path: String,
    pub total: i64,
    pub choice: i64,
    pub cloze: i64,
    pub qa: i64,
    pub no_answer: i64,
    pub skipped: i64,
    /// 图被换成「〔图〕」占位符的数量（MinerU 的图片目录还没有并进媒体库）
    pub images: i64,
    pub preview: Vec<PdfQuestionPreview>,
    pub import: importer::Outcome,
}

#[derive(Debug, Clone)]
struct Question {
    no: i64,
    kind: &'static str,
    stem: String,
    options: Vec<String>,
    answer: String,
    analysis: String,
    low_confidence: bool,
}

// ------------------------------------------------------------
// Markdown → 题
// ------------------------------------------------------------

/// 把 `![alt](images/xxx.jpg)` 换成占位符。图片文件目前不进媒体库，
/// 与其写进卡片后点开是坏图，不如明确留个「〔图〕」让人去编辑器补。
fn strip_images(text: &str, count: &mut i64) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'!' && i + 1 < bytes.len() && bytes[i + 1] == b'[' {
            if let Some(close) = text[i + 2..].find("](") {
                let after = i + 2 + close + 2;
                if let Some(end) = text[after..].find(')') {
                    out.push_str("〔图〕");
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

fn question_no(line: &str) -> Option<i64> {
    let t = line.trim();
    if t.is_empty() || t.starts_with('#') {
        return None;
    }
    // 「第 12 题」
    if let Some(rest) = t.strip_prefix("第") {
        if let Some(end) = rest.find("题") {
            let n = rest[..end].trim();
            if !n.is_empty() && n.chars().all(|c| c.is_ascii_digit()) {
                return n.parse().ok();
            }
        }
    }
    // 「12.」/「12、」/「12．」——只认行首纯数字，避免把「2024年」当题号
    let digits: String = t.chars().take_while(|c| c.is_ascii_digit()).collect();
    if digits.is_empty() || digits.len() > 3 {
        return None;
    }
    let rest = &t[digits.len()..];
    let first = rest.chars().next()?;
    if matches!(first, '.' | '、' | '．') {
        digits.parse().ok()
    } else {
        None
    }
}

fn option_line(line: &str) -> Option<(char, String)> {
    let mut chars = line.chars();
    let label = chars.next()?.to_ascii_uppercase();
    if !matches!(label, 'A'..='F') {
        return None;
    }
    let rest = chars.as_str();
    let trimmed = rest.trim_start();
    if trimmed.is_empty() {
        return None;
    }
    let punct = trimmed.chars().next().unwrap();
    if matches!(punct, '.' | '、' | '．' | ':') {
        Some((label, trimmed[punct.len_utf8()..].trim().to_string()))
    } else if rest.starts_with(char::is_whitespace) {
        Some((label, trimmed.to_string()))
    } else if !punct.is_ascii() && line.chars().count() <= 80 {
        // MinerU 常把「D生命教育的方式方法」的空格吃掉，短行按选项收
        Some((label, trimmed.to_string()))
    } else {
        None
    }
}

fn answer_of(line: &str) -> Option<String> {
    for prefix in ["正确答案", "答案"] {
        if let Some(rest) = line.strip_prefix(prefix) {
            let rest = rest.trim_start_matches(|c: char| c == ':' || c == '：' || c.is_whitespace());
            // 选择题答案是 A/B/C/D，填空题答案可能是中文词，都得收
            let ans: String = rest
                .chars()
                .take_while(|c| {
                    !c.is_whitespace() && !matches!(c, '(' | '（' | ',' | '，' | '。' | '；' | ';')
                })
                .collect();
            if !ans.is_empty() {
                if ans.chars().all(|c| c.is_ascii_alphabetic()) {
                    return Some(ans.to_uppercase());
                }
                return Some(ans);
            }
        }
    }
    None
}

/// MinerU 偶尔把四个选项压进题干一行（「…：A.甲B.乙C.丙D.丁」）。
/// 只在按行拆不出选项时兜底，拆出来的统统标 low_confidence。
fn split_inline_options(text: &str) -> Option<(String, Vec<String>)> {
    let mut marks: Vec<(usize, char)> = Vec::new();
    for label in ['A', 'B', 'C', 'D', 'E', 'F'] {
        for pat in [
            format!("{label}."),
            format!("{label}、"),
            format!("{label}．"),
            format!("{label} "),
        ] {
            if let Some(pos) = text.find(&pat) {
                marks.push((pos, label));
                break;
            }
        }
    }
    marks.sort_by_key(|m| m.0);
    marks.dedup_by_key(|m| m.0);
    if marks.len() < 2 || marks[0].1 != 'A' {
        return None;
    }
    // 标签必须按 A→B→C 递增，避免正文里孤零零一个「A 股」被当选项
    for pair in marks.windows(2) {
        if (pair[1].1 as u8) <= (pair[0].1 as u8) {
            return None;
        }
    }
    let stem = text[..marks[0].0].trim().to_string();
    let mut options = Vec::new();
    for (i, (pos, label)) in marks.iter().enumerate() {
        let start = pos + label.len_utf8() + 1; // 跳过标签与分隔符
        let end = marks.get(i + 1).map(|m| m.0).unwrap_or(text.len());
        if start < end {
            let body = text[start..end].trim().trim_start_matches(['.', '、', '．', ' ']);
            if !body.is_empty() {
                options.push(format!("{label}. {}", body.trim()));
            }
        }
    }
    if options.len() < 3 || stem.is_empty() {
        None
    } else {
        Some((stem, options))
    }
}

fn blank_pattern(stem: &str) -> Option<&'static str> {
    for pat in ["____", "＿＿＿", "（   ）", "（  ）", "（ ）", "(  )", "( )"] {
        if stem.contains(pat) {
            return Some(pat);
        }
    }
    None
}

fn parse_block(no: i64, lines: &[String], image_count: &mut i64) -> Option<Question> {
    let mut stem_lines: Vec<String> = Vec::new();
    let mut options: Vec<String> = Vec::new();
    let mut answer = String::new();
    let mut analysis_lines: Vec<String> = Vec::new();
    let mut in_analysis = false;
    let mut inline_fallback = false;

    for raw in lines {
        let t = raw.trim();
        if t.is_empty() {
            continue;
        }
        if let Some(a) = answer_of(t) {
            answer = a;
            in_analysis = false;
            continue;
        }
        if t.starts_with("解析") || t.starts_with("详解") || t.starts_with("答案解析") {
            in_analysis = true;
            analysis_lines.push(t.to_string());
            continue;
        }
        if !in_analysis {
            if let Some((label, body)) = option_line(t) {
                options.push(format!("{label}. {body}"));
                continue;
            }
        }
        if in_analysis {
            analysis_lines.push(t.to_string());
        } else {
            stem_lines.push(t.to_string());
        }
    }

    let mut stem = strip_images(&stem_lines.join("\n"), image_count);
    if options.is_empty() {
        if let Some((head, opts)) = split_inline_options(&stem) {
            stem = head;
            options = opts;
            inline_fallback = true;
        }
    }
    let analysis = strip_images(&analysis_lines.join("\n"), image_count);
    let low_confidence = answer.is_empty() || inline_fallback;

    // 讲义正文里的「1.含有对策语句」也会被题号规则命中，靠这两条过滤掉：
    // 公考单选题固定四个选项；讲义小标题有固定的几套说法。
    const THEORY_MARKERS: [&str; 7] = [
        "题型识别", "作答策略", "要点精析", "考点引入", "随堂练习", "第一步：", "第二步：",
    ];
    if THEORY_MARKERS.iter().any(|m| stem.contains(m)) {
        return None;
    }
    // 单选题四个选项；少于 3 个是讲义小项，多于 4 个基本是几道题粘在一起
    if options.len() > 0 && (options.len() < 3 || options.len() > 4) {
        return None;
    }

    let kind = if options.len() >= 3 {
        "CHOICE"
    } else if let Some(pat) = blank_pattern(&stem) {
        if !answer.is_empty() && !answer.chars().all(|c| c.is_ascii_alphabetic()) {
            stem = stem.replacen(pat, &format!("{{{{c1::{answer}}}}}"), 1);
            "CLOZE"
        } else {
            "QA"
        }
    } else if !answer.is_empty() || !analysis.is_empty() {
        "QA"
    } else {
        return None;
    };

    Some(Question {
        no,
        kind,
        stem,
        options,
        answer,
        analysis,
        low_confidence,
    })
}

fn parse_markdown(md: &str) -> (Vec<Question>, i64) {
    let mut blocks: Vec<(i64, Vec<String>)> = Vec::new();
    for line in md.lines() {
        if let Some(no) = question_no(line) {
            let mut body = Vec::new();
            if let Some(rest) = line.trim().strip_prefix(&format!("{no}")) {
                let rest = rest.trim_start_matches(['.', '、', '．']);
                if !rest.trim().is_empty() {
                    body.push(rest.to_string());
                }
            }
            blocks.push((no, body));
        } else if line.trim_start().starts_with('#') {
            // 标题属于讲义结构，不属于上一道题；不截断会把整章正文塞进题干
            continue;
        } else if let Some((_, body)) = blocks.last_mut() {
            body.push(line.to_string());
        }
    }
    let mut images = 0;
    let mut out = Vec::new();
    for (no, body) in blocks {
        if let Some(q) = parse_block(no, &body, &mut images) {
            out.push(q);
        }
    }
    (out, images)
}

// ------------------------------------------------------------
// Question → importer::Source
// ------------------------------------------------------------

fn short_hash(s: &str) -> String {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in s.as_bytes() {
        h ^= *b as u64;
        h = h.wrapping_mul(0x100_0000_01b3);
    }
    format!("{h:016x}")
}

fn notetype_for(kind: &str) -> (String, Vec<Value>, Value) {
    match kind {
        "CHOICE" => (
            "PDF 选择题".into(),
            vec![
                json!({"name": "题干", "order": 0}),
                json!({"name": "选项", "order": 1}),
                json!({"name": "答案", "order": 2}),
                json!({"name": "解析", "order": 3}),
            ],
            json!([{
                "name": "卡片 1",
                "front": "{{题干}}",
                "back": "{{题干}}\n\n{{选项}}"
            }]),
        ),
        "CLOZE" => (
            "PDF 填空".into(),
            vec![
                json!({"name": "内容", "order": 0}),
                json!({"name": "解析", "order": 1}),
            ],
            json!([{
                "name": "填空",
                "front": "{{cloze:内容}}",
                "back": "{{cloze:内容}}"
            }]),
        ),
        _ => (
            "PDF 问答".into(),
            vec![
                json!({"name": "问题", "order": 0}),
                json!({"name": "答案", "order": 1}),
                json!({"name": "解析", "order": 2}),
            ],
            json!([{
                "name": "卡片 1",
                "front": "{{问题}}",
                "back": "{{答案}}"
            }]),
        ),
    }
}

fn build_source(path: &Path, questions: &[Question], deck: &str, tag: Option<&str>) -> Source {
    let mut decks: Vec<Value> = Vec::new();
    let mut parent: Option<String> = None;
    let mut path_parts: Vec<String> = Vec::new();
    let deck = deck.trim();
    let parts: Vec<&str> = if deck.is_empty() {
        vec!["未分组"]
    } else {
        deck.split('/').map(str::trim).filter(|s| !s.is_empty()).collect()
    };
    for part in parts {
        path_parts.push(part.to_string());
        let key = path_parts.join("/");
        let id = format!("pdf-deck:{key}");
        decks.push(json!({"id": id, "name": part, "parent_id": parent}));
        parent = Some(id);
    }
    let deck_id = parent.unwrap_or_default();

    let mut notes: Vec<Value> = Vec::new();
    let mut note_index: std::collections::HashMap<&'static str, String> = std::collections::HashMap::new();
    let mut cards: Vec<Value> = Vec::new();
    let tags: Vec<String> = tag
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| vec![s.to_string()])
        .unwrap_or_default();
    let file_tag = short_hash(&path.to_string_lossy());

    for q in questions {
        if !note_index.contains_key(q.kind) {
            let (name, fields, templates) = notetype_for(q.kind);
            let id = format!("pdf-note:{file_tag}:{}", q.kind);
            notes.push(json!({
                "id": id,
                "name": name,
                "type": q.kind,
                "fields": fields,
                "templates": templates,
            }));
            note_index.insert(q.kind, id.clone());
        }
        let notetype_id = note_index[q.kind].clone();
        let mut fields = serde_json::Map::new();
        match q.kind {
            "CHOICE" => {
                fields.insert("题干".into(), csv_import::marker_to_doc(&q.stem, false));
                fields.insert("选项".into(), csv_import::marker_to_doc(&q.options.join("\n"), false));
                fields.insert("答案".into(), csv_import::marker_to_doc(&q.answer, false));
                fields.insert("解析".into(), csv_import::marker_to_doc(&q.analysis, false));
            }
            "CLOZE" => {
                fields.insert("内容".into(), csv_import::marker_to_doc(&q.stem, true));
                fields.insert("解析".into(), csv_import::marker_to_doc(&q.analysis, false));
            }
            _ => {
                fields.insert("问题".into(), csv_import::marker_to_doc(&q.stem, false));
                fields.insert("答案".into(), csv_import::marker_to_doc(&q.answer, false));
                fields.insert("解析".into(), csv_import::marker_to_doc(&q.analysis, false));
            }
        }
        cards.push(json!({
            "id": format!("pdf-card:{file_tag}:{}:{}", q.no, short_hash(&q.stem)),
            "deck_id": deck_id,
            "notetype_id": notetype_id,
            "fields": Value::Object(fields),
            "tags": tags,
            "config": {},
        }));
    }

    Source::from_parts(
        path.to_string_lossy().into_owned(),
        fs::metadata(path).map(|m| m.len()).unwrap_or(0),
        FORMAT.into(),
        crate::guard::SCHEMA_VERSION,
        None,
        decks,
        notes,
        cards,
        Vec::new(),
    )
}

fn options() -> Options {
    Options {
        keep_duplicates: false,
        // MinerU 抽出来的字段名是中文，但本机同名题型未必一致，严格模式另建
        strict_notetype: true,
        alias_suffix: "（PDF）",
    }
}

fn read_text(path: &Path) -> Result<String, String> {
    let meta = fs::metadata(path).map_err(|e| format!("读不到文件 {}：{e}", path.display()))?;
    if meta.len() > MAX_BYTES {
        return Err(format!(
            "文件 {:.1} MB，超过 80 MB 上限；请把题本拆小再转",
            meta.len() as f64 / 1024.0 / 1024.0
        ));
    }
    let bytes = fs::read(path).map_err(|e| format!("读文件失败：{e}"))?;
    let text = String::from_utf8(bytes)
        .map_err(|_| "Markdown 不是 UTF-8；MinerU 输出的 full.md 应是 UTF-8".to_string())?;
    Ok(text.trim_start_matches('\u{feff}').to_string())
}

/// 预检：解析 + 合并预演，全程不写库。
pub fn plan(
    conn: &Connection,
    path: &Path,
    deck: &str,
    tag: Option<&str>,
    keep_duplicates: bool,
) -> Result<PdfPlan, String> {
    let (questions, images) = parse_markdown(&read_text(path)?);
    if questions.is_empty() {
        return Err("没有识别到题目：只收「1. 题干 + A/B/C/D 选项」或带答案的文字题，讲义正文不算".into());
    }
    let mut preview = Vec::new();
    let mut choice = 0;
    let mut cloze = 0;
    let mut qa = 0;
    let mut no_answer = 0;
    for q in &questions {
        match q.kind {
            "CHOICE" => choice += 1,
            "CLOZE" => cloze += 1,
            _ => qa += 1,
        }
        if q.answer.is_empty() {
            no_answer += 1;
        }
        let stem: String = q.stem.chars().take(160).collect();
        preview.push(PdfQuestionPreview {
            no: q.no,
            kind: q.kind.into(),
            stem,
            options: q.options.clone(),
            answer: q.answer.clone(),
            analysis: q.analysis.chars().take(160).collect(),
            low_confidence: q.low_confidence,
        });
    }
    let source = build_source(path, &questions, deck, tag);
    let mut opt = options();
    opt.keep_duplicates = keep_duplicates;
    let mut out = importer::inspect(conn, &source, opt)?;
    out.plan.notes.push(
        "图片只转成「〔图〕」占位符：MinerU 的 images 目录尚未并入媒体库，需要时在编辑器补图".into(),
    );
    out.plan.notes.push(
        "答案 / 解析识别不出的题会留空；导入后可用列表筛选或编辑器补上".into(),
    );

    let total = questions.len() as i64;
    let skipped = total - choice - cloze - qa;
    Ok(PdfPlan {
        path: path.to_string_lossy().into_owned(),
        total,
        choice,
        cloze,
        qa,
        no_answer,
        skipped,
        images,
        preview,
        import: out,
    })
}

/// 执行导入。整批一个事务；预检有问题时直接拒绝，不开事务。
pub fn import(
    conn: &Connection,
    path: &Path,
    deck: &str,
    tag: Option<&str>,
    keep_duplicates: bool,
) -> Result<importer::Outcome, String> {
    let pre = plan(conn, path, deck, tag, keep_duplicates)?;
    if !pre.import.plan.problems.is_empty() {
        return Err(pre.import.plan.problems.join("；"));
    }
    if pre.import.plan.cards_new == 0 {
        return Ok(pre.import);
    }
    let (questions, _) = parse_markdown(&read_text(path)?);
    let source = build_source(path, &questions, deck, tag);
    let mut opt = options();
    opt.keep_duplicates = keep_duplicates;
    let tx = conn.unchecked_transaction().map_err(|e| format!("开事务失败：{e}"))?;
    let out = importer::apply(&tx, &source, opt)?;
    tx.commit().map_err(|e| format!("提交失败，已回滚：{e}"))?;
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_choice_cloze_and_inline_options() {
        let md = "## 第一章\n\
1. 这段文字意在说明\n\nA 建筑高度受制于风\n\nB 勒迈苏尔的无心之过\n\nC 世界最高建筑将超一千米\n\nD 花旗集团中心大楼的独特之处\n\n答案：A\n解析：首段讲风的影响\n\
2. 在西方，这个时代称为____时代。\n答案：轴心\n\
3. 这段文字主要讨论：A.尊重生命 B.关爱动物 C.生命教育 D.方式方法\n答案：C\n";
        let (qs, _) = parse_markdown(md);
        assert_eq!(qs.len(), 3);
        assert_eq!(qs[0].kind, "CHOICE");
        assert_eq!(qs[0].options.len(), 4);
        assert_eq!(qs[0].answer, "A");
        assert_eq!(qs[1].kind, "CLOZE");
        assert!(qs[1].stem.contains("{{c1::轴心}}"), "填空标记应写进内容");
        assert_eq!(qs[2].kind, "CHOICE", "挤在一行的选项也要拆开");
        assert_eq!(qs[2].options.len(), 4);
        assert!(qs[2].low_confidence, "硬拆出来的选项必须标低置信");
    }

    /// 拿真实 MinerU 输出看切题质量：TIKU_PDF_MD=<full.md 路径> cargo test ... -- --ignored --nocapture
    #[test]
    #[ignore = "真实样本，路径走 TIKU_PDF_MD"]
    fn parse_real_mineru_md() {
        let Ok(p) = std::env::var("TIKU_PDF_MD") else {
            return;
        };
        let md = read_text(Path::new(&p)).unwrap();
        let (qs, images) = parse_markdown(&md);
        let choice = qs.iter().filter(|q| q.kind == "CHOICE").count();
        let cloze = qs.iter().filter(|q| q.kind == "CLOZE").count();
        let no_answer = qs.iter().filter(|q| q.answer.is_empty()).count();
        println!("识别 {} 题：选择题 {choice} / 填空 {cloze} / 问答 {} / 无答案 {no_answer} / 图片占位 {images}",
            qs.len(), qs.len() - choice - cloze);
        for q in qs.iter().take(5) {
            println!(
                "#{} {} 选项={} 答案={:?} 题干={:?}",
                q.no, q.kind, q.options.len(), q.answer, q.stem
            );
        }
    }

    #[test]
    fn images_become_visible_placeholders() {
        let mut n = 0;
        let out = strip_images("材料 ![图](images/a.jpg) 后面", &mut n);
        assert_eq!(n, 1);
        assert_eq!(out, "材料 〔图〕 后面");
    }
}
