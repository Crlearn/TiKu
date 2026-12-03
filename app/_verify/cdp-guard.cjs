/** 只读保护提示条自证：截图 + 打印 guard 状态与页面文本。 */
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
  await send("Runtime.enable");
  await send("Page.enable");
  await send("Page.reload", { ignoreCache: false });
  await sleep(4000);

  const banner = await send("Runtime.evaluate", {
    expression:
      'JSON.stringify({ has: !!document.querySelector("[data-guard-readonly]"), text: document.querySelector("[data-guard-readonly]")?.innerText || "", body: (document.body.innerText||"").slice(0,200) })',
    returnByValue: true,
  });
  console.log("BANNER:", banner.result.result.value);

  const state = await send("Runtime.evaluate", {
    expression:
      'window.__TAURI_INTERNALS__.invoke("db_guard_state").then(s=>JSON.stringify(s))',
    awaitPromise: true,
    returnByValue: true,
  });
  console.log("STATE:", state.result.result.value);

  const shot = await send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync("60-guard-readonly.png", Buffer.from(shot.result.data, "base64"));
  console.log("SHOT: 60-guard-readonly.png");
  ws.close();
})();
