/** 合并导入全链路：空库导入 → 再导一次全重复 → 新卡组版本新建卡组。 */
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
  const inv = (cmd, args) =>
    evalJs(
      `window.__TAURI_INTERNALS__.invoke(${JSON.stringify(cmd)}, ${JSON.stringify(args)})
        .then(r => JSON.stringify(r)).catch(e => "ERR " + e)`,
      true,
    );
  const shot = async (name) => {
    const s = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(name, Buffer.from(s.result.data, "base64"));
    console.log("SHOT:", name);
  };
  const count = () => inv("list_cards", { deckId: null, sort: "manual" }).then((s) => JSON.parse(s).length);

  await send("Runtime.enable");
  await send("Page.enable");
  await send("Page.reload", { ignoreCache: false });
  await sleep(3800);

  const dir = await evalJs('window.__TAURI_INTERNALS__.invoke("default_backup_dir")', true);
  const files = JSON.parse(await inv("list_export_files", { dir }));
  console.log("导出文件:", files.map((f) => f.name));
  const full = files.find((f) => f.name.includes("tiku-2")) || files[0];
  const newdeck = files.find((f) => f.name.includes("newdeck"));

  console.log("卡数(导入前):", await count());
  console.log("卡组数(导入前):", JSON.parse(await inv("list_decks")).length);

  // 1) 空库导入：应全部为新卡、卡组全部复用
  let pre = JSON.parse(await inv("inspect_import", { path: full.path, keepDuplicates: false }));
  console.log("预检1:", JSON.stringify({
    new: pre.plan.cardsNew, dup: pre.plan.cardsDuplicate,
    decksNew: pre.plan.decksNew, decksReused: pre.plan.decksReused,
    notesNew: pre.plan.notetypesNew, problems: pre.plan.problems, notes: pre.plan.notes,
  }));
  console.log("预检1 未写库，卡数仍:", await count());

  let out = JSON.parse(await inv("import_merge", { path: full.path, keepDuplicates: false }));
  console.log("导入1 报告:", JSON.stringify(out.report));
  console.log("卡数(导入后):", await count());

  // 2) 再导一次同一份：应全部重复且跳过
  pre = JSON.parse(await inv("inspect_import", { path: full.path, keepDuplicates: false }));
  console.log("预检2:", JSON.stringify({ new: pre.plan.cardsNew, dup: pre.plan.cardsDuplicate, decksNew: pre.plan.decksNew }));
  out = JSON.parse(await inv("import_merge", { path: full.path, keepDuplicates: false }));
  console.log("导入2 报告:", JSON.stringify(out.report));
  console.log("卡数(重复导入后):", await count());

  // 3) 勾「保留两份」：应再进一份
  out = JSON.parse(await inv("import_merge", { path: full.path, keepDuplicates: true }));
  console.log("导入3(保留两份) 报告:", JSON.stringify(out.report));
  console.log("卡数(保留两份后):", await count());

  // 4) 新卡组版本：应新建 1 个「外部导入」并全为新卡
  pre = JSON.parse(await inv("inspect_import", { path: newdeck.path, keepDuplicates: false }));
  console.log("预检4:", JSON.stringify({
    new: pre.plan.cardsNew, dup: pre.plan.cardsDuplicate,
    decksNew: pre.plan.decksNew, perDeck: pre.plan.perDeck.slice(0, 3),
  }));
  out = JSON.parse(await inv("import_merge", { path: newdeck.path, keepDuplicates: false }));
  console.log("导入4 报告:", JSON.stringify(out.report));
  console.log("卡数(最终):", await count(), "卡组数(最终):", JSON.parse(await inv("list_decks")).length);

  // 界面：打开数据面板截图
  await evalJs(`(() => { const b=[...document.querySelectorAll("button")].find(n=>n.innerText.includes("数据与备份")); b?.click(); })()`);
  await sleep(1200);
  console.log("导入段存在:", await evalJs('!!document.querySelector("[data-import-section]")'));
  await evalJs('(() => { const b=document.querySelector("[data-import-inspect]"); b?.click(); return !!b; })()');
  await sleep(2000);
  console.log("确认框:", (await evalJs('document.querySelector("[data-import-confirm]")?.innerText || ""')).slice(0, 300));
  await shot("67-import-confirm.png");

  ws.close();
})();
