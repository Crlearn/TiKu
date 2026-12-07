/**
 * 可自定义快捷键（P2-19）。
 *
 * 只收「主操作」：复习时的翻面 / 三档评分 / 撤销，以及全局的新建卡片与聚焦搜索。
 * Esc、↑↓、Enter 这类「离开 / 导航」键保持固定——它们不是操作，改掉反而容易把自己锁住。
 *
 * 存储格式统一成 `Ctrl+Alt+Shift+Key`，`Meta` 在 Windows 上并入 `Ctrl`，
 * 比较时两端都走 `eventBinding`，不会出现「界面上写着 Ctrl+Z、实际只认 Cmd+Z」。
 */

export type ShortcutAction =
  | "reveal"
  | "again"
  | "hard"
  | "good"
  | "undo"
  | "newCard"
  | "search";

export type Bindings = Record<ShortcutAction, string>;

export interface ShortcutMeta {
  action: ShortcutAction;
  label: string;
  hint: string;
  defaultBinding: string;
}

export const SHORTCUTS: ShortcutMeta[] = [
  { action: "reveal", label: "显示答案 / 翻面", hint: "复习时先看正面，再按一次看答案", defaultBinding: "Space" },
  { action: "again", label: "评分：重来", hint: "没记住，按最短间隔重来", defaultBinding: "1" },
  { action: "hard", label: "评分：模糊", hint: "想起来了，但很吃力", defaultBinding: "2" },
  { action: "good", label: "评分：记住", hint: "正常通过", defaultBinding: "3" },
  { action: "undo", label: "撤销上一次评分", hint: "只能撤最近一次；撤完可按 Ctrl+Y 重做，复习结束页也有效", defaultBinding: "Ctrl+Z" },
  { action: "newCard", label: "新建卡片", hint: "在当前选中的卡组里建卡", defaultBinding: "Ctrl+N" },
  { action: "search", label: "聚焦搜索框", hint: "光标跳到列表上方的搜索框", defaultBinding: "Ctrl+F" },
];

const KEY = "tiku.shortcuts";

export const DEFAULT_BINDINGS: Bindings = Object.fromEntries(
  SHORTCUTS.map((s) => [s.action, s.defaultBinding]),
) as Bindings;

export function readBindings(): Bindings {
  const out: Bindings = { ...DEFAULT_BINDINGS };
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return out;
    const parsed = JSON.parse(raw) as Partial<Record<ShortcutAction, unknown>>;
    for (const s of SHORTCUTS) {
      const v = parsed[s.action];
      if (typeof v === "string" && v.trim()) out[s.action] = v;
    }
  } catch {
    /* 手改坏了就用默认值，不影响启动 */
  }
  return out;
}

export function saveBindings(bindings: Bindings): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(bindings));
  } catch {
    /* 隐私模式写不进去就只在本轮生效 */
  }
}

const MODIFIER_KEYS = new Set(["Control", "Shift", "Alt", "Meta", "CapsLock", "Dead"]);

function normalizeKey(key: string): string {
  if (!key || MODIFIER_KEYS.has(key)) return "";
  if (key === " ") return "Space";
  const named: Record<string, string> = {
    Escape: "Esc",
    ArrowUp: "↑",
    ArrowDown: "↓",
    ArrowLeft: "←",
    ArrowRight: "→",
    Backspace: "Backspace",
    Delete: "Del",
    Tab: "Tab",
    Enter: "Enter",
  };
  if (named[key]) return named[key];
  if (key.length === 1) return key.toUpperCase();
  return key;
}

/** 键盘事件 → 存储格式。只按了修饰键时返回空串。 */
export function eventBinding(e: KeyboardEvent): string {
  const key = normalizeKey(e.key);
  if (!key) return "";
  const parts: string[] = [];
  if (e.ctrlKey || e.metaKey) parts.push("Ctrl");
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey) parts.push("Shift");
  parts.push(key);
  return parts.join("+");
}

export function matchesBinding(e: KeyboardEvent, binding: string): boolean {
  return !!binding && eventBinding(e) === binding;
}

/** 界面展示：Space → 空格，Ctrl+Z 保持原样。 */
export function formatBinding(binding: string): string {
  if (!binding) return "未设置";
  return binding
    .split("+")
    .map((p) => (p === "Space" ? "空格" : p === "Esc" ? "Esc" : p))
    .join(" + ");
}

/** 与其它动作撞车时返回占用的动作名。 */
export function conflictOf(
  bindings: Bindings,
  action: ShortcutAction,
  binding: string,
): ShortcutAction | null {
  const hit = SHORTCUTS.find((s) => s.action !== action && bindings[s.action] === binding);
  return hit ? hit.action : null;
}
