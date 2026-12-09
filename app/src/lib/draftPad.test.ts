import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearDraft, hasDraft, readDraft, writeDraft } from "./draftPad";

const PNG = "data:image/png;base64,iVBORw0KGgo=";

// 测试跑在 node 环境，没有浏览器 localStorage；造一个最小实现挂在全局。
const store = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
  clear: () => store.clear(),
});

describe("draftPad localStorage", () => {
  beforeEach(() => store.clear());

  it("按 card_id 分开存，互不覆盖", () => {
    expect(writeDraft("card-a", PNG)).toBe(true);
    expect(writeDraft("card-b", `${PNG}AAA`)).toBe(true);
    expect(readDraft("card-a")).toBe(PNG);
    expect(readDraft("card-b")).toBe(`${PNG}AAA`);
    clearDraft("card-a");
    expect(hasDraft("card-a")).toBe(false);
    expect(hasDraft("card-b")).toBe(true);
  });

  it("超限与非图片数据拒收，不写坏已有草稿", () => {
    expect(writeDraft("big", "x".repeat(700_000))).toBe(false);
    expect(readDraft("big")).toBeNull();
    expect(writeDraft("bad", "javascript:alert(1)")).toBe(false);
    expect(readDraft("bad")).toBeNull();
    writeDraft("keep", PNG);
    expect(writeDraft("keep", "x".repeat(700_000))).toBe(false);
    expect(readDraft("keep")).toBe(PNG);
  });

  it("坏数据当没有草稿", () => {
    localStorage.setItem("tiku.draftPad.broken", "not-a-data-url");
    expect(hasDraft("broken")).toBe(false);
    expect(readDraft("broken")).toBeNull();
  });
});
