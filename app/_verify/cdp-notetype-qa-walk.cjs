/** 换题型走查：填空 → 问答，同名字段保留，改答案保存后解析不丢；顺带核对内置题型叫「问答」 */
const PORT = process.argv[2] || "9225";
const fs = require("fs");
const path = require("path");
const OUT = path.join(__dirname, ".");
const CONTENT = "2943 + 7142 + 2771 + 4210 = 17066";
const ANALYSIS = "1 5\n1 9\n 1 6\n+  0 6  //注意，是06，不是60，这个没进位\n-----------\n1 7 0 6 6";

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
  const key = async (k, code, vk, mods = 0) => {
    await send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: k, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers: mods });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: k, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers: mods });
  };
  const editorTexts = async () => ev(`[...document.querySelectorAll(".tiku-editor")].map((e) => e.innerText.trim())`);
  const openEdit = async () => {
    await ev(`(() => {
      const row = [...document.querySelectorAll("[data-card-id]")].find((e) => e.textContent.includes(${JSON.stringify(CONTENT)}));
      if (!row) throw new Error("test card row not found");
      row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: row.getBoundingClientRect().x + 60, clientY: row.getBoundingClientRect().y + 10 }));
      return "ok";
    })()`);
    await sleep(400);
    await ev(`(() => {
      const b = [...document.querySelectorAll('[role="menuitem"]')].find((e) => e.textContent.trim() === "编辑");
      if (!b) throw new Error("no edit item");
      b.click(); return "ok";
    })()`);
    await sleep(850);
  };

  await send("Runtime.enable");
  await send("Page.enable");
  for (let i = 0; i < 40; i++) {
    if (await ev(`document.readyState === "complete" && !!document.querySelector("[data-card-id], #root")`)) break;
    await sleep(400);
  }

  const setup = await ev(`(async () => {
    const inv = (cmd, args) => window.__TAURI_INTERNALS__.invoke(cmd, args);
    const stale = await inv("list_cards", { deckId: null, tag: "换题型走查", notetypeType: null, sort: null, includeChildren: false });
    for (const c of stale || []) await inv("delete_card", { id: c.card_id || c.id });
    const nts = await inv("list_notetypes", {});
    const cloze = nts.find((n) => n.type === "CLOZE");
    const qa = nts.find((n) => n.type === "QA");
    const decks = await inv("list_decks", {});
    if (!cloze || !qa || !decks[0]) return { err: "missing notetype or deck" };
    const id = await inv("create_card", {
      deckId: decks[0].id, notetypeId: cloze.id,
      fields: { "内容": ${JSON.stringify(CONTENT)}, "解析": ${JSON.stringify(ANALYSIS)} },
      tags: ["换题型走查"], config: {},
    });
    return { id, qaId: qa.id, qaName: qa.name, clozeName: cloze.name };
  })()`);
  console.log("1. 测试卡:", JSON.stringify(setup));
  if (setup.err) throw new Error(setup.err);
  if (setup.qaName !== "问答") throw new Error(`QA notetype name is "${setup.qaName}", expected 问答`);
  const cardId = setup.id;
  // 页面筛选栏也有 select，题型下拉框按「选项里有没有问答」来认，别抓错
  const typeSel = `[...document.querySelectorAll("select")].find((s) => [...s.options].some((o) => o.value === ${JSON.stringify(setup.qaId)}))`;

  await send("Page.reload", { ignoreCache: true });
  await sleep(2100);
  for (let i = 0; i < 30; i++) {
    if (await ev(`[...document.querySelectorAll("[data-card-id]")].some((e) => e.textContent.includes(${JSON.stringify(CONTENT)}))`)) break;
    await sleep(300);
  }
  await openEdit();
  const before = await ev(`(() => {
    const s = ${typeSel};
    return { type: s?.selectedOptions[0]?.textContent, editors: document.querySelectorAll(".tiku-editor").length };
  })()`);
  console.log("2. 换之前:", JSON.stringify(before));
  if (before.type !== setup.clozeName || before.editors !== 2) throw new Error("cloze editor not opened");

  // 切到问答：同名字段「解析」应原样留下，其余按顺序搬
  await ev(`(() => {
    const s = ${typeSel};
    const set = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set;
    set.call(s, ${JSON.stringify(setup.qaId)});
    s.dispatchEvent(new Event("change", { bubbles: true }));
    return s.value;
  })()`);
  await sleep(500);
  const afterSwitch = await editorTexts();
  const note = await ev(`document.body.innerText.includes("同名字段保留")`);
  console.log("3. 换之后字段:", JSON.stringify(afterSwitch), "提示:", note);
  if (!note) throw new Error("type note missing");
  if (!afterSwitch[0]?.includes("2943 + 7142")) throw new Error("问题字段没拿到原内容");
  if (afterSwitch[1] !== "") throw new Error("答案字段应为空，实际:" + afterSwitch[1]);
  if (!afterSwitch[2]?.includes("注意，是06")) throw new Error("同名字段「解析」没保留");

  // 答案改成 17066 后保存
  await ev(`(() => {
    const eds = [...document.querySelectorAll(".tiku-editor")];
    eds[1].focus();
    const sel = window.getSelection();
    sel.selectAllChildren(eds[1]);
    return "ok";
  })()`);
  await send("Input.insertText", { text: "17066" });
  await sleep(300);
  await key("Enter", "Enter", 13, 2);
  await sleep(1300);

  // 重开编辑核对落库
  await send("Page.reload", { ignoreCache: true });
  await sleep(2100);
  for (let i = 0; i < 30; i++) {
    if (await ev(`[...document.querySelectorAll("[data-card-id]")].some((e) => e.textContent.includes(${JSON.stringify(CONTENT)}))`)) break;
    await sleep(300);
  }
  await openEdit();
  const persisted = await editorTexts();
  const type = await ev(`(${typeSel})?.selectedOptions[0]?.textContent`);
  console.log("4. 保存后重开:", JSON.stringify(persisted), "类型:", type);
  if (type !== "问答") throw new Error("type name not applied");
  if (persisted[1] !== "17066") throw new Error("answer not saved");
  if (!persisted[2]?.includes("注意，是06")) throw new Error("analysis lost after save");
  await shot("V-notetype-qa.png");

  await ev(`(() => {
    const b = [...document.querySelectorAll("button")].find((e) => /关闭|取消/.test(e.textContent));
    b?.click(); return "ok";
  })()`);
  await sleep(300);
  const cleanup = await ev(`(async () => {
    const inv = (cmd, args) => window.__TAURI_INTERNALS__.invoke(cmd, args);
    await inv("delete_card", { id: ${JSON.stringify(cardId)} });
    return "ok";
  })()`);
  console.log("5. 清理:", cleanup);
  console.log("控制台错误:", errors.length ? JSON.stringify(errors) : "none");
  ws.close();
  console.log("NOTETYPE QA WALKTHROUGH DONE");
})().catch((e) => { console.error("失败:", e.message); process.exit(1); });
