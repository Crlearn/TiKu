/** 主题偏好（P2-19）。存 localStorage，不进库：换机器不该把界面主题带过去。 */
const KEY = "tiku.theme";

export type Theme = "light" | "dark";

export function readTheme(): Theme {
  try {
    return localStorage.getItem(KEY) === "dark" ? "dark" : "light";
  } catch {
    return "light";
  }
}

export function applyTheme(theme: Theme): void {
  const root = document.documentElement;
  if (theme === "dark") root.setAttribute("data-theme", "dark");
  else root.removeAttribute("data-theme");
  try {
    localStorage.setItem(KEY, theme);
  } catch {
    /* 隐私模式写不了，本轮仍生效 */
  }
}
