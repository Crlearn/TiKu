/** .tiku 题库包自证：从界面导出 → 列表出现 → 检查 → 整库替换，并抓截图。 */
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
    if (m.id && p.has(m.id)) {
      p.get(m.id)(m);
      p.delete(m.id);
    }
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
  const clickBy = (sel) =>
    evalJs(
      `(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return "NO " + ${JSON.stringify(sel)}; el.click(); return "OK"; })()`,
    );
  const shot = async (name) => {
    const s = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(name, Buffer.from(s.result.data, "base64"));
    console.log("SHOT:", name);
  };
  await send("Runtime.enable");
  await send("Page.enable");
  await send("Page.reload", { ignoreCache: false });
  await sleep(3500);

  console.log("DIR:", await evalJs('window.__TAURI_INTERNALS__.invoke("data_dir_info").then(s=>s.path+" | "+s.source)', true));

  // 打开「数据与备份」
  const opened = await evalJs(`(() => {
    const nodes = [...document.querySelectorAll("button")];
    const b = nodes.find(n => n.innerText.trim().includes("数据与备份"));
    if (!b) return "NO_BUTTON";
    b.click();
    return "OK";
  })()`);
  console.log("OPEN MODAL:", opened);
  await sleep(1200);
  console.log("HAS PACK SECTION:", await evalJs('!!document.querySelector("[data-pack-section]")'));

  // 导出
  console.log("EXPORT CLICK:", await clickBy("[data-pack-export]"));
  await sleep(2500);
  console.log("EXPORT NOTICE:", await evalJs('document.querySelector("[data-pack-notice]")?.innerText || ""'));
  console.log("PACK LIST:", await evalJs('JSON.stringify([...document.querySelectorAll("[data-pack-entry]")].map(e=>e.innerText))'));
  await shot("63-pack-exported.png");

  // 检查并导入
  console.log("INSPECT CLICK:", await evalJs('(() => { const b = document.querySelector("[data-pack-inspect]"); if (!b) return "NO"; b.click(); return "OK"; })()'));
  await sleep(1500);
  console.log("CONFIRM TEXT:", await evalJs('document.querySelector("[data-pack-confirm]")?.innerText || ""'));
  await shot("64-pack-confirm.png");

  console.log("IMPORT CLICK:", await clickBy("[data-pack-import-confirm]"));
  await sleep(3000);
  console.log("IMPORT NOTICE:", await evalJs('document.querySelector("[data-pack-notice]")?.innerText || ""'));
  console.log("CARDS:", await evalJs('window.__TAURI_INTERNALS__.invoke("list_cards",{deckId:null,sort:"manual"}).then(a=>a.length)', true));
  await shot("65-pack-after-import.png");
  ws.close();
})();
