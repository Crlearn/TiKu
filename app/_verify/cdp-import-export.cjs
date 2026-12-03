/** 在临时库 A 上从界面导出一份 JSON，供合并导入验证用。 */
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
  await sleep(3800);

  const cards = await evalJs('window.__TAURI_INTERNALS__.invoke("list_cards",{deckId:null,sort:"manual"}).then(a=>a.length)', true);
  console.log("A 卡数:", cards);
  const dir = await evalJs('window.__TAURI_INTERNALS__.invoke("default_backup_dir")', true);
  console.log("备份目录:", dir);

  // 直接调导出命令，走的是界面同一条后端路径
  const out = await evalJs(
    `window.__TAURI_INTERNALS__.invoke("export_data", {
       dir: ${JSON.stringify(dir)},
       format: "json",
       options: { includeTags: true, includeProgress: true, richText: true, includeAnalysis: true, includeSubdecks: true, answer: "split", choiceOrder: "keep", includeComments: true }
     }).then(r => JSON.stringify(r))`,
    true,
  );
  console.log("EXPORT:", out);
  ws.close();
})();
