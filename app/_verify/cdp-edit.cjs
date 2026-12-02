/**
 * 编辑旧卡片（字段是字符串）→ 编辑器应把它解析成公式节点 → 输入 `$x$` 触发输入规则 → 保存成 doc。
 *   node _verify/cdp-edit.cjs
 */

const fs = require("fs");
const path = require("path");

const OUT = path.join(__dirname);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const VK = { End: 35, Enter: 13 };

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

  // 全部卡片里找那张旧公式卡，右键 → 编辑
  const opened = await evaluate(`(() => {
    const li = [...document.querySelectorAll("[data-card-id]")].find(e => e.textContent.includes("两期比重差的公式怎么写"));
    if (!li) return "no-card";
    const r = li.getBoundingClientRect();
    li.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.left + 60, clientY: r.top + 18 }));
    return "ok";
  })()`);
  if (opened !== "ok") throw new Error("没找到旧公式卡");
  await sleep(300);
  const clicked = await evaluate(`(() => {
    const b = [...document.querySelectorAll('[role="menuitem"]')].find(e => e.textContent.trim() === "编辑");
    if (!b) return "no-item";
    b.click();
    return "ok";
  })()`);
  if (clicked !== "ok") throw new Error("菜单里没有「编辑」");
  await sleep(1200);

  const stats = await evaluate(`(() => {
    const ed = document.querySelector(".tiku-editor");
    return {
      editors: document.querySelectorAll(".tiku-editor").length,
      math: document.querySelectorAll(".tiku-editor .tiku-math-inline, .tiku-editor .tiku-math-block").length,
      blocks: document.querySelectorAll(".tiku-editor .tiku-math-block").length,
      svgs: document.querySelectorAll(".tiku-editor svg").length,
      text: ed ? ed.innerText.slice(0, 60) : null,
    };
  })()`);
  console.log("旧卡片进编辑器:", JSON.stringify(stats));
  if (stats.math === 0) throw new Error("旧字符串没有解析成公式节点");
  await shot("30-edit-legacy");

  // 在第一段末尾输入 `$x$`，看输入规则是否落成公式节点
  await evaluate(`(() => {
    const ed = document.querySelector(".tiku-editor");
    ed.focus();
    const sel = window.getSelection();
    sel.selectAllChildren(ed);
    sel.collapseToEnd();
  })()`);
  await sleep(200);
  await send("Input.insertText", { text: " 公式测试 $x^2$ 结束" });
  await sleep(600);

  const after = await evaluate(`(() => ({
    math: document.querySelectorAll(".tiku-editor .tiku-math-inline").length,
    text: document.querySelector(".tiku-editor").innerText.slice(-30),
  }))()`);
  console.log("输入 $x^2$ 之后:", JSON.stringify(after));
  await shot("31-edit-inputrule");

  // Ctrl+Enter 保存
  await send("Input.dispatchKeyEvent", {
    type: "rawKeyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: VK.Enter, modifiers: 2,
  });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", modifiers: 2 });
  await sleep(1800);
  await shot("32-edit-saved");

  console.log("保存后提示:", await evaluate(`document.body.innerText.includes("卡片已更新")`));
  if (logs.length) console.log("控制台日志:\n" + logs.join("\n"));
  else console.log("控制台无错误");
  ws.close();
}

main().catch((e) => {
  console.error("失败:", e.message);
  process.exit(1);
});
