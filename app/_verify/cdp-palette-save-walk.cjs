/** 自定义色板走查：编辑器字色与草稿画笔各存多个颜色 → 刷新恢复 → 上色/落笔 → 清理 */
const PORT = process.argv[2] || "9225";
const fs = require("fs");
const path = require("path");
const OUT = path.join(__dirname, ".");
const TEXT = "字体色板走查：目标文字";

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
    if (r.result?.exceptionDetails) throw new Error("EXPR " + expression + "\n" + JSON.stringify(r.result.exceptionDetails.exception?.description || r.result.exceptionDetails));
    return r.result?.result?.value;
  };
  const shot = async (name) => {
    const r = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(OUT, name), Buffer.from(r.result.data, "base64"));
    console.log(`  📸 ${name}`);
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const setColor = (selector, value) => ev(`(() => {
    const i = document.querySelector(${JSON.stringify(selector)});
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    set.call(i, ${JSON.stringify(value)});
    i.dispatchEvent(new Event("input", { bubbles: true }));
    i.dispatchEvent(new Event("change", { bubbles: true }));
    return i.value;
  })()`);
  const key = async (k, code, vk) => {
    await send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: k, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: k, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
  };
  const contextMenu = async (label) => {
    await ev(`(() => {
      const row = [...document.querySelectorAll("[data-card-id]")].find((e) => e.textContent.includes(${JSON.stringify(TEXT)}));
      if (!row) throw new Error("test card row not found");
      row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: row.getBoundingClientRect().x + 60, clientY: row.getBoundingClientRect().y + 10 }));
      return "ok";
    })()`);
    await sleep(400);
    await ev(`(() => {
      const b = [...document.querySelectorAll('[role="menuitem"]')].find((e) => e.textContent.trim() === ${JSON.stringify(label)});
      if (!b) throw new Error("menu item missing: " + ${JSON.stringify(label)});
      b.click(); return "ok";
    })()`);
    await sleep(850);
  };
  const closeModal = async () => {
    await ev(`(() => {
      const b = [...document.querySelectorAll("button")].find((e) => /取消|关闭/.test(e.textContent));
      b?.click(); return "ok";
    })()`);
    await sleep(350);
  };
  const openEditorPalette = async () => {
    if (!(await ev(`!!document.querySelector(".tiku-editor")`))) await contextMenu("编辑");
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
  };
  const readTextSaved = async () => ev(`[...document.querySelectorAll("[data-editor-color-saved]")].map((e) => e.getAttribute("data-editor-color-saved"))`);
  const readPenSaved = async () => ev(`[...document.querySelectorAll("[data-draft-color-saved]")].map((e) => e.getAttribute("data-draft-color-saved"))`);
  const editorColor = async () => ev(`(() => {
    const s = document.querySelector(".tiku-editor [data-tiku-color]");
    return s ? getComputedStyle(s).color : null;
  })()`);
  const draw = (y) => ev(`(() => {
    const c = document.querySelector("[data-draft-canvas]");
    c.setPointerCapture = () => {};
    const r = c.getBoundingClientRect();
    const pt = (lx, ly) => ({ x: r.x + lx / 900 * r.width, y: r.y + ly / 560 * r.height });
    const fire = (type, p) => c.dispatchEvent(new PointerEvent(type, {
      bubbles: true, cancelable: true, clientX: p.x, clientY: p.y,
      pointerId: 1, isPrimary: true, pointerType: "mouse",
    }));
    fire("pointerdown", pt(270, ${y}));
    fire("pointermove", pt(450, ${y}));
    fire("pointermove", pt(630, ${y}));
    fire("pointerup", pt(630, ${y}));
    return "ok";
  })()`);
  const sample = async (y) => ev(`(() => {
    const c = document.querySelector("[data-draft-canvas]");
    return Array.from(c.getContext("2d").getImageData(450, ${y}, 1, 1).data);
  })()`);
  const near = (rgb, target, tol = 34) => rgb && Math.abs(rgb[0] - target[0]) < tol && Math.abs(rgb[1] - target[1]) < tol && Math.abs(rgb[2] - target[2]) < tol && rgb[3] > 200;

  await send("Runtime.enable");
  await send("Page.enable");
  for (let i = 0; i < 40; i++) {
    if (await ev(`document.readyState === "complete" && !!document.querySelector("[data-card-id], #root")`)) break;
    await sleep(400);
  }

  const setup = await ev(`(async () => {
    const inv = (cmd, args) => window.__TAURI_INTERNALS__.invoke(cmd, args);
    const stale = await inv("list_cards", { deckId: null, tag: "色板走查", notetypeType: null, sort: null, includeChildren: false });
    for (const c of stale || []) await inv("delete_card", { id: c.card_id || c.id });
    const nts = await inv("list_notetypes", {});
    const kn = nts.find((n) => n.type === "KNOWLEDGE");
    const decks = await inv("list_decks", {});
    if (!kn || !decks[0]) return { err: "no notetype or deck" };
    const id = await inv("create_card", {
      deckId: decks[0].id, notetypeId: kn.id,
      fields: { "内容": ${JSON.stringify(TEXT + "材料：" + "增长率、比重、平均数。".repeat(12))} },
      tags: ["色板走查"],
      config: { questions: [{ kind: "CHOICE", fields: { 题干: "第1题？", 选项: "A. 甲\\nB. 乙", 答案: "A", 解析: "略" } }, { kind: "CHOICE", fields: { 题干: "第2题？", 选项: "A. 甲\\nB. 乙", 答案: "B", 解析: "略" } }] },
    });
    localStorage.removeItem("tiku.palette.text");
    localStorage.removeItem("tiku.palette.pen");
    localStorage.removeItem("tiku.draftPad.color");
    localStorage.removeItem("tiku.draftPad." + id);
    localStorage.setItem("tiku.materialMode", "quiz");
    return { id };
  })()`);
  console.log("1. 测试卡:", JSON.stringify(setup));
  if (setup.err) throw new Error(setup.err);
  const cardId = setup.id;
  await send("Page.reload", { ignoreCache: true });
  await sleep(2100);
  for (let i = 0; i < 30; i++) {
    if (await ev(`[...document.querySelectorAll("[data-card-id]")].some((e) => e.textContent.includes(${JSON.stringify(TEXT)}))`)) break;
    await sleep(300);
  }

  // 编辑器：连续存两个自选色
  await openEditorPalette();
  await setColor("[data-editor-color-custom]", "#123456");
  await sleep(250);
  const firstPaint = await editorColor();
  console.log("2. 自选色立即上色:", firstPaint);
  if (firstPaint !== "rgb(18, 52, 86)") throw new Error("custom color not applied in editor");
  await ev(`document.querySelector("[data-editor-color-save]").click()`);
  await sleep(200);
  await setColor("[data-editor-color-custom]", "#654321");
  await sleep(200);
  await ev(`document.querySelector("[data-editor-color-save]").click()`);
  await sleep(200);
  let savedText = await readTextSaved();
  console.log("3. 字色已存预设:", JSON.stringify(savedText));
  if (JSON.stringify(savedText) !== JSON.stringify(["#123456", "#654321"])) throw new Error("text palette did not save two colors");
  await shot("V-text-palette-saved.png");
  await closeModal();

  // 刷新后重开编辑，预设还在且点一下就能上色
  await send("Page.reload", { ignoreCache: true });
  await sleep(2100);
  for (let i = 0; i < 30; i++) {
    if (await ev(`[...document.querySelectorAll("[data-card-id]")].some((e) => e.textContent.includes(${JSON.stringify(TEXT)}))`)) break;
    await sleep(300);
  }
  await openEditorPalette();
  savedText = await readTextSaved();
  if (JSON.stringify(savedText) !== JSON.stringify(["#123456", "#654321"])) throw new Error("text palette lost after reload");
  await ev(`document.querySelector('[data-editor-color-saved="#123456"]').click()`);
  await sleep(300);
  const restoredPaint = await editorColor();
  console.log("4. 刷新后点已存色:", JSON.stringify(savedText), restoredPaint);
  if (restoredPaint !== "rgb(18, 52, 86)") throw new Error("saved text color not applied after reload");
  await closeModal();

  // 草稿：连续存两个自选色并落笔
  await contextMenu("立即练习");
  for (let i = 0; i < 25; i++) {
    if (await ev(`!!document.querySelector("[data-draft-toggle]")`)) break;
    await sleep(300);
  }
  await ev(`document.querySelector("[data-draft-toggle]").click()`);
  await sleep(400);
  await setColor("[data-draft-custom-color]", "#00aa88");
  await sleep(120);
  await ev(`document.querySelector("[data-draft-color-save]").click()`);
  await sleep(120);
  await setColor("[data-draft-custom-color]", "#ff6600");
  await sleep(120);
  await ev(`document.querySelector("[data-draft-color-save]").click()`);
  await sleep(120);
  let savedPen = await readPenSaved();
  console.log("5. 画笔已存预设:", JSON.stringify(savedPen));
  if (JSON.stringify(savedPen) !== JSON.stringify(["#00aa88", "#ff6600"])) throw new Error("pen palette did not save two colors");
  await ev(`document.querySelector('[data-draft-color-saved="#00aa88"]').click()`);
  await draw(224);
  await sleep(700);
  const painted = await sample(224);
  console.log("6. 已存画笔色落笔:", JSON.stringify(painted));
  if (!near(painted, [0, 170, 136])) throw new Error("saved pen color not painted");
  await shot("V-draft-palette-saved.png");

  // 刷新后预设与草稿都在
  await send("Page.reload", { ignoreCache: true });
  await sleep(2100);
  for (let i = 0; i < 30; i++) {
    if (await ev(`[...document.querySelectorAll("[data-card-id]")].some((e) => e.textContent.includes(${JSON.stringify(TEXT)}))`)) break;
    await sleep(300);
  }
  await contextMenu("立即练习");
  for (let i = 0; i < 25; i++) {
    if (await ev(`!!document.querySelector("[data-draft-toggle]")`)) break;
    await sleep(300);
  }
  await ev(`document.querySelector("[data-draft-toggle]").click()`);
  await sleep(450);
  savedPen = await readPenSaved();
  const restoredPixels = await sample(224);
  console.log("7. 刷新后画笔色板:", JSON.stringify(savedPen), "笔迹:", JSON.stringify(restoredPixels));
  if (JSON.stringify(savedPen) !== JSON.stringify(["#00aa88", "#ff6600"])) throw new Error("pen palette lost after reload");
  if (!near(restoredPixels, [0, 170, 136])) throw new Error("draft lost after reload");

  // 移除一个预设，确认只剩另一个
  await ev(`document.querySelector('[data-draft-color-remove="#00aa88"]').click()`);
  await sleep(200);
  const afterRemove = await readPenSaved();
  console.log("8. 移除一个画笔色:", JSON.stringify(afterRemove));
  if (JSON.stringify(afterRemove) !== JSON.stringify(["#ff6600"])) throw new Error("remove preset failed");

  await key("Escape", "Escape", 27);
  await sleep(300);
  await key("Escape", "Escape", 27);
  await sleep(300);
  const cleanup = await ev(`(async () => {
    const inv = (cmd, args) => window.__TAURI_INTERNALS__.invoke(cmd, args);
    await inv("delete_card", { id: ${JSON.stringify(cardId)} });
    localStorage.removeItem("tiku.palette.text");
    localStorage.removeItem("tiku.palette.pen");
    localStorage.removeItem("tiku.draftPad.color");
    localStorage.removeItem("tiku.draftPad." + ${JSON.stringify(cardId)});
    localStorage.removeItem("tiku.materialMode");
    return "ok";
  })()`);
  console.log("9. 清理:", cleanup);
  console.log("控制台错误:", errors.length ? JSON.stringify(errors) : "none");
  ws.close();
  console.log("PALETTE WALKTHROUGH DONE");
})().catch((e) => { console.error("失败:", e.message); process.exit(1); });
