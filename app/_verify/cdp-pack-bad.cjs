/** 被改过一字节的包：界面必须报「校验不通过」并且不动现有数据。 */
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
  await send("Runtime.enable");
  await send("Page.enable");
  await send("Page.reload", { ignoreCache: false });
  await sleep(3500);

  await evalJs(`(() => { const b=[...document.querySelectorAll("button")].find(n=>n.innerText.includes("数据与备份")); b?.click(); })()`);
  await sleep(1000);
  console.log("REFRESH:", await evalJs(`(() => { const b=[...document.querySelectorAll("button")].find(n=>n.innerText.trim()==="刷新"); b?.click(); return !!b; })()`));
  await sleep(1500);
  console.log("LIST:", await evalJs('JSON.stringify([...document.querySelectorAll("[data-pack-entry]")].map(e=>e.innerText.split("\\n")[0]))'));

  const clicked = await evalJs(`(() => {
    const row = [...document.querySelectorAll("[data-pack-entry]")].find(e => e.innerText.includes("broken"));
    if (!row) return "NO_ROW";
    row.querySelector("[data-pack-inspect]").click();
    return "OK";
  })()`);
  console.log("INSPECT BROKEN:", clicked);
  await sleep(1500);
  console.log("CONFIRM SHOWN:", await evalJs('!!document.querySelector("[data-pack-confirm]")'));
  console.log("NOTICE:", await evalJs('document.querySelector("[data-pack-notice]")?.innerText || ""'));

  // 检查过了（名字层面没问题），点确认导入 → 哈希校验必须拦住
  if (await evalJs('!!document.querySelector("[data-pack-confirm]")')) {
    await evalJs('document.querySelector("[data-pack-import-confirm]").click()');
    await sleep(2500);
  }
  console.log("NOTICE AFTER IMPORT:", await evalJs('document.querySelector("[data-pack-notice]")?.innerText || ""'));
  console.log("CARDS:", await evalJs('window.__TAURI_INTERNALS__.invoke("list_cards",{deckId:null,sort:"manual"}).then(a=>a.length)', true));
  const s = await send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync("66-pack-tampered.png", Buffer.from(s.result.data, "base64"));
  console.log("SHOT: 66-pack-tampered.png");
  ws.close();
})();
