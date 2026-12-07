import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  JOURNAL_LIMIT,
  clearJournal,
  nextRedo,
  nextUndo,
  recordEntry,
  redoLast,
  redoEntries,
  setApplyHook,
  undoEntries,
  undoLast,
  undoTo,
} from "./journal";

describe("撤销栈", () => {
  beforeEach(() => {
    clearJournal();
    setApplyHook(null);
  });

  it("撤销按后进先出顺序执行，并把记录挪到重做栈", async () => {
    const calls: string[] = [];
    recordEntry("A", async () => void calls.push("undo-A"), async () => void calls.push("redo-A"));
    recordEntry("B", async () => void calls.push("undo-B"), async () => void calls.push("redo-B"));

    expect(undoEntries().map((e) => e.label)).toEqual(["B", "A"]);

    await undoLast();
    expect(calls).toEqual(["undo-B"]);
    expect(undoEntries().map((e) => e.label)).toEqual(["A"]);
    expect(redoEntries().map((e) => e.label)).toEqual(["B"]);

    await undoLast();
    expect(calls).toEqual(["undo-B", "undo-A"]);
    expect(nextUndo()).toBeNull();

    // 没有可撤的了，返回 null 而不是抛错
    expect(await undoLast()).toBeNull();
  });

  it("重做把记录搬回撤销栈", async () => {
    const calls: string[] = [];
    recordEntry("A", async () => void calls.push("undo-A"), async () => void calls.push("redo-A"));
    await undoLast();
    expect(nextRedo()?.label).toBe("A");

    await redoLast();
    expect(calls).toEqual(["undo-A", "redo-A"]);
    expect(nextRedo()).toBeNull();
    expect(undoEntries().map((e) => e.label)).toEqual(["A"]);
  });

  it("新动作会清掉重做栈", async () => {
    recordEntry("A", async () => undefined, async () => undefined);
    await undoLast();
    expect(redoEntries()).toHaveLength(1);

    recordEntry("B", async () => undefined, async () => undefined);
    expect(redoEntries()).toHaveLength(0);
  });

  it("超过上限时丢掉最老的一条", () => {
    for (let i = 0; i < JOURNAL_LIMIT + 3; i += 1) {
      recordEntry(`第 ${i} 步`, async () => undefined, async () => undefined);
    }
    const labels = undoEntries().map((e) => e.label);
    expect(labels).toHaveLength(JOURNAL_LIMIT);
    expect(labels[0]).toBe(`第 ${JOURNAL_LIMIT + 2} 步`);
    expect(labels.includes("第 0 步")).toBe(false);
  });

  it("连撤到某一步：含那一步一起退掉", async () => {
    const calls: string[] = [];
    for (const name of ["A", "B", "C"]) {
      recordEntry(name, async () => void calls.push(name), async () => undefined);
    }
    const target = undoEntries()[2]; // 「A」
    const n = await undoTo(target.id);
    expect(n).toBe(3);
    expect(calls).toEqual(["C", "B", "A"]);
    expect(nextUndo()).toBeNull();
  });

  it("撤销失败时这一步留在栈上，不会悄悄丢掉", async () => {
    recordEntry(
      "会失败的一步",
      async () => {
        throw new Error("库打不开");
      },
      async () => undefined,
    );
    await expect(undoLast()).rejects.toThrow("库打不开");
    expect(nextUndo()?.label).toBe("会失败的一步");
    expect(redoEntries()).toHaveLength(0);
  });

  it("撤销后调用挂上的刷新钩子", async () => {
    const hook = vi.fn(async () => undefined);
    setApplyHook(hook);
    recordEntry("A", async () => undefined, async () => undefined);
    await undoLast();
    expect(hook).toHaveBeenCalledTimes(1);
  });

  it("并发点两次只执行一次", async () => {
    let running = 0;
    let done = 0;
    recordEntry(
      "慢操作",
      async () => {
        running += 1;
        await new Promise((r) => setTimeout(r, 10));
        done += 1;
        running -= 1;
      },
      async () => undefined,
    );
    await Promise.all([undoLast(), undoLast()]);
    expect(done).toBe(1);
    expect(running).toBe(0);
  });
});
