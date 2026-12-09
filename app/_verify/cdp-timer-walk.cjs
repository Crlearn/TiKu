/**
 * 真机走查：做题计时器 / 题型预设 / 用时清单 / 举一反三。
 * 前置：隔离实例已起，CDP 在 9223。
 */
const fs = require("fs");
const path = require("path");
const PORT = process.argv[2] || "9223";
const OUT = __dirname;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
  const page = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
  if (!page) throw new Error("no page target");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error("ws err")); });

  let seq = 0;
  const pending = new Map();
  const logs = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    else if (m.method === "Runtime.exceptionThrown") logs.push("EXC " + (m.params.exceptionDetails?.exception?.description || JSON.stringify(m.params)));
    else if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") logs.push("ERR " + m.params.args.map((a) => a.value ?? a.description).join(" "));
  };
  const send = (method, params = {}, timeout = 6000) => {
    const id = ++seq;
    ws.send(JSON.stringify({ id, method, params }));
    return new Promise((r) => {
      const t = setTimeout(() => r({ __timeout: true }), timeout);
      pending.set(id, (m) => { clearTimeout(t); r(m); });
    });
  };
  const evaluate = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.__timeout) throw new Error("eval timeout: " + expression.slice(0, 80));
    if (r.result?.exceptionDetails) throw new Error("eval exc: " + JSON.stringify(r.result.exceptionDetails.exception?.description || r.result.exceptionDetails));
    return r.result?.result?.value;
  };
  const shot = async (name) => {
    const r = await send("Page.captureScreenshot", { format: "png" }, 8000);
    if (r.__timeout) throw new Error("shot timeout: " + name);
    fs.writeFileSync(path.join(OUT, name + ".png"), Buffer.from(r.result.data, "base64"));
    console.log("  shot:", name);
  };
  const waitFor = async (expr, label, timeout = 12000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      if (await evaluate(expr)) return true;
      await sleep(200);
    }
    throw new Error("等待超时: " + label);
  };
  const clickText = async (sel, text, exact = false) => evaluate(`(() => {
    const b = [...document.querySelectorAll(${JSON.stringify(sel)})].find(e => ${exact ? `e.textContent.trim() === ${JSON.stringify(text)}` : `e.textContent.includes(${JSON.stringify(text)})`});
    if (!b) return "no-" + ${JSON.stringify(text)};
    b.click(); return "ok";
  })()`);

  await send("Runtime.enable");
  await send("Page.enable");

  // ===== 准备：干净重载，打开计时开关（模拟用户在设置里点） =====
  console.log("[准备] 重载并打开计时开关");
  await send("Page.reload", { ignoreCache: true });
  await sleep(2200);
  await waitFor(`document.querySelectorAll("[data-card-id]").length > 0`, "卡片列表");

  const prefsBefore = await evaluate(`(() => { const p=JSON.parse(localStorage.getItem("tiku.timer")||"null"); return p; })()`);
  console.log("  原偏好:", JSON.stringify(prefsBefore));
  await evaluate(`(() => {
    const p = JSON.parse(localStorage.getItem("tiku.timer")||"{}");
    p.elapsed = true; p.countdown = true;
    p.presetSec = 30; p.byType = {};
    localStorage.setItem("tiku.timer", JSON.stringify(p));
    return "ok";
  })()`);
  // 刷新让 React 读到新偏好
  await send("Page.reload", { ignoreCache: true });
  await sleep(2200);
  await waitFor(`document.querySelectorAll("[data-card-id]").length > 0`, "卡片列表(刷新后)");

  // ===== 1) 计时器：进入复习，看顶栏两个读数 =====
  console.log("[1] 复习页计时器");
  await shot("T1-0-list");
  const opened = await evaluate(`(() => {
    const li = document.querySelector("[data-card-id]");
    if (!li) return "no-card";
    const r = li.getBoundingClientRect();
    li.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.left + 60, clientY: r.top + 18 }));
    return "ok";
  })()`);
  console.log("  右键卡片:", opened);
  await sleep(300);
  console.log("  点立即练习:", await clickText('[role="menuitem"]', "立即练习"));
  await waitFor(`!!document.querySelector(".tiku-content")`, "复习界面");
  await sleep(600);
  const timerText = await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.getAttribute("aria-label")==="切换倒计时预设");
    return b ? b.parentElement.textContent.trim() : "NO_TIMER";
  })()`);
  console.log("  顶栏计时读数:", JSON.stringify(timerText));
  await shot("T1-1-review-timer");
  await sleep(1200);
  const timerText2 = await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.getAttribute("aria-label")==="切换倒计时预设");
    return b ? b.parentElement.textContent.trim() : "NO_TIMER";
  })()`);
  console.log("  1.2秒后读数:", JSON.stringify(timerText2));
  await shot("T1-2-timer-ticking");

  // ===== 2) 齿轮点击循环切预设 =====
  console.log("[2] 齿轮点击循环切预设");
  const beforeGear = await evaluate(`(() => {
    const b=[...document.querySelectorAll("button")].find(e=>e.getAttribute("aria-label")==="切换倒计时预设");
    return b ? b.getAttribute("title") : "NO_GEAR";
  })()`);
  console.log("  点前 tooltip:", JSON.stringify(beforeGear));
  await evaluate(`(() => { const b=[...document.querySelectorAll("button")].find(e=>e.getAttribute("aria-label")==="切换倒计时预设"); if(b) b.click(); return "ok"; })()`);
  await sleep(300);
  const afterGear = await evaluate(`(() => {
    const b=[...document.querySelectorAll("button")].find(e=>e.getAttribute("aria-label")==="切换倒计时预设");
    return { title: b ? b.getAttribute("title") : "NO_GEAR", stored: JSON.parse(localStorage.getItem("tiku.timer")||"{}") };
  })()`);
  console.log("  点后 tooltip:", JSON.stringify(afterGear.title));
  console.log("  点后偏好:", JSON.stringify(afterGear.stored));
  await shot("T2-gear-cycled");

  // ===== 设置面板：按题型分设 =====
  console.log("[2b] 设置面板按题型分设");
  // 退出复习
  await evaluate(`window.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))`);
  await sleep(500);
  // 侧栏底部「设置」按钮
  console.log("  点设置:", await clickText("button", "设置", true));
  await sleep(500);
  const settingsVisible = await evaluate(`!!([...document.querySelectorAll("*")].some(e=>e.textContent.trim()==="做题计时"))`);
  console.log("  做题计时分组出现:", settingsVisible);
  await shot("T2b-settings-timer-group");
  // 找题型下拉
  const selects = await evaluate(`(() => [...document.querySelectorAll("select")].map(s=>({opts:[...s.options].map(o=>o.textContent.trim())})))()`);
  console.log("  设置里的下拉:", JSON.stringify(selects).slice(0, 600));
  // 关闭设置
  await evaluate(`window.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))`);
  await sleep(400);

  // ===== 3) 结束页用时清单 =====
  console.log("[3] 结束页用时清单");
  // 重新进入复习并快速评分几题
  await evaluate(`(() => { const li=document.querySelector("[data-card-id]"); if(!li) return "no"; const r=li.getBoundingClientRect(); li.dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,cancelable:true,clientX:r.left+60,clientY:r.top+18})); return "ok"; })()`);
  await sleep(250);
  await clickText('[role="menuitem"]', "立即练习");
  await waitFor(`!!document.querySelector(".tiku-content")`, "复习界面2");
  await sleep(400);
  // 显示答案 + 评分「良好」，做3题
  for (let i = 0; i < 3; i++) {
    const showAns = await clickText("button", "显示答案", true);
    await sleep(250);
    // 评分按钮文案探测
    if (i === 0) {
      const gradeBtns = await evaluate(`(() => [...document.querySelectorAll("button")].map(b=>b.textContent.trim()).filter(t=>t))()`);
      console.log("  评分按钮:", JSON.stringify(gradeBtns).slice(0, 400));
    }
    const graded = await clickText("button", "良好");
    if (graded !== "ok") await clickText("button", "好");
    await sleep(400);
    if (i === 2) break;
  }
  await sleep(600);
  const report = await evaluate(`(() => { const s=document.querySelector("[data-time-report]"); return s ? s.textContent.replace(/\\s+/g," ").trim().slice(0,400) : "NO_REPORT"; })()`);
  console.log("  用时清单:", JSON.stringify(report));
  await shot("T3-time-report");

  // ===== 4) 举一反三 =====
  console.log("[4] 举一反三右键菜单");
  await evaluate(`window.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))`);
  await sleep(500);
  // 找一张有标签的卡：data-card-id 元素里含 # 或标签色块
  const tagCard = await evaluate(`(() => {
    const lis=[...document.querySelectorAll("[data-card-id]")];
    const withTag=lis.find(li=>{
      const t=li.textContent||"";
      return /#{1}/.test(t) || li.querySelector('[class*="rounded-full"]');
    });
    const li = withTag || lis[0];
    if(!li) return {found:false};
    const r=li.getBoundingClientRect();
    li.dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,cancelable:true,clientX:r.left+60,clientY:r.top+18}));
    return {found:true, text:(li.textContent||"").replace(/\\s+/g," ").trim().slice(0,80)};
  })()`);
  console.log("  目标卡:", JSON.stringify(tagCard));
  await sleep(300);
  const menuItems = await evaluate(`(() => [...document.querySelectorAll('[role="menuitem"]')].map(e=>e.textContent.trim()))()`);
  console.log("  右键菜单项:", JSON.stringify(menuItems));
  await shot("T4-context-menu");

  console.log("--- 控制台错误 ---");
  console.log(logs.length ? logs.join("\n") : "无");
  ws.close();
}

main().catch((e) => { console.error("失败:", e.stack || e.message); process.exit(1); });
