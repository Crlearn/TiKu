/** 编辑器字体颜色走查：造卡 → 右键编辑 → 选中文字上色 → 保存 → 重开核对 DOM 与落库 → 清理 */
const PORT = process.argv[2] || "9225";
const fs = require("fs");
const path = require("path");
const OUT = path.join(__dirname, ".");
const TEXT = "字体颜色走查：目标文字";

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
  await send("Runtime.enable");
  await send("Page.enable");
  for (let i = 0; i < 40; i++) {
    if (await ev(`document.readyState === "complete" && !!document.querySelector("[data-card-id], #root")`)) break;
    await sleep(400);
  }

  const setup = await ev(`(async () => {
    const inv = (cmd, args) => window.__TAURI_INTERNALS__.invoke(cmd, args);
    const stale = await inv("list_cards", { deckId: null, tag: "字色走查", notetypeType: null, sort: null, includeChildren: false });
    for (const c of stale || []) await inv("delete_card", { id: c.card_id || c.id });
    const nts = await inv("list_notetypes", {});
    const kn = nts.find((n) => n.type === "KNOWLEDGE");
    const decks = await inv("list_decks", {});
    if (!kn || !decks[0]) return { err: "no notetype or deck" };
    const id = await inv("create_card", {
      deckId: decks[0].id, notetypeId: kn.id,
      fields: { "内容": ${JSON.stringify(TEXT)} }, tags: ["字色走查"], config: {},
    });
    return { id };
  })()`);
  console.log("1. 测试卡:", JSON.stringify(setup));
  if (setup.err) throw new Error(setup.err);
  const cardId = setup.id;

  const openEdit = async () => {
    await ev(`(() => {
      const row = [...document.querySelectorAll("[data-card-id]")].find((e) => e.textContent.includes(${JSON.stringify(TEXT)}));
      if (!row) throw new Error("card row not found");
      const r = row.getBoundingClientRect();
      row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.left + 60, clientY: r.top + 18 }));
      return "ok";
    })()`);
    await sleep(350);
    await ev(`(() => {
      const b = [...document.querySelectorAll('[role="menuitem"]')].find((e) => e.textContent.trim() === "编辑");
      if (!b) throw new Error("no edit item");
      b.click(); return "ok";
    })()`);
    await sleep(900);
  };
  await send("Page.reload", { ignoreCache: true });
  await sleep(2000);
  for (let i = 0; i < 30; i++) {
    if (await ev(`[...document.querySelectorAll("[data-card-id]")].some((e) => e.textContent.includes(${JSON.stringify(TEXT)}))`)) break;
    await sleep(300);
  }
  await openEdit();

  const before = await ev(`(() => {
    const ed = document.querySelector(".tiku-editor");
    return { editors: document.querySelectorAll(".tiku-editor").length, text: ed?.innerText || "", btn: !!document.querySelector("[data-editor-text-color]") };
  })()`);
  console.log("2. 编辑器与字色入口:", JSON.stringify(before));
  if (!before.btn || !before.text.includes("目标文字")) throw new Error("editor or color button missing");

  // 全选正文 → 打开色板 → 选朱砂
  await ev(`(() => {
    const ed = document.querySelector(".tiku-editor");
    ed.focus();
    const sel = window.getSelection();
    sel.selectAllChildren(ed);
    return "ok";
  })()`);
  await sleep(200);
  await ev(`document.querySelector("[data-editor-text-color]").click()`);
  await sleep(200);
  const palette = await ev(`(() => ({
    presets: document.querySelectorAll("[data-editor-color-preset]").length,
    custom: !!document.querySelector("[data-editor-color-custom]"),
  }))()`);
  console.log("3. 色板:", JSON.stringify(palette));
  if (palette.presets < 3 || !palette.custom) throw new Error("color palette incomplete");
  await shot("V-text-color-palette.png");

  await ev(`document.querySelector('[data-editor-color-preset="#b8452f"]').click()`);
  await sleep(400);
  const painted = await ev(`(() => {
    const spans = [...document.querySelectorAll(".tiku-editor [data-tiku-color]")];
    return spans.map((e) => ({ text: e.textContent, color: getComputedStyle(e).color }));
  })()`);
  console.log("4. 编辑器着色:", JSON.stringify(painted));
  if (!painted.length || painted[0].color !== "rgb(184, 69, 47)") throw new Error("color mark not rendered in editor");
  await shot("V-text-color-applied.png");

  // Ctrl+Enter 保存
  await key("Enter", "Enter", 13, 2);
  await sleep(1400);

  // 重开编辑，核对 mark 落库
  await ev(`(() => {
    const btn = [...document.querySelectorAll("button")].find((b) => b.textContent.includes("取消") || b.textContent.includes("关闭"));
    btn?.click(); return "ok";
  })()`);
  await sleep(400);
  await send("Page.reload", { ignoreCache: true });
  await sleep(2100);
  for (let i = 0; i < 30; i++) {
    if (await ev(`[...document.querySelectorAll("[data-card-id]")].some((e) => e.textContent.includes(${JSON.stringify(TEXT)}))`)) break;
    await sleep(300);
  }
  const listPaint = await ev(`(() => {
    const spans = [...document.querySelectorAll("[data-card-id] [style*='color']")];
    return spans.filter((e) => e.textContent.includes("字体颜色")).map((e) => getComputedStyle(e).color);
  })()`);
  console.log("5. 列表预览着色:", JSON.stringify(listPaint));
  await openEdit();
  const persisted = await ev(`(() => {
    const spans = [...document.querySelectorAll(".tiku-editor [data-tiku-color]")];
    return { count: spans.length, color: spans[0] ? getComputedStyle(spans[0]).color : null, attr: spans[0]?.getAttribute("data-tiku-color") };
  })()`);
  console.log("6. 重新打开后:", JSON.stringify(persisted));
  if (persisted.count < 1 || persisted.color !== "rgb(184, 69, 47)") throw new Error("color mark not persisted");
  await shot("V-text-color-persisted.png");

  // 复习页：后端 marker 里的 <color=#…> 也应渲染成对应字色
  await ev(`(() => {
    const row = [...document.querySelectorAll("[data-card-id]")].find((e) => e.textContent.includes(${JSON.stringify(TEXT)}));
    const r = row.getBoundingClientRect();
    row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.left + 60, clientY: r.top + 18 }));
    return "ok";
  })()`);
  await sleep(350);
  await ev(`(() => {
    const b = [...document.querySelectorAll('[role="menuitem"]')].find((e) => e.textContent.trim() === "立即练习");
    if (!b) throw new Error("no practice item");
    b.click(); return "ok";
  })()`);
  await sleep(900);
  const inReview = await ev(`(() => {
    const spans = [...document.querySelectorAll(".tiku-content span[style*='color']")];
    return spans.filter((e) => e.textContent.includes("字体颜色")).map((e) => getComputedStyle(e).color);
  })()`);
  console.log("7. 复习页着色:", JSON.stringify(inReview));
  if (!inReview.includes("rgb(184, 69, 47)")) throw new Error("color not rendered in review");
  await key("Escape", "Escape", 27);
  await sleep(400);

  // 关编辑 + 清理
  await ev(`(() => {
    const btn = [...document.querySelectorAll("button")].find((b) => b.textContent.includes("取消") || b.textContent.includes("关闭"));
    btn?.click(); return "ok";
  })()`);
  await sleep(300);
  const cleanup = await ev(`(async () => {
    const inv = (cmd, args) => window.__TAURI_INTERNALS__.invoke(cmd, args);
    await inv("delete_card", { id: ${JSON.stringify(cardId)} });
    return "ok";
  })()`);
  console.log("8. 清理:", cleanup);
  console.log("控制台错误:", errors.length ? JSON.stringify(errors) : "none");
  ws.close();
  console.log("TEXT COLOR WALKTHROUGH DONE");
})().catch((e) => { console.error("失败:", e.message); process.exit(1); });
