/**
 * 填空（cloze）的端到端验证：建卡 → 存库 → 复习，全程走真实界面。
 *
 * 跑法（先带调试端口起 dev）：
 *   WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9222 npm run tauri dev
 *   node _verify/cdp-cloze.cjs
 */

const fs = require("fs");
const path = require("path");

const OUT = path.join(__dirname);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CLOZE_NOTETYPE = "00000000-0000-0000-0000-000000000004";

async function main() {
  const targets = await (await fetch("http://127.0.0.1:9222/json")).json();
  const page = targets.find((t) => t.type === "page");
  if (!page) throw new Error("没找到页面 target");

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
      logs.push("EXC " + JSON.stringify(m.params.exceptionDetails?.exception?.description ?? m.params));
    } else if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") {
      logs.push("ERR " + m.params.args.map((a) => a.value ?? a.description).join(" "));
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
    if (r.result?.exceptionDetails) {
      throw new Error("eval failed: " + JSON.stringify(r.result.exceptionDetails.exception ?? r.result.exceptionDetails));
    }
    return r.result?.result?.value;
  };

  const shot = async (name) => {
    const r = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(OUT, name + ".png"), Buffer.from(r.result.data, "base64"));
    console.log("shot:", name);
  };

  const waitFor = async (expr, label, timeout = 15000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      if (await evaluate(expr)) return true;
      await sleep(200);
    }
    throw new Error("等待超时: " + label);
  };

  const VK = { Home: 36, End: 35, ArrowLeft: 37, ArrowRight: 39, Enter: 13 };
  const key = async (k, modifiers = 0) => {
    await send("Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key: k,
      code: k,
      windowsVirtualKeyCode: VK[k] ?? 0,
      modifiers,
    });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: k, code: k, modifiers });
    await sleep(150);
  };

  // 1) 选卡组 → 新建卡片
  await waitFor(`document.querySelectorAll("[data-card-id]").length > 0`, "卡片列表");
  const deckOk = await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim().startsWith("1130"));
    if (!b) return "no-deck";
    b.click();
    return "ok";
  })()`);
  if (deckOk !== "ok") throw new Error("找不到卡组 1130");
  await sleep(800);

  await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim() === "新建卡片");
    if (!b) return "no-btn";
    b.click();
    return "ok";
  })()`);
  await sleep(500);

  // 2) 类型切到「填空」
  const swapped = await evaluate(`(() => {
    const sel = document.querySelector("select");
    if (!sel) return "no-select";
    const set = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set;
    set.call(sel, ${JSON.stringify(CLOZE_NOTETYPE)});
    sel.dispatchEvent(new Event("change", { bubbles: true }));
    return "ok";
  })()`);
  if (swapped !== "ok") throw new Error("切换类型失败");
  await sleep(600);

  // 3) 点进编辑器后逐字输入，再用键盘选中「小于」
  const focused = await evaluate(`(() => {
    const el = document.querySelector(".tiku-editor");
    if (!el) return "no-editor";
    el.focus();
    const sel = window.getSelection();
    sel.selectAllChildren(el);
    sel.collapseToEnd();
    return "ok";
  })()`);
  if (focused !== "ok") throw new Error("找不到编辑器");
  await sleep(200);

  await evaluate(`(() => {
    const el = document.querySelector(".tiku-editor");
    el.focus();
    const sel = window.getSelection();
    sel.selectAllChildren(el);
    sel.collapseToEnd();
    return "ok";
  })()`);
  await send("Input.insertText", { text: "比重差小于增长率差" });
  await sleep(500);
  await shot("10-editor-typed");

  // 光标这时在末尾：Home → 右移 3 → 选中 2 个字（比重差|小于|增长率差）
  await key("Home");
  for (let i = 0; i < 3; i++) await key("ArrowRight");
  for (let i = 0; i < 2; i++) await key("ArrowRight", 8);
  await sleep(300);
  const picked = await evaluate(`window.getSelection().toString()`);
  console.log("选中的文字:", JSON.stringify(picked));
  if (picked !== "小于") throw new Error("选区不对，实际是: " + picked);

  const wrapped = await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => (e.title || "").startsWith("把选中的文字"));
    if (!b) return "no-btn";
    b.click();
    return "ok";
  })()`);
  if (wrapped !== "ok") throw new Error("找不到填空按钮");
  await sleep(500);
  await shot("11-editor-cloze");

  const clozeText = await evaluate(
    `[...document.querySelectorAll(".tiku-editor .tiku-cloze")].map(e => e.textContent).join("|")`,
  );
  console.log("编辑器里的填空内容:", JSON.stringify(clozeText));
  if (clozeText !== "小于1") throw new Error("填空没包住选中的字: " + clozeText);

  // 4) 保存
  await key("Enter", 2);
  await sleep(1500);
  const saved = await evaluate(`document.body.innerText.includes("卡片已保存")`);
  console.log("保存提示:", saved);
  await shot("12-list-after-save");

  // 5) 复习：正面该遮，背面该露
  const opened = await evaluate(`(() => {
    const li = [...document.querySelectorAll("[data-card-id]")].find(e => e.textContent.includes("比重差小于增长率差"));
    if (!li) return "no-card";
    const r = li.getBoundingClientRect();
    li.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.left + 60, clientY: r.top + 18 }));
    return "ok";
  })()`);
  if (opened !== "ok") throw new Error("列表里没找到新建的填空卡");
  await sleep(300);
  await evaluate(`(() => {
    const b = [...document.querySelectorAll('[role="menuitem"]')].find(e => e.textContent.includes("立即练习"));
    if (b) b.click();
  })()`);
  await waitFor(`!!document.querySelector(".tiku-content")`, "复习界面");
  await sleep(600);
  const front = await evaluate(`document.querySelector(".tiku-content")?.innerText`);
  await shot("13-cloze-front");

  await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim() === "显示答案");
    if (b) b.click();
  })()`);
  await sleep(600);
  const back = await evaluate(`[...document.querySelectorAll(".tiku-content")].map(e => e.innerText).join(" ||| ")`);
  await shot("14-cloze-back");

  console.log("正面:", JSON.stringify(front));
  console.log("背面:", JSON.stringify(back));

  if (logs.length) console.log("控制台日志:\n" + logs.join("\n"));
  else console.log("控制台无错误");

  ws.close();
}

main().catch((e) => {
  console.error("失败:", e.message);
  process.exit(1);
});
