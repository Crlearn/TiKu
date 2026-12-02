/**
 * 输入规则：逐字敲 `$x$` 应立刻变成公式节点（不是靠弹窗）。
 *   node _verify/cdp-inputrule.cjs
 */

const fs = require("fs");
const path = require("path");

const OUT = path.join(__dirname);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const targets = await (await fetch("http://127.0.0.1:9222/json")).json();
  const page = targets.find((t) => t.type === "page");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = rej;
  });

  let seq = 0;
  const pending = new Map();
  const logs = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m);
      pending.delete(m.id);
    } else if (m.method === "Runtime.exceptionThrown") {
      logs.push("EXC " + JSON.stringify(m.params.exceptionDetails?.exception?.description));
    }
  };
  const send = (method, params = {}) => {
    const id = ++seq;
    ws.send(JSON.stringify({ id, method, params }));
    return new Promise((r) => pending.set(id, r));
  };

  await send("Runtime.enable");
  await send("Page.enable");
  await send("Page.reload", { ignoreCache: true });
  await sleep(3000);

  const evaluate = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails.exception));
    return r.result?.result?.value;
  };
  const shot = async (name) => {
    const r = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(OUT, name + ".png"), Buffer.from(r.result.data, "base64"));
    console.log("shot:", name);
  };

  for (let i = 0; i < 60; i++) {
    if (await evaluate(`document.querySelectorAll("[data-card-id]").length > 0`)) break;
    await sleep(250);
  }

  await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim().startsWith("1130"));
    if (b) b.click();
  })()`);
  await sleep(700);
  await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim() === "新建卡片");
    if (b) b.click();
  })()`);
  await sleep(700);

  await evaluate(`(() => {
    const ed = document.querySelector(".tiku-editor");
    ed.focus();
    const sel = window.getSelection();
    sel.selectAllChildren(ed);
    sel.collapseToEnd();
  })()`);
  await sleep(200);

  // 逐字输入：中文 + 一对公式
  for (const ch of "增长率 ") await send("Input.insertText", { text: ch });
  await sleep(300);
  for (const ch of "$x$") {
    await send("Input.insertText", { text: ch });
    await sleep(120);
  }
  await sleep(500);
  for (const ch of " 结束") await send("Input.insertText", { text: ch });
  await sleep(500);

  const stats = await evaluate(`(() => ({
    math: document.querySelectorAll(".tiku-editor .tiku-math-inline").length,
    text: document.querySelector(".tiku-editor").innerText,
    latex: [...document.querySelectorAll(".tiku-editor .tiku-math-inline")].map(e => e.dataset.latex),
  }))()`);
  console.log("输入结果:", JSON.stringify(stats));
  await shot("40-inputrule");

  if (stats.math !== 1) throw new Error("`$x$` 没有变成公式节点");
  if (stats.latex[0] !== "x") throw new Error("公式内容不对: " + stats.latex[0]);
  if (!stats.text.includes("增长率") || !stats.text.includes("结束")) {
    throw new Error("正文文字丢了: " + stats.text);
  }

  // 不保存，直接关掉弹窗
  await evaluate(`window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
  await sleep(500);
  if (logs.length) console.log("控制台日志:\n" + logs.join("\n"));
  else console.log("控制台无错误");
  ws.close();
}

main().catch((e) => {
  console.error("失败:", e.message);
  process.exit(1);
});
