import { beforeEach, describe, expect, it, vi } from "vitest";
import { addPaletteColor, getPalette, PALETTE_LIMIT, removePaletteColor } from "./palette";

const store = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
  clear: () => store.clear(),
});

describe("自定义色板", () => {
  beforeEach(() => store.clear());

  it("可保存多个颜色，重复色移到末尾而不是占两格", () => {
    expect(getPalette("text")).toEqual([]);
    expect(addPaletteColor("text", "#112233")).toEqual(["#112233"]);
    expect(addPaletteColor("text", "#445566")).toEqual(["#112233", "#445566"]);
    expect(addPaletteColor("text", "#112233")).toEqual(["#445566", "#112233"]);
    expect(store.get("tiku.palette.text")).toBe('["#445566","#112233"]');
  });

  it("只收六位十六进制，大小写归一", () => {
    expect(addPaletteColor("text", "red")).toEqual([]);
    expect(addPaletteColor("text", "#abc")).toEqual([]);
    expect(addPaletteColor("text", "#AABBCC")).toEqual(["#aabbcc"]);
    expect(getPalette("text")).toEqual(["#aabbcc"]);
  });

  it("超过上限丢最早的，删除只影响指定色", () => {
    for (let i = 0; i < PALETTE_LIMIT + 3; i++) {
      addPaletteColor("pen", `#${String(i).padStart(6, "0")}`);
    }
    const all = getPalette("pen");
    expect(all).toHaveLength(PALETTE_LIMIT);
    expect(all[0]).toBe("#000003");
    expect(removePaletteColor("pen", "#000003")).toEqual(all.slice(1));
    expect(getPalette("pen")).toEqual(all.slice(1));
  });

  it("字体色与画笔色各自独立", () => {
    addPaletteColor("text", "#123456");
    addPaletteColor("pen", "#654321");
    expect(getPalette("text")).toEqual(["#123456"]);
    expect(getPalette("pen")).toEqual(["#654321"]);
  });

  it("坏数据当空色板", () => {
    store.set("tiku.palette.text", "not-json");
    expect(getPalette("text")).toEqual([]);
    store.set("tiku.palette.text", JSON.stringify(["#123456", "bad", null, "#abcdef"]));
    expect(getPalette("text")).toEqual(["#123456", "#abcdef"]);
  });
});
