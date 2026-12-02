/**
 * 验「输入法/粘贴进来的 $x^2$ 存下去会变成公式」：
 * 用一整个 insertText 塞进去（不会触发 input rule），保存后列表预览应该排出公式。
 * 会真的建一张卡，脚本最后打印它的 id，由调用方从库里删掉。
 *   node _verify/cdp-typed-math.cjs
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

  await send("Runtime.enable");
  await send("Page.reload", { ignoreCache: true });
  await sleep(2500);

  await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim().startsWith("1130"));
    if (b) b.click();
  })()`);
  await sleep(900);
  await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim() === "新建卡片");
    if (b) b.click();
  })()`);
  await sleep(700);

  await evaluate(`document.querySelector(".tiku-editor").focus()`);
  await send("Input.insertText", { text: "公式测试 $x^2$ 结束" });
  await sleep(500);

  const inEditor = await evaluate(`({
    svg: document.querySelectorAll(".tiku-editor svg").length,
    text: document.querySelector(".tiku-editor").innerText,
  })`);
  console.log("编辑器里（还没保存）：", JSON.stringify(inEditor));

  // Ctrl+Enter 保存
  await send("Input.dispatchKeyEvent", {
    type: "rawKeyDown",
    key: "Enter",
    code: "Enter",
    windowsVirtualKeyCode: 13,
    modifiers: 2,
  });
  await send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "Enter",
    code: "Enter",
    windowsVirtualKeyCode: 13,
    modifiers: 2,
  });
  await sleep(1800);

  const row = await evaluate(`(() => {
    const li = [...document.querySelectorAll("[data-card-id]")].find(e => e.textContent.includes("公式测试"));
    if (!li) return "no-card";
    return { id: li.dataset.cardId, svg: li.querySelectorAll("svg").length, text: li.innerText.replace(/\\s+/g," ").trim() };
  })()`);
  console.log("列表里的新行：", JSON.stringify(row));
  const r = await send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(__dirname, "68-typed-math.png"), Buffer.from(r.result.data, "base64"));
  ws.close();
}

main().catch((e) => {
  console.error("FAILED", e.message);
  process.exit(1);
});
