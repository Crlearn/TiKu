/** 只读保护下恢复备份：验证 unlock → 恢复 → 重查 这条链能跑通。 */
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
  await send("Runtime.enable");
  await send("Page.enable");
  await send("Page.reload", { ignoreCache: false });
  await sleep(4000);

  const before = await evalJs('window.__TAURI_INTERNALS__.invoke("db_guard_state").then(s=>JSON.stringify(s))', true);
  console.log("BEFORE:", before);

  const restored = await evalJs(
    `window.__TAURI_INTERNALS__.invoke("restore_backup", { path: "D:////Develop////TiKu////_tmp-guard////backups////tiku-20261202-171147" })
       .then(r => "OK " + JSON.stringify(r)).catch(e => "ERR " + e)`,
    true,
  );
  console.log("RESTORE:", restored);

  const after = await evalJs('window.__TAURI_INTERNALS__.invoke("db_guard_state").then(s=>JSON.stringify(s))', true);
  console.log("AFTER:", after);

  await send("Page.reload", { ignoreCache: false });
  await sleep(4000);
  const body = await evalJs('JSON.stringify({ guard: !!document.querySelector("[data-guard-readonly]"), text: (document.body.innerText||"").slice(0,120) })');
  console.log("UI:", body);

  const shot = await send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync("61-guard-after-restore.png", Buffer.from(shot.result.data, "base64"));
  ws.close();
})();
