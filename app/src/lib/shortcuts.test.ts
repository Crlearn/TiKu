import { describe, expect, it } from "vitest";
import {
  DEFAULT_BINDINGS,
  conflictOf,
  eventBinding,
  formatBinding,
  matchesBinding,
  readBindings,
} from "./shortcuts";

/** 只造快捷键判定需要的字段，避免在 node 环境里依赖真实 KeyboardEvent */
function key(k: string, mods: Partial<KeyboardEvent> = {}): KeyboardEvent {
  return { key: k, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...mods } as KeyboardEvent;
}

describe("快捷键", () => {
  it("把键盘事件规范成存储格式", () => {
    expect(eventBinding(key(" "))).toBe("Space");
    expect(eventBinding(key("z", { ctrlKey: true }))).toBe("Ctrl+Z");
    expect(eventBinding(key("Z", { ctrlKey: true, shiftKey: true }))).toBe("Ctrl+Shift+Z");
    expect(eventBinding(key("ArrowDown"))).toBe("↓");
    expect(eventBinding(key("Escape"))).toBe("Esc");
  });

  it("只按修饰键不算一个组合", () => {
    expect(eventBinding(key("Control", { ctrlKey: true }))).toBe("");
    expect(eventBinding(key("Shift", { shiftKey: true }))).toBe("");
  });

  it("按存储格式比较，不区分子键大小写的来源差异", () => {
    expect(matchesBinding(key("z", { ctrlKey: true }), "Ctrl+Z")).toBe(true);
    expect(matchesBinding(key("Z", { metaKey: true }), "Ctrl+Z")).toBe(true);
    expect(matchesBinding(key("z"), "Ctrl+Z")).toBe(false);
  });

  it("展示文案把 Space 换成中文", () => {
    expect(formatBinding("Space")).toBe("空格");
    expect(formatBinding("Ctrl+Z")).toBe("Ctrl + Z");
  });

  it("撞车时能指出被占用的动作", () => {
    expect(conflictOf(DEFAULT_BINDINGS, "search", "Ctrl+Z")).toBe("undo");
    expect(conflictOf(DEFAULT_BINDINGS, "search", "Ctrl+K")).toBeNull();
  });

  it("没有 localStorage 时回落到默认值", () => {
    expect(readBindings()).toEqual(DEFAULT_BINDINGS);
  });
});
