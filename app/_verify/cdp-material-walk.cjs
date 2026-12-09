/**
 * 材料模式（一期）真机走查。
 * 造一张 KNOWLEDGE 测试卡（材料 + 2 选择 + 1 问答）→ 立即练习 →
 * 做题模式逐题提交 → 出答案 → 评分 → 撤销；切背题模式点选项即判；
 * 窄屏折叠检查；收尾删测试卡（进回收站）+ 恢复偏好。
 */
const PORT = process.argv[2] || "9225";
const fs = require("fs");
const path = require("path");
const OUT = path.join(__dirname, ".");

const MATERIAL = [
  "2023 年某省社会消费品零售总额 4.2 万亿元，比上年增长 6.8%。",
  "其中，限额以上单位消费品零售额 1.6 万亿元，增长 4.5%。",
].join("\n");

const QUESTIONS = [
  {
    kind: "CHOICE",
    fields: {
      题干: "2023 年该省社会消费品零售总额比上年增长：",
      选项: "A. 4.2 万亿元\nB. 6.8%\nC. 4.5%\nD. 1.6 万亿元",
      答案: "B",
      解析: "增长率直接取材料：6.8%。",
    },
  },
  {
    kind: "CHOICE",
    fields: {
      题干: "限额以上单位消费品零售额占社会消费品零售总额的比重约为：",
      选项: "A. 25%\nB. 32%\nC. 38%\nD. 45%",
      答案: "C",
      解析: "1.6 / 4.2 ≈ 38%。",
    },
  },
  {
    kind: "QA",
    fields: {
      问题: "简述：材料中增速更快的部分是哪一项？",
      答案: "整体增速 6.8% 高于限上 4.5%，整体更快。",
      解析: "两个增速直接对比。",
    },
  },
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
    if (r.result?.exceptionDetails) {
      throw new Error(JSON.stringify(r.result.exceptionDetails.exception?.description || r.result.exceptionDetails));
    }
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

  // ---------- 0. 等应用就绪 ----------
  for (let i = 0; i < 30; i++) {
    if (await ev(`document.readyState === "complete" && !!document.querySelector("[data-card-id], [data-deck-id], main, #root")`)) break;
    await sleep(400);
  }

  // ---------- 1. 造测试卡 ----------
  const setup = await ev(`(async () => {
    const inv = (cmd, args) => window.__TAURI_INTERNALS__.invoke(cmd, args);
    const nts = await inv("list_notetypes", {});
    const kn = nts.find((n) => n.type === "KNOWLEDGE");
    if (!kn) return { err: "no KNOWLEDGE notetype" };
    const decks = await inv("list_decks", {});
    const deck = decks[0];
    if (!deck) return { err: "no deck" };
    const id = await inv("create_card", {
      deckId: deck.id,
      notetypeId: kn.id,
      fields: { "内容": ${JSON.stringify(MATERIAL)} },
      tags: ["材料测试"],
      config: { questions: ${JSON.stringify(QUESTIONS)} },
    });
    return { id, deck: deck.name, nt: kn.name };
  })()`);
  console.log("1. 测试卡:", JSON.stringify(setup));
  if (setup.err) throw new Error(setup.err);
  const cardId = setup.id;

  // 刷新让列表出现新卡
  await send("Page.reload", { ignoreCache: true });
  await sleep(2200);
  for (let i = 0; i < 30; i++) {
    if (await ev(`document.querySelectorAll("[data-card-id]").length > 0`)) break;
    await sleep(300);
  }

  // ---------- 2. 右键 → 立即练习 ----------
  await ev(`(() => {
    const row = [...document.querySelectorAll("[data-card-id]")].find((e) => e.textContent.includes("消费品零售总额"));
    if (!row) throw new Error("test card row not found");
    row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: row.getBoundingClientRect().x + 60, clientY: row.getBoundingClientRect().y + 10 }));
    return "ok";
  })()`);
  await sleep(500);
  const practice = await ev(`(() => {
    const btn = [...document.querySelectorAll("button, [role=menuitem], div")].filter((e) => e.textContent.trim() === "立即练习" && e.offsetParent !== null).pop();
    if (!btn) return "no-item";
    btn.click();
    return "ok";
  })()`);
  console.log("2. 立即练习:", practice);
  if (practice !== "ok") throw new Error("cannot enter practice");
  await sleep(900);

  // ---------- 3. 材料模式出现，整卡翻面被禁 ----------
  for (let i = 0; i < 20; i++) {
    if (await ev(`!!document.querySelector("[data-material-pane]")`)) break;
    await sleep(300);
  }
  const state1 = await ev(`(() => {
    const pane = document.querySelector("[data-material-pane]");
    const pills = document.querySelectorAll("[data-material-pills] [data-material-pill]").length;
    const showAnswerBtn = [...document.querySelectorAll("footer button")].some((b) => b.textContent.trim() === "显示答案");
    const footerHint = document.querySelector("footer .border-dashed")?.textContent ?? null;
    return {
      materialHasText: (pane?.textContent ?? "").includes("消费品零售总额"),
      pills,
      showAnswerBtn,
      footerHint,
    };
  })()`);
  console.log("3. 材料模式:", JSON.stringify(state1));
  await shot("M1-material-mode.png");

  // 点卡片主体不应翻面
  await ev(`document.querySelector("[data-material-pane]").closest("div.rounded-xl")?.click()`);
  await sleep(300);
  const notFlipped = await ev(`!document.querySelector("footer .border-dashed") === false`);
  console.log("   点卡片不翻面(评分栏未出现):", notFlipped);

  // ---------- 4. 做题模式逐题提交 ----------
  await ev(`(() => {
    document.querySelector('[data-material-question="0"] [data-material-option="B"]')?.click();
    return "picked";
  })()`);
  await sleep(120);
  await ev(`document.querySelector('[data-material-question="0"] [data-material-submit]')?.click()`);
  await sleep(250);
  const focusAfterQ1 = await ev(`document.querySelector("[data-material-questions] [data-material-question]")?.getAttribute("data-material-question")`);
  console.log("4. 提交Q1后聚焦:", focusAfterQ1);
  // Q2 选 C 提交；Q3（问答）直接提交
  await ev(`document.querySelector('[data-material-question="1"] [data-material-option="C"]')?.click()`);
  await sleep(120);
  await ev(`document.querySelector('[data-material-question="1"] [data-material-submit]')?.click()`);
  await sleep(250);
  await ev(`document.querySelector('[data-material-question="2"] [data-material-submit]')?.click()`);
  await sleep(400);
  const state2 = await ev(`(() => {
    const q = document.querySelector('[data-material-questions] [data-material-question="0"]')?.textContent ?? "";
    const gradeBtn = [...document.querySelectorAll("footer button")].some((b) => b.textContent.includes("记住"));
    return {
      revealed: gradeBtn,
      answerShown: q.includes("答案") && q.includes("6.8%"),
      badge: q.includes("答对") || q.includes("答错"),
    };
  })()`);
  console.log("5. 全部提交→出答案+评分栏:", JSON.stringify(state2));
  await shot("M2-quiz-revealed.png");

  // ---------- 6. 评分 → 撤销 ----------
  await ev(`[...document.querySelectorAll("footer button")].find((b) => b.textContent.includes("记住"))?.click()`);
  await sleep(700);
  const finished = await ev(`!!document.querySelector("[data-undo-grade]")`);
  console.log("6. 进入结束页(可撤销):", finished);
  await ev(`document.querySelector("[data-undo-grade]")?.click()`);
  await sleep(600);
  await ev(`window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
  await sleep(700);

  // ---------- 7. 背题模式 ----------
  for (let i = 0; i < 20; i++) {
    if (await ev(`document.querySelectorAll("[data-card-id]").length > 0`)) break;
    await sleep(300);
  }
  await ev(`(() => {
    const row = [...document.querySelectorAll("[data-card-id]")].find((e) => e.textContent.includes("消费品零售总额"));
    row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: row.getBoundingClientRect().x + 60, clientY: row.getBoundingClientRect().y + 10 }));
    return "ok";
  })()`);
  await sleep(450);
  await ev(`[...document.querySelectorAll("button, [role=menuitem], div")].filter((e) => e.textContent.trim() === "立即练习" && e.offsetParent !== null).pop()?.click()`);
  await sleep(900);
  for (let i = 0; i < 20; i++) {
    if (await ev(`!!document.querySelector("[data-material-mode]")`)) break;
    await sleep(300);
  }
  await ev(`document.querySelector("[data-material-mode]")?.click()`);
  await sleep(200);
  const modeLabel = await ev(`document.querySelector("[data-material-mode]")?.textContent.trim()`);
  // 背题：点 B 立即判
  await ev(`document.querySelector('[data-material-question="0"] [data-material-option="B"]')?.click()`);
  await sleep(300);
  const recite = await ev(`(() => {
    const q = document.querySelector('[data-material-question="0"]');
    const answered = (q?.textContent ?? "").includes("答案");
    const hasCheck = !!q?.querySelector("svg.lucide-check") || (q?.textContent ?? "").includes("答对");
    const pills = document.querySelector('[data-material-pill="0"]')?.className ?? "";
    return { answered, hasCheck, pillGreen: pills.includes("#eaf3ef"), doneCount: document.body.textContent.match(/(\\d+) \\/ 3 已提交/)?.[1] };
  })()`);
  console.log("7. 背题模式:", modeLabel, JSON.stringify(recite));
  await shot("M3-recite-instant.png");
  await ev(`window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
  await sleep(700);

  // ---------- 8. 窄屏折叠 ----------
  await send("Emulation.setDeviceMetricsOverride", { width: 620, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(400);
  // 重新进入练习
  for (let i = 0; i < 20; i++) {
    if (await ev(`document.querySelectorAll("[data-card-id]").length > 0`)) break;
    await sleep(300);
  }
  await ev(`(() => {
    const row = [...document.querySelectorAll("[data-card-id]")].find((e) => e.textContent.includes("消费品零售总额"));
    row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: row.getBoundingClientRect().x + 60, clientY: row.getBoundingClientRect().y + 10 }));
  })()`);
  await sleep(450);
  await ev(`[...document.querySelectorAll("button, [role=menuitem], div")].filter((e) => e.textContent.trim() === "立即练习" && e.offsetParent !== null).pop()?.click()`);
  await sleep(900);
  const narrow = await ev(`(() => {
    const toggle = [...document.querySelectorAll("button")].find((b) => /查看材料|收起材料/.test(b.textContent) && b.offsetParent !== null);
    const paneHidden = (() => { const p = document.querySelector("[data-material-pane]"); return p ? getComputedStyle(p).display === "none" : false; })();
    return { toggleText: toggle?.textContent.trim() ?? null, paneHidden };
  })()`);
  console.log("8. 窄屏:", JSON.stringify(narrow));
  await shot("M4-narrow-collapsed.png");
  // 展开材料
  await ev(`[...document.querySelectorAll("button")].find((b) => b.textContent.includes("查看材料"))?.click()`);
  await sleep(300);
  const expanded = await ev(`(() => { const p = document.querySelector("[data-material-pane]"); return p ? getComputedStyle(p).display !== "none" : false; })()`);
  console.log("   展开材料:", expanded);
  await send("Emulation.clearDeviceMetricsOverride");
  await ev(`window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
  await sleep(700);

  // ---------- 9. 清理：删测试卡 + 恢复偏好 ----------
  for (let i = 0; i < 20; i++) {
    if (await ev(`document.querySelectorAll("[data-card-id]").length > 0`)) break;
    await sleep(300);
  }
  const cleanup = await ev(`(async () => {
    const inv = (cmd, args) => window.__TAURI_INTERNALS__.invoke(cmd, args);
    await inv("delete_card", { id: ${JSON.stringify(cardId)} });
    localStorage.removeItem("tiku.materialMode");
    return "ok";
  })()`);
  console.log("9. 清理:", cleanup);
  await send("Page.reload", { ignoreCache: true });
  await sleep(2000);
  const gone = await ev(`![...document.querySelectorAll("[data-card-id]")].some((e) => e.textContent.includes("消费品零售总额"))`);
  console.log("   测试卡已删(列表不可见):", gone);

  const errors = await ev(`window.__tikuErrors ? JSON.stringify(window.__tikuErrors) : "none"`);
  console.log("控制台错误:", errors);
  ws.close();
  console.log("WALKTHROUGH DONE");
})().catch((e) => { console.error("失败:", e.message); process.exit(1); });
