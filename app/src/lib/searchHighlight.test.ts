import { describe, expect, it } from "vitest";
import { matchedTokens, splitByTokens } from "./searchHighlight";

describe("splitByTokens", () => {
  it("把命中处切出来，前后保留原文", () => {
    const segs = splitByTokens("两期比重差的公式", ["比重"]);
    expect(segs.map((s) => [s.text, s.hit])).toEqual([
      ["两期", false],
      ["比重", true],
      ["差的公式", false],
    ]);
  });

  it("多个 token 之间相邻命中会合并成一片", () => {
    const segs = splitByTokens("增长率差", ["增长", "率差"]);
    expect(segs.map((s) => [s.text, s.hit])).toEqual([
      ["增长率差", true],
    ]);
  });

  it("token 重叠时不会切出嵌套碎块", () => {
    const segs = splitByTokens("年均增长率", ["年均", "增长率", "增长"]);
    expect(segs.filter((s) => s.hit).map((s) => s.text).join("")).toBe("年均增长率");
  });

  it("大小写不敏感，但返回的是原文大小写", () => {
    const segs = splitByTokens("GDP 与 gdp", ["gdp"]);
    expect(segs.filter((s) => s.hit).map((s) => s.text)).toEqual(["GDP", "gdp"]);
  });

  it("没有 token 或空字符串时原样返回", () => {
    expect(splitByTokens("abc", [])).toEqual([{ text: "abc", hit: false }]);
    expect(splitByTokens("", ["a"])).toEqual([]);
  });

  it("同一个 token 出现多次都标上", () => {
    const segs = splitByTokens("公式与公式", ["公式"]);
    expect(segs.filter((s) => s.hit).length).toBe(2);
  });
});

describe("matchedTokens", () => {
  it("只报真正出现在文字里的 token", () => {
    expect(matchedTokens("两期比重差", ["比重", "平均数"])).toEqual(["比重"]);
  });
});
