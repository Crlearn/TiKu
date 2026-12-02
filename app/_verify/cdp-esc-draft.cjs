/**
 * Escape 关闭 + 编辑自动保存 + 新建草稿 的端到端验证。
 *
 * 校验四件事：
 *   1. 编辑已有卡片：改内容后按 Escape = 保存并关闭（列表预览出现新内容）
 *   2. 新建卡片：输入后按 Escape = 存草稿关闭，重新打开自动恢复
 *   3. 新建卡片：点「取消」= 清草稿，重新打开为空
 *   4. 测完删掉测试卡
 *
 * 跑法（先带调试端口起 dev）：
 *   WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9222 npm run tauri dev
 *   node _verify/cdp-esc-draft.cjs
 */

const fs = require("fs");
const path = require("path");

const OUT = path.join(__dirname);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
      logs.push("ERR " + JSON.stringify(m.params.args.map((a) => ({ t: a.type, v: a.value, d: a.description }))));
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
  await sleep(3200);

  const evaluate = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.result?.exceptionDetails) {
      throw new Error("eval failed: " + JSON.stringify(r.result.exceptionDetails.exception ?? r.result.exceptionDetails));
    }
    return r.result?.result?.value;
  };

  const waitFor = async (expr, label, timeout = 15000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      if (await evaluate(expr)) return true;
      await sleep(200);
    }
    throw new Error("等待超时: " + label);
  };

  const VK = { Enter: 13, Escape: 27, a: 65 };
  const key = async (k, modifiers = 0) => {
    await send("Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key: k,
      code: k,
      windowsVirtualKeyCode: VK[k] ?? 0,
      modifiers,
    });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: k, code: k, modifiers });
    await sleep(120);
  };
  const type = async (text) => {
    await send("Input.insertText", { text });
    await sleep(180);
  };

  const KEY = "ESCDRAFTKEY";

  // 选卡组 + 建一张测试卡
  await waitFor(`document.querySelectorAll("[data-card-id]").length > 0`, "卡片列表");
  await evaluate(`(() => {
    const btns = [...document.querySelectorAll("aside nav button")];
    if (btns[2]) btns[2].click();
  })()`);
  await sleep(700);
  await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim() === "新建卡片");
    if (b) b.click();
  })()`);
  await waitFor(`!!document.querySelector(".tiku-editor")`, "建卡弹窗");
  await evaluate(`(() => {
    const el = document.querySelector(".tiku-editor");
    el.focus();
    const s = window.getSelection();
    s.selectAllChildren(el);
    s.collapseToEnd();
  })()`);
  await type(`${KEY} 原始`);
  await send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, modifiers: 2 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", modifiers: 2 });
  await sleep(1800);
  const built = await evaluate(`[...document.querySelectorAll("[data-card-id]")].some(e => e.textContent.includes("${KEY}"))`);
  console.log("建卡:", built);
  if (!built) throw new Error("测试卡没建成");

  // ---- 场景 1：编辑已有卡片，改内容后 Escape = 保存并关闭 ----
  await evaluate(`(() => {
    const li = [...document.querySelectorAll("[data-card-id]")].find(e => e.textContent.includes("${KEY}"));
    li.click();
  })()`);
  await waitFor(`!!document.querySelector(".tiku-content")`, "查看界面");
  await sleep(400);
  await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim() === "编辑");
    if (b) b.click();
  })()`);
  await waitFor(`!!document.querySelector(".tiku-editor")`, "编辑弹窗");
  await sleep(400);
  await evaluate(`(() => {
    const el = document.querySelector(".tiku-editor");
    el.focus();
    const s = window.getSelection();
    s.selectAllChildren(el);
    s.collapseToEnd();
  })()`);
  await type(` 已修改`);
  await key("Escape");
  await sleep(1500);
  const afterEdit = await evaluate(`(() => {
    const li = [...document.querySelectorAll("[data-card-id]")].find(e => e.textContent.includes("${KEY}"));
    return { closed: !document.querySelector(".tiku-editor"), text: li ? li.textContent.replace(/\\s+/g, " ").trim() : "no-card" };
  })()`);
  console.log("编辑后 Escape:", JSON.stringify(afterEdit));
  if (!afterEdit.closed) throw new Error("Escape 没关掉编辑弹窗");
  if (!afterEdit.text.includes("已修改")) throw new Error("编辑保存没生效，预览里没有「已修改」: " + afterEdit.text);

  // ---- 场景 2：新建输入后 Escape = 存草稿关闭，重新打开自动恢复 ----
  await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim() === "新建卡片");
    if (b) b.click();
  })()`);
  await waitFor(`!!document.querySelector(".tiku-editor")`, "第二次建卡弹窗");
  await evaluate(`(() => {
    const el = document.querySelector(".tiku-editor");
    el.focus();
    const s = window.getSelection();
    s.selectAllChildren(el);
    s.collapseToEnd();
  })()`);
  await type("草稿内容ABC");
  await key("Escape");
  await sleep(800);
  await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim() === "新建卡片");
    if (b) b.click();
  })()`);
  await waitFor(`!!document.querySelector(".tiku-editor")`, "第三次建卡弹窗（应恢复草稿）");
  await sleep(600);
  const restored = await evaluate(`(() => {
    const el = document.querySelector(".tiku-editor");
    return el ? el.textContent : "no-editor";
  })()`);
  console.log("草稿恢复:", JSON.stringify(restored));
  if (!restored.includes("草稿内容ABC")) throw new Error("草稿没恢复: " + JSON.stringify(restored));

  // ---- 场景 3：点「取消」= 清草稿，重新打开为空 ----
  await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim() === "取消");
    if (b) b.click();
  })()`);
  await sleep(800);
  await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim() === "新建卡片");
    if (b) b.click();
  })()`);
  await waitFor(`!!document.querySelector(".tiku-editor")`, "第四次建卡弹窗（应为空）");
  await sleep(600);
  const cleared = await evaluate(`(() => {
    const el = document.querySelector(".tiku-editor");
    return el ? el.textContent : "no-editor";
  })()`);
  console.log("取消后草稿已清:", JSON.stringify(cleared));
  if (cleared && cleared.trim() !== "") throw new Error("取消后草稿没清空: " + JSON.stringify(cleared));
  await key("Escape");
  await sleep(800);

  // ---- 清理：删测试卡 ----
  await evaluate(`(() => {
    const li = [...document.querySelectorAll("[data-card-id]")].find(e => e.textContent.includes("${KEY}"));
    if (!li) return;
    const r = li.getBoundingClientRect();
    li.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.left + 60, clientY: r.top + 18 }));
  })()`);
  await sleep(350);
  await evaluate(`(() => {
    const b = [...document.querySelectorAll('[role="menuitem"]')].find(e => e.textContent.includes("删除"));
    if (b) b.click();
  })()`);
  await sleep(500);
  await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].filter(e => e.textContent.trim() === "删除").pop();
    if (b) b.click();
  })()`);
  await sleep(1200);
  const gone = await evaluate(`[...document.querySelectorAll("[data-card-id]")].some(e => e.textContent.includes("${KEY}"))`);
  console.log("删除测试卡:", gone ? "还在" : "已删");

  if (logs.length) console.log("控制台异常:\n" + logs.join("\n"));
  console.log("全部通过");
  ws.close();
}

main().catch((e) => {
  console.error("FAILED:", e.message);
  process.exit(1);
});
