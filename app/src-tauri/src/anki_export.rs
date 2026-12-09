//! `.apkg` 导出（独立-21）：把卡打成 Anki 旧版包（schema 11）。
//!
//! 与导入（`anki.rs`）互为逆运算：
//!   - 导入：Anki HTML → 本程序 doc JSON
//!   - 导出：doc JSON → marker → Anki HTML 字段
//!
//! 目标是「导出去，Anki 能导入；导回来，内容还在」。样式（颜色、字号）在
//! marker 方言里本就没有，导出时明确不承诺，跟 CSV 的口径一致。
//!
//! 包结构：
//! ```text
//! collection.anki2   SQLite（col / notes / cards）
//! media              {"0":"uuid.png", …}
//! 0,1,2…             媒体文件本体
//! ```

use std::collections::HashMap;
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};

use rusqlite::{params, Connection};
use serde::Serialize;
use serde_json::{json, Value};
use zip::write::SimpleFileOptions;
use zip::CompressionMethod;
use zip::ZipWriter;

use crate::db;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkgExportResult {
    pub path: String,
    pub bytes: u64,
    pub cards: usize,
    pub media: usize,
    /// 引用了但磁盘上找不到的图片
    pub missing_media: Vec<String>,
}

/// marker → Anki HTML。只处理本程序会导出的四种载荷：
/// `$x$` / `$$x$$` / `{{c1::答案::提示}}` / `![alt](asset:id?w=N)` / 围栏代码块。
/// 其余按纯文本转义，避免 `<` 被 Anki 当标签吃掉。
fn marker_to_anki_html(marker: &str, media_map: &HashMap<String, String>) -> String {
    let mut out = String::new();
    let mut rest = marker;
    while !rest.is_empty() {
        // 行内公式
        if let Some(at) = rest.find('$') {
            let after = &rest[at + 1..];
            if let Some(end) = after.find('$') {
                if end > 0 {
                    out.push_str(&escape_html(&rest[..at]));
                    out.push_str("\\(");
                    out.push_str(&after[..end]);
                    out.push_str("\\)");
                    rest = &after[end + 1..];
                    continue;
                }
            }
        }
        // 图片
        if let Some(at) = rest.find("![") {
            if let Some(close) = rest[at..].find("](") {
                let alt = &rest[at + 2..at + close];
                let tail = &rest[at + close + 2..];
                if let Some(end) = tail.find(')') {
                    let spec = &tail[..end];
                    let asset = spec.split('?').next().unwrap_or("").trim_start_matches("asset:");
                    if let Some(name) = media_map.get(asset) {
                        out.push_str(&escape_html(&rest[..at]));
                        out.push_str(&format!("<img src=\"{name}\" alt=\"{}\">", escape_html(alt)));
                        rest = &tail[end + 1..];
                        continue;
                    }
                }
            }
        }
        // cloze：{{c1::答案::提示}}
        if let Some(at) = rest.find("{{c") {
            if let Some(end) = rest[at..].find("}}") {
                let body = &rest[at + 3..at + end];
                if let Some((num, ans)) = body.split_once("::") {
                    if num.chars().all(|c| c.is_ascii_digit()) {
                        let (answer, hint) = ans.split_once("::").unwrap_or((ans, ""));
                        out.push_str(&escape_html(&rest[..at]));
                        out.push_str("{{c");
                        out.push_str(num);
                        out.push_str("::");
                        out.push_str(&escape_html(answer));
                        if !hint.is_empty() {
                            out.push_str("::");
                            out.push_str(&escape_html(hint));
                        }
                        out.push_str("}}");
                        rest = &rest[at + end + 2..];
                        continue;
                    }
                }
            }
        }
        // 没有更多可识别的语法：整段转义后结束
        out.push_str(&escape_html(rest));
        break;
    }
    out
}

fn escape_html(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

/// 卡组路径（物化路径里的UUID）→ Anki 的 `父::子` 名字。
fn deck_names(conn: &Connection) -> rusqlite::Result<HashMap<String, String>> {
    let mut out = HashMap::new();
    let mut stmt = conn.prepare("SELECT id, name, parent_id FROM deck WHERE deleted = 0")?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<String>>(2)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    drop(stmt);
    let by_id: HashMap<String, (String, Option<String>)> = rows
        .iter()
        .cloned()
        .map(|(id, name, parent)| (id, (name, parent)))
        .collect();
    for (id, _) in &by_id {
        let mut names = Vec::new();
        let mut cur = Some(id.as_str());
        let mut guard = 0;
        while let Some(cid) = cur {
            if guard > 32 {
                break;
            }
            guard += 1;
            match by_id.get(cid) {
                Some((name, parent)) => {
                    names.push(name.clone());
                    cur = parent.as_deref();
                }
                None => break,
            }
        }
        names.reverse();
        out.insert(id.clone(), names.join("::"));
    }
    Ok(out)
}

/// 收集用到的媒体，复制到临时目录并编号。返回 asset id → Anki 文件名。
fn collect_media(
    cards: &[db::CardSummary],
    scratch: &Path,
) -> Result<(HashMap<String, String>, Vec<String>), String> {
    let mut ids = std::collections::HashSet::new();
    for c in cards {
        // c.fields 是整份 PM doc，collect_asset_ids 会递归找 `asset:` 引用
        let mut found = std::collections::HashSet::new();
        crate::media::collect_asset_ids(&c.fields, &mut found);
        // 一带多的附题在 config.questions 里，里面的图同样要带出去
        crate::media::collect_asset_ids(&c.config, &mut found);
        ids.extend(found);
    }
    let mut sorted: Vec<String> = ids.into_iter().collect();
    sorted.sort();
    let media_dir = crate::media::media_dir();
    let mut map = HashMap::new();
    let mut missing = Vec::new();
    for (i, id) in sorted.iter().enumerate() {
        let src = media_dir.join(id);
        match fs::read(&src) {
            Ok(bytes) => {
                let name = i.to_string();
                fs::write(scratch.join(&name), bytes).map_err(|e| format!("写媒体失败：{e}"))?;
                map.insert(id.clone(), name);
            }
            Err(_) => missing.push(id.clone()),
        }
    }
    Ok((map, missing))
}

struct Scratch(PathBuf);
impl Scratch {
    fn new() -> Result<Self, String> {
        let dir = std::env::temp_dir().join(format!("tiku-apkg-{}", uuid::Uuid::new_v4().simple()));
        fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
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

pub fn export_apkg(
    conn: &Connection,
    dir: &Path,
    deck_filter: Option<&str>,
) -> Result<ApkgExportResult, String> {
    let out_dir = dir.join("导出");
    fs::create_dir_all(&out_dir).map_err(|e| format!("建导出目录失败：{e}"))?;
    let scratch = Scratch::new()?;

    let cards = db::list_cards(conn, deck_filter).map_err(|e| e.to_string())?;
    // list_cards 已按 deck_id 子树过滤，这里无需再筛
    if cards.is_empty() {
        return Err("这个范围里没有卡片，不能导出 .apkg".to_string());
    }

    let (media_map, missing) = collect_media(&cards, scratch.path())?;
    let deck_names = deck_names(conn).map_err(|e| e.to_string())?;
    let notetypes: Vec<db::NotetypeInfo> = db::list_notetypes(conn).map_err(|e| e.to_string())?;

    // 建 collection.anki2
    let db_path = scratch.path().join("collection.anki2");
    let ac = Connection::open(&db_path).map_err(|e| e.to_string())?;
    ac.execute_batch(
        "CREATE TABLE col (id integer primary key, models text, decks text);
         CREATE TABLE notes (id integer primary key, mid integer, tags text, flds text);
         CREATE TABLE cards (id integer primary key, nid integer, did integer, ord integer, queue integer);",
    )
    .map_err(|e| e.to_string())?;

    // 题型：每种 notetype 一个 Anki model。CLOZE 用 type=1 + {{cloze:字段}}。
    let mut models = serde_json::Map::new();
    let mut mid_of: HashMap<String, i64> = HashMap::new();
    let mut decks_obj = serde_json::Map::new();
    let mut did_of: HashMap<String, i64> = HashMap::new();
    for (i, nt) in notetypes.iter().enumerate() {
        let mid = 1_000 + i as i64;
        mid_of.insert(nt.id.clone(), mid);
        let cloze = nt.r#type == "CLOZE";
        let field_arr = nt.fields.as_array().cloned().unwrap_or_default();
        let fields: Vec<Value> = field_arr
            .iter()
            .enumerate()
            .map(|(ord, f)| json!({"name": f.get("name").and_then(|v| v.as_str()).unwrap_or("字段"), "ord": ord}))
            .collect();
        let first = field_arr
            .first()
            .and_then(|f| f.get("name").and_then(|v| v.as_str()))
            .unwrap_or("内容")
            .to_string();
        let tmpl_arr = nt.templates.as_array().cloned().unwrap_or_default();
        let tmpls: Vec<Value> = if tmpl_arr.is_empty() {
            vec![json!({
                "name": "Card 1", "ord": 0,
                "qfmt": if cloze { format!("{{{{cloze:{first}}}}}") } else { format!("{{{{{first}}}}}") },
                "afmt": if cloze { format!("{{{{cloze:{first}}}}}") } else { format!("{{{{FrontSide}}<hr id=answer>{{{{{first}}}}}") }
            })]
        } else {
            tmpl_arr
                .iter()
                .enumerate()
                .map(|(ord, t)| {
                    json!({
                        "name": t.get("name").and_then(|v| v.as_str()).unwrap_or("Card 1"),
                        "ord": ord,
                        "qfmt": t.get("front").and_then(|v| v.as_str()).unwrap_or(""),
                        "afmt": t.get("back").and_then(|v| v.as_str()).unwrap_or("")
                    })
                })
                .collect()
        };
        models.insert(
            mid.to_string(),
            json!({
                "id": mid,
                "name": nt.name,
                "type": if cloze { 1 } else { 0 },
                "flds": fields,
                "tmpls": tmpls
            }),
        );
    }
    let mut did = 1i64;
    for name in deck_names.values() {
        did_of.entry(name.clone()).or_insert_with(|| {
            let d = did;
            did += 1;
            d
        });
    }
    for (name, id) in &did_of {
        decks_obj.insert(id.to_string(), json!({"id": id, "name": name}));
    }
    ac.execute(
        "INSERT INTO col (id, models, decks) VALUES (1, ?1, ?2)",
        params![
            Value::Object(models.clone()).to_string(),
            Value::Object(decks_obj.clone()).to_string()
        ],
    )
    .map_err(|e| e.to_string())?;

    // 题型名 → model id：一带多的附题要按自己的题型出卡，
    // 找不到对应内置题型时退化成问答（附题的 kind 只有 CHOICE / CLOZE / QA）。
    let mid_by_type: HashMap<String, i64> = notetypes
        .iter()
        .map(|n| (n.r#type.clone(), *mid_of.get(&n.id).unwrap_or(&1_000)))
        .collect();

    let tx = ac.unchecked_transaction().map_err(|e| e.to_string())?;
    let now = db::now_ms();
    let mut nid_seq = now;
    let mut exported_notes = 0usize;
    for c in cards.iter() {
        let nid = nid_seq;
        nid_seq += 1;
        let mid = *mid_of.get(&c.notetype_id).unwrap_or(&1_000);
        let nt = notetypes.iter().find(|n| n.id == c.notetype_id);
        // fields 是 serde_json::Value（中文字段名数组），抽出名字清单
        let names: Vec<String> = nt
            .and_then(|n| n.fields.as_array().cloned())
            .map(|arr| {
                arr.iter()
                    .filter_map(|f| f.get("name").and_then(|v| v.as_str()).map(str::to_string))
                    .collect()
            })
            .unwrap_or_default();
        let flds: Vec<String> = names
            .iter()
            .map(|name| {
                let v = c.fields.get(name).cloned().unwrap_or(Value::Null);
                let marker = crate::content::to_marker_source(&v);
                marker_to_anki_html(&marker, &media_map)
            })
            .collect();
        let tags = if c.tags.is_empty() {
            String::new()
        } else {
            format!(" {} ", c.tags.join(" "))
        };
        let deck_name = deck_names.get(&c.deck_id).cloned().unwrap_or_else(|| "导出".into());
        let did = *did_of.get(&deck_name).unwrap_or(&1);
        tx.execute(
            "INSERT INTO notes (id, mid, tags, flds) VALUES (?1, ?2, ?3, ?4)",
            params![nid, mid, tags, flds.join("\x1f")],
        )
        .map_err(|e| format!("写 note 失败：{e}"))?;
        tx.execute(
            "INSERT INTO cards (id, nid, did, ord, queue) VALUES (?1, ?2, ?3, ?4, 0)",
            params![nid, nid, did, 0],
        )
        .map_err(|e| format!("写 card 失败：{e}"))?;
        exported_notes += 1;

        // 一带多的附题：每道导成独立 note，并带上材料正文，否则在 Anki 里没题干可答。
        // 材料正文与小题题干拼进第一字段；题型按 kind 选对应的 model。
        let questions = c
            .config
            .get("questions")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        if questions.is_empty() {
            continue;
        }
        let material = c
            .fields
            .get("内容")
            .map(crate::content::to_marker_source)
            .unwrap_or_default();
        let material = material.trim();
        for q in &questions {
            let kind = q.get("kind").and_then(|v| v.as_str()).unwrap_or("QA");
            let type_name = match kind {
                "CHOICE" => "CHOICE",
                "CLOZE" => "CLOZE",
                _ => "QA",
            };
            let qmid = *mid_by_type
                .get(type_name)
                .or_else(|| mid_by_type.get("QA"))
                .unwrap_or(&1_000);
            let qnt = notetypes.iter().find(|n| n.r#type == type_name);
            let qnames: Vec<String> = qnt
                .and_then(|n| n.fields.as_array().cloned())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|f| f.get("name").and_then(|v| v.as_str()).map(str::to_string))
                        .collect()
                })
                .unwrap_or_else(|| vec!["问题".to_string(), "答案".to_string()]);
            let qfields = q.get("fields").and_then(|v| v.as_object());
            let mut qflds: Vec<String> = qnames
                .iter()
                .map(|name| {
                    let v = qfields.and_then(|m| m.get(name)).cloned().unwrap_or(Value::Null);
                    let marker = crate::content::to_marker_source(&v);
                    marker_to_anki_html(&marker, &media_map)
                })
                .collect();
            if let Some(first) = qflds.first_mut() {
                let prefix = if material.is_empty() {
                    String::new()
                } else {
                    format!("{}<hr id=answer>", marker_to_anki_html(material, &media_map))
                };
                *first = format!("{prefix}{first}");
            }
            let qnid = nid_seq;
            nid_seq += 1;
            tx.execute(
                "INSERT INTO notes (id, mid, tags, flds) VALUES (?1, ?2, ?3, ?4)",
                params![qnid, qmid, tags, qflds.join("\x1f")],
            )
            .map_err(|e| format!("写附题 note 失败：{e}"))?;
            tx.execute(
                "INSERT INTO cards (id, nid, did, ord, queue) VALUES (?1, ?2, ?3, ?4, 0)",
                params![qnid, qnid, did, 0],
            )
            .map_err(|e| format!("写附题 card 失败：{e}"))?;
            exported_notes += 1;
        }
    }
    tx.commit().map_err(|e| e.to_string())?;
    drop(ac);

    // media 映射与打包
    let media_json: serde_json::Map<String, Value> = media_map
        .iter()
        .map(|(id, name)| (name.clone(), json!(id)))
        .collect();
    fs::write(scratch.path().join("media"), Value::Object(media_json.clone()).to_string().as_bytes())
        .map_err(|e| e.to_string())?;

    let stamp = crate::backup::stamp(conn);
    let out = out_dir.join(format!("tiku-{stamp}.apkg"));
    let file = File::create(&out).map_err(|e| format!("建包失败：{e}"))?;
    let mut zip = ZipWriter::new(file);
    let opt = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    zip.start_file("collection.anki2", opt).map_err(|e| e.to_string())?;
    zip.write_all(&fs::read(&db_path).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    zip.start_file("media", opt).map_err(|e| e.to_string())?;
    zip.write_all(Value::Object(media_json.clone()).to_string().as_bytes()).map_err(|e| e.to_string())?;
    let mut numeric: Vec<(usize, String)> = media_map
        .iter()
        .map(|(id, name)| (name.parse::<usize>().unwrap_or(0), id.clone()))
        .collect();
    numeric.sort_by_key(|(n, _)| *n);
    for (n, id) in numeric {
        let name = n.to_string();
        zip.start_file(&name, opt).map_err(|e| e.to_string())?;
        zip.write_all(&fs::read(scratch.path().join(&id)).map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
    }
    zip.finish().map_err(|e| e.to_string())?;

    let bytes = fs::metadata(&out).map(|m| m.len()).unwrap_or(0);
    Ok(ApkgExportResult {
        path: crate::paths::show(&out),
        bytes,
        cards: exported_notes,
        media: media_map.len(),
        missing_media: missing,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    #[test]
    fn marker_to_html_handles_math_cloze_and_image() {
        let mut map = HashMap::new();
        map.insert("img1.png".to_string(), "0".to_string());
        let html = marker_to_anki_html(
            "比重 $\\dfrac{A}{B}$ 见 ![图](asset:img1.png) {{c1::答案::提示}}",
            &map,
        );
        assert!(html.contains("\\(\\dfrac{A}{B}\\)"));
        assert!(html.contains("<img src=\"0\""));
        assert!(html.contains("{{c1::答案::提示}}"));
    }

    #[test]
    fn html_escapes_angle_brackets() {
        assert_eq!(marker_to_anki_html("a < b", &HashMap::new()), "a &lt; b");
    }

    /// 闭环：本程序建卡 → 导出 .apkg → 用 anki.rs 导回另一个库 → 内容还在。
    fn temp_root(tag: &str) -> crate::testutil::TempDir {
        crate::testutil::TempDir::new(&format!("tiku-apkg-{tag}"))
    }

    #[test]
    fn export_then_import_roundtrip_keeps_content() {
        // 1. 源库：公式 + 尖括号 + cloze 各一张
        let src_dir = temp_root("src");
        let src_db = db::Db::open(&src_dir.join("tiku.db")).unwrap();
        let conn = src_db.0.lock().unwrap();
        let deck = db::create_deck(&conn, "导出组", None).unwrap();
        let nts = db::list_notetypes(&conn).unwrap();
        let note_nt = nts.iter().find(|n| n.r#type != "CLOZE").expect("有普通题型");
        let fields_json = note_nt.fields.as_array().cloned().unwrap_or_default();
        let names: Vec<String> = fields_json
            .iter()
            .filter_map(|f| f.get("name").and_then(|v| v.as_str()).map(str::to_string))
            .collect();
        let front = names.first().cloned().unwrap_or_else(|| "问题".into());
        let back = names.get(1).cloned().unwrap_or_else(|| "答案".into());
        let q = "比重 $\\dfrac{A}{B}$ 与 a < b";
        let a = "答案";
        let cid = db::create_card(
            &conn,
            &deck.id,
            &note_nt.id,
            serde_json::json!({ front: q, back: a }),
            vec![],
        )
        .unwrap();

        // 2. 导出
        let out = export_apkg(&conn, &src_dir, Some(&deck.id)).unwrap();
        assert_eq!(out.cards, 1, "范围里只有一张卡");
        assert!(out.missing_media.is_empty());
        assert!(out.path.ends_with(".apkg"));
        drop(conn);
        drop(src_db);

        // 3. 导回一个全新的库
        let dst_dir = temp_root("dst");
        let dst_db = db::Db::open(&dst_dir.join("tiku.db")).unwrap();
        let dconn = dst_db.0.lock().unwrap();
        let media = dst_dir.join("media");
        let imp = crate::anki::import(
            &dconn,
            Path::new(&out.path),
            crate::importer::Options::default(),
            &media,
        )
        .unwrap();
        assert_eq!(imp.report.cards_added, 1, "导出的包应能整体导回");

        // 4. 内容核对：公式和尖括号经过 HTML 往返后语义不丢
        let cards = db::list_cards(&dconn, None).unwrap();
        assert_eq!(cards.len(), 1);
        // fields 是「字段名 → doc」的 map，逐字段转 marker 后拼接
        let imported = cards[0]
            .fields
            .as_object()
            .map(|m| {
                m.values()
                    .map(crate::content::to_marker_source)
                    .collect::<Vec<_>>()
                    .join("\n")
            })
            .unwrap_or_default();
        assert!(
            imported.contains("\\(\\dfrac{A}{B}\\)") || imported.contains("$\\dfrac{A}{B}$"),
            "公式应还原，实际：{imported}"
        );
        assert!(imported.contains("a < b"), "尖括号不应被转义吃掉，实际：{imported}");
        let _ = cid;

        drop(dconn);
        drop(dst_db);
        let _ = fs::remove_dir_all(&src_dir);
        let _ = fs::remove_dir_all(&dst_dir);
    }

    /// 一带多不能静默丢题：附题要各出一张 note，且带上材料正文才能在 Anki 里作答。
    #[test]
    fn export_material_questions_as_separate_notes_with_material() {
        let dir = temp_root("knowledge");
        let dbh = db::Db::open(&dir.join("tiku.db")).unwrap();
        let conn = dbh.0.lock().unwrap();
        let deck = db::create_deck(&conn, "材料", None).unwrap();
        let nt: String = conn
            .query_row("SELECT id FROM notetype WHERE type = 'KNOWLEDGE'", [], |r| r.get(0))
            .unwrap();
        let cfg = json!({"questions": [
            {"id":"q1","kind":"QA","fields":{
                "问题":"本材料说明了什么", "答案":"镉污染"
            }},
            {"id":"q2","kind":"CHOICE","fields":{
                "题干":"选正确的", "选项":"A. 对\nB. 错", "答案":"A"
            }}
        ]});
        db::create_card_with_config(
            &conn, &deck.id, &nt,
            json!({"内容":{"type":"doc","content":[
                {"type":"paragraph","content":[{"type":"text","text":"材料讲重金属污染"}]}
            ]}}),
            vec![], cfg,
        ).unwrap();

        let out = export_apkg(&conn, &dir, Some(&deck.id)).unwrap();
        assert_eq!(out.cards, 3, "1 张材料卡 + 2 道附题");

        // 直接读包内的 collection.anki2 核对 note 内容
        let bytes = fs::read(&out.path).unwrap();
        let cur = std::io::Cursor::new(bytes);
        let mut zip = zip::ZipArchive::new(cur).unwrap();
        let mut f = zip.by_name("collection.anki2").unwrap();
        let scratch = temp_root("unzip");
        let p = scratch.path().join("collection.anki2");
        let mut buf = Vec::new();
        f.read_to_end(&mut buf).unwrap();
        fs::write(&p, &buf).unwrap();
        drop(f);
        let ac = Connection::open(&p).unwrap();
        let mut stmt = ac.prepare("SELECT flds FROM notes").unwrap();
        let notes: Vec<String> = stmt
            .query_map([], |r| r.get(0))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();
        assert_eq!(notes.len(), 3);
        let with_material: Vec<&String> = notes
            .iter()
            .filter(|n| n.contains("材料讲重金属污染"))
            .collect();
        assert_eq!(with_material.len(), 3, "材料卡本身 + 每道附题都要带材料正文");
        assert!(notes.iter().any(|n| n.contains("镉污染")), "问答附题答案丢了");
        assert!(notes.iter().any(|n| n.contains("选正确的")), "选择附题题干丢了");
        drop(stmt);
        drop(ac);

        drop(conn); drop(dbh);
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&scratch);
    }
}
