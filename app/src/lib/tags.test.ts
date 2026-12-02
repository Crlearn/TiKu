import { describe, expect, it } from "vitest";
import { mergeTags, parseTags, withoutTag } from "./tags";

describe("parseTags", () => {
  it("逗号 / 顿号 / 空格都当分隔符", () => {
    expect(parseTags("速算, 易错、资料 分析")).toEqual(["速算", "易错", "资料", "分析"]);
  });

  it("去掉前导 # 与首尾空白，丢弃空项", () => {
    expect(parseTags("  #公式 ,##速算,, ")).toEqual(["公式", "速算"]);
  });

  it("中文逗号也认", () => {
    expect(parseTags("甲，乙")).toEqual(["甲", "乙"]);
  });

  it("空串得到空数组", () => {
    expect(parseTags("   ")).toEqual([]);
  });
});

describe("mergeTags", () => {
  it("已有的不重复加", () => {
    expect(mergeTags(["a", "b"], ["b", "c"])).toEqual(["a", "b", "c"]);
  });

  it("大小写算不同标签（与库里的口径一致）", () => {
    expect(mergeTags(["FOMC"], ["fomc"])).toEqual(["FOMC", "fomc"]);
  });

  it("不改原数组", () => {
    const base = ["a"];
    mergeTags(base, ["b"]);
    expect(base).toEqual(["a"]);
  });
});

describe("withoutTag", () => {
  it("只摘掉指定的那个", () => {
    expect(withoutTag(["a", "b", "a"], "a")).toEqual(["b"]);
  });

  it("不存在时原样返回", () => {
    expect(withoutTag(["a"], "x")).toEqual(["a"]);
  });
});
