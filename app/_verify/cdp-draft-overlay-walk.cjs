/**
 * 草稿覆盖层真机走查：长材料卡 → 打开草稿 → 预设色/自选色绘制 →
 * 按钮/滚轮/方向键/双指切题 → Esc 只关草稿层 → 刷新恢复 → 清空 → 收尾删卡。
 */
const PORT = process.argv[2] || "9225";
const fs = require("fs");
const path = require("path");
const OUT = path.join(__dirname, ".");

const MATERIAL = [
  "草稿覆盖层走查材料：本章讲增长率、比重与平均数。",
  "增长率 = 现期 / 基期 - 1；隔年增长率按乘法叠加。",
  "比重 = 部分 / 整体；两期比重变化用百分点作差。",
  "平均数 = 总数 / 份数；混合平均用十字交叉。",
  "材料很长时，草稿不应把材料栏挤满，改为覆盖整页的纸面。",
].join("");
const QUESTIONS = [
  { kind: "CHOICE", fields: { 题干: "第1题：增长率公式是？", 选项: "A. 现期/基期-1\nB. 基期/现期", 答案: "A", 解析: "增长率=现期/基期-1" } },
  { kind: "CHOICE", fields: { 题干: "第2题：比重公式是？", 选项: "A. 部分/整体\nB. 整体/部分", 答案: "A", 解析: "比重=部分/整体" } },
  { kind: "CHOICE", fields: { 题干: "第3题：平均数公式是？", 选项: "A. 总数/份数\nB. 份数/总数", 答案: "A", 解析: "平均数=总数/份数" } },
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
  const position = async () => {
    const txt = await ev(`document.querySelector("[data-draft-position]")?.textContent || ""`);
    return txt.replace(/\s+/g, " ").trim();
  };
  const expectPos = async (n) => {
    const p = await position();
    console.log(`   题号: ${p}`);
    if (!p.includes(`${n} / 3`)) throw new Error(`expected question ${n}, got "${p}"`);
  };
  const key = async (k, code, vk) => {
    await send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: k, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: k, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
  };
  const swipe = async (next) => {
    // 双指中心左滑 → 下一题；右滑 → 上一题
    const a = next ? [400, 500] : [260, 360];
    const b = next ? [300, 400] : [360, 460];
    await send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: a[0], y: 420, id: 1 }, { x: a[1], y: 420, id: 2 }],
    });
    await send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x: b[0], y: 420, id: 1 }, { x: b[1], y: 420, id: 2 }],
    });
    await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  };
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
  const sample = async () => ev(`(() => {
    const c = document.querySelector("[data-draft-canvas]");
    const ctx = c.getContext("2d");
    const px = (x, y) => Array.from(ctx.getImageData(x, y, 1, 1).data);
    return { preset: px(450, 224), custom: px(450, 336) };
  })()`);

  await send("Runtime.enable");
  await send("Page.enable");

  for (let i = 0; i < 30; i++) {
    if (await ev(`document.readyState === "complete" && !!document.querySelector("[data-card-id], main, #root")`)) break;
    await sleep(400);
  }

  const setup = await ev(`(async () => {
    const inv = (cmd, args) => window.__TAURI_INTERNALS__.invoke(cmd, args);
    // 清掉上一轮失败可能留下的测试卡
    const stale = await inv("list_cards", { deckId: null, tag: "草稿覆盖层测试", notetypeType: null, sort: null, includeChildren: false });
    for (const c of stale || []) await inv("delete_card", { id: c.card_id || c.id });
    const nts = await inv("list_notetypes", {});
    const kn = nts.find((n) => n.type === "KNOWLEDGE");
    const decks = await inv("list_decks", {});
    const deck = decks[0];
    if (!kn || !deck) return { err: "no notetype or deck" };
    const id = await inv("create_card", {
      deckId: deck.id, notetypeId: kn.id,
      fields: { "内容": ${JSON.stringify(MATERIAL)} },
      tags: ["草稿覆盖层测试"],
      config: { questions: ${JSON.stringify(QUESTIONS)} },
    });
    localStorage.setItem("tiku.materialMode", "quiz");
    localStorage.removeItem("tiku.draftPad.color");
    localStorage.removeItem("tiku.draftPad." + id);
    return { id, deck: deck.name };
  })()`);
  console.log("1. 测试卡:", JSON.stringify(setup));
  if (setup.err) throw new Error(setup.err);
  const cardId = setup.id;

  await send("Page.reload", { ignoreCache: true });
  await sleep(2200);
  for (let i = 0; i < 30; i++) {
    if (await ev(`[...document.querySelectorAll("[data-card-id]")].some((e) => e.textContent.includes("草稿覆盖层走查材料"))`)) break;
    await sleep(300);
  }

  const enter = async () => {
    await ev(`(() => {
      const row = [...document.querySelectorAll("[data-card-id]")].find((e) => e.textContent.includes("草稿覆盖层走查材料"));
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
  };
  await enter();

  for (let i = 0; i < 20; i++) {
    if (await ev(`!!document.querySelector("[data-draft-toggle]")`)) break;
    await sleep(300);
  }
  if (!(await ev(`!!document.querySelector("[data-draft-toggle]")`))) throw new Error("draft entry not present");
  const materialBefore = await ev(`document.querySelector("[data-material-pane]").textContent.length`);
  console.log("2. 材料栏文字长度（不应再含大画布）:", materialBefore);

  // 打开覆盖层
  await ev(`document.querySelector("[data-draft-toggle]").click()`);
  await sleep(400);
  const box = await ev(`(() => {
    const o = document.querySelector("[data-draft-overlay]");
    const c = document.querySelector("[data-draft-canvas]");
    const a = o.getBoundingClientRect(), b = c.getBoundingClientRect();
    return { visible: !o.classList.contains("hidden"), overlay: [a.width, a.height], canvas: [b.width, b.height], viewport: [innerWidth, innerHeight] };
  })()`);
  console.log("3. 覆盖层:", JSON.stringify(box));
  if (!box.visible || Math.abs(box.overlay[0] - box.viewport[0]) > 2 || Math.abs(box.overlay[1] - box.viewport[1]) > 2) throw new Error("overlay is not full page");
  if (box.canvas[0] < 200 || box.canvas[1] < 120) throw new Error("canvas has no size");

  // 预设色：朱砂
  await ev(`document.querySelector('[data-draft-color="#b8452f"]').click()`);
  await draw(224);
  await sleep(80);
  // 自选色
  await ev(`(() => {
    const i = document.querySelector("[data-draft-custom-color]");
    // 用原型 setter 绕过 React 的 value tracker，否则 onChange 不触发
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    set.call(i, "#00aaff");
    i.dispatchEvent(new Event("input", { bubbles: true }));
    i.dispatchEvent(new Event("change", { bubbles: true }));
    return "ok";
  })()`);
  await sleep(200);
  await draw(336);
  await sleep(700); // 防抖写盘
  const colors = await sample();
  console.log("4. 颜色采样:", JSON.stringify(colors));
  const near = (rgb, target, tol = 34) => rgb && Math.abs(rgb[0] - target[0]) < tol && Math.abs(rgb[1] - target[1]) < tol && Math.abs(rgb[2] - target[2]) < tol && rgb[3] > 200;
  if (!near(colors.preset, [184, 69, 47])) throw new Error("preset color not painted");
  if (!near(colors.custom, [0, 170, 255])) throw new Error("custom color not painted");
  const pref = await ev(`localStorage.getItem("tiku.draftPad.color")`);
  console.log("   自选色已存偏好:", pref);
  if (pref !== "#00aaff") throw new Error("custom color not persisted");
  await shot("V-draft-overlay.png");

  // 按钮切题
  await ev(`document.querySelector("[data-draft-next]").click()`);
  await expectPos(2);
  await ev(`document.querySelector("[data-draft-prev]").click()`);
  await expectPos(1);

  // 滚轮切题（CDP 真实事件，含 260 ms 节流）
  await sleep(320);
  await ev(`document.querySelector("[data-draft-overlay]").dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 120 }))`);
  await expectPos(2);
  await sleep(320);
  await ev(`document.querySelector("[data-draft-overlay]").dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -120 }))`);
  await expectPos(1);

  // 方向键切题
  await key("ArrowRight", "ArrowRight", 39);
  await expectPos(2);
  await key("ArrowLeft", "ArrowLeft", 37);
  await expectPos(1);

  // 双指左右滑切题
  await swipe(true);
  await expectPos(2);
  await sleep(320);
  await swipe(false);
  await expectPos(1);

  // 切题后笔迹还在（同一张卡共用一张草稿）
  const afterSwipe = await sample();
  console.log("5. 切题后笔迹仍在:", JSON.stringify(afterSwipe));
  if (!near(afterSwipe.preset, [184, 69, 47])) throw new Error("draft lost after navigating");

  // Esc 只关草稿层，不退出练习
  await key("Escape", "Escape", 27);
  await sleep(350);
  const afterEsc = await ev(`(() => ({
    overlayHidden: document.querySelector("[data-draft-overlay]").classList.contains("hidden"),
    stillReviewing: !!document.querySelector("[data-material-question]"),
  }))()`);
  console.log("6. Esc 后:", JSON.stringify(afterEsc));
  if (!afterEsc.overlayHidden || !afterEsc.stillReviewing) throw new Error("Esc closed the review instead of the draft overlay");

  // 刷新后恢复（颜色偏好 + 草稿）
  await send("Page.reload", { ignoreCache: true });
  await sleep(2200);
  await enter();
  await ev(`document.querySelector("[data-draft-toggle]").click()`);
  await sleep(500);
  const restored = await sample();
  console.log("7. 刷新后恢复:", JSON.stringify(restored));
  const restoredPixels = await ev(`(() => {
    const c = document.querySelector("[data-draft-canvas]");
    const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
    let n = 0; for (let i = 3; i < d.length; i += 4) if (d[i] > 0) n++; return n;
  })()`);
  console.log("   着色像素:", restoredPixels);
  if (restoredPixels < 200 || !near(restored.preset, [184, 69, 47])) throw new Error("draft not restored after reload");
  const colorAfterReload = await ev(`document.querySelector('[data-draft-color="#00aaff"]') === null && document.querySelector("[data-draft-custom-color]").value`);
  console.log("   自选色跨刷新:", colorAfterReload);
  if (colorAfterReload !== "#00aaff") throw new Error("custom color not restored after reload");

  // 清空
  await ev(`document.querySelector("[data-draft-clear]").click()`);
  await sleep(300);
  const cleared = await ev(`(() => ({
    stored: !!localStorage.getItem("tiku.draftPad." + ${JSON.stringify(cardId)}),
    painted: (() => { const c = document.querySelector("[data-draft-canvas]"); const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data; let n=0; for (let i=3;i<d.length;i+=4) if(d[i]>0)n++; return n; })(),
  }))()`);
  console.log("8. 清空后:", JSON.stringify(cleared));
  if (cleared.stored || cleared.painted > 0) throw new Error("clear did not wipe draft");

  // 退出练习并清理
  await key("Escape", "Escape", 27);
  await sleep(350);
  const cleanup = await ev(`(async () => {
    const inv = (cmd, args) => window.__TAURI_INTERNALS__.invoke(cmd, args);
    await inv("delete_card", { id: ${JSON.stringify(cardId)} });
    localStorage.removeItem("tiku.materialMode");
    localStorage.removeItem("tiku.draftPad.color");
    localStorage.removeItem("tiku.draftPad." + ${JSON.stringify(cardId)});
    return "ok";
  })()`);
  console.log("9. 清理:", cleanup);
  const errors = await ev(`window.__tikuErrors ? JSON.stringify(window.__tikuErrors) : "none"`);
  console.log("控制台错误:", errors);
  ws.close();
  console.log("DRAFT OVERLAY WALKTHROUGH DONE");
})().catch((e) => { console.error("失败:", e.message); process.exit(1); });
