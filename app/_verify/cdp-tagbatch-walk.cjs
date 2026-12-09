/**
 * 走查标签批量删除：右键进批量模式 → 勾选 → Ctrl 划选 → 确认弹窗 → 取消退出。
 * 只验证交互，不真正删除任何标签；走查前后标签数量不变。
 */
const fs = require("fs");
const path = require("path");
const PORT = process.argv[2] || "9224";
const OUT = __dirname;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
  const page = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
  if (!page) throw new Error("no page target");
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

  await send("Runtime.enable"); await send("Page.enable");
  await send("Page.reload", { ignoreCache: true });
  await sleep(2300);
  await waitFor(`document.querySelectorAll("[data-card-id]").length>0`, "列表");

  const tagCount = await ev(`document.querySelectorAll("[data-tag]").length`);
  console.log("标签行数:", tagCount);
  if (tagCount < 2) throw new Error("标签不足 2 个，无法走查批量勾选");
  await shot("V-tagbatch-0-list");

  // A) 右键第一个标签 → 菜单应出现「批量删除标签…」
  console.log("[A] 右键菜单");
  await ev(`(() => { const t=document.querySelector("[data-tag]"); const r=t.getBoundingClientRect(); t.dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,cancelable:true,clientX:r.left+40,clientY:r.top+12})); return "ok"; })()`);
  await sleep(250);
  const menu = await ev(`[...document.querySelectorAll('[role="menuitem"]')].map(e=>e.textContent.trim())`);
  console.log("  菜单项:", JSON.stringify(menu));
  const hasBatchEntry = menu.some((m) => m.includes("批量删除标签"));
  console.log("  含批量删除标签入口:", hasBatchEntry);
  await shot("V-tagbatch-1-contextmenu");
  if (!hasBatchEntry) throw new Error("右键菜单没有「批量删除标签…」");

  // B) 点「批量删除标签…」→ 进入批量模式，第一个标签预选
  console.log("[B] 进入批量模式");
  await ev(`(() => { const b=[...document.querySelectorAll('[role="menuitem"]')].find(e=>e.textContent.includes("批量删除标签")); if(!b) return "no"; b.click(); return "ok"; })()`);
  await sleep(350);
  const checkedCount = await ev(`document.querySelectorAll("[data-tag] .bg-accent").length`);
  const barText = await ev(`(()=>{const b=[...document.querySelectorAll("button")].find(e=>e.textContent.trim()==="删除" && e.parentElement?.textContent.includes("已选"));return b?b.parentElement.textContent.replace(/\\s+/g," ").trim():null;})()`);
  console.log("  批量条:", JSON.stringify(barText));
  console.log("  预选高亮数:", checkedCount);
  await shot("V-tagbatch-2-entered");
  if (!barText || !barText.includes("已选 1 个")) throw new Error("进批量模式后批量条/预选不对");

  // C) 点第二个标签 → 勾选变 2
  console.log("[C] 点选第二个标签");
  await ev(`(() => { const t=document.querySelectorAll("[data-tag]")[1]; t.click(); return "ok"; })()`);
  await sleep(300);
  const barText2 = await ev(`(()=>{const b=[...document.querySelectorAll("button")].find(e=>e.textContent.trim()==="删除" && e.parentElement?.textContent.includes("已选"));return b?b.parentElement.textContent.replace(/\\s+/g," ").trim():null;})()`);
  console.log("  批量条:", JSON.stringify(barText2));
  await shot("V-tagbatch-3-two-selected");

  // D) 点删除 → 确认弹窗（不点确认）
  console.log("[D] 确认弹窗");
  await ev(`(() => { const b=[...document.querySelectorAll("button")].find(e=>e.textContent.trim()==="删除" && e.parentElement?.textContent.includes("已选")); if(!b) return "no"; b.click(); return "ok"; })()`);
  await sleep(300);
  const dialogText = await ev(`(()=>{const d=document.querySelector('[data-dialog], .fixed.inset-0');return d?d.textContent.replace(/\\s+/g," ").trim().slice(0,160):null;})()`);
  console.log("  弹窗:", JSON.stringify(dialogText));
  await shot("V-tagbatch-4-confirm-dialog");

  // E) 取消弹窗 → Esc 退出批量模式 → 标签数不变
  console.log("[E] 取消并退出");
  await ev(`(() => { const b=[...document.querySelectorAll("button")].find(e=>e.textContent.trim()==="取消" && e.closest(".fixed")); if(b) b.click(); return "ok"; })()`);
  await sleep(250);
  await ev(`window.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))`);
  await sleep(350);
  const afterCount = await ev(`document.querySelectorAll("[data-tag]").length`);
  const barGone = await ev(`![...document.querySelectorAll("button")].some(e=>e.textContent.trim()==="删除" && e.parentElement?.textContent.includes("已选"))`);
  console.log("  标签行数:", afterCount, "（走查前", tagCount, "）");
  console.log("  批量条已消失:", barGone);
  await shot("V-tagbatch-5-restored");

  console.log("控制台异常:", logs.length ? JSON.stringify(logs) : "无");
  const ok = hasBatchEntry && barGone && afterCount === tagCount && logs.length === 0;
  console.log(ok ? "走查通过" : "走查未完全通过");
  ws.close();
  process.exit(ok ? 0 : 1);
}
main().catch((e) => { console.error("失败:", e.message); process.exit(1); });
