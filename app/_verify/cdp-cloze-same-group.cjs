/**
 * 只验一件事：「同组挖空」（Ctrl+Shift+X）是否沿用上一组的 gid。
 *   node _verify/cdp-cloze-same-group.cjs
 */
const fs = require("fs");
const path = require("path");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const page = (await (await fetch("http://127.0.0.1:9222/json")).json()).find((t) => t.type === "page");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r, j) => {
    ws.onopen = r;
    ws.onerror = j;
  });

  let seq = 0;
  const pending = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m);
      pending.delete(m.id);
    }
  };
  const send = (method, params = {}) => {
    const id = ++seq;
    ws.send(JSON.stringify({ id, method, params }));
    return new Promise((r) => pending.set(id, r));
  };
  const evaluate = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    return r.result?.result?.value;
  };
  const shot = async (name) => {
    const r = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(__dirname, `${name}.png`), Buffer.from(r.result.data, "base64"));
    console.log("shot", name);
  };
  const key = async (k, code, modifiers = 0) => {
    const vk = { Home: 36, ArrowRight: 39, ArrowLeft: 37, KeyC: 67, KeyX: 88 }[code] ?? 0;
    await send("Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key: k,
      code,
      windowsVirtualKeyCode: vk,
      modifiers,
    });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: k, code, windowsVirtualKeyCode: vk, modifiers });
    await sleep(120);
  };

  await send("Runtime.enable");

  // 打开建卡弹窗（需要先选卡组）
  await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim().startsWith("1130"));
    if (b) b.click();
  })()`);
  await sleep(800);
  await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim() === "新建卡片");
    if (b) b.click();
  })()`);
  await sleep(700);
  await evaluate(`(() => {
    const sel = document.querySelector(".fixed.z-50 select");
    const opt = [...sel.options].find(o => o.textContent.trim() === "填空");
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set;
    setter.call(sel, opt.value);
    sel.dispatchEvent(new Event("change", { bubbles: true }));
  })()`);
  await sleep(700);

  await evaluate(`document.querySelector(".tiku-editor").focus()`);
  await sleep(200);
  await send("Input.insertText", { text: "甲乙丙丁" });
  await sleep(400);

  // 光标到行首，右移一格（落在「乙」前），选中「乙」
  await key("Home", "Home");
  await key("ArrowRight", "ArrowRight");
  await key("ArrowRight", "ArrowRight", 8);
  await key("c", "KeyC", 2 + 8); // Ctrl(2) + Shift(8)
  await sleep(400);

  let gids = await evaluate(`[...document.querySelectorAll(".tiku-cloze")].map(e => e.dataset.gid)`);
  console.log("第一次挖空后：", JSON.stringify(gids));

  await key("ArrowRight", "ArrowRight");
  await key("ArrowRight", "ArrowRight", 8);
  await key("x", "KeyX", 2 + 8); // Ctrl+Shift+X 同组
  await sleep(400);

  gids = await evaluate(`[...document.querySelectorAll(".tiku-cloze")].map(e => e.dataset.gid)`);
  const text = await evaluate(`document.querySelector(".tiku-editor")?.innerText ?? ""`);
  console.log("同组挖空后：", JSON.stringify(gids), "文本：", JSON.stringify(text));
  await shot("67-same-group-cloze");

  const ok = Array.isArray(gids) && gids.length === 2 && gids[0] === gids[1];
  console.log(ok ? "OK 同组沿用上一组号" : "FAIL 组号不一致");
  ws.close();
  process.exit(ok ? 0 : 1);
}

main().catch((e) => {
  console.error("FAILED", e.message);
  process.exit(1);
});
