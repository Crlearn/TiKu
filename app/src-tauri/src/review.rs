//! 复习引擎：队列构建、限额继承、评分落库。
//!
//! 数据模型上，`card` 对应 Anki 的 note，`review` 的每一行才是可独立调度的复习单元
//! （cloze 一张卡可以有多个 gid）。所以 state / first_seen_at / 限额计数全部挂在 review 上。

use crate::db::now_ms;
use crate::srs::{apply, due_at, due_label, Rating, Sched};
use rusqlite::{params, params_from_iter, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

/// leech 阈值：一个复习单元累计遗忘达到这个次数就自动暂停。
///
/// 只在「跨过阈值那一次」暂停（before < 阈值 ≤ after），避免用户手动取消暂停后
/// 每次评分又被按回去。`lapses` 由三档评分的「重来」累加，重置进度会归零。
pub const LEECH_LAPSES_THRESHOLD: i64 = 8;

// ---------------- 限额 ----------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LimitKind {
    New,
    Review,
}

impl LimitKind {
    fn setting_key(self) -> &'static str {
        match self {
            LimitKind::New => "daily_new_limit",
            LimitKind::Review => "daily_review_limit",
        }
    }

    fn builtin_default(self) -> i64 {
        match self {
            LimitKind::New => 20,
            LimitKind::Review => 100,
        }
    }
}

/// 读 app_setting（value 是 JSON 编码的字符串）
pub fn setting_i64(conn: &Connection, key: &str, fallback: i64) -> rusqlite::Result<i64> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT value FROM app_setting WHERE key = ?1",
            params![key],
            |r| r.get(0),
        )
        .optional()?;
    Ok(raw
        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
        .and_then(|v| v.as_i64())
        .unwrap_or(fallback))
}

/// 读 app_setting 里的布尔值。错题巩固（P0-A-4）用它读「自动进入」开关。
pub fn setting_bool(conn: &Connection, key: &str, fallback: bool) -> rusqlite::Result<bool> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT value FROM app_setting WHERE key = ?1",
            params![key],
            |r| r.get(0),
        )
        .optional()?;
    Ok(raw
        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
        .and_then(|v| v.as_bool())
        .unwrap_or(fallback))
}

/// 限额继承链：卡组自身 → 父级 → … → app_setting 全局默认。
pub fn resolve_limit(
    conn: &Connection,
    deck_id: Option<&str>,
    kind: LimitKind,
) -> rusqlite::Result<i64> {
    let fallback = setting_i64(conn, kind.setting_key(), kind.builtin_default())?;
    let Some(mut cur) = deck_id.map(|s| s.to_string()) else {
        return Ok(fallback.max(0));
    };

    // 防御：脏数据里的环不至于把这里挂死
    for _ in 0..64 {
        let row: Option<(Option<i64>, Option<i64>, Option<String>)> = conn
            .query_row(
                "SELECT daily_new_limit, daily_review_limit, parent_id
                 FROM deck WHERE id = ?1 AND deleted = 0",
                params![cur],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        let Some((new_l, review_l, parent)) = row else {
            break;
        };
        let own = match kind {
            LimitKind::New => new_l,
            LimitKind::Review => review_l,
        };
        if let Some(v) = own {
            return Ok(v.max(0));
        }
        match parent {
            Some(p) => cur = p,
            None => break,
        }
    }
    Ok(fallback.max(0))
}

/// `resolve_limit` 的带来源版本：除了生效值，还说明这个值是哪儿来的
/// （自己设的 / 从哪个上级继承 / 全局默认）。
///
/// 设置弹窗里必须显示来源：只给一个数字，用户没法判断「这是我设的，
/// 还是上级卡组压下来的」，改半天也说不清为什么改了没用。
pub fn resolve_limit_source(
    conn: &Connection,
    deck_id: Option<&str>,
    kind: LimitKind,
) -> rusqlite::Result<(i64, &'static str, Option<String>)> {
    let fallback = setting_i64(conn, kind.setting_key(), kind.builtin_default())?;
    let Some(mut cur) = deck_id.map(|s| s.to_string()) else {
        return Ok((fallback.max(0), "global", None));
    };

    let mut first = true;
    for _ in 0..64 {
        let row: Option<(Option<i64>, Option<i64>, Option<String>, String)> = conn
            .query_row(
                "SELECT daily_new_limit, daily_review_limit, parent_id, name
                 FROM deck WHERE id = ?1 AND deleted = 0",
                params![cur],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()?;
        let Some((new_l, review_l, parent, name)) = row else {
            break;
        };
        let own = match kind {
            LimitKind::New => new_l,
            LimitKind::Review => review_l,
        };
        if let Some(v) = own {
            return Ok((v.max(0), if first { "self" } else { "inherited" }, Some(name)));
        }
        first = false;
        match parent {
            Some(p) => cur = p,
            None => break,
        }
    }
    Ok((fallback.max(0), "global", None))
}

// ---------------- 日期 ----------------

/// 本地日期零点（毫秒）。用 SQLite 的 localtime 修饰符，避免引入 chrono，也不受时区配置影响。
///
/// `day_offset` 可为负；修饰符必须在 Rust 侧拼成 `+1 days` / `-1 days`，
/// 直接写 `'+' || -1 || ' days'` 会得到 `+-1 days`，SQLite 判为非法修饰符并返回 NULL。
pub fn local_midnight_ms(conn: &Connection, day_offset: i64) -> rusqlite::Result<i64> {
    let modifier = format!("{day_offset:+} days");
    conn.query_row(
        "SELECT CAST(strftime('%s', date('now','localtime',?1)
                || ' 00:00:00', 'utc') AS INTEGER) * 1000",
        params![modifier],
        |r| r.get(0),
    )
}

// ---------------- 队列 ----------------

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Quota {
    /// 生效的每日上限（已沿父级解析）
    pub new_limit: i64,
    pub review_limit: i64,
    /// 今日已学新卡 / 已复习张次
    pub new_done: i64,
    pub review_done: i64,
    /// 今日还能学多少（已扣今日已学，未与库内实际存量取小）
    pub new_left: i64,
    pub review_left: i64,
    /// 库里实际待学 / 到期的量（不受限额约束，供界面显示总量）
    pub new_available: i64,
    pub review_available: i64,
    /// 卡组子树内 wrong_count > 0 的复习单元数（错题集的量，不受限额约束）
    pub wrong_available: i64,
    /// 近 7 天出过错、且还没消化干净的复习单元数（冲刺模式的量）
    pub sprint_available: i64,
    /// 连续打卡天数（含今天；今天还没学时按昨天算，隔天就断）
    pub study_streak: i64,
    /// 累计学习天数：有评分记录的不同本地日期数，只增不减（与连击无关）
    pub total_study_days: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QueueItem {
    pub card_id: String,
    pub deck_id: String,
    /// 该单元的模板序号。同一张笔记多模板时会各出一条队列项，评分互不影响；
    /// 前端评分/撤销必须把它原样带回去，否则会打到 ord=0 那个单元上。
    pub template_ord: i64,
    pub cloze_gid: i64,
    pub notetype_name: String,
    pub notetype_type: String,
    pub fields: serde_json::Value,
    pub tags: Vec<String>,
    /// 卡片级配置 JSON（选择题的字母开关等）
    pub config: serde_json::Value,
    /// 按 notetype 模板渲染出的正反面（cloze 语法尚未接入，暂为原文）
    pub front: String,
    pub back: String,
    /// 正面每一处填空的（宽度、提示、是否当前组、答案），顺序与 `{{blank:…}}` 一致。
    /// 供「点一处揭一处」用——答案不在 front 的 marker 里，只能单独带过来。
    pub blank_units: Vec<crate::content::BlankUnit>,
    pub state: String,
    pub interval: f64,
    pub ease_factor: f64,
    pub repetitions: i64,
    pub due_date: i64,
    /// 三档评分各自会推到多久之后
    pub preview_again: String,
    pub preview_hard: String,
    pub preview_good: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum QueueMode {
    /// 只出新卡
    New,
    /// 只出到期复习卡
    Review,
    /// 新卡与复习交替（「今日学习」合并入口）
    Mixed,
    /// 考前冲刺：近 7 天出过错、且 wrong_count 还没清零的单元，无视到期日与限额
    Sprint,
}

/// 冲刺模式看最近几天出过的错。改这里就同时改了队列与计数，不会两处漂移。
pub const SPRINT_DAYS: i64 = 7;

/// 卡组子树过滤条件：`?1` 为 `path%` 前缀，NULL 表示全库。
pub(crate) fn subtree_prefix(
    conn: &Connection,
    deck_id: Option<&str>,
) -> rusqlite::Result<Option<String>> {
    match deck_id {
        None => Ok(None),
        Some(id) => {
            let path: Option<String> = conn
                .query_row(
                    "SELECT path FROM deck WHERE id = ?1 AND deleted = 0",
                    params![id],
                    |r| r.get(0),
                )
                .optional()?;
            match path {
                Some(p) => Ok(Some(format!("{p}%"))),
                None => Err(rusqlite::Error::QueryReturnedNoRows),
            }
        }
    }
}

pub(crate) const SUBTREE: &str =
    "IN (SELECT id FROM deck WHERE deleted = 0 AND (?1 IS NULL OR path LIKE ?1))";

fn count_new_done(
    conn: &Connection,
    prefix: Option<&String>,
) -> rusqlite::Result<i64> {
    conn.query_row(
        &format!(
            "SELECT COUNT(*) FROM review r JOIN card c ON c.id = r.card_id
             WHERE r.deleted = 0 AND c.deleted = 0
               AND c.deck_id {SUBTREE}
               AND r.first_seen_at IS NOT NULL
               AND date(r.first_seen_at / 1000, 'unixepoch', 'localtime')
                 = date('now', 'localtime')"
        ),
        params![prefix],
        |r| r.get(0),
    )
}

fn count_review_done(
    conn: &Connection,
    prefix: Option<&String>,
) -> rusqlite::Result<i64> {
    conn.query_row(
        &format!(
            "SELECT COUNT(*) FROM review_log l JOIN card c ON c.id = l.card_id
             WHERE l.deleted = 0 AND c.deleted = 0
               AND c.deck_id {SUBTREE}
               AND COALESCE(l.state_before, 'new') != 'new'
               AND date(l.reviewed_at / 1000, 'unixepoch', 'localtime')
                 = date('now', 'localtime')"
        ),
        params![prefix],
        |r| r.get(0),
    )
}

fn count_new_available(conn: &Connection, prefix: Option<&String>) -> rusqlite::Result<i64> {
    conn.query_row(
        &format!(
            "SELECT COUNT(*) FROM review r JOIN card c ON c.id = r.card_id
             WHERE r.deleted = 0 AND c.deleted = 0
               AND c.deck_id {SUBTREE}
               AND r.suspended = 0
               AND r.state = 'new' AND r.first_seen_at IS NULL"
        ),
        params![prefix],
        |r| r.get(0),
    )
}

/// 当前真正到期的复习单元数。阈值必须是「此刻」而不是当天零点：
/// 日内步骤 1 分钟后才到期，用零点会把未来 23 小时的也提前算进来，
/// 侧栏数字和队列对不上。
fn count_review_available(
    conn: &Connection,
    prefix: Option<&String>,
    now: i64,
) -> rusqlite::Result<i64> {
    conn.query_row(
        &format!(
            "SELECT COUNT(*) FROM review r JOIN card c ON c.id = r.card_id
             WHERE r.deleted = 0 AND c.deleted = 0
               AND c.deck_id {SUBTREE}
               AND r.suspended = 0
               AND r.state != 'new' AND r.due_date <= ?2"
        ),
        params![prefix, now],
        |r| r.get(0),
    )
}

/// 卡组子树内「错过且未消减干净」的复习单元数。错题集与巩固入口共用。
pub fn count_wrong(conn: &Connection, prefix: Option<&str>) -> rusqlite::Result<i64> {
    conn.query_row(
        &format!(
            "SELECT COUNT(*) FROM review r JOIN card c ON c.id = r.card_id
             WHERE r.deleted = 0 AND c.deleted = 0
               AND c.deck_id {SUBTREE}
               AND r.suspended = 0
               AND r.wrong_count > 0"
        ),
        params![prefix],
        |r| r.get(0),
    )
}

/// 冲刺模式的量：既要「还没消化干净」（wrong_count > 0），又要「最近错过」
/// （近 `SPRINT_DAYS` 天有 score=again 的日志）。只满足一条都不算——
/// 昨天刚答对清零的题再翻出来是浪费时间，半年前错过的老题也不该挤进考前冲刺。
pub fn count_sprint(conn: &Connection, prefix: Option<&str>) -> rusqlite::Result<i64> {
    let since = local_midnight_ms(conn, -(SPRINT_DAYS - 1))?;
    conn.query_row(
        &format!(
            "SELECT COUNT(*) FROM review r JOIN card c ON c.id = r.card_id
             WHERE r.deleted = 0 AND c.deleted = 0
               AND c.deck_id {SUBTREE}
               AND r.suspended = 0 AND r.wrong_count > 0
               AND EXISTS (
                 SELECT 1 FROM review_log l
                 WHERE l.card_id = r.card_id
                   AND l.template_ord = r.template_ord
                   AND l.cloze_gid = r.cloze_gid
                   AND l.deleted = 0 AND l.rating = 'again'
                   AND l.reviewed_at >= ?2
               )"
        ),
        params![prefix, since],
        |r| r.get(0),
    )
}

/// 连续打卡天数。一天只要有过评分（新卡首学也写 review_log）就算打卡。
/// 今天还没学时从昨天往前数，避免一早打开界面就把昨天的连击清零；
/// 前天及更早没学则断掉。日期统一用 SQLite 的本地日期，避免 UTC 把零点算错天。
pub fn study_streak(conn: &Connection) -> rusqlite::Result<i64> {
    let mut stmt = conn.prepare(
        "SELECT DISTINCT date(reviewed_at / 1000, 'unixepoch', 'localtime')
         FROM review_log WHERE deleted = 0",
    )?;
    let days: HashSet<String> = stmt
        .query_map([], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    drop(stmt);

    let today: String = conn.query_row("SELECT date('now','localtime')", [], |r| r.get(0))?;
    streak_from(conn, &days, &today)
}

/// 从给定「今天」往前数连击。`today` 由调用方注入，跨月/跨年/断签因此可固定日期测试。
/// 回退一天走 SQLite 的日历运算（`date(?, '-1 day')`），不是减 86400 秒，DST 与月末都安全。
fn streak_from(conn: &Connection, days: &HashSet<String>, today: &str) -> rusqlite::Result<i64> {
    let mut cursor = today.to_string();
    if !days.contains(&cursor) {
        // 今天还没结束，没学不算断签；从昨天接着数
        cursor = conn.query_row("SELECT date(?1, '-1 day')", params![today], |r| r.get(0))?;
    }
    let mut streak = 0;
    while days.contains(&cursor) {
        streak += 1;
        cursor = conn.query_row("SELECT date(?1, '-1 day')", params![cursor], |r| r.get(0))?;
    }
    Ok(streak)
}

/// 累计学习天数：不同本地日期的数量。断签只影响连击，不影响这个数；
/// 只有评分记录被软删（撤分）才会减。日期口径与 `study_streak` 完全一致。
pub fn total_study_days(conn: &Connection) -> rusqlite::Result<i64> {
    conn.query_row(
        "SELECT COUNT(DISTINCT date(reviewed_at / 1000, 'unixepoch', 'localtime'))
         FROM review_log WHERE deleted = 0",
        [],
        |r| r.get(0),
    )
}

/// 某一天的复习效率。保持率 = 非「重来」评分占比，用来近似记忆保持情况；
/// 耗时与间隔变化一并给出，供界面画趋势线。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EfficiencyPoint {
    pub date: String,
    pub reviews: i64,
    /// 0..100
    pub retention: f64,
    pub avg_duration_ms: f64,
    /// 平均间隔增量（天）
    pub avg_interval_gain: f64,
}

/// 按本地日期聚合复习效率。`days = 0` 表示全部，否则取含今天在内的最近 N 天。
pub fn efficiency(conn: &Connection, days: i64) -> rusqlite::Result<Vec<EfficiencyPoint>> {
    let since = if days > 0 {
        format!("-{} days", days - 1)
    } else {
        String::new()
    };
    let sql = if days > 0 {
        "SELECT date(reviewed_at / 1000, 'unixepoch', 'localtime') AS d,
                COUNT(*) AS n,
                SUM(CASE WHEN rating != 'again' THEN 1 ELSE 0 END) AS ok,
                AVG(duration),
                AVG(interval_after - interval_before)
         FROM review_log
         WHERE deleted = 0
           AND date(reviewed_at / 1000, 'unixepoch', 'localtime')
               >= date('now', 'localtime', ?1)
         GROUP BY d ORDER BY d"
    } else {
        "SELECT date(reviewed_at / 1000, 'unixepoch', 'localtime') AS d,
                COUNT(*) AS n,
                SUM(CASE WHEN rating != 'again' THEN 1 ELSE 0 END) AS ok,
                AVG(duration),
                AVG(interval_after - interval_before)
         FROM review_log WHERE deleted = 0
         GROUP BY d ORDER BY d"
    };
    let mut stmt = conn.prepare(sql)?;
    let rows = if days > 0 {
        stmt.query_map(params![since], map_efficiency)?
    } else {
        stmt.query_map([], map_efficiency)?
    };
    rows.collect()
}

fn map_efficiency(r: &rusqlite::Row<'_>) -> rusqlite::Result<EfficiencyPoint> {
    let day: String = r.get(0)?;
    let n: i64 = r.get(1)?;
    let ok: i64 = r.get(2)?;
    let dur: Option<f64> = r.get(3)?;
    let gain: Option<f64> = r.get(4)?;
    Ok(EfficiencyPoint {
        date: day,
        reviews: n,
        retention: if n > 0 {
            (ok as f64 / n as f64) * 100.0
        } else {
            0.0
        },
        avg_duration_ms: dur.unwrap_or(0.0),
        avg_interval_gain: gain.unwrap_or(0.0),
    })
}

/// 公考模块统计的一行。模块 = 一级卡组（零迁移），子卡组自动汇总进来。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModuleStat {
    pub deck_id: String,
    pub name: String,
    /// 子树内未删除的卡片数
    pub cards: i64,
    /// 子树内未删除的复习单元数（cloze 一组算一个）
    pub units: i64,
    /// 时间范围内评分次数
    pub reviews: i64,
    /// 0..100，非「重来」占比；没有记录时是 0
    pub retention: f64,
    /// 当前 wrong_count > 0 的单元数
    pub wrong: i64,
    /// 当前已到期的单元数
    pub due: i64,
}

/// 按一级卡组聚合公考模块的学习情况。`days = 0` 表示全部时间。
///
/// 一级卡组天然就是「图推 / 定义判断 / 类比」这些模块，不需要新建模块表；
/// 子卡组按 path 前缀滚进父模块，和侧栏、限额用的是同一套子树语义。
pub fn module_stats(conn: &Connection, days: i64) -> rusqlite::Result<Vec<ModuleStat>> {
    let since = if days > 0 {
        local_midnight_ms(conn, -(days - 1))?
    } else {
        0
    };
    let now = now_ms();
    let roots: Vec<(String, String, String)> = {
        let mut stmt = conn.prepare(
            "SELECT id, name, path FROM deck
             WHERE deleted = 0 AND depth = 0 ORDER BY sort_key",
        )?;
        let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };

    let cards_sql = "SELECT COUNT(*) FROM card c
         JOIN deck d ON d.id = c.deck_id
         WHERE c.deleted = 0 AND d.deleted = 0 AND d.path LIKE ?1";
    let units_sql = "SELECT COUNT(*) FROM review r
         JOIN card c ON c.id = r.card_id
         JOIN deck d ON d.id = c.deck_id
         WHERE r.deleted = 0 AND c.deleted = 0 AND d.deleted = 0 AND d.path LIKE ?1";
    let reviews_sql = "SELECT COUNT(*),
                SUM(CASE WHEN l.rating != 'again' THEN 1 ELSE 0 END)
         FROM review_log l
         JOIN card c ON c.id = l.card_id
         JOIN deck d ON d.id = c.deck_id
         WHERE l.deleted = 0 AND c.deleted = 0 AND d.deleted = 0
           AND d.path LIKE ?1 AND l.reviewed_at >= ?2";
    let wrong_sql = "SELECT COUNT(*) FROM review r
         JOIN card c ON c.id = r.card_id
         JOIN deck d ON d.id = c.deck_id
         WHERE r.deleted = 0 AND c.deleted = 0 AND d.deleted = 0
           AND d.path LIKE ?1 AND r.suspended = 0 AND r.wrong_count > 0";
    let due_sql = "SELECT COUNT(*) FROM review r
         JOIN card c ON c.id = r.card_id
         JOIN deck d ON d.id = c.deck_id
         WHERE r.deleted = 0 AND c.deleted = 0 AND d.deleted = 0
           AND d.path LIKE ?1 AND r.suspended = 0
           AND r.state != 'new' AND r.due_date <= ?2";

    let mut out = Vec::with_capacity(roots.len());
    for (deck_id, name, path) in roots {
        let prefix = format!("{path}%");
        let cards = conn.query_row(cards_sql, params![prefix], |r| r.get(0))?;
        let units = conn.query_row(units_sql, params![prefix], |r| r.get(0))?;
        let (reviews, ok): (i64, Option<i64>) =
            conn.query_row(reviews_sql, params![prefix, since], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })?;
        let ok = ok.unwrap_or(0);
        let wrong = conn.query_row(wrong_sql, params![prefix], |r| r.get(0))?;
        let due = conn.query_row(due_sql, params![prefix, now], |r| r.get(0))?;
        out.push(ModuleStat {
            deck_id,
            name,
            cards,
            units,
            reviews,
            retention: if reviews > 0 {
                (ok as f64 / reviews as f64) * 100.0
            } else {
                0.0
            },
            wrong,
            due,
        });
    }
    Ok(out)
}

/// 题干预览：老库的 `fields` 值是纯字符串，新库是 doc JSON，两种都要能吃。
/// 字段顺序不能靠对象的迭代序（serde_json Map 按字母排），按常见「正面」字段名挑。
pub(crate) fn question_preview(fields: &serde_json::Value) -> String {
    let pick = |v: &serde_json::Value| -> String {
        let s = crate::content::to_plain(v);
        s.chars().take(120).collect()
    };
    match fields {
        serde_json::Value::Object(map) => {
            for key in ["问题", "题干", "正面", "内容", "题目"] {
                if let Some(v) = map.get(key) {
                    let s = pick(v);
                    if !s.trim().is_empty() {
                        return s;
                    }
                }
            }
            map.values()
                .find_map(|v| {
                    let s = pick(v);
                    (!s.trim().is_empty()).then_some(s)
                })
                .unwrap_or_default()
        }
        _ => pick(fields),
    }
}

/// 一条历史复习记录。题干走 `to_plain` 拍平：界面只需要一行预览，
/// 不把 doc JSON 或公式标记塞进 IPC。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    pub id: String,
    pub card_id: String,
    pub cloze_gid: i64,
    pub question: String,
    pub rating: String,
    pub state_before: String,
    pub state_after: String,
    /// 复习前后间隔（天）
    pub interval_before: f64,
    pub interval_after: f64,
    pub duration: i64,
    pub reviewed_at: i64,
}

/// 按时间倒序查复习日志。`days = 0` 表示全部；`card_id` 非空则只看那张卡。
/// 软删的日志/卡片不露出来。
pub fn history(
    conn: &Connection,
    card_id: Option<&str>,
    days: i64,
    limit: i64,
) -> rusqlite::Result<Vec<HistoryEntry>> {
    let since = if days > 0 {
        Some(local_midnight_ms(conn, -(days - 1))?)
    } else {
        None
    };
    let mut sql = String::from(
        "SELECT l.id, l.card_id, l.cloze_gid, l.rating,
                COALESCE(l.state_before,''), COALESCE(l.state_after,''),
                l.interval_before, l.interval_after, l.duration, l.reviewed_at, c.fields
         FROM review_log l JOIN card c ON c.id = l.card_id
         WHERE l.deleted = 0 AND c.deleted = 0",
    );
    if card_id.is_some() {
        sql.push_str(" AND l.card_id = ?1");
    }
    if since.is_some() {
        sql.push_str(" AND l.reviewed_at >= ?2");
    }
    sql.push_str(" ORDER BY l.reviewed_at DESC LIMIT ?3");

    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(
        rusqlite::params![card_id, since, limit.clamp(1, 2000)],
        |r| {
            let raw: String = r.get(10)?;
            let fields: serde_json::Value =
                serde_json::from_str(&raw).unwrap_or(serde_json::Value::Null);
            Ok(HistoryEntry {
                id: r.get(0)?,
                card_id: r.get(1)?,
                cloze_gid: r.get(2)?,
                question: question_preview(&fields),
                rating: r.get(3)?,
                state_before: r.get(4)?,
                state_after: r.get(5)?,
                interval_before: r.get(6)?,
                interval_after: r.get(7)?,
                duration: r.get(8)?,
                reviewed_at: r.get(9)?,
            })
        },
    )?;
    rows.collect()
}

pub fn quota(conn: &Connection, deck_id: Option<&str>) -> rusqlite::Result<Quota> {
    let prefix = subtree_prefix(conn, deck_id)?;
    let new_limit = resolve_limit(conn, deck_id, LimitKind::New)?;
    let review_limit = resolve_limit(conn, deck_id, LimitKind::Review)?;
    let new_done = count_new_done(conn, prefix.as_ref())?;
    let review_done = count_review_done(conn, prefix.as_ref())?;
    // 到期判定看此刻，不看当天零点：due_date 已是精确时刻
    let now = now_ms();

    Ok(Quota {
        new_limit,
        review_limit,
        new_done,
        review_done,
        new_left: (new_limit - new_done).max(0),
        review_left: (review_limit - review_done).max(0),
        new_available: count_new_available(conn, prefix.as_ref())?,
        review_available: count_review_available(conn, prefix.as_ref(), now)?,
        wrong_available: count_wrong(conn, prefix.as_deref())?,
        sprint_available: count_sprint(conn, prefix.as_deref())?,
        study_streak: study_streak(conn)?,
        total_study_days: total_study_days(conn)?,
    })
}

/// 开发期把模板诊断打到 stderr：同一条提醒只打一次，免得每刷一次队列刷一屏。
///
/// 模板来自内置题型与 `.apkg`，用户没有模板编辑界面，所以这些提醒主要服务于
/// 开发排查；发布版不编译这段，靠导入报告的 `notes` 承担。
#[cfg(debug_assertions)]
fn trace_sides(warnings: &[String]) {
    use std::cell::RefCell;
    use std::collections::HashSet;
    thread_local! {
        static SEEN: RefCell<HashSet<String>> = RefCell::new(HashSet::new());
    }
    if warnings.is_empty() {
        return;
    }
    SEEN.with(|seen| {
        let mut seen = seen.borrow_mut();
        for w in warnings {
            if seen.insert(w.clone()) {
                eprintln!("[template] {w}");
            }
        }
    });
}

/// 三档评分各自的下次间隔文案。学习步骤要显示分钟，不能拿 interval 的天数糊弄。
fn sched_preview(sched: &Sched, rating: Rating) -> String {
    let next = apply(sched, rating);
    due_label(&next.state, next.repetitions, next.interval)
}

// 列顺序即 `map_queue_row` 的取值下标，末尾追加、不要插在中间。
pub(crate) const QUEUE_COLUMNS: &str = "c.id, c.deck_id, r.cloze_gid, n.name, n.type, c.fields, c.tags,
     r.state, r.interval, r.ease_factor, r.repetitions, r.due_date, n.templates, c.config,
     r.template_ord";

pub(crate) fn map_queue_row(r: &rusqlite::Row) -> rusqlite::Result<QueueItem> {
    let fields: serde_json::Value =
        serde_json::from_str(&r.get::<_, String>(5)?).unwrap_or(serde_json::Value::Null);
    let tags: Vec<String> = serde_json::from_str(&r.get::<_, String>(6)?).unwrap_or_default();
    let templates: serde_json::Value =
        serde_json::from_str(&r.get::<_, String>(12)?).unwrap_or(serde_json::Value::Null);
    let config: serde_json::Value =
        serde_json::from_str(&r.get::<_, String>(13)?).unwrap_or_else(|_| serde_json::Value::Object(Default::default()));

    let state: String = r.get(7)?;
    let interval: f64 = r.get(8)?;
    let ease: f64 = r.get(9)?;
    let repetitions: i64 = r.get(10)?;
    let cloze_gid: i64 = r.get(2)?;
    let template_ord: i64 = r.get(14)?;
    let sched = Sched {
        interval,
        ease_factor: ease,
        repetitions,
        lapses: 0,
        state: state.clone(),
    };

    // 正反面一律走 template 模块：空模板兜底、FrontSide、条件块、缺字段容错
    // 都在那儿，队列与巩固屏共用一个入口。ord 从行里带出来——
    // 同一张笔记的第二个模板要渲染成另一道题，不能都落在 tpl0 上。
    let sides = crate::template::render_card_sides(&fields, &templates, template_ord, cloze_gid);
    #[cfg(debug_assertions)]
    trace_sides(&sides.warnings);
    // 填空单元必须跟模板实际 `{{cloze:…}}` 的字段一致，否则「点一处揭一处」
    // 的序号会和正文里的 `{{blank:…}}` 错位
    let blank_units = match sides.cloze_field.as_deref().and_then(|k| fields.get(k)) {
        Some(v) => crate::content::blank_units(v, cloze_gid),
        None => crate::content::blank_units_for_fields(&fields, cloze_gid),
    };

    Ok(QueueItem {
        front: sides.front,
        back: sides.back,
        blank_units,
        card_id: r.get(0)?,
        deck_id: r.get(1)?,
        template_ord,
        cloze_gid: cloze_gid,
        notetype_name: r.get(3)?,
        notetype_type: r.get(4)?,
        fields,
        tags,
        config,
        interval,
        ease_factor: ease,
        repetitions,
        due_date: r.get(11)?,
        preview_again: sched_preview(&sched, Rating::Again),
        preview_hard: sched_preview(&sched, Rating::Hard),
        preview_good: sched_preview(&sched, Rating::Good),
        state,
    })
}

fn fetch_new(
    conn: &Connection,
    prefix: Option<&String>,
    limit: i64,
) -> rusqlite::Result<Vec<QueueItem>> {
    if limit <= 0 {
        return Ok(Vec::new());
    }
    let mut stmt = conn.prepare(&format!(
        "SELECT {QUEUE_COLUMNS}
         FROM review r
         JOIN card c ON c.id = r.card_id
         JOIN notetype n ON n.id = c.notetype_id
         WHERE r.deleted = 0 AND c.deleted = 0
           AND c.deck_id {SUBTREE}
           AND r.suspended = 0
           AND r.state = 'new' AND r.first_seen_at IS NULL
         ORDER BY c.sort_key, r.cloze_gid
         LIMIT ?2"
    ))?;
    let rows = stmt.query_map(params![prefix, limit], map_queue_row)?;
    rows.collect()
}

/// 日内步骤到期的单元不占每日复习限额。
/// 否则新卡首学后 1 分钟该重学，界面却因为 review_left 用完而取不出来，
/// 「1 分钟后再来」就成了空话。
fn fetch_learning_due(
    conn: &Connection,
    prefix: Option<&String>,
    now: i64,
) -> rusqlite::Result<Vec<QueueItem>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {QUEUE_COLUMNS}
         FROM review r
         JOIN card c ON c.id = r.card_id
         JOIN notetype n ON n.id = c.notetype_id
         WHERE r.deleted = 0 AND c.deleted = 0
           AND c.deck_id {SUBTREE}
           AND r.suspended = 0
           AND r.state IN ('learning', 'relearning') AND r.due_date <= ?2
         ORDER BY r.due_date, c.sort_key, r.cloze_gid"
    ))?;
    let rows = stmt.query_map(params![prefix, now], map_queue_row)?;
    rows.collect()
}

/// 长期复习到期单元，按当日剩余复习限额截断。
fn fetch_due(
    conn: &Connection,
    prefix: Option<&String>,
    now: i64,
    limit: i64,
) -> rusqlite::Result<Vec<QueueItem>> {
    if limit <= 0 {
        return Ok(Vec::new());
    }
    let mut stmt = conn.prepare(&format!(
        "SELECT {QUEUE_COLUMNS}
         FROM review r
         JOIN card c ON c.id = r.card_id
         JOIN notetype n ON n.id = c.notetype_id
         WHERE r.deleted = 0 AND c.deleted = 0
           AND c.deck_id {SUBTREE}
           AND r.suspended = 0
           AND r.state NOT IN ('learning', 'relearning')
           AND r.state != 'new' AND r.due_date <= ?2
         ORDER BY r.due_date, c.sort_key, r.cloze_gid
         LIMIT ?3"
    ))?;
    let rows = stmt.query_map(params![prefix, now, limit], map_queue_row)?;
    rows.collect()
}

/// 冲刺队列：近 7 天出错且还没消化的单元，按错误次数从多到少。
/// 无视到期日与每日限额——考前冲刺要的是「现在就把薄弱点过一遍」。
fn fetch_sprint(
    conn: &Connection,
    prefix: Option<&String>,
) -> rusqlite::Result<Vec<QueueItem>> {
    let since = local_midnight_ms(conn, -(SPRINT_DAYS - 1))?;
    let mut stmt = conn.prepare(&format!(
        "SELECT {QUEUE_COLUMNS}
         FROM review r
         JOIN card c ON c.id = r.card_id
         JOIN notetype n ON n.id = c.notetype_id
         WHERE r.deleted = 0 AND c.deleted = 0
           AND c.deck_id {SUBTREE}
           AND r.suspended = 0 AND r.wrong_count > 0
           AND EXISTS (
             SELECT 1 FROM review_log l
             WHERE l.card_id = r.card_id
               AND l.template_ord = r.template_ord
               AND l.cloze_gid = r.cloze_gid
               AND l.deleted = 0 AND l.rating = 'again'
               AND l.reviewed_at >= ?2
           )
         ORDER BY r.wrong_count DESC, r.due_date, c.sort_key, r.cloze_gid"
    ))?;
    let rows = stmt.query_map(params![prefix, since], map_queue_row)?;
    rows.collect()
}

/// 合并两类到期单元：学习步骤全部带上，长期复习受限额约束，按到期时刻排序。
fn due_items(
    conn: &Connection,
    prefix: Option<&String>,
    quota: &Quota,
    now: i64,
) -> rusqlite::Result<Vec<QueueItem>> {
    let mut items = fetch_learning_due(conn, prefix, now)?;
    items.append(&mut fetch_due(conn, prefix, now, quota.review_left)?);
    items.sort_by_key(|x| x.due_date);
    Ok(items)
}

/// 构建复习队列。限额在入口处一次性算好，队列内的张数即为本次会话上限。
pub fn build_queue(
    conn: &Connection,
    deck_id: Option<&str>,
    mode: QueueMode,
) -> rusqlite::Result<Vec<QueueItem>> {
    let prefix = subtree_prefix(conn, deck_id)?;
    let q = quota(conn, deck_id)?;
    let now = now_ms();

    match mode {
        QueueMode::New => fetch_new(conn, prefix.as_ref(), q.new_left),
        QueueMode::Review => due_items(conn, prefix.as_ref(), &q, now),
        QueueMode::Sprint => fetch_sprint(conn, prefix.as_ref()),
        QueueMode::Mixed => {
            let new = fetch_new(conn, prefix.as_ref(), q.new_left)?;
            let rev = due_items(conn, prefix.as_ref(), &q, now)?;
            // 交替出题：复习 → 新卡 → 复习 → 新卡……一边耗尽后剩下的接在后面
            let mut out = Vec::with_capacity(new.len() + rev.len());
            let mut n = new.into_iter();
            let mut r = rev.into_iter();
            loop {
                let a = r.next();
                let b = n.next();
                match (a, b) {
                    (None, None) => break,
                    (x, y) => {
                        if let Some(x) = x {
                            out.push(x);
                        }
                        if let Some(y) = y {
                            out.push(y);
                        }
                    }
                }
            }
            Ok(out)
        }
    }
}

/// 立即练习用：无视限额与到期日，直接取指定卡片的所有复习单元。
///
/// 这里刻意**不**过滤 `suspended`：暂停挡的是自动排进来的队列，用户右键
/// 点名要练这张卡时再挡回去就成了「点了没反应」。评分照常推进调度，
/// 暂停标记留着，练完它仍然不会自动出现在复习队列里。
pub fn build_practice_queue(
    conn: &Connection,
    card_id: &str,
) -> rusqlite::Result<Vec<QueueItem>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {QUEUE_COLUMNS}
         FROM review r
         JOIN card c ON c.id = r.card_id
         JOIN notetype n ON n.id = c.notetype_id
         WHERE r.deleted = 0 AND c.deleted = 0 AND c.id = ?1
         ORDER BY r.cloze_gid"
    ))?;
    let rows = stmt.query_map(params![card_id], map_queue_row)?;
    rows.collect()
}

/// 随机测验：无视限额与到期日，从给定卡组（各含子树）随机抽 N 张卡（每张展开成复习单元）。
///
/// `deck_ids` 语义分两档：`None` = 全库；`Some(&[])` 或勾选组全部失效 = 空队列
/// （勾了组就按勾选范围出题，绝不悄悄退化成全库）。多个卡组取并集：各组的
/// 子树前缀 OR 起来，同一张卡被两个选中组覆盖也只会出现一次（抽样对象是 card 集合）。
///
/// 抽样按「卡」不按「复习单元」：cloze 多组的卡抽中就是整卡全组，
/// 不然一张卡会被拆成好几次出现、题目数也对不上「抽了几张」。
/// 评分走与正常复习同一套 `grade`，所以测验同时在推进调度——
/// 这正是「从已有组抽卡复习」的语义，抽到的 overdue 卡答完照常排到未来。
pub fn build_quiz_queue(
    conn: &Connection,
    deck_ids: Option<&[String]>,
    count: i64,
) -> rusqlite::Result<Vec<QueueItem>> {
    let count = count.clamp(1, 200);
    // 组不存在或已删就静默跳过：面板里的勾选和列表之间可能有时间差
    let mut prefixes: Vec<String> = Vec::new();
    if let Some(ids) = deck_ids {
        let mut stmt = conn.prepare("SELECT path FROM deck WHERE id = ?1 AND deleted = 0")?;
        for id in ids {
            if let Ok(p) = stmt.query_row(params![id], |r| r.get::<_, String>(0)) {
                prefixes.push(format!("{p}%"));
            }
        }
    }
    let card_ids: Vec<String> = {
        let where_clause = if deck_ids.is_none() {
            // 没传范围 = 全库
            "deleted = 0".to_string()
        } else if prefixes.is_empty() {
            // 明确勾了组但一个都没匹配上：空队列，不回退全库
            "0".to_string()
        } else {
            let conds: Vec<String> = (1..=prefixes.len())
                .map(|i| format!("path LIKE ?{i}"))
                .collect();
            format!(
                "deleted = 0 AND deck_id IN (SELECT id FROM deck WHERE deleted = 0 AND ({}))",
                conds.join(" OR ")
            )
        };
        // 暂停的卡不参与抽题；部分暂停的卡只贡献没暂停的单元
        let where_clause = format!(
            "{where_clause} AND EXISTS (SELECT 1 FROM review r
                 WHERE r.card_id = card.id AND r.deleted = 0 AND r.suspended = 0)"
        );
        // count 已 clamp 成受控整数，直接内联进 SQL 安全
        let mut stmt = conn.prepare(&format!(
            "SELECT id FROM card WHERE {where_clause} ORDER BY RANDOM() LIMIT {count}"
        ))?;
        let rows = stmt.query_map(params_from_iter(prefixes.iter()), |r| {
            r.get::<_, String>(0)
        })?;
        rows.collect::<Result<Vec<_>, _>>()?
    };

    let mut out = Vec::new();
    for id in &card_ids {
        let mut stmt = conn.prepare(&format!(
            "SELECT {QUEUE_COLUMNS}
             FROM review r
             JOIN card c ON c.id = r.card_id
             JOIN notetype n ON n.id = c.notetype_id
             WHERE r.deleted = 0 AND c.deleted = 0 AND c.id = ?1
               AND r.suspended = 0
             ORDER BY r.cloze_gid"
        ))?;
        let rows = stmt.query_map(params![id], map_queue_row)?;
        for item in rows {
            out.push(item?);
        }
    }
    Ok(out)
}

/// 举一反三：按标签从全库随机抽 N 张卡（不含当前这张），展开成复习单元。
/// 标签用 `json_each` 精确匹配；暂停的卡和单元不参与，评分口径与随机测验一致。
pub fn build_tag_quiz_queue(
    conn: &Connection,
    tag: &str,
    exclude_card_id: Option<&str>,
    count: i64,
) -> rusqlite::Result<Vec<QueueItem>> {
    let count = count.clamp(1, 200);
    let card_ids: Vec<String> = {
        let exclude = exclude_card_id.unwrap_or("");
        let mut stmt = conn.prepare(&format!(
            "SELECT c.id FROM card c
             WHERE c.deleted = 0
               AND EXISTS (SELECT 1 FROM json_each(c.tags) je WHERE je.value = ?1)
               AND (?2 = '' OR c.id <> ?2)
               AND EXISTS (SELECT 1 FROM review r
                            WHERE r.card_id = c.id AND r.deleted = 0 AND r.suspended = 0)
             ORDER BY RANDOM() LIMIT {count}"
        ))?;
        let rows = stmt.query_map(params![tag, exclude], |r| r.get::<_, String>(0))?;
        rows.collect::<Result<Vec<_>, _>>()?
    };
    let mut out = Vec::new();
    for id in &card_ids {
        let mut stmt = conn.prepare(&format!(
            "SELECT {QUEUE_COLUMNS}
             FROM review r
             JOIN card c ON c.id = r.card_id
             JOIN notetype n ON n.id = c.notetype_id
             WHERE r.deleted = 0 AND c.deleted = 0 AND c.id = ?1
               AND r.suspended = 0
             ORDER BY r.cloze_gid"
        ))?;
        let rows = stmt.query_map(params![id], map_queue_row)?;
        for item in rows {
            out.push(item?);
        }
    }
    Ok(out)
}

// ---------------- 评分 ----------------

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GradePreview {
    pub again: String,
    pub hard: String,
    pub good: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GradeOutcome {
    pub interval: f64,
    pub interval_label: String,
    pub due_date: i64,
    pub state: String,
    pub ease_factor: f64,
    pub repetitions: i64,
    pub lapses: i64,
    pub wrong_count: i64,
    /// 这次评分是否跨过 leech 阈值并自动暂停了该单元。
    /// 撤销评分不会自动取消这次暂停，界面要明确告诉用户。
    pub leech: bool,
    /// 学了这一张之后，同一张卡再评三档会推到哪
    pub next: GradePreview,
}

/// 撤销一次评分的结果：界面据此把进度条和计数退回去。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UndoOutcome {
    pub card_id: String,
    pub template_ord: i64,
    pub cloze_gid: i64,
    pub rating: String,
    pub interval: f64,
    pub due_date: i64,
    pub state: String,
}

/// 只算不写：给界面预显示「下次间隔」
pub fn preview(
    conn: &Connection,
    card_id: &str,
    template_ord: i64,
    gid: i64,
) -> rusqlite::Result<GradePreview> {
    let sched = read_sched(conn, card_id, template_ord, gid)?;
    Ok(GradePreview {
        again: sched_preview(&sched, Rating::Again),
        hard: sched_preview(&sched, Rating::Hard),
        good: sched_preview(&sched, Rating::Good),
    })
}

fn read_sched(
    conn: &Connection,
    card_id: &str,
    template_ord: i64,
    gid: i64,
) -> rusqlite::Result<Sched> {
    conn.query_row(
        "SELECT interval, ease_factor, repetitions, lapses, state
         FROM review
         WHERE card_id = ?1 AND template_ord = ?2 AND cloze_gid = ?3 AND deleted = 0",
        params![card_id, template_ord, gid],
        |r| {
            Ok(Sched {
                interval: r.get(0)?,
                ease_factor: r.get(1)?,
                repetitions: r.get(2)?,
                lapses: r.get(3)?,
                state: r.get(4)?,
            })
        },
    )
    .optional()?
    .ok_or(rusqlite::Error::QueryReturnedNoRows)
}

/// 评分前的完整单元快照。`Sched` 只装调度算法要用的五元组，
/// 撤销还要 `due_date` / `wrong_count` / `first_seen_at`，所以单独取。
struct UnitSnapshot {
    sched: Sched,
    due_date: i64,
    wrong_count: i64,
    first_seen_at: Option<i64>,
}

fn read_unit(
    conn: &Connection,
    card_id: &str,
    template_ord: i64,
    gid: i64,
) -> rusqlite::Result<UnitSnapshot> {
    conn.query_row(
        "SELECT interval, ease_factor, repetitions, lapses, state,
                due_date, wrong_count, first_seen_at
         FROM review
         WHERE card_id = ?1 AND template_ord = ?2 AND cloze_gid = ?3 AND deleted = 0",
        params![card_id, template_ord, gid],
        |r| {
            Ok(UnitSnapshot {
                sched: Sched {
                    interval: r.get(0)?,
                    ease_factor: r.get(1)?,
                    repetitions: r.get(2)?,
                    lapses: r.get(3)?,
                    state: r.get(4)?,
                },
                due_date: r.get(5)?,
                wrong_count: r.get(6)?,
                first_seen_at: r.get(7)?,
            })
        },
    )
    .optional()?
    .ok_or(rusqlite::Error::QueryReturnedNoRows)
}

/// 评分并落库：更新 review，写 review_log，返回新状态。
///
/// `wrong_count` 只在「重来」时 +1，供错题巩固使用（阶段二只消减不加）。
pub fn grade(
    conn: &Connection,
    card_id: &str,
    template_ord: i64,
    gid: i64,
    rating: Rating,
    duration_ms: i64,
) -> rusqlite::Result<GradeOutcome> {
    let snapshot = read_unit(conn, card_id, template_ord, gid)?;
    let before = &snapshot.sched;
    let after = apply(before, rating);
    let now = now_ms();
    // 学习步骤按分钟；长期间隔从评分时刻起算整天，不再压到当天零点
    let due = due_at(&after.state, after.repetitions, after.interval, now);
    let wrong_delta = if rating == Rating::Again { 1 } else { 0 };
    // 只在跨过阈值那一次自动暂停：手动取消暂停后不该每次评分又被按回去。
    let leech = before.lapses < LEECH_LAPSES_THRESHOLD
        && after.lapses >= LEECH_LAPSES_THRESHOLD;

    let tx = conn.unchecked_transaction()?;

    let n = tx.execute(
        "UPDATE review SET
             interval = ?4, ease_factor = ?5, repetitions = ?6, lapses = ?7,
             state = ?8, due_date = ?9,
             wrong_count = wrong_count + ?10,
             last_wrong_at = CASE WHEN ?10 > 0 THEN ?11 ELSE last_wrong_at END,
             first_seen_at = COALESCE(first_seen_at, ?11),
             suspended = CASE WHEN ?12 = 1 THEN 1 ELSE suspended END,
             updated_at = ?11
         WHERE card_id = ?1 AND template_ord = ?2 AND cloze_gid = ?3 AND deleted = 0",
        params![
            card_id,
            template_ord,
            gid,
            after.interval,
            after.ease_factor,
            after.repetitions,
            after.lapses,
            after.state,
            due,
            wrong_delta,
            now,
            i64::from(leech)
        ],
    )?;
    if n == 0 {
        return Err(rusqlite::Error::QueryReturnedNoRows);
    }

    tx.execute(
        "INSERT INTO review_log (id, card_id, template_ord, cloze_gid, rating, duration,
                                 interval_before, interval_after, ease_before, ease_after,
                                 state_before, state_after, reviewed_at,
                                 due_before, repetitions_before, lapses_before,
                                 wrong_count_before, first_seen_before)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)",
        params![
            uuid::Uuid::new_v4().to_string(),
            card_id,
            template_ord,
            gid,
            rating.as_str(),
            duration_ms.max(0),
            before.interval,
            after.interval,
            before.ease_factor,
            after.ease_factor,
            before.state,
            after.state,
            now,
            snapshot.due_date,
            before.repetitions,
            before.lapses,
            snapshot.wrong_count,
            snapshot.first_seen_at
        ],
    )?;

    let wrong_count: i64 = tx.query_row(
        "SELECT wrong_count FROM review
         WHERE card_id = ?1 AND template_ord = ?2 AND cloze_gid = ?3",
        params![card_id, template_ord, gid],
        |r| r.get(0),
    )?;

    tx.commit()?;

    Ok(GradeOutcome {
        interval: after.interval,
        interval_label: due_label(&after.state, after.repetitions, after.interval),
        due_date: due,
        state: after.state.clone(),
        ease_factor: after.ease_factor,
        repetitions: after.repetitions,
        lapses: after.lapses,
        wrong_count,
        leech,
        next: GradePreview {
            again: sched_preview(&after, Rating::Again),
            hard: sched_preview(&after, Rating::Hard),
            good: sched_preview(&after, Rating::Good),
        },
    })
}

/// 撤销该复习单元最近一次评分。
///
/// 只认 `review_log` 里 `deleted = 0` 的最后一条：用它的 before 快照整体回写
/// `review`，再把这条日志标 `deleted = 1`（留痕但不再参与撤销与统计）。
/// 旧版本写的日志缺 before 列，返回错误而不是拿猜测值覆盖调度。
///
/// 返回 `Ok(None)` 表示没有可撤销的记录（没评过、已撤过、或单元被删）。
pub fn undo_last_grade(
    conn: &Connection,
    card_id: &str,
    template_ord: i64,
    gid: i64,
) -> Result<Option<UndoOutcome>, String> {
    let row = conn
        .query_row(
            "SELECT id, rating, interval_before, ease_before, state_before,
                    due_before, repetitions_before, lapses_before,
                    wrong_count_before, first_seen_before
             FROM review_log
             WHERE card_id = ?1 AND template_ord = ?2 AND cloze_gid = ?3 AND deleted = 0
             ORDER BY reviewed_at DESC, rowid DESC
             LIMIT 1",
            params![card_id, template_ord, gid],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, f64>(2)?,
                    r.get::<_, f64>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, Option<i64>>(5)?,
                    r.get::<_, Option<i64>>(6)?,
                    r.get::<_, Option<i64>>(7)?,
                    r.get::<_, Option<i64>>(8)?,
                    r.get::<_, Option<i64>>(9)?,
                ))
            },
        )
        .optional()
        .map_err(|e| e.to_string())?;

    let Some((log_id, rating, interval, ease, state, due, reps, lapses, wrong, first)) = row else {
        return Ok(None);
    };
    let (due, reps, lapses, wrong) = match (due, reps, lapses, wrong) {
        (Some(d), Some(rp), Some(l), Some(w)) => (d, rp, l, w),
        _ => {
            return Err(
                "这次评分来自旧版本，缺少回滚信息（due / repetitions），无法撤销".to_string(),
            )
        }
    };

    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    let n = tx
        .execute(
            "UPDATE review SET
                 interval = ?4, ease_factor = ?5, repetitions = ?6, lapses = ?7,
                 state = ?8, due_date = ?9, wrong_count = ?10, first_seen_at = ?11,
                 updated_at = ?12
             WHERE card_id = ?1 AND template_ord = ?2 AND cloze_gid = ?3 AND deleted = 0",
            params![
                card_id,
                template_ord,
                gid,
                interval,
                ease,
                reps,
                lapses,
                state,
                due,
                wrong,
                first,
                now_ms()
            ],
        )
        .map_err(|e| e.to_string())?;
    if n == 0 {
        return Ok(None);
    }
    tx.execute(
        "UPDATE review_log SET deleted = 1 WHERE id = ?1",
        params![log_id],
    )
    .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;

    Ok(Some(UndoOutcome {
        card_id: card_id.to_string(),
        template_ord,
        cloze_gid: gid,
        rating,
        interval,
        due_date: due,
        state,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{self, Db};

    fn temp_db() -> (Db, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!("tiku-review-{}", uuid::Uuid::new_v4()));
        let path = dir.join("tiku.db");
        let mut db = Db::open(&path).expect("open db");
        db.2 = Some(dir.clone());
        (db, dir)
    }

    /// 建一张卡（QA 模板）并返回 card_id
    fn seed_card(conn: &Connection, deck_id: &str, q: &str, a: &str) -> String {
        let nts = db::list_notetypes(conn).unwrap();
        let qa = nts.iter().find(|n| n.r#type == "QA").unwrap();
        db::create_card(
            conn,
            deck_id,
            &qa.id,
            serde_json::json!({ "问题": q, "答案": a }),
            vec![],
        )
        .unwrap()
    }

    fn set_limit(conn: &Connection, key: &str, value: &str) {
        conn.execute(
            "INSERT INTO app_setting (key, value, updated_at) VALUES (?1, ?2, 0)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )
        .unwrap();
    }


    #[test]
    fn limit_inherits_from_parent_then_global() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();

        // 默认走 app_setting（20 / 100）
        let global_new = resolve_limit(&conn, None, LimitKind::New).unwrap();
        assert_eq!(global_new, 20);

        let root = db::create_deck(&conn, "资料分析", None).unwrap();
        let child = db::create_deck(&conn, "速算", Some(&root.id)).unwrap();
        let grand = db::create_deck(&conn, "分数", Some(&child.id)).unwrap();

        // 父级设了值，孙级应继承
        conn.execute(
            "UPDATE deck SET daily_new_limit = 7 WHERE id = ?1",
            params![root.id],
        )
        .unwrap();
        assert_eq!(
            resolve_limit(&conn, Some(&grand.id), LimitKind::New).unwrap(),
            7,
            "孙级应继承根卡组的 7"
        );

        // 子级覆盖后，孙级跟子级走
        conn.execute(
            "UPDATE deck SET daily_new_limit = 3 WHERE id = ?1",
            params![child.id],
        )
        .unwrap();
        assert_eq!(resolve_limit(&conn, Some(&grand.id), LimitKind::New).unwrap(), 3);

        // 全局默认改了，未设值的卡组跟着变
        set_limit(&conn, "daily_new_limit", "42");
        assert_eq!(resolve_limit(&conn, None, LimitKind::New).unwrap(), 42);

        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    /// 限额界面要显示的「这个数字是哪来的」：本卡组 / 继承自谁 / 全局默认。
    /// 光有数值不够——用户看到 9 时得知道是「速算」自己设的，还是从「资料分析」继承来的。
    #[test]
    fn limit_source_names_where_the_number_came_from() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let root = db::create_deck(&conn, "资料分析", None).unwrap();
        let child = db::create_deck(&conn, "速算", Some(&root.id)).unwrap();

        // 谁都没设：全局默认，没有来源卡组
        let (v, src, name) = resolve_limit_source(&conn, Some(&child.id), LimitKind::New).unwrap();
        assert_eq!(v, 20);
        assert_eq!(src, "global");
        assert_eq!(name, None);

        // 父卡组设了：子卡组标「继承」，并带上父卡组的名字
        conn.execute(
            "UPDATE deck SET daily_new_limit = 9 WHERE id = ?1",
            params![root.id],
        )
        .unwrap();
        let (v, src, name) = resolve_limit_source(&conn, Some(&child.id), LimitKind::New).unwrap();
        assert_eq!((v, src), (9, "inherited"));
        assert_eq!(name.as_deref(), Some("资料分析"), "继承不说清是谁给的，用户没法追");

        // 子卡组自己设了：标「本卡组」，名称是它自己
        conn.execute(
            "UPDATE deck SET daily_new_limit = 4 WHERE id = ?1",
            params![child.id],
        )
        .unwrap();
        let (v, src, name) = resolve_limit_source(&conn, Some(&child.id), LimitKind::New).unwrap();
        assert_eq!((v, src), (4, "self"));
        assert_eq!(name.as_deref(), Some("速算"));

        // 清空（None）= 回到继承，不是回到 0
        conn.execute(
            "UPDATE deck SET daily_new_limit = NULL WHERE id = ?1",
            params![child.id],
        )
        .unwrap();
        let (v, src, _) = resolve_limit_source(&conn, Some(&child.id), LimitKind::New).unwrap();
        assert_eq!((v, src), (9, "inherited"), "清空后应当重新跟随父级");

        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn queue_respects_new_limit_and_counts_done_today() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let deck = db::create_deck(&conn, "常识", None).unwrap();
        for i in 0..5 {
            seed_card(&conn, &deck.id, &format!("题{i}"), "答");
        }

        set_limit(&conn, "daily_new_limit", "2");
        let q = quota(&conn, Some(&deck.id)).unwrap();
        assert_eq!(q.new_available, 5, "总量不受限额影响");
        assert_eq!(q.new_left, 2);

        let queue = build_queue(&conn, Some(&deck.id), QueueMode::New).unwrap();
        assert_eq!(queue.len(), 2, "队列被限额截断");

        // 学掉一张后，今日已学 1，剩余 1
        grade(&conn, &queue[0].card_id, queue[0].template_ord, queue[0].cloze_gid, Rating::Good, 1000).unwrap();
        let q2 = quota(&conn, Some(&deck.id)).unwrap();
        assert_eq!(q2.new_done, 1);
        assert_eq!(q2.new_left, 1);
        assert_eq!(q2.new_available, 4, "评分后该卡脱离 new 池");

        // 学满后队列为空
        let q3_queue = build_queue(&conn, Some(&deck.id), QueueMode::New).unwrap();
        assert_eq!(q3_queue.len(), 1);
        grade(&conn, &q3_queue[0].card_id, q3_queue[0].template_ord, q3_queue[0].cloze_gid, Rating::Hard, 800).unwrap();
        let q3 = quota(&conn, Some(&deck.id)).unwrap();
        assert_eq!(q3.new_left, 0);
        assert!(build_queue(&conn, Some(&deck.id), QueueMode::New)
            .unwrap()
            .is_empty());

        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn sprint_only_takes_recent_unfixed_mistakes() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let deck = db::create_deck(&conn, "图推", None).unwrap();
        let recent = seed_card(&conn, &deck.id, "近 7 天错过的题", "答案");
        let old = seed_card(&conn, &deck.id, "很久以前错过的题", "答案");

        // 两张都答错一次 → wrong_count 都是 1，但只有 recent 是「最近」错的
        grade(&conn, &recent, 0, -1, Rating::Again, 500).unwrap();
        grade(&conn, &old, 0, -1, Rating::Again, 500).unwrap();
        let ten_days_ago = now_ms() - 10 * 24 * 60 * 60 * 1000;
        conn.execute(
            "UPDATE review_log SET reviewed_at = ?1 WHERE card_id = ?2",
            params![ten_days_ago, old],
        )
        .unwrap();

        let queue = build_queue(&conn, Some(&deck.id), QueueMode::Sprint).unwrap();
        assert_eq!(queue.len(), 1, "只收近 7 天出错的单元");
        assert_eq!(queue[0].card_id, recent);
        assert_eq!(quota(&conn, Some(&deck.id)).unwrap().sprint_available, 1);

        // 把 recent 的 wrong_count 清零（模拟巩固答对）后，即使日志还在也不该再进冲刺
        conn.execute(
            "UPDATE review SET wrong_count = 0 WHERE card_id = ?1",
            params![recent],
        )
        .unwrap();
        assert!(build_queue(&conn, Some(&deck.id), QueueMode::Sprint)
            .unwrap()
            .is_empty());
        assert_eq!(quota(&conn, Some(&deck.id)).unwrap().sprint_available, 0);

        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn module_stats_aggregates_root_deck_subtrees() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let fig = db::create_deck(&conn, "图推", None).unwrap();
        let solid = db::create_deck(&conn, "立体", Some(&fig.id)).unwrap();
        let define = db::create_deck(&conn, "定义判断", None).unwrap();

        let a = seed_card(&conn, &fig.id, "平面题", "答案");
        seed_card(&conn, &solid.id, "立体题", "答案");
        seed_card(&conn, &define.id, "定义题", "答案");
        grade(&conn, &a, 0, -1, Rating::Good, 800).unwrap();

        let rows = module_stats(&conn, 7).unwrap();
        let fig_row = rows.iter().find(|m| m.name == "图推").unwrap();
        assert_eq!(fig_row.cards, 2, "子卡组的卡要滚进父模块");
        assert_eq!(fig_row.units, 2);
        assert_eq!(fig_row.reviews, 1);
        assert_eq!(fig_row.retention, 100.0);

        let define_row = rows.iter().find(|m| m.name == "定义判断").unwrap();
        assert_eq!(define_row.cards, 1);
        assert_eq!(define_row.reviews, 0);
        assert_eq!(define_row.retention, 0.0, "没有记录时不硬算成 100%");

        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn grade_schedules_minute_steps_for_learning() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let deck = db::create_deck(&conn, "判断", None).unwrap();
        let cid = seed_card(&conn, &deck.id, "定义判断？", "看主体");
        let before = now_ms();

        // 新卡评「重来」→ 1 分钟后重学，不再是明天零点
        let out = grade(&conn, &cid, 0, -1, Rating::Again, 500).unwrap();
        assert_eq!(out.interval, 1.0);
        assert_eq!(out.state, "relearning");
        assert_eq!(out.wrong_count, 1, "重来应累计 wrong_count");
        assert!(out.due_date >= before + 60_000 && out.due_date <= now_ms() + 60_000);
        assert_eq!(out.interval_label, "1 分钟");

        let due_now = build_queue(&conn, Some(&deck.id), QueueMode::Review).unwrap();
        assert!(due_now.is_empty(), "还没到点，不该出队");

        // 复习限额用完也不挡日内步骤：这是「1 分钟后再来」能兑现的前提
        set_limit(&conn, "daily_review_limit", "0");
        conn.execute(
            "UPDATE review SET due_date = ?1 WHERE card_id = ?2",
            params![now_ms() - 1, cid],
        )
        .unwrap();
        let due_now = build_queue(&conn, Some(&deck.id), QueueMode::Review).unwrap();
        assert_eq!(due_now.len(), 1, "到点后要能重学，且不受复习限额限制");
        assert_eq!(due_now[0].preview_again, "1 分钟");

        // 第二档是 10 分钟
        let second = grade(&conn, &cid, 0, -1, Rating::Hard, 500).unwrap();
        assert_eq!(second.state, "relearning");
        assert_eq!(second.interval_label, "10 分钟");
        assert!(second.due_date > out.due_date);

        // 日志写了一条，字段对得上
        let (rating, ib, ia): (String, f64, f64) = conn
            .query_row(
                "SELECT rating, interval_before, interval_after FROM review_log",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(rating, "again");
        assert_eq!(ib, 0.0);
        assert_eq!(ia, 1.0);

        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn undo_restores_exact_previous_scheduling() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let deck = db::create_deck(&conn, "资料", None).unwrap();
        let cid = seed_card(&conn, &deck.id, "基期怎么算？", "现期/(1+增长率)");

        // 连评两次，撤销只回退最近一次
        let first = grade(&conn, &cid, 0, -1, Rating::Good, 100).unwrap();
        let second = grade(&conn, &cid, 0, -1, Rating::Hard, 100).unwrap();
        assert!(second.interval > first.interval);

        let undo = undo_last_grade(&conn, &cid, 0, -1)
            .unwrap()
            .expect("应有一条可撤销记录");
        assert_eq!(undo.rating, "hard");
        assert_eq!(undo.interval, first.interval);
        assert_eq!(undo.state, first.state);
        assert_eq!(undo.due_date, first.due_date);

        let (interval, reps, lapses, wrong, due, first_seen): (
            f64,
            i64,
            i64,
            i64,
            i64,
            Option<i64>,
        ) = conn
            .query_row(
                "SELECT interval, repetitions, lapses, wrong_count, due_date, first_seen_at
                 FROM review WHERE card_id = ?1 AND cloze_gid = -1",
                params![cid],
                |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                    ))
                },
            )
            .unwrap();
        assert_eq!(interval, first.interval);
        assert_eq!(reps, 1, "撤销 hard 后应回到第一次评分后的 repetitions");
        assert_eq!(lapses, 0);
        assert_eq!(wrong, 0);
        assert_eq!(due, first.due_date);
        assert!(first_seen.is_some(), "first_seen_at 不该被撤销清掉");

        // 再撤一次：回到未学状态
        let undo2 = undo_last_grade(&conn, &cid, 0, -1)
            .unwrap()
            .expect("第一次评分也可撤");
        assert_eq!(undo2.rating, "good");
        let (interval0, reps0, first0): (f64, i64, Option<i64>) = conn
            .query_row(
                "SELECT interval, repetitions, first_seen_at
                 FROM review WHERE card_id = ?1 AND cloze_gid = -1",
                params![cid],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(interval0, 0.0);
        assert_eq!(reps0, 0);
        assert_eq!(first0, None, "撤销首次学习应回到未学");

        // 日志都作废后没有可撤的了
        assert!(undo_last_grade(&conn, &cid, 0, -1).unwrap().is_none());
        let alive: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM review_log WHERE card_id = ?1 AND deleted = 0",
                params![cid],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(alive, 0);

        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn good_first_time_schedules_four_days() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let deck = db::create_deck(&conn, "数量", None).unwrap();
        let cid = seed_card(&conn, &deck.id, "行程问题？", "路程=速度×时间");

        let before = now_ms();
        let out = grade(&conn, &cid, 0, -1, Rating::Good, 3000).unwrap();
        assert_eq!(out.interval, 4.0);
        assert_eq!(out.state, "review");
        assert_eq!(out.interval_label, "4 天");
        assert!(
            out.due_date >= before + 4 * 86_400_000
                && out.due_date <= now_ms() + 4 * 86_400_000,
            "长期到期应是评分时刻起算的整天，不是日期零点"
        );

        // 改 due 到昨天，让它进入复习入口
        conn.execute(
            "UPDATE review SET due_date = ?1 WHERE card_id = ?2",
            params![local_midnight_ms(&conn, -1).unwrap(), cid],
        )
        .unwrap();
        let queue = build_queue(&conn, Some(&deck.id), QueueMode::Review).unwrap();
        assert_eq!(queue.len(), 1);
        assert_eq!(queue[0].card_id, cid);
        assert!(!queue[0].front.is_empty(), "正反面应从模板渲染出来");

        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    /// P0-5：暂停只挡队列，不动调度。取消暂停必须按原到期日回来，
    /// 不能因为停了两周就凭空多排几次复习。
    #[test]
    fn suspended_cards_leave_queue_but_keep_schedule() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let deck = db::create_deck(&conn, "暂停", None).unwrap();
        let cid = seed_card(&conn, &deck.id, "行程问题？", "路程=速度×时间");

        // 先答错一次：制造 wrong_count，也让状态离开 new
        grade(&conn, &cid, 0, -1, Rating::Again, 500).unwrap();
        // 拉到昨天，让它先出现在复习队列里
        conn.execute(
            "UPDATE review SET due_date = ?1 WHERE card_id = ?2",
            params![local_midnight_ms(&conn, -1).unwrap(), cid],
        )
        .unwrap();
        assert_eq!(
            build_queue(&conn, Some(&deck.id), QueueMode::Review).unwrap().len(),
            1,
            "暂停前应该出题"
        );
        // count_wrong 吃的是「路径前缀」，不是卡组 id（quota 里也是先解析再传）
        let prefix = subtree_prefix(&conn, Some(&deck.id)).unwrap();
        assert_eq!(count_wrong(&conn, prefix.as_deref()).unwrap(), 1);

        assert_eq!(
            db::set_cards_suspended(&conn, &[cid.clone()], true).unwrap(),
            1
        );
        assert!(
            build_queue(&conn, Some(&deck.id), QueueMode::Mixed).unwrap().is_empty(),
            "暂停的卡不能再进队列"
        );
        let q = quota(&conn, Some(&deck.id)).unwrap();
        assert_eq!(q.review_available, 0, "侧栏待复习也要跟着归零");
        assert_eq!(q.new_available, 0);
        assert_eq!(count_wrong(&conn, prefix.as_deref()).unwrap(), 0);

        // 到期日与状态原样保留，只多了个开关
        let (flag, kept_due, state): (i64, i64, String) = conn
            .query_row(
                "SELECT suspended, due_date, state FROM review WHERE card_id = ?1",
                params![cid],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(flag, 1);
        assert_eq!(kept_due, local_midnight_ms(&conn, -1).unwrap());
        assert_ne!(state, "new", "暂停不该把学习状态洗成 new");
        assert_eq!(
            conn.query_row(
                "SELECT wrong_count FROM review WHERE card_id = ?1",
                params![cid],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
            1,
            "错题计数也不该被暂停清零"
        );

        // 重复暂停不改行数（幂等），取消后立刻按原到期日回到队列
        assert_eq!(
            db::set_cards_suspended(&conn, &[cid.clone()], true).unwrap(),
            0,
            "已经是暂停状态就不该再算一次改动"
        );
        db::set_cards_suspended(&conn, &[cid.clone()], false).unwrap();
        let back = build_queue(&conn, Some(&deck.id), QueueMode::Review).unwrap();
        assert_eq!(back.len(), 1);
        assert_eq!(back[0].card_id, cid);
        assert_eq!(
            conn.query_row(
                "SELECT due_date FROM review WHERE card_id = ?1",
                params![cid],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
            kept_due,
            "取消暂停后到期日还是暂停前那一天"
        );

        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    /// 手动改到期只挪 due_date：调度算法列与复习日志都不能被动到，
    /// 否则「撤销上一次评分」会把手动改的到期当成评分前快照冲掉。
    #[test]
    fn manual_due_does_not_touch_schedule_or_log() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let deck = db::create_deck(&conn, "改到期", None).unwrap();
        let cid = seed_card(&conn, &deck.id, "题", "答");
        grade(&conn, &cid, 0, -1, Rating::Good, 100).unwrap();

        let before: (f64, f64, i64, String, i64) = conn
            .query_row(
                "SELECT interval, ease_factor, repetitions, state, wrong_count
                 FROM review WHERE card_id = ?1",
                params![cid],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .unwrap();
        let logs_before: i64 = conn
            .query_row("SELECT COUNT(*) FROM review_log", [], |r| r.get(0))
            .unwrap();
        let due = now_ms() + 3 * 24 * 3600 * 1000;

        assert_eq!(db::set_cards_due(&conn, &[cid.clone()], due).unwrap(), 1);
        let after: (f64, f64, i64, String, i64, i64) = conn
            .query_row(
                "SELECT interval, ease_factor, repetitions, state, wrong_count, due_date
                 FROM review WHERE card_id = ?1",
                params![cid],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
            )
            .unwrap();
        assert_eq!((after.0, after.1, after.2, after.3.clone(), after.4), before);
        assert_eq!(after.5, due);
        assert_eq!(
            conn.query_row("SELECT COUNT(*) FROM review_log", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            logs_before,
            "手动改到期不能写复习日志"
        );
        // 重复设同一个到期算 0 改动
        assert_eq!(db::set_cards_due(&conn, &[cid.clone()], due).unwrap(), 0);

        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    /// 重置调度回新卡，但学习历史（review_log）留着。
    #[test]
    fn reset_progress_keeps_review_log() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let deck = db::create_deck(&conn, "重置", None).unwrap();
        let cid = seed_card(&conn, &deck.id, "题", "答");
        grade(&conn, &cid, 0, -1, Rating::Good, 100).unwrap();
        grade(&conn, &cid, 0, -1, Rating::Again, 100).unwrap();
        db::set_cards_suspended(&conn, &[cid.clone()], true).unwrap();

        assert_eq!(db::reset_cards_progress(&conn, &[cid.clone()]).unwrap(), 1);
        let row: (f64, f64, i64, i64, String, i64, i64) = conn
            .query_row(
                "SELECT interval, ease_factor, repetitions, lapses, state, wrong_count, suspended
                 FROM review WHERE card_id = ?1",
                params![cid],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?)),
            )
            .unwrap();
        assert_eq!(row.0, 0.0);
        assert_eq!(row.2, 0);
        assert_eq!(row.3, 0);
        assert_eq!(row.4, "new");
        assert_eq!(row.5, 0, "重置后不该还留在错题巩固队列");
        assert_eq!(row.6, 0, "重置要清掉 leech / 手动暂停");
        assert_eq!(
            conn.query_row("SELECT COUNT(*) FROM review_log", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            2,
            "学习历史不能跟着删"
        );

        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    /// leech 只在跨过阈值的那一次自动暂停；手动取消后继续答错不会被反复按回去。
    #[test]
    fn leech_auto_suspends_only_when_crossing_threshold() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let deck = db::create_deck(&conn, "leech", None).unwrap();
        let cid = seed_card(&conn, &deck.id, "题", "答");

        let mut suspended = 0;
        let mut leech = false;
        for i in 1..=LEECH_LAPSES_THRESHOLD {
            let out = grade(&conn, &cid, 0, -1, Rating::Again, 100).unwrap();
            leech = out.leech;
            assert_eq!(out.lapses, i);
            suspended = conn
                .query_row(
                    "SELECT suspended FROM review WHERE card_id = ?1",
                    params![cid],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(
                suspended,
                i64::from(i >= LEECH_LAPSES_THRESHOLD),
                "第 {i} 次遗忘的暂停状态不对"
            );
        }
        assert!(leech);
        assert_eq!(suspended, 1, "跨过阈值那一次应自动暂停");

        db::set_cards_suspended(&conn, &[cid.clone()], false).unwrap();
        let out = grade(&conn, &cid, 0, -1, Rating::Again, 100).unwrap();
        assert!(!out.leech, "已经在阈值之上，不再算跨阈值");
        let suspended: i64 = conn
            .query_row(
                "SELECT suspended FROM review WHERE card_id = ?1",
                params![cid],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(suspended, 0, "手动取消后不该被重新暂停");

        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn mixed_queue_alternates_new_and_review() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let deck = db::create_deck(&conn, "混合", None).unwrap();
        let a = seed_card(&conn, &deck.id, "旧卡", "答");
        seed_card(&conn, &deck.id, "新卡", "答");

        // a 变成已学且到期
        grade(&conn, &a, 0, -1, Rating::Good, 100).unwrap();
        conn.execute(
            "UPDATE review SET due_date = ?1 WHERE card_id = ?2",
            params![local_midnight_ms(&conn, -1).unwrap(), a],
        )
        .unwrap();

        let queue = build_queue(&conn, Some(&deck.id), QueueMode::Mixed).unwrap();
        assert_eq!(queue.len(), 2);
        assert_eq!(queue[0].card_id, a, "混合队列先出到期复习");
        assert_eq!(queue[1].state, "new");

        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn preview_matches_actual_outcome() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let deck = db::create_deck(&conn, "预览", None).unwrap();
        let cid = seed_card(&conn, &deck.id, "预览题", "答");

        let pv = preview(&conn, &cid, 0, -1).unwrap();
        assert_eq!(pv.again, "1 分钟", "新卡答错会进入日内步骤");
        let out = grade(&conn, &cid, 0, -1, Rating::Good, 100).unwrap();
        assert_eq!(pv.good, out.interval_label, "预显示的间隔必须与实际一致");
        assert_eq!(pv.good, "4 天");

        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn one_note_two_templates_makes_two_units() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let deck = db::create_deck(&conn, "双向", None).unwrap();
        let qa = db::list_notetypes(&conn)
            .unwrap()
            .into_iter()
            .find(|n| n.r#type == "QA")
            .unwrap();

        // 正向问问题、反向问答案，两个模板共用同一份字段
        conn.execute(
            "UPDATE notetype SET templates = ?1 WHERE id = ?2",
            params![
                r#"[{"name":"正","front":"{{问题}}","back":"{{答案}}"},
                    {"name":"反","front":"{{答案}}","back":"{{问题}}"}]"#,
                qa.id
            ],
        )
        .unwrap();

        let cid = db::create_card(
            &conn,
            &deck.id,
            &qa.id,
            serde_json::json!({ "问题": "Q", "答案": "A" }),
            vec![],
        )
        .unwrap();

        let units: Vec<(i64, i64)> = {
            let mut stmt = conn
                .prepare("SELECT template_ord, cloze_gid FROM review WHERE card_id = ?1 ORDER BY template_ord")
                .unwrap();
            stmt.query_map(params![cid], |r| Ok((r.get(0)?, r.get(1)?)))
                .unwrap()
                .collect::<rusqlite::Result<Vec<_>>>()
                .unwrap()
        };
        assert_eq!(units, vec![(0, -1), (1, -1)], "两个模板各一个调度单元");

        let queue = build_queue(&conn, Some(&deck.id), QueueMode::New).unwrap();
        assert_eq!(queue.len(), 2, "一张笔记在队列里出现两次");
        let forward = queue.iter().find(|q| q.template_ord == 0).unwrap();
        let backward = queue.iter().find(|q| q.template_ord == 1).unwrap();
        assert_eq!(forward.front, "Q", "ord=0 用第一个模板渲染");
        assert_eq!(backward.front, "A", "ord=1 用第二个模板渲染");

        // 评 ord=0 不该把 ord=1 也学掉
        grade(&conn, &cid, 0, -1, Rating::Good, 100).unwrap();
        let states: Vec<(i64, String)> = {
            let mut stmt = conn
                .prepare("SELECT template_ord, state FROM review WHERE card_id = ?1 ORDER BY template_ord")
                .unwrap();
            stmt.query_map(params![cid], |r| Ok((r.get(0)?, r.get(1)?)))
                .unwrap()
                .collect::<rusqlite::Result<Vec<_>>>()
                .unwrap()
        };
        assert_eq!(states[0].1, "review");
        assert_eq!(states[1].1, "new", "另一个模板仍是新卡");

        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn undo_only_touches_its_own_template() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let deck = db::create_deck(&conn, "双向撤销", None).unwrap();
        let qa = db::list_notetypes(&conn)
            .unwrap()
            .into_iter()
            .find(|n| n.r#type == "QA")
            .unwrap();
        conn.execute(
            "UPDATE notetype SET templates = ?1 WHERE id = ?2",
            params![
                r#"[{"name":"正","front":"{{问题}}","back":"{{答案}}"},
                    {"name":"反","front":"{{答案}}","back":"{{问题}}"}]"#,
                qa.id
            ],
        )
        .unwrap();
        let cid = db::create_card(
            &conn,
            &deck.id,
            &qa.id,
            serde_json::json!({ "问题": "Q", "答案": "A" }),
            vec![],
        )
        .unwrap();

        grade(&conn, &cid, 0, -1, Rating::Good, 100).unwrap();
        grade(&conn, &cid, 1, -1, Rating::Hard, 100).unwrap();

        let undone = undo_last_grade(&conn, &cid, 1, -1).unwrap().unwrap();
        assert_eq!(undone.template_ord, 1);
        assert_eq!(undone.rating, "hard");

        let states: Vec<(i64, String)> = {
            let mut stmt = conn
                .prepare("SELECT template_ord, state FROM review WHERE card_id = ?1 ORDER BY template_ord")
                .unwrap();
            stmt.query_map(params![cid], |r| Ok((r.get(0)?, r.get(1)?)))
                .unwrap()
                .collect::<rusqlite::Result<Vec<_>>>()
                .unwrap()
        };
        assert_eq!(states[0].1, "review", "撤 ord=1 不能把 ord=0 一起撤了");
        assert_eq!(states[1].1, "new");

        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn quota_scopes_to_deck_subtree() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let root = db::create_deck(&conn, "根", None).unwrap();
        let child = db::create_deck(&conn, "子", Some(&root.id)).unwrap();
        let other = db::create_deck(&conn, "别的根", None).unwrap();
        seed_card(&conn, &child.id, "子卡组题", "答");
        seed_card(&conn, &other.id, "外部题", "答");

        assert_eq!(quota(&conn, Some(&root.id)).unwrap().new_available, 1);
        assert_eq!(quota(&conn, Some(&child.id)).unwrap().new_available, 1);
        assert_eq!(quota(&conn, None).unwrap().new_available, 2);
        assert_eq!(quota(&conn, Some(&other.id)).unwrap().new_available, 1);

        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn study_streak_counts_consecutive_local_days() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let deck = db::create_deck(&conn, "连击", None).unwrap();
        let cid = seed_card(&conn, &deck.id, "题", "答");

        assert_eq!(study_streak(&conn).unwrap(), 0, "没有日志时是 0 天");

        // 同一天复习多次只算一天；今天、昨天、前天连着学是 3 天
        for day in [0, -1, -1, -2] {
            log_for_test(&conn, &cid, day);
        }
        assert_eq!(study_streak(&conn).unwrap(), 3);

        // 今天还没学：从昨天算起，不能一早就把连击清零
        conn.execute(
            "DELETE FROM review_log WHERE reviewed_at > ?1",
            params![local_midnight_ms(&conn, 0).unwrap()],
        )
        .unwrap();
        assert_eq!(study_streak(&conn).unwrap(), 2);

        // 前天断了，只剩昨天的 1 天
        conn.execute(
            "DELETE FROM review_log WHERE reviewed_at < ?1",
            params![local_midnight_ms(&conn, -1).unwrap()],
        )
        .unwrap();
        assert_eq!(study_streak(&conn).unwrap(), 1);

        // 软删的日志不计
        conn.execute("UPDATE review_log SET deleted = 1", []).unwrap();
        assert_eq!(study_streak(&conn).unwrap(), 0);

        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn streak_and_total_days_boundaries() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let deck = db::create_deck(&conn, "边界", None).unwrap();
        let cid = seed_card(&conn, &deck.id, "题", "答");
        let days = |xs: &[&str]| xs.iter().map(|s| s.to_string()).collect::<HashSet<_>>();

        // 跨月：1/31 → 2/1 连续
        assert_eq!(
            streak_from(&conn, &days(&["2026-01-31", "2026-02-01"]), "2026-02-01").unwrap(),
            2
        );
        // 跨年：12/31 → 1/1 连续
        assert_eq!(
            streak_from(&conn, &days(&["2026-12-31", "2027-01-01"]), "2027-01-01").unwrap(),
            2
        );
        // 闰年 2/29 → 3/1
        assert_eq!(
            streak_from(&conn, &days(&["2028-02-29", "2028-03-01"]), "2028-03-01").unwrap(),
            2
        );
        // 中间断一天：只剩今天 1 天，前面的不接上
        assert_eq!(
            streak_from(&conn, &days(&["2026-01-30", "2026-02-01"]), "2026-02-01").unwrap(),
            1
        );
        // 今天还没学：从昨天接着数，跨年也照常
        assert_eq!(
            streak_from(&conn, &days(&["2026-12-30", "2026-12-31"]), "2027-01-01").unwrap(),
            2
        );
        // 昨天也没学：断，归 0
        assert_eq!(
            streak_from(&conn, &days(&["2026-12-30"]), "2027-01-01").unwrap(),
            0
        );

        // 累计天数只认不同本地日期；断签不影响它，同一天多次也不重复计
        conn.execute("DELETE FROM review_log", []).unwrap();
        for d in ["2026-12-30", "2026-12-31", "2026-12-31", "2027-01-02"] {
            log_on_local_date(&conn, &cid, d);
        }
        assert_eq!(total_study_days(&conn).unwrap(), 3);

        // 只有评分被软删（撤分）才减
        conn.execute(
            "UPDATE review_log SET deleted = 1
             WHERE reviewed_at = (SELECT MIN(reviewed_at) FROM review_log)",
            [],
        )
        .unwrap();
        assert_eq!(total_study_days(&conn).unwrap(), 2);

        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn efficiency_groups_by_local_day() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let deck = db::create_deck(&conn, "趋势", None).unwrap();
        let cid = seed_card(&conn, &deck.id, "题", "答");

        // 今天：good + again → 50%；昨天：good + good → 100%
        let today: String = conn
            .query_row("SELECT date('now','localtime')", [], |r| r.get(0))
            .unwrap();
        let yesterday: String = conn
            .query_row("SELECT date('now','localtime','-1 day')", [], |r| r.get(0))
            .unwrap();
        log_rating_on_local_date(&conn, &cid, &today, "good");
        log_rating_on_local_date(&conn, &cid, &today, "again");
        log_rating_on_local_date(&conn, &cid, &yesterday, "good");
        log_rating_on_local_date(&conn, &cid, &yesterday, "hard");

        let pts = efficiency(&conn, 7).unwrap();
        assert_eq!(pts.len(), 2, "按本地日期聚合成两天");
        let t = pts.iter().find(|p| p.date == today).unwrap();
        assert_eq!(t.reviews, 2);
        assert!((t.retention - 50.0).abs() < 0.001, "保持率 50%：{}", t.retention);
        assert!((t.avg_duration_ms - 1200.0).abs() < 0.001);
        assert!((t.avg_interval_gain - 2.0).abs() < 0.001, "间隔 1→3 增长 2 天");
        let y = pts.iter().find(|p| p.date == yesterday).unwrap();
        assert!((y.retention - 100.0).abs() < 0.001, "hard 也算记住：{}", y.retention);

        // 窗口只取最近 N 天；全部（0）不受窗口影响
        assert_eq!(efficiency(&conn, 1).unwrap().len(), 1);
        assert_eq!(efficiency(&conn, 0).unwrap().len(), 2);

        // 软删的评分不进趋势
        conn.execute("UPDATE review_log SET deleted = 1", []).unwrap();
        assert!(efficiency(&conn, 0).unwrap().is_empty());

        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn history_filters_by_date_and_card() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let deck = db::create_deck(&conn, "记录", None).unwrap();
        let a = seed_card(&conn, &deck.id, "题甲", "答甲");
        let b = seed_card(&conn, &deck.id, "题乙", "答乙");

        log_for_test(&conn, &a, 0);
        log_for_test(&conn, &a, 0);
        log_for_test(&conn, &b, -10);

        let all = history(&conn, None, 0, 50).unwrap();
        assert_eq!(all.len(), 3);
        assert!(all.iter().any(|e| e.question.contains("题甲")));
        assert_eq!(history(&conn, None, 1, 50).unwrap().len(), 2);
        assert_eq!(history(&conn, Some(&b), 0, 50).unwrap().len(), 1);
        assert_eq!(history(&conn, Some(&b), 1, 50).unwrap().len(), 0);

        conn.execute("UPDATE review_log SET deleted = 1 WHERE card_id = ?1", params![a])
            .unwrap();
        assert_eq!(history(&conn, None, 0, 50).unwrap().len(), 1);

        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    /// 在指定本地日期的中午落一条评分。先按 UTC 解析墙钟时间，再减掉本机
    /// UTC 偏移得到真实 epoch；中午离日界远，DST 造成的偏移误差不会串日。
    /// 同时自证：换算回本地日期必须就是目标日期，避免测试本身被时区坑。
    fn local_noon_ms(conn: &Connection, local_date: &str) -> i64 {
        let ms: i64 = conn
            .query_row(
                "SELECT (CAST(strftime('%s', ?1 || ' 12:00:00', 'utc') AS INTEGER)
                         - (CAST(strftime('%s','now','localtime') AS INTEGER)
                            - CAST(strftime('%s','now') AS INTEGER))) * 1000",
                params![local_date],
                |r| r.get(0),
            )
            .unwrap();
        let roundtrip: String = conn
            .query_row(
                "SELECT date(?1 / 1000, 'unixepoch', 'localtime')",
                params![ms],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(roundtrip, local_date, "本地日期换算自证失败");
        ms
    }

    fn log_on_local_date(conn: &Connection, card_id: &str, local_date: &str) {
        log_rating_on_local_date(conn, card_id, local_date, "good");
    }

    fn log_rating_on_local_date(
        conn: &Connection,
        card_id: &str,
        local_date: &str,
        rating: &str,
    ) {
        conn.execute(
            "INSERT INTO review_log
                (id, card_id, cloze_gid, rating, duration, interval_before, interval_after, reviewed_at)
             VALUES (?1, ?2, -1, ?3, 1200, 1, 3, ?4)",
            params![
                uuid::Uuid::new_v4().to_string(),
                card_id,
                rating,
                local_noon_ms(conn, local_date)
            ],
        )
        .unwrap();
    }

    fn log_for_test(conn: &Connection, card_id: &str, day_offset: i64) {
        let modifier = format!("{day_offset:+} days");
        let day: String = conn
            .query_row(
                "SELECT date('now','localtime',?1)",
                params![modifier],
                |r| r.get(0),
            )
            .unwrap();
        log_on_local_date(conn, card_id, &day);
    }

    #[test]
    fn quiz_queue_combines_multiple_decks() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let d1 = db::create_deck(&conn, "资料分析", None).unwrap();
        let d2 = db::create_deck(&conn, "言语理解", None).unwrap();
        let sub = db::create_deck(&conn, "中心理解", Some(&d2.id)).unwrap();
        let a = seed_card(&conn, &d1.id, "甲", "1");
        let b = seed_card(&conn, &d2.id, "乙", "2");
        let c = seed_card(&conn, &sub.id, "丙", "3");
        let _unused = seed_card(&conn, &d2.id, "丁", "4"); // 不在勾选范围内的组

        // 两个组并集：d1 全部 + d2 的子组 sub（不含 d2 直属的丁）
        let ids = [d1.id.clone(), sub.id.clone()];
        let q = build_quiz_queue(&conn, Some(&ids), 50).unwrap();
        let got: HashSet<String> = q.iter().map(|i| i.card_id.clone()).collect();
        assert!(got.contains(&a) && got.contains(&c));
        assert!(!got.contains(&b), "乙在 d2 直属、未勾选 d2，不该出现");

        // None = 全库
        let all = build_quiz_queue(&conn, None, 50).unwrap();
        let got: HashSet<String> = all.iter().map(|i| i.card_id.clone()).collect();
        assert_eq!(got.len(), 4);

        // 不存在的组：明确给了范围就空队列，不回退全库
        let q = build_quiz_queue(&conn, Some(&[uuid::Uuid::new_v4().to_string()]), 50).unwrap();
        assert!(q.is_empty());
        std::mem::drop(conn);
        std::fs::remove_dir_all(dir).ok();
    }
}
