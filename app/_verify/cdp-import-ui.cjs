/** 界面上完整走一遍：选文件 → 检查 → 确认合并 → 结果提示；再检查一次应显示「没有需要导入的」。 */
const fs = require("fs");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const t = (await (await fetch("http://127.0.0.1:9222/json")).json())[0];
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  let id = 0;
  const p = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && p.has(m.id)) { p.get(m.id)(m); p.delete(m.id); }
  };
  const send = (method, params = {}) => {
    const i = ++id;
    ws.send(JSON.stringify({ id: i, method, params }));
    return new Promise((r) => p.set(i, r));
  };
  const evalJs = async (expression, awaitPromise = false) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise, returnByValue: true });
    if (r.result.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails));
    return r.result.result.value;
  };
  const shot = async (name) => {
    const s = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(name, Buffer.from(s.result.data, "base64"));
    console.log("SHOT:", name);
  };
  await send("Runtime.enable");
  await send("Page.enable");
  await send("Page.reload", { ignoreCache: false });
  await sleep(3800);

  // 打开数据面板
  await evalJs(`(() => { const b=[...document.querySelectorAll("button")].find(n=>n.innerText.includes("数据与备份")); b.click(); })()`);
  await sleep(1200);

  // 选原版导出（不是 newdeck），点检查
  console.log("切到原版:", await evalJs(`(() => {
    const sel = document.querySelector("[data-import-select]");
    if (!sel) return "NO_SELECT";
    const opt = [...sel.options].find(o => o.text.includes("tiku-2"));
    if (!opt) return "NO_OPTION";
    sel.value = opt.value;
    sel.dispatchEvent(new Event("change", { bubbles: true }));
    return opt.text;
  })()`));
  await sleep(400);
  await evalJs('document.querySelector("[data-import-inspect]").click()');
  await sleep(2000);
  console.log("确认框:", (await evalJs('document.querySelector("[data-import-confirm]")?.innerText || ""')).slice(0, 200));
  await shot("68-import-plan.png");

  // 勾「保留两份」→ 数量应重算
  await evalJs('document.querySelector("[data-import-keep-dup]").click()');
  await sleep(2000);
  console.log("勾保留两份后:", (await evalJs('document.querySelector("[data-import-confirm]")?.innerText || ""')).slice(0, 120));
  // 取消勾选
  await evalJs('document.querySelector("[data-import-keep-dup]").click()');
  await sleep(2000);

  // 确认合并
  console.log("点确认:", await evalJs('(() => { const b=document.querySelector("[data-import-apply]"); if(!b) return "NO_BTN"; b.click(); return "OK"; })()'));
  await sleep(3000);
  console.log("结果:", await evalJs('document.querySelector("[data-import-notice]")?.innerText || ""'));
  console.log("卡数:", await evalJs('window.__TAURI_INTERNALS__.invoke("list_cards",{deckId:null,sort:"manual"}).then(a=>a.length)', true));
  await shot("69-import-done.png");

  // 再检查一次：应显示「没有需要导入的」
  await evalJs('document.querySelector("[data-import-inspect]").click()');
  await sleep(2000);
  console.log("二次检查:", (await evalJs('document.querySelector("[data-import-confirm]")?.innerText || ""')).slice(0, 160));
  await shot("70-import-nothing.png");

  ws.close();
})();
