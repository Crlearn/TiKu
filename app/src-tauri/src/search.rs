//! 中文全文检索（P0-A-1 / A-2）。
//!
//! 设计要点：
//! - 写入侧混合索引：jieba 词 + 单字 + 双字 n-gram，三路合并去重。
//!   jieba 默认词典把「人工智能」收为整词，只切词会让「智能」这类子串永远 miss，
//!   所以单字与双字必须同时入索引，这是主路径而非降级。
//! - 查询侧不展开 OR：token 之间用空格连接（FTS5 隐式 AND）。
//!   查「智能」若展开成 `"智" OR "能"`，会命中所有含「智」或「能」的卡片，精度崩掉。
//! - 无结果时才降级：把 token 拆成单字再做 AND，放宽粒度但不放大召回。
//! - 索引与 card 表在同一事务内维护，不用触发器（分词逻辑无法用 SQL 表达）。

use crate::db::{CardFilter, CardSummary};
use jieba_rs::Jieba;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;
use std::sync::OnceLock;

/// 搜索结果：命中的卡片 + 实际参与匹配的 token（界面拿去做高亮）。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SearchResult {
    pub cards: Vec<CardSummary>,
    pub tokens: Vec<String>,
    /// 主查询无结果后是否已放宽为单字 AND。界面据此显式告警，
    /// 否则用户只会觉得「这个词搜不到」，不知道结果其实被放宽过。
    pub degraded: bool,
}

static JIEBA: OnceLock<Jieba> = OnceLock::new();

/// jieba 构造时加载内置词典（约 5 MB），首次调用约 200 ms，之后复用。
fn jieba() -> &'static Jieba {
    JIEBA.get_or_init(Jieba::new)
}

/// 全角 → 半角（含全角空格），避免「ＡＢＣ」「１２３」搜不到。
fn normalize(input: &str) -> String {
    input
        .chars()
        .map(|c| match c {
            '\u{3000}' => ' ',
            '\u{FF01}'..='\u{FF5E}' => char::from_u32(c as u32 - 0xFEE0).unwrap_or(c),
            _ => c,
        })
        .collect()
}

fn push_token(out: &mut Vec<String>, seen: &mut HashSet<String>, s: &str) {
    let s = s.trim();
    if s.is_empty() {
        return;
    }
    // 纯标点（不含任何字母数字）不入索引，省体积也避免匹配噪声
    if !s.chars().any(|c| c.is_alphanumeric()) {
        return;
    }
    if seen.insert(s.to_string()) {
        out.push(s.to_string());
    }
}

/// 写入侧 token 流：jieba 搜索模式分词 + 单字 + 双字。
///
/// 用 `cut_for_search` 而非 `cut`：前者对长词额外切出短词，
/// 「人工智能」会同时给出 人工 / 智能 / 人工智能 三者。
pub fn index_tokens(text: &str) -> Vec<String> {
    let text = normalize(text);
    let mut out = Vec::new();
    let mut seen = HashSet::new();

    for tok in jieba().cut_for_search(&text, true) {
        push_token(&mut out, &mut seen, tok.word);
    }

    // n-gram 只在「连续字母数字段」内做：标点与空白都是硬边界，
    // 否则「好，呃」会造出「好呃」这种永远不该命中的噪声 token。
    for run in alnum_runs(&text) {
        // 纯 ASCII（英文/数字）由 jieba 给整段 token 即可，
        // 做单字与双字只会让索引膨胀而不增加召回。
        if run.iter().all(|c| c.is_ascii_alphanumeric()) {
            continue;
        }
        for c in &run {
            push_token(&mut out, &mut seen, &c.to_string());
        }
        for w in run.windows(2) {
            push_token(&mut out, &mut seen, &format!("{}{}", w[0], w[1]));
        }
    }
    out
}

/// 按「连续字母数字」切段，标点/空白视为边界。
fn alnum_runs(text: &str) -> Vec<Vec<char>> {
    let mut runs = Vec::new();
    let mut cur: Vec<char> = Vec::new();
    for c in text.chars() {
        if c.is_alphanumeric() {
            cur.push(c);
        } else if !cur.is_empty() {
            runs.push(std::mem::take(&mut cur));
        }
    }
    if !cur.is_empty() {
        runs.push(cur);
    }
    runs
}

/// 查询侧 token：只切词，不展开单字/双字。
pub fn query_tokens(query: &str) -> Vec<String> {
    let text = normalize(query);
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for tok in jieba().cut_for_search(&text, true) {
        push_token(&mut out, &mut seen, tok.word);
    }
    out
}

/// 降级用：把 token 全部拆成单字。
fn single_chars(tokens: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for t in tokens {
        for c in t.chars() {
            if c.is_alphanumeric() {
                push_token(&mut out, &mut seen, &c.to_string());
            }
        }
    }
    out
}

/// 拼 FTS5 查询串：每个 token 加双引号防语法注入，空格连接即 AND。
fn fts_expr(tokens: &[String]) -> String {
    tokens
        .iter()
        .map(|t| format!("\"{}\"", t.replace('"', "\"\"")))
        .collect::<Vec<_>>()
        .join(" ")
}

/// 把 `![alt](asset:uuid.png)` 换成 alt 文本。
///
/// 图片引用里的 uuid 是一串无意义的长 token，进索引只会让 FTS 表膨胀并让
/// bm25 打分失真；真正该被搜到的是 alt（用户写的图片说明）。
fn strip_media_refs(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(pos) = rest.find("![") {
        out.push_str(&rest[..pos]);
        let after = &rest[pos + 2..];
        let Some(close_alt) = after.find(']') else {
            out.push_str(&rest[pos..]);
            return out;
        };
        let alt = &after[..close_alt];
        let tail = &after[close_alt + 1..];
        if tail.starts_with("(asset:") && tail.find(')').is_some() {
            out.push_str(alt);
            out.push(' ');
            rest = &tail[tail.find(')').unwrap() + 1..];
        } else {
            out.push_str(&rest[pos..pos + 2]);
            rest = after;
        }
    }
    out.push_str(rest);
    out
}

/// 从字段值里抽纯文本。
///
/// 字段值当前是字符串，将来是 ProseMirror doc。PM 节点只取 `text` 与 `content`，
/// 跳过 type / attrs（否则 mark 名、gid 数字都会进索引）。
fn collect_text(value: &Value, out: &mut String) {
    match value {
        Value::String(s) => {
            out.push_str(&strip_media_refs(s));
            out.push(' ');
        }
        Value::Number(n) => {
            out.push_str(&n.to_string());
            out.push(' ');
        }
        Value::Array(items) => items.iter().for_each(|v| collect_text(v, out)),
        Value::Object(map) => {
            if let Some(Value::String(t)) = map.get("text") {
                out.push_str(t);
                out.push(' ');
            }
            if let Some(Value::Array(content)) = map.get("content") {
                content.iter().for_each(|v| collect_text(v, out));
                return;
            }
            for (k, v) in map {
                // attrs 里是 gid、asset 这类标识，marks 是格式标记，都不该进索引
                if k == "text" || k == "content" || k == "type" || k == "attrs" || k == "marks" {
                    continue;
                }
                collect_text(v, out);
            }
        }
        _ => {}
    }
}

/// 卡片全文（字段 + 标签），供索引与预览复用。
pub fn card_text(fields: &Value, tags: &[String]) -> String {
    let mut text = String::new();
    collect_text(fields, &mut text);
    for t in tags {
        text.push(' ');
        text.push_str(t);
    }
    text
}

/// 一带多的附题文本：只取 `config.questions[].fields`，题型名不进索引
/// （跟普通卡的题型名不进索引一致），附题的文本跟正文同等可搜。
fn collect_questions_text(config: &Value, out: &mut String) {
    if let Some(qs) = config.get("questions").and_then(|v| v.as_array()) {
        for q in qs {
            if let Some(f) = q.get("fields") {
                collect_text(f, out);
            }
        }
    }
}

/// 重建单张卡的索引行（先删后插，天然幂等）。`config` 传卡的完整配置，
/// 一带多的附题由此进入索引；普通卡传 `{}` 即可。
pub fn upsert(
    conn: &Connection,
    card_id: &str,
    fields: &Value,
    tags: &[String],
    config: &Value,
) -> rusqlite::Result<()> {
    conn.execute("DELETE FROM card_fts WHERE card_id = ?1", params![card_id])?;
    let mut text = card_text(fields, tags);
    collect_questions_text(config, &mut text);
    let tokens = index_tokens(&text);
    if tokens.is_empty() {
        return Ok(());
    }
    conn.execute(
        "INSERT INTO card_fts (card_id, tokens) VALUES (?1, ?2)",
        params![card_id, tokens.join(" ")],
    )?;
    Ok(())
}

/// 从库里读一张卡的 fields / tags / config 再重建索引。
///
/// 建卡、改卡、改标签、撤销快照、恢复删除这些写入点统一走这里——
/// 每个调用点自己传 config 迟早会漏，漏了就是「附题搜不到」且不报错。
pub fn upsert_card(conn: &Connection, card_id: &str) -> rusqlite::Result<()> {
    let row: Option<(String, String, String)> = conn
        .query_row(
            "SELECT fields, tags, config FROM card WHERE id = ?1 AND deleted = 0",
            params![card_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    let Some((fields_s, tags_s, config_s)) = row else {
        return remove(conn, card_id);
    };
    let fields: Value = serde_json::from_str(&fields_s).unwrap_or(Value::Null);
    let tags: Vec<String> = serde_json::from_str(&tags_s).unwrap_or_default();
    let config: Value = serde_json::from_str(&config_s).unwrap_or_else(|_| serde_json::json!({}));
    upsert(conn, card_id, &fields, &tags, &config)
}

pub fn remove(conn: &Connection, card_id: &str) -> rusqlite::Result<()> {
    conn.execute("DELETE FROM card_fts WHERE card_id = ?1", params![card_id])?;
    Ok(())
}

/// 全量重建。迁移到 v3 与将来换词典时使用，返回重建的卡片数。
pub fn reindex_all(conn: &Connection) -> rusqlite::Result<usize> {
    conn.execute("DELETE FROM card_fts", [])?;
    let ids: Vec<String> = {
        let mut stmt = conn.prepare("SELECT id FROM card WHERE deleted = 0")?;
        let it = stmt.query_map([], |r| r.get(0))?;
        it.collect::<rusqlite::Result<Vec<_>>>()?
    };
    for id in &ids {
        upsert_card(conn, id)?;
    }
    Ok(ids.len())
}

fn run_match(
    conn: &Connection,
    expr: &str,
    filter: &CardFilter,
    limit: i64,
) -> rusqlite::Result<Vec<CardSummary>> {
    let sql = format!(
        "SELECT {}
         FROM card c
         JOIN notetype n ON n.id = c.notetype_id
         JOIN (SELECT card_id, bm25(card_fts) AS score
               FROM card_fts WHERE card_fts MATCH ?1) h ON h.card_id = c.id
         WHERE c.deleted = 0
           AND (?2 IS NULL OR c.deck_id = ?2)
           AND (?3 IS NULL OR n.type = ?3)
           AND (?4 IS NULL OR EXISTS (SELECT 1 FROM json_each(c.tags) je WHERE je.value = ?4))
           AND (?6 = 0 OR EXISTS (SELECT 1 FROM review r WHERE r.card_id = c.id AND r.deleted = 0 AND r.wrong_count > 0))
           AND (?7 = 0 OR EXISTS (SELECT 1 FROM review r WHERE r.card_id = c.id AND r.deleted = 0 AND r.suspended = 1))
         ORDER BY h.score, c.sort_key
         LIMIT ?5",
        crate::db::CARD_SELECT_COLUMNS
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(
        params![
            expr,
            filter.deck_id.as_deref(),
            filter.notetype_type.as_deref(),
            filter.tag.as_deref(),
            limit,
            filter.wrong_only as i64,
            filter.suspended_only as i64
        ],
        crate::db::map_card_row,
    )?;
    rows.collect()
}

/// 只有高级指令、没有全文词时：按筛选条件列卡，不碰 FTS。
fn run_filter_only(
    conn: &Connection,
    filter: &CardFilter,
    limit: i64,
) -> rusqlite::Result<Vec<CardSummary>> {
    let sql = format!(
        "SELECT {}
         FROM card c JOIN notetype n ON n.id = c.notetype_id
         WHERE c.deleted = 0
           AND (?1 IS NULL OR c.deck_id = ?1)
           AND (?2 IS NULL OR n.type = ?2)
           AND (?3 IS NULL OR EXISTS (SELECT 1 FROM json_each(c.tags) je WHERE je.value = ?3))
           AND (?4 = 0 OR EXISTS (SELECT 1 FROM review r WHERE r.card_id = c.id AND r.deleted = 0 AND r.wrong_count > 0))
           AND (?5 = 0 OR EXISTS (SELECT 1 FROM review r WHERE r.card_id = c.id AND r.deleted = 0 AND r.suspended = 1))
         ORDER BY c.sort_key LIMIT ?6",
        crate::db::CARD_SELECT_COLUMNS
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(
        params![
            filter.deck_id.as_deref(),
            filter.notetype_type.as_deref(),
            filter.tag.as_deref(),
            filter.wrong_only as i64,
            filter.suspended_only as i64,
            limit
        ],
        crate::db::map_card_row,
    )?;
    rows.collect()
}

/// 搜索卡片。`filter.deck_id` 为 None 时全库检索。
///
/// 一并返回**实际用上的 token**：界面拿它做命中高亮，
/// 前端没有 jieba，自己按空格切词跟索引对不上（「增长率」会被切错）。
/// 高级语法（P2-19）：`tag:名字` / `deck:名字` / `type:QA|CLOZE|CHOICE|NOTE|KNOWLEDGE` /
/// `is:wrong` / `is:suspended`。命中这些指令的行会从查询里剥掉，
/// 剩下的才交给 FTS；多条同类指令按 AND 合并不可能（CardFilter 只有一个槽），
/// 后写的覆盖先写的——界面上有对应的筛选下拉，没必要在这重复。
fn parse_directives(
    conn: &Connection,
    query: &str,
    base: &CardFilter,
) -> rusqlite::Result<(String, CardFilter, Vec<String>)> {
    let mut f = base.clone();
    let mut rest = Vec::new();
    let mut notes = Vec::new();
    for word in query.split_whitespace() {
        let lower = word.to_ascii_lowercase();
        if let Some(v) = lower.strip_prefix("tag:") {
            if !v.is_empty() {
                f.tag = Some(v.to_string());
            }
        } else if let Some(v) = lower.strip_prefix("type:") {
            let up = v.to_ascii_uppercase();
            if ["QA", "CLOZE", "CHOICE", "NOTE", "KNOWLEDGE"].contains(&up.as_str()) {
                f.notetype_type = Some(up);
            } else {
                notes.push(format!("不认识的题型：{v}"));
            }
        } else if let Some(v) = lower.strip_prefix("deck:") {
            if !v.is_empty() {
                // 卡组名 → id。同名取第一个，跟侧栏点选的语义一致。
                let id: Option<String> = conn
                    .query_row(
                        "SELECT id FROM deck WHERE name = ?1 AND deleted = 0 ORDER BY path LIMIT 1",
                        params![v],
                        |r| r.get(0),
                    )
                    .optional()?;
                match id {
                    Some(id) => f.deck_id = Some(id),
                    None => notes.push(format!("没有叫「{v}」的卡组")),
                }
            }
        } else if lower == "is:wrong" {
            f.wrong_only = true;
        } else if lower == "is:suspended" {
            f.suspended_only = true;
        } else {
            rest.push(word.to_string());
        }
    }
    Ok((rest.join(" "), f, notes))
}

pub fn search(
    conn: &Connection,
    query: &str,
    filter: &CardFilter,
    limit: i64,
) -> rusqlite::Result<SearchResult> {
    let (query, filter, _notes) = parse_directives(conn, query, filter)?;
    let tokens = query_tokens(&query);
    if tokens.is_empty() {
        // 只有 tag:/deck:/is: 这类指令、没有全文词：按筛选条件列卡，
        // 用 MATCH '*' 会让 FTS 把每张卡都算成命中，这里走专门的分支。
        if filter.tag.is_some() || filter.deck_id.is_some() || filter.notetype_type.is_some()
            || filter.wrong_only || filter.suspended_only {
            let cards = run_filter_only(conn, &filter, limit)?;
            return Ok(SearchResult { cards, tokens: Vec::new(), degraded: false });
        }
        return Ok(SearchResult::default());
    }

    let hits = run_match(conn, &fts_expr(&tokens), &filter, limit)?;
    if !hits.is_empty() {
        return Ok(SearchResult {
            cards: hits,
            tokens,
            degraded: false,
        });
    }

    // 降级：token 拆成单字后仍用 AND，粒度放宽但召回不放水
    let chars = single_chars(&tokens);
    if chars.len() == tokens.len() {
        // 本来就是单字查询，再降级没有意义
        return Ok(SearchResult {
            cards: Vec::new(),
            tokens,
            degraded: false,
        });
    }
    let hits = run_match(conn, &fts_expr(&chars), &filter, limit)?;
    Ok(SearchResult {
        cards: hits,
        // 降级命中是按单字算的，高亮也得按单字，否则一片都不亮
        tokens: chars,
        degraded: true,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn index_covers_words_chars_and_bigrams() {
        let toks = index_tokens("人工智能");
        assert!(toks.contains(&"人工智能".to_string()), "缺整词: {toks:?}");
        assert!(toks.contains(&"智能".to_string()), "缺双字: {toks:?}");
        assert!(toks.contains(&"人工".to_string()), "缺双字: {toks:?}");
        assert!(toks.contains(&"能".to_string()), "缺单字: {toks:?}");
    }

    #[test]
    fn index_dedups_and_skips_punctuation() {
        let toks = index_tokens("增长率 / 增长率");
        assert!(!toks.contains(&"/".to_string()), "标点不该入索引: {toks:?}");
        let n = toks.iter().filter(|t| *t == "增长率").count();
        assert_eq!(n, 1, "重复 token 未去重: {toks:?}");
    }

    #[test]
    fn query_tokens_do_not_expand() {
        let toks = query_tokens("增长率");
        // 查询侧不展开单字，避免 OR 放大
        assert!(!toks.contains(&"增".to_string()), "查询侧不该展开单字: {toks:?}");
    }

    #[test]
    fn fullwidth_is_normalized() {
        let toks = index_tokens("ＡＢＣ１２３");
        assert!(toks.contains(&"ABC123".to_string()), "全角未转半角: {toks:?}");
    }

    #[test]
    fn ngram_does_not_cross_punctuation() {
        let toks = index_tokens("好，呃。计算");
        assert!(!toks.contains(&"好呃".to_string()), "跨标点造出了噪声 token: {toks:?}");
        assert!(!toks.contains(&"呃计".to_string()), "跨标点造出了噪声 token: {toks:?}");
        // 段内双字仍要保留
        assert!(toks.contains(&"计算".to_string()), "段内双字丢了: {toks:?}");
    }

    #[test]
    fn card_text_reads_prosemirror_nodes() {
        let doc = serde_json::json!({
            "type": "doc",
            "content": [
                {"type": "paragraph", "content": [{"type": "text", "text": "增长率公式"}]},
                {"type": "math_block", "attrs": {"latex": "x"}}
            ]
        });
        let text = card_text(&doc, &["公式".to_string()]);
        assert!(text.contains("增长率公式"), "未取到 PM 文本: {text}");
        assert!(!text.contains("paragraph"), "把节点类型当内容了: {text}");
    }

    #[test]
    fn media_refs_are_indexed_by_alt_only() {
        let s = "看图 ![两期比重差](asset:8f14e45f-ceea-4670-8b5d-1a2b3c4d5e6f.png) 说明";
        let toks = index_tokens(&strip_media_refs(s));
        let joined = toks.join(" ");
        assert!(joined.contains("比重"), "alt 文本没进索引: {joined}");
        assert!(!joined.contains("8f14e45f"), "uuid 进索引了: {joined}");
    }

    #[test]
    fn fts_expr_escapes_quotes() {
        let expr = fts_expr(&["a\"b".to_string(), "c".to_string()]);
        assert_eq!(expr, "\"a\"\"b\" \"c\"");
    }

    #[test]
    fn directives_are_stripped_and_applied() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE deck (id TEXT PRIMARY KEY, name TEXT, parent_id TEXT, path TEXT,
                                depth INTEGER, sort_key TEXT, daily_new_limit INTEGER,
                                daily_review_limit INTEGER, collapsed INTEGER DEFAULT 0,
                                created_at INTEGER, updated_at INTEGER, sync_version INTEGER DEFAULT 0,
                                sync_device TEXT DEFAULT '', deleted INTEGER DEFAULT 0);
             INSERT INTO deck (id, name, path, sort_key, created_at, updated_at)
                      VALUES ('d1','资料分析','/d1/','a',0,0);",
        )
        .unwrap();
        let (rest, f, notes) =
            parse_directives(&conn, "tag:易错 deck:资料分析 type:qa is:wrong 增长率", &CardFilter::default())
                .unwrap();
        assert_eq!(rest, "增长率");
        assert_eq!(f.tag.as_deref(), Some("易错"));
        assert_eq!(f.deck_id.as_deref(), Some("d1"));
        assert_eq!(f.notetype_type.as_deref(), Some("QA"));
        assert!(f.wrong_only);
        assert!(!f.suspended_only);
        assert!(notes.is_empty());
    }

    /// 一带多的附题跟正文同等可搜：卡正文里没有的词，只写在附题里也要命中。
    #[test]
    fn questions_are_indexed_and_searchable() {
        let dir = crate::testutil::TempDir::new("tiku-fts-questions");
        let dbh = crate::db::Db::open(&dir.path().join("tiku.db")).unwrap();
        let conn = dbh.0.lock().unwrap();
        let deck = crate::db::create_deck(&conn, "材料组", None).unwrap();
        let nt = crate::db::list_notetypes(&conn)
            .unwrap()
            .into_iter()
            .find(|n| n.r#type == "KNOWLEDGE")
            .expect("内置一带多题型");
        let cfg = serde_json::json!({
            "questions": [{
                "id": "q1", "kind": "QA",
                "fields": {"问题": "这道小题问的是鸩毒?", "答案": "答案是镉污染"}
            }]
        });
        let id = crate::db::create_card_with_config(
            &conn,
            &deck.id,
            &nt.id,
            serde_json::json!({"内容": "材料正文只讲水文"}),
            vec![],
            cfg,
        )
        .unwrap();

        // 索引行里确实有附题词，没有正文词以外的漏网
        let tokens: String = conn
            .query_row(
                "SELECT tokens FROM card_fts WHERE card_id = ?1",
                rusqlite::params![id],
                |r| r.get(0),
            )
            .unwrap();
        assert!(tokens.contains("镉"), "附题答案没进索引：{tokens}");
        assert!(tokens.contains("鸩"), "附题题干没进索引：{tokens}");

        let hit = search(&conn, "镉污染", &CardFilter::default(), 10).unwrap();
        assert!(hit.cards.iter().any(|c| c.id == id), "搜不到只写在附题里的词");
        let miss = search(&conn, "不存在的词xyzzy", &CardFilter::default(), 10).unwrap();
        assert!(miss.cards.is_empty());
    }

    #[test]
    fn unknown_deck_is_reported_not_silently_dropped() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE deck (id TEXT PRIMARY KEY, name TEXT, parent_id TEXT, path TEXT,
                                depth INTEGER, sort_key TEXT, daily_new_limit INTEGER,
                                daily_review_limit INTEGER, collapsed INTEGER DEFAULT 0,
                                created_at INTEGER, updated_at INTEGER, sync_version INTEGER DEFAULT 0,
                                sync_device TEXT DEFAULT '', deleted INTEGER DEFAULT 0);",
        )
        .unwrap();
        let (rest, f, notes) = parse_directives(&conn, "deck:不存在 is:suspended 词", &CardFilter::default()).unwrap();
        assert_eq!(rest, "词");
        assert_eq!(f.deck_id, None);
        assert!(f.suspended_only);
        assert!(notes.iter().any(|n| n.contains("没有叫")));
    }
}
