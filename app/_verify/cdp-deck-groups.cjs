// 父组含子组 + 分组吸顶 + 含子组开关：实机只读验证，不写库。
const fs = require("fs");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  let page = null;
  for (let i = 0; i < 90; i++) {
    try {
      const targets = await (await fetch("http://127.0.0.1:9222/json")).json();
      page = targets.find((x) => x.type === "page" && x.url.includes("1420"));
      if (page) break;
    } catch {
      /* 桌面端还没起来，继续等 */
    }
    await sleep(1000);
  }
  if (!page) throw new Error("找不到 dev 页面（9222）");

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  let id = 0;
  const pending = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m);
      pending.delete(m.id);
    }
  };
  const send = (method, params = {}) => {
    const i = ++id;
    ws.send(JSON.stringify({ id: i, method, params }));
    return new Promise((r) => pending.set(i, r));
  };
  const ev = async (expression) => {
    const r = await send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (r.result.exceptionDetails) {
      throw new Error(JSON.stringify(r.result.exceptionDetails.exception?.description));
    }
    return r.result.result.value;
  };
  const shot = async (name) => {
    const r = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(`_verify/${name}.png`, Buffer.from(r.result.data, "base64"));
  };

  await sleep(1500);
  // 侧栏里点「速算基础」（只取文字完全等于它的按钮，避免碰到「加减法」）
  const clicked = await ev(`(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => {
      const s = [...b.querySelectorAll('span')].map((x) => x.textContent.trim());
      return s.includes('速算基础');
    });
    if (!btn) return false;
    btn.click();
    return true;
  })()`);
  console.log("点击父组:", clicked);
  await sleep(1200);

  const grouped = await ev(`(() => ({
    title: document.querySelector('h1')?.textContent,
    subtitle: document.querySelector('h1')?.parentElement?.querySelector('p')?.textContent,
    groups: [...document.querySelectorAll('[data-deck-group]')].map((x) => x.textContent.trim()),
    cards: document.querySelectorAll('[data-card-id]').length,
    rail: [...document.querySelectorAll('[data-group-jump]')].map((x) => x.textContent.trim()),
    toggle: document.querySelector('[data-include-children]')?.getAttribute('aria-pressed'),
    sidebar: [...document.querySelectorAll('button')]
      .filter((b) => b.textContent.includes('速算基础'))
      .map((b) => b.textContent.trim()).slice(0, 2),
  }))()`);
  console.log("含子组:", JSON.stringify(grouped, null, 2));
  await shot("deck-groups-on");

  await ev(`document.querySelector('[data-include-children]')?.click()`);
  await sleep(1200);
  const plain = await ev(`(() => ({
    groups: [...document.querySelectorAll('[data-deck-group]')].map((x) => x.textContent.trim()),
    cards: document.querySelectorAll('[data-card-id]').length,
    toggle: document.querySelector('[data-include-children]')?.getAttribute('aria-pressed'),
  }))()`);
  console.log("关掉含子组:", JSON.stringify(plain, null, 2));
  await shot("deck-groups-off");

  const pass =
    clicked &&
    grouped.groups.length > 1 &&
    grouped.cards > 0 &&
    grouped.toggle === "true" &&
    plain.groups.length === 0 &&
    plain.cards < grouped.cards &&
    plain.toggle === "false";
  console.log(pass ? "PASS" : "FAIL");
  ws.close();
  process.exit(pass ? 0 : 1);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
