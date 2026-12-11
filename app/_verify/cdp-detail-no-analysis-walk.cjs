/** 卡片详情走查：解析为空时整栏省略，不再显示「解析（这个字段是空的）」 */
const PORT = process.argv[2] || "9225";
const fs = require("fs");
const path = require("path");
const OUT = path.join(__dirname, ".");
const CONTENT = "空解析详情走查题干";
const TAG = "空解析详情走查";

(async () => {
  const t = (await (await fetch(`http://127.0.0.1:${PORT}/json`)).json()).find((x) => x.type === "page");
  if (!t) throw new Error("no page target");
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let s = 0;
  const pending = new Map();
  const errors = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    else if (m.method === "Runtime.exceptionThrown") errors.push(JSON.stringify(m.params.exceptionDetails?.exception?.description));
  };
  const send = (method, params = {}) => {
    const id = ++s;
    ws.send(JSON.stringify({ id, method, params }));
    return new Promise((r) => pending.set(id, r));
  };
  const ev = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails.exception?.description || r.result.exceptionDetails));
    return r.result?.result?.value;
  };
  const shot = async (name) => {
    const r = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(OUT, name), Buffer.from(r.result.data, "base64"));
    console.log(`  📸 ${name}`);
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  await send("Runtime.enable");
  await send("Page.enable");
  for (let i = 0; i < 40; i++) {
    if (await ev(`document.readyState === "complete" && !!document.querySelector("#root")`)) break;
    await sleep(400);
  }

  const setup = await ev(`(async () => {
    const inv = (cmd, args) => window.__TAURI_INTERNALS__.invoke(cmd, args);
    const stale = await inv("list_cards", { deckId: null, tag: ${JSON.stringify(TAG)}, notetypeType: null, sort: null, includeChildren: false });
    for (const c of stale || []) await inv("delete_card", { id: c.card_id || c.id });
    const nts = await inv("list_notetypes", {});
    const cloze = nts.find((n) => n.type === "CLOZE");
    const decks = await inv("list_decks", {});
    if (!cloze || !decks[0]) return { err: "missing notetype or deck" };
    const id = await inv("create_card", {
      deckId: decks[0].id, notetypeId: cloze.id,
      fields: { "内容": ${JSON.stringify(CONTENT)}, "解析": "" },
      tags: [${JSON.stringify(TAG)}], config: {},
    });
    return { id };
  })()`);
  console.log("1. 测试卡:", JSON.stringify(setup));
  if (setup.err) throw new Error(setup.err);

  await send("Page.reload", { ignoreCache: true });
  await sleep(2100);
  for (let i = 0; i < 30; i++) {
    if (await ev(`[...document.querySelectorAll("[data-card-id]")].some((e) => e.textContent.includes(${JSON.stringify(CONTENT)}))`)) break;
    await sleep(300);
  }
  await ev(`(() => {
    const row = [...document.querySelectorAll("[data-card-id]")].find((e) => e.textContent.includes(${JSON.stringify(CONTENT)}));
    if (!row) throw new Error("test card row not found");
    row.click();
    return "ok";
  })()`);
  await sleep(600);

  const detail = await ev(`(() => {
    const modal = document.querySelector("div.fixed.inset-0.z-50");
    return modal ? modal.innerText : null;
  })()`);
  console.log("2. 详情内容:", JSON.stringify(detail));
  if (!detail || !detail.includes(CONTENT)) throw new Error("detail modal not opened");
  // 标签名里也带「解析」两字，按独立一行判断字段标题
  if (/^解析$/m.test(detail) || detail.includes("这个字段是空的")) throw new Error("empty analysis still shown");
  await shot("V-detail-no-analysis.png");

  await ev(`(() => {
    const b = [...document.querySelectorAll("button")].find((e) => e.title === "关闭（Esc）");
    b?.click();
    return "ok";
  })()`);
  await sleep(300);
  const cleanup = await ev(`(async () => {
    const inv = (cmd, args) => window.__TAURI_INTERNALS__.invoke(cmd, args);
    await inv("delete_card", { id: ${JSON.stringify(setup.id)} });
    return "ok";
  })()`);
  console.log("3. 清理:", cleanup);
  console.log("控制台错误:", errors.length ? JSON.stringify(errors) : "none");
  ws.close();
  console.log("DETAIL NO-ANALYSIS WALKTHROUGH DONE");
})().catch((e) => { console.error("失败:", e.message); process.exit(1); });
