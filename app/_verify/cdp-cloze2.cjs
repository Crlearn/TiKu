/**
 * 两填空组的卡：验证「一组一题」与提示遮挡。
 *   node _verify/cdp-cloze2.cjs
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

  const opened = await evaluate(`(() => {
    const li = [...document.querySelectorAll("[data-card-id]")].find(e => e.textContent.includes("两期比重差里"));
    if (!li) return "no-card";
    const r = li.getBoundingClientRect();
    li.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.left + 60, clientY: r.top + 18 }));
    return "ok";
  })()`);
  if (opened !== "ok") throw new Error("列表里没找到两组填空的演示卡");
  await sleep(300);
  await evaluate(`(() => {
    const b = [...document.querySelectorAll('[role="menuitem"]')].find(e => e.textContent.includes("立即练习"));
    if (b) b.click();
  })()`);
  await sleep(1200);

  const counter = async () => evaluate(`document.body.innerText.match(/\\d+ \\/ \\d+/)?.[0] ?? "?"`);
  const frontTexts = async () =>
    evaluate(`[...document.querySelectorAll(".tiku-content")].map(e => e.innerText).join(" ||| ")`);

  console.log("第 1 题:", await counter(), JSON.stringify(await frontTexts()));
  await shot("20-cloze-g1-front");

  await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim() === "显示答案");
    if (b) b.click();
  })()`);
  await sleep(600);
  console.log("第 1 题翻面:", JSON.stringify(await frontTexts()));
  await shot("21-cloze-g1-back");

  // 记「记住」，进入下一组
  await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.includes("记住"));
    if (b) b.click();
  })()`);
  await sleep(1200);
  console.log("第 2 题:", await counter(), JSON.stringify(await frontTexts()));
  await shot("22-cloze-g2-front");

  if (logs.length) console.log("控制台日志:\n" + logs.join("\n"));
  else console.log("控制台无错误");
  ws.close();
}

main().catch((e) => {
  console.error("失败:", e.message);
  process.exit(1);
});
