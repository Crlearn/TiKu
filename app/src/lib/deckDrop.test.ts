import { describe, expect, it } from "vitest";
import { canDropOn, dropModeFor } from "./deckDrop";

describe("dropModeFor", () => {
  const rect = { top: 100, height: 30 };

  it("上沿 40% 内算插到前面", () => {
    expect(dropModeFor(100, rect)).toBe("before");
    expect(dropModeFor(111, rect)).toBe("before");
  });

  it("过了 40% 就算成为子组", () => {
    expect(dropModeFor(113, rect)).toBe("inside");
    expect(dropModeFor(128, rect)).toBe("inside");
  });

  it("高度为 0 时按子组处理，不抛出", () => {
    expect(dropModeFor(100, { top: 100, height: 0 })).toBe("inside");
  });
});

describe("canDropOn", () => {
  const parent = { id: "p", path: "/p/" };
  const child = { id: "c", path: "/p/c/" };
  const sibling = { id: "s", path: "/s/" };
  /** 名字相近但不同分支：前缀字符串相近，路径不包含 */
  const lookalike = { id: "px", path: "/px/" };

  it("不能放到自己身上", () => {
    expect(canDropOn(parent, parent)).toBe(false);
  });

  it("不能放到自己的子组里（会成环）", () => {
    expect(canDropOn(parent, child)).toBe(false);
  });

  it("兄弟分支和看起来像前缀的组都能放", () => {
    expect(canDropOn(parent, sibling)).toBe(true);
    expect(canDropOn(parent, lookalike)).toBe(true);
    expect(canDropOn(child, parent)).toBe(true);
  });

  it("没有正在拖的东西时一律不可放", () => {
    expect(canDropOn(null, parent)).toBe(false);
  });
});
