/**
 * 草稿板真机走查（材料模式三期）。
 * 造一张 KNOWLEDGE 测试卡 → 立即练习 → 展开草稿 → 画几笔 →
 * 验证 localStorage 按 card_id 存下 → 切卡再切回验证恢复 →
 * 清空验证 localStorage 被删 → 收尾删测试卡。
 */
const PORT = process.argv[2] || "9225";
const fs = require("fs");
const path = require("path");
const OUT = path.join(__dirname, ".");

const MATERIAL = "草稿走查材料：本章讲增长率与比重。";
const QUESTIONS = [
  { kind: "CHOICE", fields: { 题干: "增长率的公式是？", 选项: "A. 现期/基期-1\nB. 基期/现期", 答案: "A", 解析: "增长率=现期/基期-1" } },
];

(async () => {
  const t = (await (await fetch(`http://127.0.0.1:${PORT}/json`)).json()).find((x) => x.type === "page");
  if (!t) throw new Error("no page target");
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let s = 0;
  const pending = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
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

  for (let i = 0; i < 30; i++) {
    if (await ev(`document.readyState === "complete" && !!document.querySelector("[data-card-id], [data-deck-id], main, #root")`)) break;
    await sleep(400);
  }

  const setup = await ev(`(async () => {
    const inv = (cmd, args) => window.__TAURI_INTERNALS__.invoke(cmd, args);
    const nts = await inv("list_notetypes", {});
    const kn = nts.find((n) => n.type === "KNOWLEDGE");
    const decks = await inv("list_decks", {});
    const deck = decks[0];
    if (!kn || !deck) return { err: "no notetype or deck" };
    const id = await inv("create_card", {
      deckId: deck.id, notetypeId: kn.id,
      fields: { "内容": ${JSON.stringify(MATERIAL)} },
      tags: ["草稿测试"],
      config: { questions: ${JSON.stringify(QUESTIONS)} },
    });
    localStorage.setItem("tiku.materialMode", "quiz");
    return { id, deck: deck.name };
  })()`);
  console.log("1. 测试卡:", JSON.stringify(setup));
  if (setup.err) throw new Error(setup.err);
  const cardId = setup.id;

  await send("Page.reload", { ignoreCache: true });
  await sleep(2200);
  for (let i = 0; i < 30; i++) {
    if (await ev(`[...document.querySelectorAll("[data-card-id]")].some((e) => e.textContent.includes("草稿走查材料"))`)) break;
    await sleep(300);
  }

  // 进立即练习
  await ev(`(() => {
    const row = [...document.querySelectorAll("[data-card-id]")].find((e) => e.textContent.includes("草稿走查材料"));
    if (!row) throw new Error("test card row not found");
    row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: row.getBoundingClientRect().x + 60, clientY: row.getBoundingClientRect().y + 10 }));
    return "ok";
  })()`);
  await sleep(500);
  await ev(`(() => {
    const btn = [...document.querySelectorAll("button,[role=menuitem],div")].filter((e) => e.textContent.trim() === "立即练习" && e.offsetParent !== null).pop();
    if (!btn) throw new Error("no practice item");
    btn.click(); return "ok";
  })()`);
  await sleep(900);

  // 等草稿板
  for (let i = 0; i < 20; i++) {
    if (await ev(`!!document.querySelector("[data-draft-pad]")`)) break;
    await sleep(300);
  }
  const padPresent = await ev(`!!document.querySelector("[data-draft-toggle]")`);
  console.log("2. 草稿板出现:", padPresent);
  if (!padPresent) throw new Error("draft pad not present in material mode");

  // 展开 + 在 canvas 上画几笔（用 DOM 事件模拟 pointer）
  await ev(`document.querySelector("[data-draft-toggle]").click()`);
  await sleep(400);
  const box = await ev(`(() => {
    const c = document.querySelector("[data-draft-canvas]");
    const r = c.getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height };
  })()`);
  console.log("3. canvas 区域:", JSON.stringify(box));
  if (box.w < 10 || box.h < 10) throw new Error("canvas has no size");

  await ev(`(() => {
    const c = document.querySelector("[data-draft-canvas]");
    const r = c.getBoundingClientRect();
    const fire = (type, x, y) => c.dispatchEvent(new PointerEvent(type, {
      bubbles: true, cancelable: true,
      clientX: r.x + x, clientY: r.y + y, pointerId: 1, isPrimary: true,
    }));
    c.setPointerCapture = () => {};
    fire("pointerdown", r.width * 0.2, r.height * 0.3);
    fire("pointermove", r.width * 0.5, r.height * 0.5);
    fire("pointermove", r.width * 0.8, r.height * 0.4);
    fire("pointerup", r.width * 0.8, r.height * 0.4);
    return "ok";
  })()`);
  await sleep(700); // 等防抖 400ms 写盘
  const saved = await ev(`(() => {
    const raw = localStorage.getItem("tiku.draftPad." + ${JSON.stringify(cardId)});
    return { has: !!raw, len: raw?.length || 0, prefix: raw?.slice(0, 22) };
  })()`);
  console.log("4. localStorage 草稿:", JSON.stringify(saved));
  if (!saved.has || saved.len < 100 || !saved.prefix.startsWith("data:image/")) throw new Error("draft not saved to localStorage");
  const label = await ev(`document.querySelector("[data-draft-pad]").textContent.includes("已保存")`);
  console.log("   已保存徽标:", label);
  await shot("V-draft-drawn.png");

  // 切到别的卡再切回来：通过直接卸载/重挂载组件模拟（切卡会换 key）—这里
  // 用 reload 验证持久化更彻底：reload 后进同一张卡，草稿应恢复。
  await send("Page.reload", { ignoreCache: true });
  await sleep(2200);
  // 重新进练习
  await ev(`(() => {
    const row = [...document.querySelectorAll("[data-card-id]")].find((e) => e.textContent.includes("草稿走查材料"));
    if (!row) throw new Error("row gone after reload");
    row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: row.getBoundingClientRect().x + 60, clientY: row.getBoundingClientRect().y + 10 }));
    return "ok";
  })()`);
  await sleep(500);
  await ev(`(() => {
    const btn = [...document.querySelectorAll("button,[role=menuitem],div")].filter((e) => e.textContent.trim() === "立即练习" && e.offsetParent !== null).pop();
    btn?.click(); return "ok";
  })()`);
  await sleep(900);
  for (let i = 0; i < 20; i++) {
    if (await ev(`!!document.querySelector("[data-draft-canvas]")`)) break;
    await sleep(300);
  }
  await ev(`document.querySelector("[data-draft-toggle]")?.click()`);
  await sleep(500);
  const restored = await ev(`(() => {
    const c = document.querySelector("[data-draft-canvas]");
    const ctx = c.getContext("2d");
    const d = ctx.getImageData(0, 0, c.width, c.height).data;
    let painted = 0;
    for (let i = 3; i < d.length; i += 4) if (d[i] > 0) painted++;
    return painted;
  })()`);
  console.log("5. reload 后恢复的着色像素:", restored);
  if (restored < 100) throw new Error("draft not restored after reload");

  // 清空
  await ev(`document.querySelector("[data-draft-clear]").click()`);
  await sleep(300);
  const cleared = await ev(`!localStorage.getItem("tiku.draftPad." + ${JSON.stringify(cardId)})`);
  console.log("6. 清空后 localStorage 已删:", cleared);
  if (!cleared) throw new Error("clear did not remove localStorage draft");

  // 退出练习
  await ev(`window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
  await sleep(500);

  // 清理
  const cleanup = await ev(`(async () => {
    const inv = (cmd, args) => window.__TAURI_INTERNALS__.invoke(cmd, args);
    await inv("delete_card", { id: ${JSON.stringify(cardId)} });
    localStorage.removeItem("tiku.materialMode");
    localStorage.removeItem("tiku.draftPad." + ${JSON.stringify(cardId)});
    return "ok";
  })()`);
  console.log("7. 清理:", cleanup);
  const errors = await ev(`window.__tikuErrors ? JSON.stringify(window.__tikuErrors) : "none"`);
  console.log("控制台错误:", errors);
  ws.close();
  console.log("DRAFT WALKTHROUGH DONE");
})().catch((e) => { console.error("失败:", e.message); process.exit(1); });
