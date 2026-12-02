# 复习引擎（P0-A-3）

对应计划书 3.7 节。代码在 `app/src-tauri/src/srs.rs`（纯算法）与 `review.rs`（队列、限额、落库）。

## 一句话说清数据模型

`card` 是「笔记」，`review` 的每一行才是可独立调度的「复习单元」。

一张 cloze 有三个空，就是三行 review，各自有 state、due、interval。所以 `state`、`first_seen_at`、限额计数全部挂在 review 上，`card` 表没有这些列。这也是新学入口筛选条件必须查 `review` 而不能查 `card` 的原因。

## 三档评分

| 档位 | interval | ease_factor | state | repetitions | lapses |
|---|---|---|---|---|---|
| 重来 again | → 1 天 | −0.2 | → relearning | 归零 | +1 |
| 模糊 hard | × 1.3 | 不变 | new → learning，其他不变 | +1 | 不变 |
| 记住 good | × ease | 不变 | → review | +1 | 不变 |

新卡首次特例：重来 1 天、模糊 1 天、记住 4 天。因为新卡 interval 为 0，`0 × ease` 还是 0，必须单独给值。

四条硬约束：

- ease_factor 下限 1.3
- interval 上限 365 天、下限 1 天
- 重来的 interval 必须是 1 天不能是 0，否则 due 落在今天，明天仍会命中复习入口，形成死循环
- 新卡首次任何评分后必须脱离 `new`，否则明日新学入口重复出同一张卡

`apply()` 是纯函数（`Sched + Rating → Sched`），不碰数据库。单测覆盖 4 种 state × 3 档评分 × 4 个典型 interval 的全组合，断言产出值全部落在合法区间内。

## 到期日

`due_date` 存「本地日期零点」的毫秒数，不是精确时刻。这样同一天内多次复习不会相互错位，也只是把间隔精度定为天。

计算交给 SQLite：

```sql
date('now','localtime','-1 days')             -- 目标日期
strftime('%s', 该日期 || ' 00:00:00', 'utc')   -- 本地零点对应的 epoch
```

不引入 chrono，也不假定时区固定为 +8。

注意修饰符要在 Rust 侧拼成 `+1 days` / `-1 days`。写成 `'+' || ?1 || ' days'` 时负数会变 `+-1 days`，SQLite 判为非法并返回 NULL——这个坑已经踩过一次。

## 限额继承

```
卡组自身 daily_new_limit
  → 父卡组
    → … → 根卡组
      → app_setting.daily_new_limit（默认 20 / 100）
```

`resolve_limit()` 沿 `parent_id` 上溯，取第一个非 NULL，带 64 层防御避免脏数据成环。

限额计数与筛选是两件事，分开算：

- 新卡筛选：`review.state = 'new' AND first_seen_at IS NULL`
- 今日已学新卡数：`first_seen_at` 的本地日期 = 今天
- 今日已复习数：`review_log` 里 `state_before != 'new'` 且 `reviewed_at` 是今天的行数

如果按原文写成「`state = new` 且 `first_seen_at` 是今天」，由于首次评分后 state 必然脱离 new，条件恒为空集。

统计范围是卡组子树（按 `deck.path` 前缀），不是单个卡组。否则父卡组看到的额度与子卡组看到的加起来会超。

## 队列

三种模式：

- `new`：只出新卡，上限 `new_left`
- `review`：只出到期卡（`state != 'new' AND due_date <= 今日零点`），上限 `review_left`
- `mixed`：两者交替出（复习 → 新卡 → 复习 → 新卡），一方耗尽后剩下的接后面

`practice`（右键「立即练习」）无视限额与到期日，直接取指定卡片的全部复习单元。

限额在构建队列时一次性算好并截断，队列长度即本次会话上限。学完不会自动续，避免「越学越多」的失控感。

## 落库

`grade()` 在一个事务里做三件事：

1. `UPDATE review` 写新的 interval / ease / repetitions / lapses / state / due_date
2. `first_seen_at = COALESCE(first_seen_at, now)`，只在第一次评分时写入，之后不再改
3. 评「重来」时 `wrong_count += 1`、`last_wrong_at = now`（供错题巩固使用；巩固内部只减不加，且不经过这个函数）
4. `INSERT review_log`，记录评分前后值

`review_log` 额外记了 `ease_before/after`、`state_before/after`，原文只要求 interval 前后值。加这四个字段是为了将来接 FSRS 和画复习曲线，现在不写以后要改表。

## 模板渲染

`render_template()` 处理 `{{字段}}` 与 `{{cloze:字段}}`。正文里的 cloze 由 `content::to_marker` 展开：正面全遮、背面只露当前 gid、其余组继续遮。遮住的写法是 `{{blank:N}}` / `{{blank:N|提示}}`（N = 被遮字数），究竟画成留白还是固定 `[…]`（不透露长度）由界面偏好决定，见 `docs/CONTENT.md`。

正面「点一处揭一处」时，已揭开的记的是**第几处**（`blank_units` 的下标），不是组号——同一道题挖三处，可以先看第三处、再看第一处，单一处的答案不会把同组其余几处一起带出来。**再点一下已揭开的就收回**（`onToggle` 一个回调两头用），所以可以反复开合、不必退出去重来。`blank_units` 里 `current` 为假的（别的复习组）不给点击，避免提前漏题。整面翻开仍按 gid 走：背面只露当前组，同组的多处这时才一起露出，且这时不能单点收起（那是「已看全部答案」的状态）。图片遮罩每块自成一组，点哪块开合哪块，见 `CONTENT.md`。

背面用的是 `render_template_marked()`：同样的规则，但当前组揭开的填空保留 `{{cN::…}}` 外壳，界面把它们标成朱砂色，和「哪里刚被揭开」对应起来。正面与导出仍走 `to_marker`，拿到的是纯文本。

cloze 卡在复习界面**只有一段正文**：翻开时是把同一块区域从 `front` 换成 `back` 的渲染，不在下面再接一份。问答/选择卡仍是「正面 + 分隔线 + 背面」两段。

模板字段名 v6 起是中文（问题 / 答案 / 正面 / 背面 / 题干 / 选项 / 内容）。选择题背面模板是 `{{题干}}\n\n{{选项}}`，v5 补的。

## 界面

- 卡片列表右上「学习」按钮：进入 mixed 队列，按钮上直接显示待学总数
- 空态按钮置灰，tooltip 说明今日额度已清空
- 复习页：空格（或底部按钮）翻面，1/2/3 评分，Esc 退出；评分按钮上显示各自会推到的间隔
  - 问答/选择这类「整卡一翻到底」的卡，点卡片任意位置（含 padding 空白）也翻面；填空卡**不接**卡片点击：它的正面是「点一处揭一处」，卡片空白被误点就把当前组全露了，所以那边只认底部按钮与空格。错题巩固页只排前后两段、没有逐处揭示，点卡片照旧能翻。
- 卡片右键「立即练习」：单卡进入，无视限额

## 尚未做

- cloze 多 gid 展开（`create_card` 目前只建 `gid = -1` 一行）
- 学习步长（learning steps，如 10 分钟重来一次）：当前所有间隔以天为单位，当天答错也要等到明天，这与 Anki 的 10 分钟步长不同。P0 按文档要求（重来 = 1 天）实现，将来若想加入日内步长，需要把 `due_date` 从「日期零点」改回精确时刻。

错题巩固（阶段二）已实现，规则与界面见 `docs/CONSOLIDATE.md`。
