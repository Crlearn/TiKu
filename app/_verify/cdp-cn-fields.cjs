/**
 * 字段名中文化 + Ctrl+Shift+C 挖空的端到端验证。
 *
 * 校验四件事：
 *   1. 建卡弹窗里的字段标签是中文（基础问答 = 问题/答案，填空 = 内容）
 *   2. 选中文字按 Ctrl+Shift+C 能包成填空节点
 *   3. 存库后列表预览取的是「内容」字段（不再是空）
 *   4. 复习正面遮挡、背面露出
 *
 * 跑法（先带调试端口起 dev）：
 *   node _verify/cdp-cn-fields.cjs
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

  // 1) 打开建卡弹窗，读字段标签（默认「基础问答」）
  await waitFor(`document.querySelectorAll("[data-card-id]").length > 0`, "卡片列表");
  await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim().startsWith("1130"));
    if (b) b.click();
  })()`);
  await sleep(600);
  await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim() === "新建卡片");
    if (b) b.click();
  })()`);
  await sleep(600);

  const labelsQA = await evaluate(
    `[...document.querySelectorAll("label")].map(e => e.textContent.trim()).filter(Boolean)`,
  );
  console.log("基础问答字段标签:", JSON.stringify(labelsQA));
  if (!labelsQA.includes("问题") || !labelsQA.includes("答案")) {
    throw new Error("字段名还没中文化: " + JSON.stringify(labelsQA));
  }
  await shot("50-modal-cn");

  // 2) 切到「填空」，标签应变成「内容」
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
  const labelsCloze = await evaluate(
    `[...document.querySelectorAll("label")].map(e => e.textContent.trim()).filter(Boolean)`,
  );
  console.log("填空字段标签:", JSON.stringify(labelsCloze));
  if (!labelsCloze.includes("内容")) throw new Error("填空字段名不对: " + JSON.stringify(labelsCloze));

  // 3) 输入正文，键盘选中「小于」，按 Ctrl+Shift+C 挖空
  await evaluate(`(() => {
    const el = document.querySelector(".tiku-editor");
    el.focus();
    const sel = window.getSelection();
    sel.selectAllChildren(el);
    sel.collapseToEnd();
  })()`);
  await send("Input.insertText", { text: "两期比重差小于增长率差" });
  await sleep(400);

  await key("Home");
  for (let i = 0; i < 5; i++) await key("ArrowRight");
  for (let i = 0; i < 2; i++) await key("ArrowRight", 8);
  await sleep(300);
  const picked = await evaluate(`window.getSelection().toString()`);
  console.log("选中的文字:", JSON.stringify(picked));
  if (picked !== "小于") throw new Error("选区不对，实际是: " + picked);

  // Ctrl(2) | Shift(8) = 10
  await send("Input.dispatchKeyEvent", {
    type: "rawKeyDown",
    key: "C",
    code: "KeyC",
    windowsVirtualKeyCode: 67,
    modifiers: 10,
  });
  await send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "C",
    code: "KeyC",
    windowsVirtualKeyCode: 67,
    modifiers: 10,
  });
  await sleep(500);

  const clozeText = await evaluate(
    `[...document.querySelectorAll(".tiku-editor .tiku-cloze")].map(e => e.textContent).join("|")`,
  );
  console.log("挖空结果:", JSON.stringify(clozeText));
  if (!clozeText.startsWith("小于")) throw new Error("Ctrl+Shift+C 没包成填空: " + clozeText);
  await shot("51-shortcut-cloze");

  // 4) 保存，看列表预览
  await key("Enter", 2);
  await sleep(1500);
  const preview = await evaluate(`(() => {
    const li = [...document.querySelectorAll("[data-card-id]")].find(e => e.textContent.includes("小于增长率差"));
    return li ? li.innerText.replace(/\\s+/g, " ").trim() : "no-card";
  })()`);
  console.log("列表预览:", JSON.stringify(preview));
  if (preview === "no-card") throw new Error("列表里没有新卡");
  if (preview.includes("内容")) throw new Error("预览还在显示字段名: " + preview);
  await shot("52-list-cn");

  // 5) 复习：正面遮，背面露
  await evaluate(`(() => {
    const li = [...document.querySelectorAll("[data-card-id]")].find(e => e.textContent.includes("小于增长率差"));
    const r = li.getBoundingClientRect();
    li.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.left + 60, clientY: r.top + 18 }));
  })()`);
  await sleep(300);
  await evaluate(`(() => {
    const b = [...document.querySelectorAll('[role="menuitem"]')].find(e => e.textContent.includes("立即练习"));
    if (b) b.click();
  })()`);
  await waitFor(`!!document.querySelector(".tiku-content")`, "复习界面");
  await sleep(600);
  const front = await evaluate(`document.querySelector(".tiku-content")?.innerText`);
  await shot("53-front-masked");

  await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim() === "显示答案");
    if (b) b.click();
  })()`);
  await sleep(600);
  const back = await evaluate(
    `[...document.querySelectorAll(".tiku-content")].map(e => e.innerText).join(" ||| ")`,
  );
  await shot("54-back-revealed");

  console.log("正面:", JSON.stringify(front));
  console.log("背面:", JSON.stringify(back));
  if (!front.includes("[…]")) throw new Error("正面没有遮挡: " + front);
  if (!back.includes("小于")) throw new Error("背面没露出答案: " + back);

  if (logs.length) console.log("控制台日志:\n" + logs.join("\n"));
  else console.log("控制台无错误");

  ws.close();
}

main().catch((e) => {
  console.error("失败:", e.message);
  process.exit(1);
});
