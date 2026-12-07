//! 撤销栈的存储层：把用户直接编辑的四张表（card / review / deck / tag）按行原样取出、
//! 原样写回。
//!
//! 这里刻意不做任何语义解释——不认识题型、不理解调度，只把列值搬进搬出。
//! 好处是「撤销一次标签改动」不需要重放业务逻辑，也不会因为某个操作新增了列就失效；
//! 代价是调用方必须自己决定快照范围（哪几张卡、整棵卡组树、整张标签表）。
//!
//! FTS 不在快照里：索引是派生数据，写回卡片后按 `deleted` 重建那几张卡的索引即可。

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::db;
use crate::search;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewState {
    pub template_ord: i64,
    pub cloze_gid: i64,
    pub interval: f64,
    pub ease_factor: f64,
    pub due_date: i64,
    pub repetitions: i64,
    pub state: String,
    pub wrong_count: i64,
    pub lapses: i64,
    pub last_wrong_at: Option<i64>,
    pub first_seen_at: Option<i64>,
    pub suspended: i64,
    pub deleted: i64,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CardState {
    pub id: String,
    pub deck_id: String,
    pub notetype_id: String,
    /// fields / tags / config 一律保留原始 JSON 文本，不经 serde_json 中转，
    /// 免得键序或浮点表示变化——写回去要跟原件逐字节一致。
    pub fields: String,
    pub tags: String,
    pub config: String,
    pub sort_key: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub deleted: i64,
    pub reviews: Vec<ReviewState>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeckState {
    pub id: String,
    pub name: String,
    pub parent_id: Option<String>,
    pub path: String,
    pub depth: i64,
    pub sort_key: String,
    pub daily_new_limit: Option<i64>,
    pub daily_review_limit: Option<i64>,
    pub collapsed: i64,
    pub created_at: i64,
    pub updated_at: i64,
    pub deleted: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TagState {
    pub id: String,
    pub name: String,
    pub color: String,
    pub sort_key: String,
    pub deleted: i64,
    pub created_at: i64,
    pub updated_at: i64,
}

/// 卡片快照顺带捎上整张标签表：改卡片上的标签会连带建目录行（`ensure_tag`），
/// 只回滚卡片不管目录，侧栏就会留下一个永远 0 张的标签。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CardSnapshot {
    pub cards: Vec<CardState>,
    pub tags: Vec<TagState>,
}

fn review_rows(conn: &Connection, card_id: &str) -> Result<Vec<ReviewState>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT template_ord, cloze_gid, interval, ease_factor, due_date, repetitions, state,
                    wrong_count, lapses, last_wrong_at, first_seen_at, suspended, deleted,
                    created_at, updated_at
             FROM review WHERE card_id = ?1",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![card_id], |r| {
            Ok(ReviewState {
                template_ord: r.get(0)?,
                cloze_gid: r.get(1)?,
                interval: r.get(2)?,
                ease_factor: r.get(3)?,
                due_date: r.get(4)?,
                repetitions: r.get(5)?,
                state: r.get(6)?,
                wrong_count: r.get(7)?,
                lapses: r.get(8)?,
                last_wrong_at: r.get(9)?,
                first_seen_at: r.get(10)?,
                suspended: r.get(11)?,
                deleted: r.get(12)?,
                created_at: r.get(13)?,
                updated_at: r.get(14)?,
            })
        })
        .map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|e| e.to_string())?);
    }
    Ok(out)
}

/// 取这几张卡的当前状态（含各自全部复习单元）。传空数组得到空快照。
pub fn snapshot_cards(conn: &Connection, ids: &[String]) -> Result<CardSnapshot, String> {
    let mut cards = Vec::new();
    for id in ids {
        let found = conn
            .query_row(
                "SELECT deck_id, notetype_id, fields, tags, config, sort_key, created_at, updated_at, deleted
                 FROM card WHERE id = ?1",
                params![id],
                |r| {
                    Ok(CardState {
                        id: String::new(),
                        deck_id: r.get(0)?,
                        notetype_id: r.get(1)?,
                        fields: r.get(2)?,
                        tags: r.get(3)?,
                        config: r.get(4)?,
                        sort_key: r.get(5)?,
                        created_at: r.get(6)?,
                        updated_at: r.get(7)?,
                        deleted: r.get(8)?,
                        reviews: Vec::new(),
                    })
                },
            )
            .optional()
            .map_err(|e| e.to_string())?;
        if let Some(mut card) = found {
            card.id = id.clone();
            card.reviews = review_rows(conn, id)?;
            cards.push(card);
        }
    }
    Ok(CardSnapshot {
        cards,
        tags: snapshot_tags(conn)?,
    })
}

pub fn snapshot_decks(conn: &Connection) -> Result<Vec<DeckState>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, name, parent_id, path, depth, sort_key, daily_new_limit,
                    daily_review_limit, collapsed, created_at, updated_at, deleted
             FROM deck ORDER BY depth ASC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| {
            Ok(DeckState {
                id: r.get(0)?,
                name: r.get(1)?,
                parent_id: r.get(2)?,
                path: r.get(3)?,
                depth: r.get(4)?,
                sort_key: r.get(5)?,
                daily_new_limit: r.get(6)?,
                daily_review_limit: r.get(7)?,
                collapsed: r.get(8)?,
                created_at: r.get(9)?,
                updated_at: r.get(10)?,
                deleted: r.get(11)?,
            })
        })
        .map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|e| e.to_string())?);
    }
    Ok(out)
}

pub fn snapshot_tags(conn: &Connection) -> Result<Vec<TagState>, String> {
    let mut stmt = conn
        .prepare("SELECT id, name, color, sort_key, deleted, created_at, updated_at FROM tag")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| {
            Ok(TagState {
                id: r.get(0)?,
                name: r.get(1)?,
                color: r.get(2)?,
                sort_key: r.get(3)?,
                deleted: r.get(4)?,
                created_at: r.get(5)?,
                updated_at: r.get(6)?,
            })
        })
        .map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|e| e.to_string())?);
    }
    Ok(out)
}

fn upsert_tag(conn: &Connection, t: &TagState) -> rusqlite::Result<()> {
    let changed = conn.execute(
        "UPDATE tag SET name = ?2, color = ?3, sort_key = ?4, deleted = ?5, updated_at = ?6
         WHERE id = ?1",
        params![t.id, t.name, t.color, t.sort_key, t.deleted, t.updated_at],
    )?;
    if changed == 0 {
        conn.execute(
            "INSERT INTO tag (id, name, color, sort_key, deleted, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                t.id,
                t.name,
                t.color,
                t.sort_key,
                t.deleted,
                t.created_at,
                t.updated_at
            ],
        )?;
    }
    Ok(())
}

/// 把卡片写回快照状态：整行覆盖 + 复习单元对齐（主键三元可能已变），
/// 最后按 `deleted` 重建或清掉那几张卡的全文索引。
///
/// `expect` 是这一步的「后像」。复习单元按它做一道拦截：当前行跟后像对不上，
/// 说明这一步之后又被评过分（或者被别的操作动过），那条单元就原地保留——
/// 撤一个标签顺手抹掉两天的复习进度，比不能撤还糟。卡片行本身不拦，
/// 回退就是回退，LIFO 顺序保证后来的改动已经先退掉了。
pub fn restore_cards(
    conn: &mut Connection,
    snap: &CardSnapshot,
    expect: Option<&CardSnapshot>,
) -> Result<usize, String> {
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    for c in &snap.cards {
        let changed = tx
            .execute(
                "UPDATE card SET deck_id = ?2, notetype_id = ?3, fields = ?4, tags = ?5,
                        config = ?6, sort_key = ?7, created_at = ?8, updated_at = ?9, deleted = ?10
                 WHERE id = ?1",
                params![
                    c.id,
                    c.deck_id,
                    c.notetype_id,
                    c.fields,
                    c.tags,
                    c.config,
                    c.sort_key,
                    c.created_at,
                    c.updated_at,
                    c.deleted
                ],
            )
            .map_err(|e| e.to_string())?;
        if changed == 0 {
            tx.execute(
                "INSERT INTO card (id, deck_id, notetype_id, fields, tags, config, sort_key,
                                   created_at, updated_at, deleted)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
                params![
                    c.id,
                    c.deck_id,
                    c.notetype_id,
                    c.fields,
                    c.tags,
                    c.config,
                    c.sort_key,
                    c.created_at,
                    c.updated_at,
                    c.deleted
                ],
            )
            .map_err(|e| e.to_string())?;
        }

        restore_review_rows(&tx, c, expect.and_then(|e| e.cards.iter().find(|x| x.id == c.id)))?;

        let tag_names: Vec<String> = serde_json::from_str(&c.tags).unwrap_or_default();
        if c.deleted == 0 {
            let fields: serde_json::Value =
                serde_json::from_str(&c.fields).unwrap_or_else(|_| json!({}));
            search::upsert(&tx, &c.id, &fields, &tag_names).map_err(|e| e.to_string())?;
        } else {
            search::remove(&tx, &c.id).map_err(|e| e.to_string())?;
        }
        for name in &tag_names {
            db::ensure_tag(&tx, name).map_err(|e| e.to_string())?;
        }
    }
    for t in &snap.tags {
        upsert_tag(&tx, t).map_err(|e| e.to_string())?;
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(snap.cards.len())
}

/// 复习单元对齐。`expect` 为 None（没有后像可比）时一律照快照写回。
fn restore_review_rows(
    conn: &Connection,
    card: &CardState,
    expect: Option<&CardState>,
) -> Result<(), String> {
    let current = review_rows(conn, &card.id)?;
    let key = |r: &ReviewState| (r.template_ord, r.cloze_gid);

    // 这一步之后有没有被动过：拿当前行跟后像的同一行比 updated_at / deleted
    let untouched = |r: &ReviewState| -> bool {
        let Some(after) = expect else { return true };
        match after.reviews.iter().find(|a| key(a) == key(r)) {
            Some(a) => a.updated_at == r.updated_at && a.deleted == r.deleted,
            // 后像里没有这一行 = 它是这一步之后才出现的
            None => false,
        }
    };

    for cur in &current {
        if !untouched(cur) {
            continue;
        }
        if !card.reviews.iter().any(|r| key(r) == key(cur)) {
            conn.execute(
                "DELETE FROM review WHERE card_id = ?1 AND template_ord = ?2 AND cloze_gid = ?3",
                params![card.id, cur.template_ord, cur.cloze_gid],
            )
            .map_err(|e| e.to_string())?;
        }
    }

    for r in &card.reviews {
        let still = current.iter().find(|c| key(c) == key(r));
        if still.is_some_and(|c| !untouched(c)) {
            // 这一条在撤销点之后又被评分了，保留现状，别拿旧值盖掉
            continue;
        }
        conn.execute(
            "INSERT OR REPLACE INTO review (card_id, template_ord, cloze_gid, interval, ease_factor,
                                 due_date, repetitions, state, wrong_count, lapses,
                                 last_wrong_at, first_seen_at, created_at, updated_at,
                                 deleted, suspended)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)",
            params![
                card.id,
                r.template_ord,
                r.cloze_gid,
                r.interval,
                r.ease_factor,
                r.due_date,
                r.repetitions,
                r.state,
                r.wrong_count,
                r.lapses,
                r.last_wrong_at,
                r.first_seen_at,
                r.created_at,
                r.updated_at,
                r.deleted,
                r.suspended
            ],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// 贴了某个标签的活卡 id：改标签名 / 删标签会连带改这些卡的 `tags`，
/// 撤销前必须把它们一起拍进快照。
pub fn card_ids_with_tag(conn: &Connection, tag: &str) -> Result<Vec<String>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT c.id FROM card c
             WHERE c.deleted = 0
               AND EXISTS (SELECT 1 FROM json_each(c.tags) je WHERE je.value = ?1)",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![tag], |r| r.get::<_, String>(0))
        .map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|e| e.to_string())?);
    }
    Ok(out)
}

/// 卡组写回：按 depth 升序 upsert，保证父组先落地（外键 + path 都能对上）。
/// 只写快照里有的行，不删任何现存卡组——撤销「新建」时用 `delete_deck` 单独处理。
pub fn restore_decks(conn: &mut Connection, decks: &[DeckState]) -> Result<usize, String> {
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    let mut ordered: Vec<&DeckState> = decks.iter().collect();
    ordered.sort_by_key(|d| d.depth);
    for d in &ordered {
        let changed = tx
            .execute(
                "UPDATE deck SET name = ?2, parent_id = ?3, path = ?4, depth = ?5, sort_key = ?6,
                        daily_new_limit = ?7, daily_review_limit = ?8, collapsed = ?9,
                        created_at = ?10, updated_at = ?11, deleted = ?12
                 WHERE id = ?1",
                params![
                    d.id,
                    d.name,
                    d.parent_id,
                    d.path,
                    d.depth,
                    d.sort_key,
                    d.daily_new_limit,
                    d.daily_review_limit,
                    d.collapsed,
                    d.created_at,
                    d.updated_at,
                    d.deleted
                ],
            )
            .map_err(|e| e.to_string())?;
        if changed == 0 {
            tx.execute(
                "INSERT INTO deck (id, name, parent_id, path, depth, sort_key, daily_new_limit,
                                   daily_review_limit, collapsed, created_at, updated_at, deleted)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
                params![
                    d.id,
                    d.name,
                    d.parent_id,
                    d.path,
                    d.depth,
                    d.sort_key,
                    d.daily_new_limit,
                    d.daily_review_limit,
                    d.collapsed,
                    d.created_at,
                    d.updated_at,
                    d.deleted
                ],
            )
            .map_err(|e| e.to_string())?;
        }
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(ordered.len())
}

/// 标签表写回。`drop_ids` 里的是「这一步新建的标签」，撤销时立碑。
pub fn restore_tags(
    conn: &mut Connection,
    tags: &[TagState],
    drop_ids: &[String],
) -> Result<usize, String> {
    let now = db::now_ms();
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    for t in tags {
        upsert_tag(&tx, t).map_err(|e| e.to_string())?;
    }
    for id in drop_ids {
        tx.execute(
            "UPDATE tag SET deleted = 1, updated_at = ?2 WHERE id = ?1",
            params![id, now],
        )
        .map_err(|e| e.to_string())?;
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(tags.len())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{self, Db};
    use crate::testutil::TempDir;
    use serde_json::json;

    fn open() -> (TempDir, Db) {
        let dir = TempDir::new("tiku-undo");
        let db = Db::open(&dir.join("tiku.db")).unwrap();
        (dir, db)
    }

    fn qa_notetype(conn: &Connection) -> String {
        conn.query_row("SELECT id FROM notetype WHERE type = 'QA'", [], |r| r.get(0))
            .unwrap()
    }

    fn seed_card(conn: &Connection) -> (String, String) {
        let deck = db::create_deck(conn, "测试组", None).unwrap();
        let nt = qa_notetype(conn);
        let id = db::create_card_with_config(
            conn,
            &deck.id,
            &nt,
            json!({"问题": "基期是什么", "答案": "比较的基准期"}),
            vec!["资料分析".into()],
            json!({}),
        )
        .unwrap();
        (deck.id, id)
    }

    /// 改字段、加标签、改到期之后撤销，三样都要回到原样；FTS 也要跟着回。
    #[test]
    fn restore_cards_undoes_edits() {
        let (_dir, db) = open();
        let mut conn = db.0.lock().unwrap();
        let (_deck, card_id) = seed_card(&conn);

        let before = snapshot_cards(&conn, &[card_id.clone()]).unwrap();
        assert_eq!(before.cards.len(), 1);

        let nt = qa_notetype(&conn);
        db::update_card_with_config(
            &conn,
            &card_id,
            json!({"问题": "现期是什么", "答案": "报告期"}),
            vec!["资料分析".into(), "新增标签".into()],
            json!({}),
        )
        .unwrap();
        db::set_cards_due(&conn, &[card_id.clone()], db::now_ms() + 86_400_000).unwrap();
        let _ = nt;

        restore_cards(&mut conn, &before, None).unwrap();

        let (fields, tags_json): (String, String) = conn
            .query_row(
                "SELECT fields, tags FROM card WHERE id = ?1",
                params![card_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        let fields: serde_json::Value = serde_json::from_str(&fields).unwrap();
        assert!(fields["问题"] == json!("基期是什么"), "字段没回到前像: {fields}");
        let tags: Vec<String> = serde_json::from_str(&tags_json).unwrap();
        assert_eq!(tags, vec!["资料分析".to_string()]);

        // 复习单元也要回到快照里的样子（间隔 0，仍是新卡）
        let interval: f64 = conn
            .query_row(
                "SELECT interval FROM review WHERE card_id = ?1",
                params![card_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(interval, 0.0);

        // 索引重建：前像的词能搜到，后像独有的词搜不到
        let hit: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM card_fts WHERE card_id = ?1 AND tokens LIKE '%基期%'",
                params![card_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(hit, 1, "FTS 没回到前像");
        let stale: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM card_fts WHERE card_id = ?1 AND tokens LIKE '%现期%'",
                params![card_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(stale, 0, "FTS 里还留着撤销掉的内容");
    }

    /// 软删卡的撤销：把 deleted 与复习单元一起还原回来
    #[test]
    fn restore_cards_brings_back_deleted_card() {
        let (_dir, db) = open();
        let mut conn = db.0.lock().unwrap();
        let (_deck, card_id) = seed_card(&conn);

        let before = snapshot_cards(&conn, &[card_id.clone()]).unwrap();
        db::delete_cards(&conn, &[card_id.clone()]).unwrap();
        let alive: i64 = conn
            .query_row(
                "SELECT deleted FROM card WHERE id = ?1",
                params![card_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(alive, 1);

        restore_cards(&mut conn, &before, None).unwrap();
        let back: i64 = conn
            .query_row(
                "SELECT deleted FROM card WHERE id = ?1",
                params![card_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(back, 0);
        let fts: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM card_fts WHERE card_id = ?1",
                params![card_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(fts, 1, "撤销删除后索引没补回来");
    }

    /// 删卡组的撤销：整棵子树连 path/depth 一起回来
    #[test]
    fn restore_decks_revives_subtree() {
        let (_dir, db) = open();
        let mut conn = db.0.lock().unwrap();
        let root = db::create_deck(&conn, "父组", None).unwrap();
        let child = db::create_deck(&conn, "子组", Some(&root.id)).unwrap();

        let before = snapshot_decks(&conn).unwrap();
        db::delete_deck(&conn, &root.id).unwrap();
        assert!(db::list_decks(&conn).unwrap().is_empty());

        restore_decks(&mut conn, &before).unwrap();
        let decks = db::list_decks(&conn).unwrap();
        assert_eq!(decks.len(), 2);
        assert!(decks.iter().any(|d| d.id == child.id && d.parent_id.as_deref() == Some(&root.id)));
    }

    /// 撤销点之后又评过分：标签退回去，复习进度不能被旧值盖掉
    #[test]
    fn undo_keeps_review_progress_made_after() {
        let (_dir, db) = open();
        let mut conn = db.0.lock().unwrap();
        let (_deck, card_id) = seed_card(&conn);

        let before = snapshot_cards(&conn, &[card_id.clone()]).unwrap();
        db::update_card_with_config(
            &conn,
            &card_id,
            json!({"问题": "基期是什么", "答案": "比较的基准期"}),
            vec!["资料分析".into(), "新标签".into()],
            json!({}),
        )
        .unwrap();
        let after = snapshot_cards(&conn, &[card_id.clone()]).unwrap();

        // 这一步之后用户又评了一次分
        conn.execute(
            "UPDATE review SET interval = 6.0, state = 'review', updated_at = ?1 WHERE card_id = ?2",
            params![db::now_ms() + 1, card_id],
        )
        .unwrap();

        restore_cards(&mut conn, &before, Some(&after)).unwrap();

        let tags_json: String = conn
            .query_row("SELECT tags FROM card WHERE id = ?1", params![card_id], |r| r.get(0))
            .unwrap();
        let tags: Vec<String> = serde_json::from_str(&tags_json).unwrap();
        assert_eq!(tags, vec!["资料分析".to_string()], "标签没撤回去");

        let (interval, state): (f64, String) = conn
            .query_row(
                "SELECT interval, state FROM review WHERE card_id = ?1",
                params![card_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(interval, 6.0, "撤销把撤销点之后的复习进度抹掉了");
        assert_eq!(state, "review");
    }

    /// 新建标签的撤销：快照里没有这一行，靠 drop_ids 立碑
    #[test]
    fn restore_tags_tombstones_new_tag() {
        let (_dir, db) = open();
        let mut conn = db.0.lock().unwrap();
        let before = snapshot_tags(&conn).unwrap();
        let created = db::create_tag(&conn, "速算").unwrap();
        assert!(db::list_tags(&conn).unwrap().iter().any(|t| t.id == created.id));

        restore_tags(&mut conn, &before, &[created.id.clone()]).unwrap();
        assert!(
            !db::list_tags(&conn).unwrap().iter().any(|t| t.id == created.id),
            "撤销后新标签还挂在侧栏上"
        );
    }
}
