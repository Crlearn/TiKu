import { describe, expect, it } from "vitest";
import { reorderNeighbors } from "./tagOrder";

const items = ["a", "b", "c", "d"].map((id) => ({ id }));

describe("reorderNeighbors", () => {
  it("从最后拖到最前：prev 为空，next 是原第一项", () => {
    expect(reorderNeighbors(items, "d", "a")).toEqual({ prev: null, next: "a" });
  });

  it("从最前拖到最后：落在最后一项之后", () => {
    expect(reorderNeighbors(items, "a", "d")).toEqual({ prev: "d", next: null });
  });

  it("从前往后拖落在目标之后", () => {
    expect(reorderNeighbors(items, "a", "c")).toEqual({ prev: "c", next: "d" });
  });

  it("拖到自己身上或目标不存在时返回 null", () => {
    expect(reorderNeighbors(items, "a", "a")).toBeNull();
    expect(reorderNeighbors(items, "a", "不存在")).toBeNull();
    expect(reorderNeighbors(items, "不存在", "a")).toBeNull();
  });
});
