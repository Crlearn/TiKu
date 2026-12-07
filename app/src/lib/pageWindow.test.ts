import { describe, expect, it } from "vitest";
import { pageWindow, shouldLoadMore } from "./pageWindow";

describe("分页渲染窗口", () => {
  it("不足一页时全部显示", () => {
    expect(pageWindow(11, 200)).toBe(11);
  });

  it("超过一页时按页增长", () => {
    expect(pageWindow(1000, 200)).toBe(200);
    expect(pageWindow(1000, 400)).toBe(400);
  });

  it("不会超过总数", () => {
    expect(pageWindow(350, 400)).toBe(350);
  });

  it("离底部 400px 内才加载下一页", () => {
    expect(shouldLoadMore(1000, 300, 200, 400)).toBe(false); // 还差 500px
    expect(shouldLoadMore(1000, 450, 200, 400)).toBe(true); // 还差 350px
    expect(shouldLoadMore(1000, 0, 200, 400)).toBe(false); // 在顶部，还差 800px
  });
});
