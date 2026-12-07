//! SM-2 三档评分核心算法。
//!
//! 这里只有纯计算，不碰数据库，方便对「三档评分 × 四种 state」全组合做单测。
//! 规则出自计划书 3.7 节的三档评分表与硬约束。

use serde::{Deserialize, Serialize};

/// ease_factor 下限（原 PRD 定稿值）
pub const MIN_EASE: f64 = 1.3;
/// interval 上限，单位天（原 PRD 定稿值）
pub const MAX_INTERVAL: f64 = 365.0;
/// 新卡初始 ease_factor
#[allow(dead_code)] // 只被 Sched::new_card 与测试引用，建卡时默认值走 SQL 的 DEFAULT
pub const INITIAL_EASE: f64 = 2.5;
/// 新卡首次评「记住」的间隔（原 PRD 定稿特例，不是 0 × ease）
pub const FIRST_GOOD_INTERVAL: f64 = 4.0;
/// 新卡首次评「重来」「模糊」的间隔
pub const FIRST_OTHER_INTERVAL: f64 = 1.0;
/// 模糊档的间隔倍数
pub const HARD_MULTIPLIER: f64 = 1.3;
/// 重来档的 ease 惩罚
pub const AGAIN_EASE_PENALTY: f64 = 0.2;
/// 日内学习步骤（分钟）。处于 learning / relearning 的单元按这两档重排，
/// 走到最后一步后封顶，避免一直答「模糊」时永远等下去。
pub const LEARNING_STEPS_MIN: &[i64] = &[1, 10];
pub const RELEARNING_STEPS_MIN: &[i64] = &[1, 10];

/// 三档评分
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Rating {
    Again,
    Hard,
    Good,
}

impl Rating {
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "again" => Some(Rating::Again),
            "hard" => Some(Rating::Hard),
            "good" => Some(Rating::Good),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Rating::Again => "again",
            Rating::Hard => "hard",
            Rating::Good => "good",
        }
    }
}

/// 一个复习单元的调度状态（对应 review 表的调度列）
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Sched {
    pub interval: f64,
    pub ease_factor: f64,
    pub repetitions: i64,
    pub lapses: i64,
    pub state: String,
}

impl Sched {
    /// 新建复习单元的初始状态。
    /// 生产路径的初值由 DDL 的列默认值给出，这里主要供算法单测与将来导入使用。
    #[allow(dead_code)]
    pub fn new_card() -> Self {
        Sched {
            interval: 0.0,
            ease_factor: INITIAL_EASE,
            repetitions: 0,
            lapses: 0,
            state: "new".to_string(),
        }
    }

    pub fn is_new(&self) -> bool {
        self.state == "new"
    }
}

/// 应用一次评分，返回新的调度状态。
///
/// 三档规则（计划书 3.7）：
/// - 重来：interval → 1 天，ease −0.2，state → relearning，repetitions 归零，lapses +1
/// - 模糊：interval × 1.3，ease 不变，new → learning、其他 state 不变，repetitions +1
/// - 记住：interval × ease，ease 不变，state → review，repetitions +1
///
/// 新卡首次特例：重来/模糊 → 1 天，记住 → 4 天。
pub fn apply(st: &Sched, rating: Rating) -> Sched {
    let first = st.is_new();
    let mut next = st.clone();

    match rating {
        Rating::Again => {
            // 硬约束：重来必须给 1 天，禁止 0，否则 due 落在今天，明日仍会命中
            next.interval = FIRST_OTHER_INTERVAL;
            next.ease_factor = (st.ease_factor - AGAIN_EASE_PENALTY).max(MIN_EASE);
            next.state = "relearning".to_string();
            next.repetitions = 0;
            next.lapses = st.lapses + 1;
        }
        Rating::Hard => {
            next.interval = if first || st.interval <= 0.0 {
                FIRST_OTHER_INTERVAL
            } else {
                st.interval * HARD_MULTIPLIER
            };
            // ease 不变
            next.state = if first {
                "learning".to_string()
            } else {
                st.state.clone()
            };
            next.repetitions = st.repetitions + 1;
        }
        Rating::Good => {
            next.interval = if first || st.interval <= 0.0 {
                FIRST_GOOD_INTERVAL
            } else {
                st.interval * st.ease_factor
            };
            // ease 不变
            next.state = "review".to_string();
            next.repetitions = st.repetitions + 1;
        }
    }

    next.interval = next.interval.clamp(1.0, MAX_INTERVAL);
    next.ease_factor = next.ease_factor.max(MIN_EASE);
    next
}

/// 区间转成整天的调度天数（至少 1 天）
pub fn interval_days(interval: f64) -> i64 {
    interval.round().max(1.0) as i64
}

/// 是否处于日内学习（含答错后的重学）。这两个状态都要走分钟级步骤。
pub fn is_learning(state: &str) -> bool {
    state == "learning" || state == "relearning"
}

/// 当前走到第几步（0 起）。`relearning` 被「重来」重置成 repetitions = 0，
/// `learning` 由新卡首次「模糊」进入时 repetitions 已经是 1，两者起点不同。
pub fn step_index(state: &str, repetitions: i64) -> Option<usize> {
    if !is_learning(state) {
        return None;
    }
    let steps = if state == "relearning" {
        RELEARNING_STEPS_MIN
    } else {
        LEARNING_STEPS_MIN
    };
    let raw = if state == "relearning" {
        repetitions.max(0)
    } else {
        (repetitions - 1).max(0)
    };
    Some((raw as usize).min(steps.len() - 1))
}

/// 该走的分钟数；长期状态返回 None。
pub fn step_minutes(state: &str, repetitions: i64) -> Option<i64> {
    let idx = step_index(state, repetitions)?;
    Some(if state == "relearning" {
        RELEARNING_STEPS_MIN[idx]
    } else {
        LEARNING_STEPS_MIN[idx]
    })
}

/// 到期时刻（毫秒）。学习步骤按分钟推进；长期间隔从「现在」起算整天，
/// 不再落到当天零点——否则 1 分钟的步长会被压回当日，队列里反复冒出来。
pub fn due_at(state: &str, repetitions: i64, interval: f64, now: i64) -> i64 {
    match step_minutes(state, repetitions) {
        Some(min) => now + min * 60_000,
        None => now + interval_days(interval) as i64 * 86_400_000,
    }
}

/// 给界面用的「下次间隔」文案：学习步骤显示分钟，长期间隔显示天/月/年。
pub fn due_label(state: &str, repetitions: i64, interval: f64) -> String {
    match step_minutes(state, repetitions) {
        Some(min) => format!("{min} 分钟"),
        None => interval_label(interval),
    }
}

/// 给界面用的间隔文案：1 天 / 2.5 天 / 1 年 2 个月
pub fn interval_label(interval: f64) -> String {
    let days = interval_days(interval);
    if days < 30 {
        format!("{days} 天")
    } else if days < 365 {
        let m = days / 30;
        let d = days % 30;
        if d == 0 {
            format!("{m} 个月")
        } else {
            format!("{m} 个月 {d} 天")
        }
    } else {
        "1 年".to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(state: &str, interval: f64, ease: f64, reps: i64, lapses: i64) -> Sched {
        Sched {
            interval,
            ease_factor: ease,
            repetitions: reps,
            lapses,
            state: state.to_string(),
        }
    }

    #[test]
    fn new_card_first_grading_has_special_intervals() {
        let n = Sched::new_card();
        assert_eq!(apply(&n, Rating::Again).interval, 1.0);
        assert_eq!(apply(&n, Rating::Hard).interval, 1.0);
        assert_eq!(apply(&n, Rating::Good).interval, 4.0);
    }

    #[test]
    fn new_card_leaves_new_after_any_rating() {
        let n = Sched::new_card();
        assert_eq!(apply(&n, Rating::Again).state, "relearning");
        assert_eq!(apply(&n, Rating::Hard).state, "learning");
        assert_eq!(apply(&n, Rating::Good).state, "review");
    }

    #[test]
    fn again_resets_repetitions_and_counts_lapse() {
        let st = s("review", 12.0, 2.5, 5, 1);
        let n = apply(&st, Rating::Again);
        assert_eq!(n.state, "relearning");
        assert_eq!(n.repetitions, 0, "重来必须把 repetitions 归零");
        assert_eq!(n.lapses, 2);
        assert_eq!(n.interval, 1.0, "重来 interval 必须是 1 天，不能是 0");
        assert!((n.ease_factor - 2.3).abs() < 1e-9);
    }

    #[test]
    fn hard_keeps_ease_and_state() {
        let st = s("review", 10.0, 2.2, 3, 0);
        let n = apply(&st, Rating::Hard);
        assert_eq!(n.state, "review", "模糊不改变已是 review 的 state");
        assert!((n.ease_factor - 2.2).abs() < 1e-9, "模糊不改 ease");
        assert!((n.interval - 13.0).abs() < 1e-9);
        assert_eq!(n.repetitions, 4);
    }

    #[test]
    fn hard_on_learning_keeps_learning() {
        let st = s("learning", 1.0, 2.5, 1, 0);
        assert_eq!(apply(&st, Rating::Hard).state, "learning");
        assert_eq!(apply(&st, Rating::Good).state, "review");
    }

    #[test]
    fn good_multiplies_by_ease() {
        let st = s("learning", 4.0, 2.5, 1, 0);
        let n = apply(&st, Rating::Good);
        assert!((n.interval - 10.0).abs() < 1e-9);
        assert_eq!(n.state, "review");
        assert_eq!(n.repetitions, 2);
    }

    #[test]
    fn ease_never_below_floor() {
        let mut st = s("review", 5.0, 1.35, 3, 0);
        for _ in 0..10 {
            st = apply(&st, Rating::Again);
        }
        assert!((st.ease_factor - MIN_EASE).abs() < 1e-9, "ease 必须卡在 1.3");
    }

    #[test]
    fn interval_never_above_cap() {
        let mut st = s("review", 300.0, 2.5, 6, 0);
        for _ in 0..10 {
            st = apply(&st, Rating::Good);
        }
        assert_eq!(st.interval, MAX_INTERVAL, "interval 必须卡在 365 天");
    }

    #[test]
    fn interval_never_below_one_day() {
        let st = s("relearning", 0.0, 2.0, 0, 1);
        assert!(apply(&st, Rating::Good).interval >= 1.0);
        assert!(apply(&st, Rating::Hard).interval >= 1.0);
        assert!(apply(&st, Rating::Again).interval >= 1.0);
    }

    /// 覆盖所有 state × rating 组合，保证没有一条路径产出非法值
    #[test]
    fn all_state_rating_combinations_stay_valid() {
        let states = ["new", "learning", "review", "relearning"];
        let intervals = [0.0, 1.0, 9.5, 200.0];
        for state in states {
            for iv in intervals {
                for rating in [Rating::Again, Rating::Hard, Rating::Good] {
                    let st = s(state, iv, 2.5, 2, 0);
                    let n = apply(&st, rating);
                    assert!(
                        n.interval >= 1.0 && n.interval <= MAX_INTERVAL,
                        "{state}/{iv}/{rating:?} 产出非法 interval {}",
                        n.interval
                    );
                    assert!(
                        n.ease_factor >= MIN_EASE && n.ease_factor <= 3.0,
                        "{state}/{iv}/{rating:?} 产出非法 ease {}",
                        n.ease_factor
                    );
                    assert!(
                        ["learning", "review", "relearning"].contains(&n.state.as_str()),
                        "{state}/{iv}/{rating:?} 评分后 state 未脱离 new"
                    );
                    assert!(n.repetitions >= 0);
                    assert!(n.lapses >= 0);
                }
            }
        }
    }

    #[test]
    fn interval_label_reads_naturally() {
        assert_eq!(interval_label(1.0), "1 天");
        assert_eq!(interval_label(13.0), "13 天");
        assert_eq!(interval_label(30.0), "1 个月");
        assert_eq!(interval_label(45.0), "1 个月 15 天");
        assert_eq!(interval_label(365.0), "1 年");
    }

    #[test]
    fn learning_steps_advance_then_cap() {
        // learning 从首次「模糊」的 reps=1 起算
        assert_eq!(step_minutes("learning", 1), Some(1));
        assert_eq!(step_minutes("learning", 2), Some(10));
        assert_eq!(step_minutes("learning", 9), Some(10), "最后一步封顶");
        // relearning 被「重来」重置到 reps=0
        assert_eq!(step_minutes("relearning", 0), Some(1));
        assert_eq!(step_minutes("relearning", 1), Some(10));
        assert_eq!(step_minutes("relearning", 4), Some(10));
        // 长期状态不走分钟
        assert_eq!(step_minutes("new", 0), None);
        assert_eq!(step_minutes("review", 3), None);
    }

    #[test]
    fn due_at_is_exact_and_never_at_midnight() {
        let now = 1_700_000_000_000i64;
        assert_eq!(due_at("relearning", 0, 1.0, now), now + 60_000);
        assert_eq!(due_at("learning", 2, 1.0, now), now + 600_000);
        assert_eq!(due_at("review", 3, 4.0, now), now + 4 * 86_400_000);
        // 长期到期不再是当天零点（除非恰好在零点评分）
        assert_ne!(due_at("review", 1, 1.0, now) % 86_400_000, 0);
    }

    #[test]
    fn due_label_shows_minutes_only_while_learning() {
        assert_eq!(due_label("relearning", 0, 1.0), "1 分钟");
        assert_eq!(due_label("learning", 2, 1.0), "10 分钟");
        assert_eq!(due_label("review", 1, 4.0), "4 天");
        assert_eq!(due_label("new", 0, 4.0), "4 天");
    }
}
