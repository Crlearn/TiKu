/**
 * 补走查第 3 步：复习页走完一个小队列，到结束页看用时清单 + 导出按钮。
 * 用「立即练习」只练单张卡最容易走到结束页（1/1）。
 */
const fs = require("fs");
const path = require("path");
const PORT = process.argv[2] || "9223";
const OUT = __dirname;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
  const page = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error("ws err")); });
  let seq = 0; const pending = new Map(); const logs = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    else if (m.method === "Runtime.exceptionThrown") logs.push("EXC " + (m.params.exceptionDetails?.exception?.description || ""));
  };
  const send = (method, params = {}, timeout = 6000) => {
    const id = ++seq; ws.send(JSON.stringify({ id, method, params }));
    return new Promise((r) => { const t = setTimeout(() => r({ __timeout: true }), timeout); pending.set(id, (m) => { clearTimeout(t); r(m); }); });
  };
  const ev = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.__timeout) throw new Error("eval timeout");
    if (r.result?.exceptionDetails) throw new Error("eval exc " + JSON.stringify(r.result.exceptionDetails.exception?.description || r.result.exceptionDetails));
    return r.result?.result?.value;
  };
  const shot = async (name) => {
    const r = await send("Page.captureScreenshot", { format: "png" }, 8000);
    fs.writeFileSync(path.join(OUT, name + ".png"), Buffer.from(r.result.data, "base64"));
    console.log("  shot:", name);
  };
  const waitFor = async (expr, label, timeout = 12000) => {
    const t0 = Date.now(); while (Date.now() - t0 < timeout) { if (await ev(expr)) return; await sleep(200); }
    throw new Error("超时: " + label);
  };
  const clickText = (text, exact = false) => ev(`(() => {
    const b=[...document.querySelectorAll("button")].find(e=>${exact ? `e.textContent.trim()===${JSON.stringify(text)}` : `e.textContent.includes(${JSON.stringify(text)})`});
    if(!b) return "no-"+${JSON.stringify(text)}; b.click(); return "ok";
  })()`);

  await send("Runtime.enable"); await send("Page.enable");
  await send("Page.reload", { ignoreCache: true });
  await sleep(2200);
  await waitFor(`document.querySelectorAll("[data-card-id]").length>0`, "列表");

  // 单卡立即练习 → 1/1，评分一次就到结束页
  console.log("[准备] 单卡立即练习");
  await ev(`(() => { const li=document.querySelector("[data-card-id]"); const r=li.getBoundingClientRect(); li.dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,cancelable:true,clientX:r.left+60,clientY:r.top+18})); return "ok"; })()`);
  await sleep(300);
  console.log("  立即练习:", await clickText("立即练习"));
  await waitFor(`!!document.querySelector(".tiku-content")`, "复习页");
  await sleep(500);

  // 顶栏读数
  const timer = await ev(`(() => { const b=[...document.querySelectorAll("button")].find(e=>e.getAttribute("aria-label")==="切换倒计时预设"); return b?b.parentElement.textContent.trim():"NO"; })()`);
  console.log("  顶栏:", JSON.stringify(timer));

  // 翻面：看按钮文案
  console.log("  翻面前按钮:", JSON.stringify(await ev(`(() => [...document.querySelectorAll("button")].map(b=>b.textContent.trim()).filter(Boolean))()`)));
  const revealed = await ev(`(() => {
    const b=[...document.querySelectorAll("button")].find(e=>/查看答案|显示答案/.test(e.textContent.trim()));
    if(!b) return "no"; b.click(); return "ok";
  })()`);
  console.log("  翻面:", revealed);
  await sleep(500);
  await shot("T3-1-answered");

  // 评分按钮：打印候选后点「良好」/「好」
  const gradeBtns = await ev(`(() => [...document.querySelectorAll("button")].map(b=>b.textContent.trim()).filter(Boolean))()`);
  console.log("  评分按钮候选:", JSON.stringify(gradeBtns));
  let graded = "no";
  for (const t of ["记住", "模糊", "重来"]) {
    graded = await clickText(t, false);
    if (graded === "ok") { console.log("  点了评分:", t); break; }
  }
  await sleep(900);

  // 结束页
  const finished = await ev(`(() => {
    const s=document.querySelector("[data-time-report]");
    return s ? {report:s.textContent.replace(/\\s+/g," ").trim(), html:s.outerHTML.slice(0,600)} : {report:"NO_REPORT", body:document.body.textContent.replace(/\\s+/g," ").trim().slice(-300)};
  })()`);
  console.log("  结束页清单:", JSON.stringify(finished.report ?? finished).slice(0, 700));
  await shot("T3-2-finished-report");

  // 导出 Excel 按钮存在性
  const expBtn = await ev(`(() => { const s=document.querySelector("[data-time-report]"); if(!s) return "NO"; const b=[...s.querySelectorAll("button")].find(e=>e.textContent.includes("导出")); return b?{text:b.textContent.trim(),title:b.title,disabled:b.disabled}:"NO_BTN"; })()`);
  console.log("  导出按钮:", JSON.stringify(expBtn));

  console.log("--- 控制台错误 ---", logs.length ? logs.join("\n") : "无");
  ws.close();
}
main().catch((e) => { console.error("失败:", e.stack || e.message); process.exit(1); });
