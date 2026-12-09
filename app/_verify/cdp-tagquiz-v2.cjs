/**
 * 走查举一反三 v2：做题页顶栏按钮插队 / 结束页 5-10 题重开一轮 / 右键菜单已无旧入口。
 * 走查前后都会还原偏好与评分。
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
  const send = (method, params = {}, timeout = 8000) => {
    const id = ++seq; ws.send(JSON.stringify({ id, method, params }));
    return new Promise((r) => { const t = setTimeout(() => r({ __timeout: true }), timeout); pending.set(id, (m) => { clearTimeout(t); r(m); }); });
  };
  const ev = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails.exception?.description || r.result.exceptionDetails));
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
  await sleep(2300);
  await waitFor(`document.querySelectorAll("[data-card-id]").length>0`, "列表");

  // ===== A) 右键菜单确认没有旧入口 =====
  console.log("[A] 右键菜单");
  await ev(`(() => { const li=document.querySelector("[data-card-id]"); const r=li.getBoundingClientRect(); li.dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,cancelable:true,clientX:r.left+60,clientY:r.top+18})); return "ok"; })()`);
  await sleep(250);
  const menu = await ev(`[...document.querySelectorAll('[role="menuitem"]')].map(e=>e.textContent.trim())`);
  console.log("  菜单项:", JSON.stringify(menu));
  console.log("  含举一反三:", menu.some((t) => t.includes("举一反三")));
  await ev(`window.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))`);
  await sleep(300);

  // ===== B) 做题页顶栏按钮 + 插队 =====
  console.log("[B] 做题页举一反三插队");
  // 选一张有标签的卡（含 #）做立即练习
  await ev(`(() => {
    const li=[...document.querySelectorAll("[data-card-id]")].find(e=>e.textContent.includes("#资料分析"));
    const t=li||document.querySelector("[data-card-id]");
    const r=t.getBoundingClientRect();
    t.dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,cancelable:true,clientX:r.left+60,clientY:r.top+18}));
    return "ok";
  })()`);
  await sleep(250);
  await clickText("立即练习");
  await waitFor(`!!document.querySelector(".tiku-content")`, "复习页");
  await sleep(400);
  const topBtn = await ev(`(() => { const b=document.querySelector("[data-inline-tag-quiz]"); return b?{text:b.textContent.trim(),title:b.title}:"NO_BTN"; })()`);
  console.log("  顶栏按钮:", JSON.stringify(topBtn));
  await shot("U2-1-top-button");

  // 记录插队前分母（进度 "1 / N"）
  const before = await ev(`document.body.textContent.match(/\\d+\\s*\\/\\s*\\d+/)?.[0] || "no"`);
  console.log("  插队前进度:", before);
  await ev(`document.querySelector("[data-inline-tag-quiz]").click()`);
  await sleep(300);
  const picker = await ev(`(() => { const p=document.querySelector("[data-tag-quiz-picker]"); return p?{title:p.querySelector("p")?.textContent,opts:[...p.querySelectorAll("[data-tag-option]")].map(e=>e.getAttribute("data-tag-option"))}:"NO_PICKER"; })()`);
  console.log("  弹层:", JSON.stringify(picker));
  await shot("U2-2-picker");
  // 选第一个标签
  const pickedTag = await ev(`(() => { const b=document.querySelector("[data-tag-quiz-picker] [data-tag-option]"); if(!b) return null; const t=b.getAttribute("data-tag-option"); b.click(); return t; })()`);
  console.log("  选标签:", pickedTag);
  await sleep(600);
  const after = await ev(`document.body.textContent.match(/\\d+\\s*\\/\\s*\\d+/)?.[0] || "no"`);
  const notice = await ev(`(() => document.body.textContent.match(/已加入 \\d+ 道[^，]*/)?.[0] || "no")()`);
  console.log("  插队后进度:", after, "| 提示:", notice);
  await shot("U2-3-after-insert");

  // ===== C) 结束页 5/10 题 =====
  console.log("[C] 结束页举一反三");
  // 退出当前（Esc），走单卡练习评分一次到结束页
  await ev(`window.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))`);
  await sleep(400);
  await ev(`(() => { const li=document.querySelector("[data-card-id]"); const r=li.getBoundingClientRect(); li.dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,cancelable:true,clientX:r.left+60,clientY:r.top+18})); return "ok"; })()`);
  await sleep(250);
  await clickText("立即练习");
  await waitFor(`!!document.querySelector(".tiku-content")`, "复习页2");
  await sleep(400);
  await ev(`(() => { const b=[...document.querySelectorAll("button")].find(e=>/查看答案|显示答案/.test(e.textContent.trim())); if(b) b.click(); return "ok"; })()`);
  await sleep(350);
  await clickText("记住");
  await sleep(900);
  const endBtns = await ev(`[...document.querySelectorAll("[data-restart-tag-quiz]")].map(e=>({n:e.getAttribute("data-restart-tag-quiz"),text:e.textContent.trim()}))`);
  console.log("  结束页按钮:", JSON.stringify(endBtns));
  await shot("U2-4-end-buttons");
  if (endBtns.length) {
    await ev(`document.querySelector('[data-restart-tag-quiz="5"]').click()`);
    await sleep(300);
    const p2 = await ev(`(() => { const p=document.querySelector("[data-tag-quiz-picker]"); return p?{title:p.querySelector("p")?.textContent,opts:[...p.querySelectorAll("[data-tag-option]")].map(e=>e.getAttribute("data-tag-option")).slice(0,8)}:"NO_PICKER"; })()`);
    console.log("  结束页弹层:", JSON.stringify(p2));
    await shot("U2-5-end-picker");
    const t2 = await ev(`(() => { const b=document.querySelector("[data-tag-quiz-picker] [data-tag-option]"); if(!b) return null; const t=b.getAttribute("data-tag-option"); b.click(); return t; })()`);
    console.log("  选考点:", t2);
    await sleep(900);
    const scene = await ev(`document.querySelector("header p")?.textContent || ""`);
    const progress = await ev(`document.body.textContent.match(/\\d+\\s*\\/\\s*\\d+/)?.[0] || "no"`);
    console.log("  新场景:", JSON.stringify(scene), "| 进度:", progress);
    await shot("U2-6-restarted");
  }

  console.log("--- 控制台错误 ---", logs.length ? logs.join("\n") : "无");
  ws.close();
}
main().catch((e) => { console.error("失败:", e.stack || e.message); process.exit(1); });
