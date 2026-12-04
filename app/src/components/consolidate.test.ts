import { describe, expect, it } from "vitest";
import { consolidateReducer } from "./ConsolidateScreen";
import type { ConsolidateItem } from "../types";

/**
 * 只测会话推进的纯逻辑：队列怎么滚、轮次怎么加、3 轮怎么封顶。
 * 数据层的消减由 Rust 侧测试覆盖。
 */

function item(id: string): ConsolidateItem {
  return {
    card_id: id,
    deck_id: "d",
    template_ord: 0,
    cloze_gid: -1,
    notetype_name: "基础问答",
    notetype_type: "QA",
    fields: {},
    tags: [],
    config: {},
    front: `题 ${id}`,
    back: "答",
    blank_units: [],
    state: "new",
    interval: 0,
    ease_factor: 2.5,
    repetitions: 0,
    due_date: 0,
    preview_again: "1 天",
    preview_hard: "1 天",
    preview_good: "4 天",
    wrong_count: 1,
    last_wrong_at: null,
  };
}

const key = (id: string) => `${id}:-1`;

/** 依次答题，返回推进后的状态 */
function run(ids: string[], answers: boolean[], require = 1) {
  let st = consolidateReducer(
    {
      queue: [],
      roundSize: 0,
      done: 0,
      round: 1,
      streak: {},
      cleared: 0,
      finished: true,
      exhausted: false,
    },
    { type: "load", items: ids.map(item) },
  );
  for (const correct of answers) {
    const cur = st.queue[0];
    if (!cur) break;
    st = consolidateReducer(st, {
      type: "answer",
      key: key(cur.card_id),
      correct,
      require,
    });
  }
  return st;
}

describe("错题巩固会话推进", () => {
  it("空队列直接结束", () => {
    const st = run([], []);
    expect(st.finished).toBe(true);
    expect(st.queue).toHaveLength(0);
  });

  it("全答对一轮清完", () => {
    const st = run(["a", "b"], [true, true]);
    expect(st.finished).toBe(true);
    expect(st.exhausted).toBe(false);
    expect(st.cleared).toBe(2);
    expect(st.queue).toHaveLength(0);
  });

  it("答错留队尾，同一轮不会重复出", () => {
    // a 错 → 移到队尾；接着出 b（本轮第二位），答对移出
    let st = consolidateReducer(
      {
        queue: [],
        roundSize: 0,
        done: 0,
        round: 1,
        streak: {},
        cleared: 0,
        finished: true,
        exhausted: false,
      },
      { type: "load", items: ["a", "b"].map(item) },
    );
    expect(st.queue.map((x) => x.card_id)).toEqual(["a", "b"]);

    st = consolidateReducer(st, { type: "answer", key: key("a"), correct: false, require: 1 });
    expect(st.queue.map((x) => x.card_id)).toEqual(["b", "a"]);
    expect(st.round).toBe(1); // 还没出满一轮
    expect(st.done).toBe(1);

    st = consolidateReducer(st, { type: "answer", key: key("b"), correct: true, require: 1 });
    // 一轮出满、队列剩 a 一个 → 进第 2 轮
    expect(st.round).toBe(2);
    expect(st.roundSize).toBe(1);
    expect(st.done).toBe(0);
    expect(st.finished).toBe(false);
  });

  it("一直答错时 3 轮封顶，剩余保留", () => {
    // 单题：每轮出 1 次，答错 3 次后结束
    const st = run(["a"], [false, false, false]);
    expect(st.finished).toBe(true);
    expect(st.exhausted).toBe(true);
    expect(st.round).toBe(3);
    expect(st.queue).toHaveLength(1);
    expect(st.cleared).toBe(0);
  });

  it("第 2 轮答对就提前结束，不必滚满 3 轮", () => {
    const st = run(["a"], [false, true]);
    expect(st.finished).toBe(true);
    expect(st.exhausted).toBe(false);
    expect(st.cleared).toBe(1);
    expect(st.round).toBe(2);
  });

  it("连续答对阈值 2：答对一次不出队", () => {
    let st = consolidateReducer(
      {
        queue: [],
        roundSize: 0,
        done: 0,
        round: 1,
        streak: {},
        cleared: 0,
        finished: true,
        exhausted: false,
      },
      { type: "load", items: [item("a")] },
    );

    st = consolidateReducer(st, { type: "answer", key: key("a"), correct: true, require: 2 });
    expect(st.queue.length).toBe(1); // 只对一次还不够
    expect(st.streak[key("a")]).toBe(1);
    expect(st.cleared).toBe(0);
    expect(st.round).toBe(2);

    st = consolidateReducer(st, { type: "answer", key: key("a"), correct: true, require: 2 });
    expect(st.finished).toBe(true);
    expect(st.cleared).toBe(1);
  });

  it("阈值 2 时答错清零重来", () => {
    let st = consolidateReducer(
      {
        queue: [],
        roundSize: 0,
        done: 0,
        round: 1,
        streak: {},
        cleared: 0,
        finished: true,
        exhausted: false,
      },
      { type: "load", items: [item("a")] },
    );
    st = consolidateReducer(st, { type: "answer", key: key("a"), correct: true, require: 2 });
    st = consolidateReducer(st, { type: "answer", key: key("a"), correct: false, require: 2 });
    expect(st.streak[key("a")]).toBe(0); // 答错清零
    expect(st.round).toBe(3);

    // 3 轮已满，无法继续
    st = consolidateReducer(st, { type: "answer", key: key("a"), correct: true, require: 2 });
    expect(st.finished).toBe(true);
  });

  it("结束后的答案不会改动状态", () => {
    const st = run(["a"], [true]);
    const again = consolidateReducer(st, {
      type: "answer",
      key: key("a"),
      correct: false,
      require: 1,
    });
    expect(again).toBe(st);
  });
});
