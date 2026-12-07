//! 错题巩固（P0-A-4）。
//!
//! 规则来自计划书 3.8（v2.2 回退到原 PRD 定稿）：
//!
//! - 只出 `wrong_count > 0` 的复习单元，按 wrong_count 降序、last_wrong_at 降序
//! - 答对 `wrong_count -= 1`（不减到负数），答错不变（**不增加**）
//! - 不动 interval / ease_factor / due_date / state / repetitions / lapses，与正常调度完全隔离
//! - 答错的题移到队尾再出，最多滚 3 轮
//!
//! 轮次与「连续答对 N 次」属于会话内的瞬时状态，不落库，放在前端维护；
//! 本模块只负责两件事：取错题、消减 wrong_count。

use crate::db::{now_ms, CardSummary, CARD_SELECT_COLUMNS};
use crate::review::{
    map_queue_row, setting_bool, setting_i64, subtree_prefix, QueueItem, QUEUE_COLUMNS, SUBTREE,
};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};

/// 巩固队列的一项：复习单元本体 + 它还欠几次
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConsolidateItem {
    #[serde(flatten)]
    pub item: QueueItem,
    /// 当前 wrong_count。界面显示「错了 N 次」
    pub wrong_count: i64,
    pub last_wrong_at: Option<i64>,
}

/// 错题集里的一张卡（一张卡可能有多个 cloze 组各错各的）
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WrongCard {
    #[serde(flatten)]
    pub card: CardSummary,
    /// 这张卡各复习单元里最大的 wrong_count
    pub wrong_count: i64,
    /// 这张卡有几个单元仍是错的
    pub wrong_units: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Settings {
    /// 正常队列出完后是否自动进入巩固（默认开）
    pub auto_enter: bool,
    /// 需连续答对几次才移出队列。1 = 答对一次即移出
    pub require_streak: i64,
}

/// 读设置。缺省值与计划书一致：自动进入开、阈值 1。
pub fn settings(conn: &Connection) -> rusqlite::Result<Settings> {
    Ok(Settings {
        auto_enter: setting_bool(conn, "consolidate_auto_enter", true)?,
        // 阈值下限 1：0 或负数会让「答对也不出队」，等于死循环
        require_streak: setting_i64(conn, "consolidate_require_streak", 1)?.clamp(1, 5),
    })
}

/// 构建巩固队列。不受每日限额约束——限额已经在阶段一用掉了。
pub fn build_queue(
    conn: &Connection,
    deck_id: Option<&str>,
) -> rusqlite::Result<Vec<ConsolidateItem>> {
    let prefix = subtree_prefix(conn, deck_id)?;
    let mut stmt = conn.prepare(&format!(
        "SELECT {QUEUE_COLUMNS}, r.wrong_count, r.last_wrong_at
         FROM review r
         JOIN card c ON c.id = r.card_id
         JOIN notetype n ON n.id = c.notetype_id
         WHERE r.deleted = 0 AND c.deleted = 0
           AND c.deck_id {SUBTREE}
           AND r.suspended = 0
           AND r.wrong_count > 0
         ORDER BY r.wrong_count DESC, r.last_wrong_at DESC, c.sort_key, r.cloze_gid"
    ))?;
    let rows = stmt.query_map(params![prefix], |row| {
        let item = map_queue_row(row)?;
        Ok(ConsolidateItem {
            item,
            // 按列名取，不数下标：QUEUE_COLUMNS 里加一列（比如 config）不会再错位
            wrong_count: row.get("wrong_count")?,
            last_wrong_at: row.get("last_wrong_at")?,
        })
    })?;
    rows.collect()
}

/// 记一次巩固结果，返回消减后的 wrong_count。
///
/// 答对才减一，答错什么都不做。故意不写 `review_log`：
/// 巩固不改动调度，写进去会污染复习曲线，也会被算进「今日已复习」张数。
pub fn apply_result(
    conn: &Connection,
    card_id: &str,
    template_ord: i64,
    gid: i64,
    correct: bool,
) -> rusqlite::Result<i64> {
    let delta = i64::from(correct);
    let now = now_ms();
    let n = conn.execute(
        "UPDATE review SET wrong_count = MAX(wrong_count - ?4, 0), updated_at = ?5
         WHERE card_id = ?1 AND template_ord = ?2 AND cloze_gid = ?3 AND deleted = 0",
        params![card_id, template_ord, gid, delta, now],
    )?;
    if n == 0 {
        return Err(rusqlite::Error::QueryReturnedNoRows);
    }
    conn.query_row(
        "SELECT wrong_count FROM review
         WHERE card_id = ?1 AND template_ord = ?2 AND cloze_gid = ?3",
        params![card_id, template_ord, gid],
        |r| r.get(0),
    )
}

/// 错题集：每张仍有错题的卡片一行，按错误次数降序。
pub fn list_wrong_cards(
    conn: &Connection,
    deck_id: Option<&str>,
) -> rusqlite::Result<Vec<WrongCard>> {
    let prefix = subtree_prefix(conn, deck_id)?;
    let mut stmt = conn.prepare(&format!(
        "SELECT {CARD_SELECT_COLUMNS},
                (SELECT MAX(r.wrong_count) FROM review r
                  WHERE r.card_id = c.id AND r.deleted = 0) AS wrong_count,
                (SELECT COUNT(*) FROM review r
                  WHERE r.card_id = c.id AND r.deleted = 0 AND r.wrong_count > 0) AS wrong_units
         FROM card c
         JOIN notetype n ON n.id = c.notetype_id
         WHERE c.deleted = 0 AND c.deck_id {SUBTREE}
           AND EXISTS (SELECT 1 FROM review r
                        WHERE r.card_id = c.id AND r.deleted = 0 AND r.wrong_count > 0)
         ORDER BY wrong_count DESC, c.sort_key"
    ))?;
    let rows = stmt.query_map(params![prefix], |row| {
        Ok(WrongCard {
            card: crate::db::map_card_row(row)?,
            wrong_count: row.get("wrong_count")?,
            wrong_units: row.get("wrong_units")?,
        })
    })?;
    rows.collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{self, Db};
    use crate::review::{build_queue as normal_queue, grade, QueueMode};
    use crate::srs::Rating;

    fn temp_db() -> (Db, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!("tiku-consol-{}", uuid::Uuid::new_v4()));
        let path = dir.join("tiku.db");
        let mut db = Db::open(&path).expect("open db");
        db.2 = Some(dir.clone());
        (db, dir)
    }

    fn seed_card(conn: &Connection, deck_id: &str, q: &str) -> String {
        let nts = db::list_notetypes(conn).unwrap();
        let qa = nts.iter().find(|n| n.r#type == "QA").unwrap();
        db::create_card(
            conn,
            deck_id,
            &qa.id,
            serde_json::json!({ "问题": q, "答案": "答" }),
            vec![],
        )
        .unwrap()
    }

    /// 把非 cloze 单元（gid = -1）的 wrong_count 直接写成 n，省去反复评分的麻烦
    fn set_wrong(conn: &Connection, card_id: &str, n: i64) {
        conn.execute(
            "UPDATE review SET wrong_count = ?2, last_wrong_at = 1000
             WHERE card_id = ?1 AND cloze_gid = -1",
            params![card_id, n],
        )
        .unwrap();
    }

    #[test]
    fn queue_only_contains_wrong_units_ordered_by_count() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let deck = db::create_deck(&conn, "错题", None).unwrap();
        let a = seed_card(&conn, &deck.id, "错一次");
        let b = seed_card(&conn, &deck.id, "错三次");
        let c = seed_card(&conn, &deck.id, "没错");
        set_wrong(&conn, &a, 1);
        set_wrong(&conn, &b, 3);

        let q = build_queue(&conn, Some(&deck.id)).unwrap();
        assert_eq!(q.len(), 2, "没错过的卡不进巩固队列");
        assert_eq!(q[0].item.card_id, b, "错得多的排前面");
        assert_eq!(q[0].wrong_count, 3);
        assert_eq!(q[1].item.card_id, a);
        assert!(q.iter().all(|x| x.item.card_id != c));

        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn correct_decrements_wrong_count_without_touching_schedule() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let deck = db::create_deck(&conn, "隔离", None).unwrap();
        let cid = seed_card(&conn, &deck.id, "题");

        // 先正常评一次「重来」，让它有真实调度数据
        grade(&conn, &cid, 0, -1, Rating::Again, 100).unwrap();
        set_wrong(&conn, &cid, 2);
        let before: (f64, f64, i64, String, i64) = conn
            .query_row(
                "SELECT interval, ease_factor, due_date, state, repetitions
                 FROM review WHERE card_id = ?1 AND cloze_gid = -1",
                params![cid],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .unwrap();

        let left = apply_result(&conn, &cid, 0, -1, true).unwrap();
        assert_eq!(left, 1, "答对减一");

        let after: (f64, f64, i64, String, i64) = conn
            .query_row(
                "SELECT interval, ease_factor, due_date, state, repetitions
                 FROM review WHERE card_id = ?1 AND cloze_gid = -1",
                params![cid],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .unwrap();
        assert_eq!(before, after, "巩固不能改动任何调度字段");

        let logs: i64 = conn
            .query_row("SELECT COUNT(*) FROM review_log", [], |r| r.get(0))
            .unwrap();
        assert_eq!(logs, 1, "只有正常评分写了一条日志，巩固不写");

        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn wrong_answer_does_not_increase() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let deck = db::create_deck(&conn, "不增", None).unwrap();
        let cid = seed_card(&conn, &deck.id, "题");
        set_wrong(&conn, &cid, 2);

        assert_eq!(apply_result(&conn, &cid, 0, -1, false).unwrap(), 2, "答错不增加");
        assert_eq!(apply_result(&conn, &cid, 0, -1, true).unwrap(), 1);
        assert_eq!(apply_result(&conn, &cid, 0, -1, true).unwrap(), 0);
        assert_eq!(apply_result(&conn, &cid, 0, -1, true).unwrap(), 0, "不会减成负数");
        assert!(
            build_queue(&conn, Some(&deck.id)).unwrap().is_empty(),
            "消干净后不再出现在巩固队列"
        );

        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn wrong_cards_aggregate_by_card() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let deck = db::create_deck(&conn, "错题集", None).unwrap();
        let a = seed_card(&conn, &deck.id, "一张卡");
        seed_card(&conn, &deck.id, "干净卡");
        // 同一张卡再造一个 cloze 单元，两个单元各有错
        conn.execute(
            "INSERT INTO review (card_id, cloze_gid, due_date, state, wrong_count,
                                 created_at, updated_at)
             VALUES (?1, 2, 0, 'new', 5, 0, 0)",
            params![a],
        )
        .unwrap();
        set_wrong(&conn, &a, 3);

        let rows = list_wrong_cards(&conn, Some(&deck.id)).unwrap();
        assert_eq!(rows.len(), 1, "一张卡只出现一次");
        assert_eq!(rows[0].card.id, a);
        assert_eq!(rows[0].wrong_count, 5, "取最大的一个单元");
        assert_eq!(rows[0].wrong_units, 2);

        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn quota_reports_wrong_total_and_scopes_to_subtree() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let root = db::create_deck(&conn, "根", None).unwrap();
        let child = db::create_deck(&conn, "子", Some(&root.id)).unwrap();
        let other = db::create_deck(&conn, "外", None).unwrap();
        let inside = seed_card(&conn, &child.id, "子里的错题");
        let outside = seed_card(&conn, &other.id, "外面的错题");
        set_wrong(&conn, &inside, 1);
        set_wrong(&conn, &outside, 2);

        assert_eq!(crate::review::quota(&conn, Some(&root.id)).unwrap().wrong_available, 1);
        assert_eq!(crate::review::quota(&conn, Some(&root.id)).unwrap().new_available, 1);
        assert_eq!(crate::review::quota(&conn, None).unwrap().wrong_available, 2);

        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn consolidate_does_not_enter_normal_queue() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let deck = db::create_deck(&conn, "不干扰", None).unwrap();
        let cid = seed_card(&conn, &deck.id, "题");
        set_wrong(&conn, &cid, 4);

        // 没学过的卡仍是 new，正常队列照旧只出它一次
        let normal = normal_queue(&conn, Some(&deck.id), QueueMode::New).unwrap();
        assert_eq!(normal.len(), 1);

        // 巩固消到 0 也不影响 new 队列
        apply_result(&conn, &cid, 0, -1, true).unwrap();
        apply_result(&conn, &cid, 0, -1, true).unwrap();
        apply_result(&conn, &cid, 0, -1, true).unwrap();
        apply_result(&conn, &cid, 0, -1, true).unwrap();
        assert_eq!(
            normal_queue(&conn, Some(&deck.id), QueueMode::New).unwrap().len(),
            1
        );

        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    /// 给真实数据库造几张演示卡（含历史错题），供界面冒烟。
    ///
    /// 不走界面，直接落库，走的是和 `create_card` 同一条路径（排序键 + FTS + review 行）。
    /// 手动跑：`cargo test --lib seed_demo_cards -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn seed_demo_cards() {
        let db = Db::open(std::path::Path::new(r"D:\Develop\TiKu\data\tiku.db")).unwrap();
        let conn = db.0.lock().unwrap();

        let deck_id: String = conn
            .query_row(
                "SELECT id FROM deck WHERE deleted = 0 ORDER BY depth, sort_key LIMIT 1",
                [],
                |r| r.get(0),
            )
            .expect("库里得先有一个卡组");
        let qa: String = conn
            .query_row(
                "SELECT id FROM notetype WHERE type = 'QA' LIMIT 1",
                [],
                |r| r.get(0),
            )
            .unwrap();

        let cases: [(&str, &str, i64); 4] = [
            (
                "2023 年某省 GDP 同比增长 5.2%，其中第三产业增长 6.1%。第三产业对 GDP 增长的贡献率是多少？（百分点差）",
                "贡献率 = 第三产业增量 / GDP 增量，题目未给权重时只能算产业结构占比差，注意区分「贡献率」与「占比」。",
                3,
            ),
            (
                "资料分析中「增长 1.5 倍」与「是原来的 1.5 倍」有什么区别？",
                "增长 1.5 倍 = 原来的 2.5 倍；是原来的 1.5 倍 = 增长 0.5 倍。前者现期 = 基期 × 2.5。",
                2,
            ),
            (
                "比重变化的百分点怎么算？",
                "两期比重差 = 现期比重 − 基期比重 = (A/B) × (a−b)/(1+a)，其中 a 为部分增长率、b 为整体增长率。",
                1,
            ),
            (
                "年均增长率与年均增长量什么时候能混用？",
                "不能混用。年均增长量 = (末期−初期)/n，是绝对量；年均增长率需开 n 次方，二者不可互相替代。",
                0,
            ),
        ];

        for (q, a, wrong) in cases {
            let id = db::create_card(
                &conn,
                &deck_id,
                &qa,
                serde_json::json!({ "问题": q, "答案": a }),
                vec!["资料分析".to_string(), "测试".to_string()],
            )
            .unwrap();
            if wrong > 0 {
                conn.execute(
                    "UPDATE review SET wrong_count = ?2, last_wrong_at = ?3,
                         interval = 4, state = 'review', repetitions = 1,
                         due_date = ?3
                     WHERE card_id = ?1 AND cloze_gid = -1",
                    params![id, wrong, crate::db::now_ms()],
                )
                .unwrap();
            }
            println!("seed: wrong={wrong} card={id}");
        }

        let total: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM review WHERE deleted = 0 AND wrong_count > 0",
                [],
                |r| r.get(0),
            )
            .unwrap();
        println!("seed done, wrong units = {total}");
    }

    /// 造两张内容卡：一张公式卡、一张图片卡，验证富内容链路。
    ///
    /// 图片用工作区根目录的 `gitlog.png` 复制进媒体库（原文件不动）。
    /// 手动跑：`cargo test --lib seed_content_demo -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn seed_content_demo() {
        let db = Db::open(std::path::Path::new(r"D:\Develop\TiKu\data\tiku.db")).unwrap();
        let conn = db.0.lock().unwrap();

        let deck_id: String = conn
            .query_row(
                "SELECT id FROM deck WHERE deleted = 0 ORDER BY depth, sort_key LIMIT 1",
                [],
                |r| r.get(0),
            )
            .expect("库里得先有一个卡组");
        let nt = |ty: &str| -> String {
            conn.query_row(
                "SELECT id FROM notetype WHERE type = ?1 LIMIT 1",
                [ty],
                |r| r.get(0),
            )
            .unwrap()
        };

        // 1) 公式卡：正文混排普通中文与 LaTeX，验证渲染与基线对齐
        let formula = db::create_card(
            &conn,
            &deck_id,
            &nt("QA"),
            serde_json::json!({
                "问题": "两期比重差的公式怎么写？其中的 $a$、$b$ 分别指什么？",
                "答案": "两期比重差 $= \\dfrac{A}{B} \\times \\dfrac{a-b}{1+a}$。\n\n\
                           其中 $A$ 为现期部分量、$B$ 为现期整体量，$a$ 为部分增长率、$b$ 为整体增长率。\n\n\
                           基期比重另起一行：\n$$\\dfrac{A}{B} \\times \\dfrac{1+b}{1+a}$$",
            }),
            vec!["资料分析".to_string(), "公式".to_string(), "测试".to_string()],
        )
        .unwrap();

        // 2) 图片卡：把根目录的截图复制进媒体库，卡片里只存引用
        let src = std::path::Path::new(r"D:\Develop\TiKu\gitlog.png");
        let bytes = std::fs::read(src).expect("根目录应有 gitlog.png");
        let asset = crate::media::save_bytes(&crate::media::media_dir(), &bytes).unwrap();
        let image_card = db::create_card(
            &conn,
            &deck_id,
            &nt("NOTE"),
            serde_json::json!({
                "正面": format!("![提交历史](asset:{asset})\n\n这张图反映的是哪类仓库活动？"),
                "背面": "这是 TiKu 仓库某段时间的提交历史截图。图片卡走的是「文件落盘 + 字段存引用」的路径，\
                         不会把字节塞进 SQLite。",
            }),
            vec!["图片".to_string(), "测试".to_string()],
        )
        .unwrap();

        println!("seed formula card = {formula}");
        println!("seed image card   = {image_card}, asset = {asset}");
    }

    /// 填空演示卡：两个组各成一题，其中一组里带公式。
    /// 手动跑：`cargo test --lib seed_cloze_demo -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn seed_cloze_demo() {
        let db = Db::open(std::path::Path::new(r"D:\Develop\TiKu\data\tiku.db")).unwrap();
        let conn = db.0.lock().unwrap();

        let deck_id: String = conn
            .query_row(
                "SELECT id FROM deck WHERE deleted = 0 ORDER BY depth, sort_key LIMIT 1",
                [],
                |r| r.get(0),
            )
            .expect("库里得先有一个卡组");
        let cloze_nt: String = conn
            .query_row("SELECT id FROM notetype WHERE type = 'CLOZE' LIMIT 1", [], |r| {
                r.get(0)
            })
            .unwrap();

        let fields = serde_json::json!({
            "内容": {
                "type": "doc",
                "content": [{
                    "type": "paragraph",
                    "content": [
                        { "type": "text", "text": "两期比重差里，现期比重" },
                        { "type": "cloze", "attrs": { "gid": 1 }, "content": [{ "type": "text", "text": "乘以" }] },
                        { "type": "math_inline", "attrs": { "latex": "\\dfrac{a-b}{1+a}" } },
                        { "type": "text", "text": "；其中 " },
                        { "type": "math_inline", "attrs": { "latex": "a" } },
                        { "type": "text", "text": " 指" },
                        { "type": "cloze", "attrs": { "gid": 2, "hint": "分子" }, "content": [{ "type": "text", "text": "部分增长率" }] },
                        { "type": "text", "text": "。" }
                    ]
                }]
            }
        });

        let id = db::create_card(
            &conn,
            &deck_id,
            &cloze_nt,
            fields,
            vec!["资料分析".to_string(), "填空".to_string()],
        )
        .unwrap();

        let gids: Vec<i64> = conn
            .prepare("SELECT cloze_gid FROM review WHERE card_id = ?1 AND deleted = 0 ORDER BY cloze_gid")
            .unwrap()
            .query_map([&id], |r| r.get(0))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();
        println!("seed cloze card   = {id}, gids = {gids:?}");
    }

    #[test]
    fn settings_defaults_match_spec() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let s = settings(&conn).unwrap();
        assert!(s.auto_enter, "默认自动进入");
        assert_eq!(s.require_streak, 1, "默认阈值 1");

        conn.execute(
            "INSERT INTO app_setting (key, value, updated_at) VALUES ('consolidate_auto_enter', 'false', 0)",
            [],
        )
        .unwrap();
        assert!(!settings(&conn).unwrap().auto_enter);

        // 阈值写 0 会被夹到 1，否则答对也不出队
        conn.execute(
            "INSERT INTO app_setting (key, value, updated_at)
             VALUES ('consolidate_require_streak', '0', 0)",
            [],
        )
        .unwrap();
        assert_eq!(settings(&conn).unwrap().require_streak, 1);

        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }
}
