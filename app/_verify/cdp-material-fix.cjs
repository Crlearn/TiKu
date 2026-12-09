/** 验证 QA 答案与选择题独立解析两处修复，并清理所有测试卡。 */
const PORT = process.argv[2] || "9225";
const fs = require("fs");

(async () => {
  const t = (await (await fetch(`http://127.0.0.1:${PORT}/json`)).json()).find((x) => x.type === "page");
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((r) => ws.onopen = r);
  let s = 0;
  const p = new Map();
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && p.has(m.id)) { p.get(m.id)(m); p.delete(m.id); } };
  const send = (method, params = {}) => { const id = ++s; ws.send(JSON.stringify({ id, method, params })); return new Promise((r) => p.set(id, r)); };
  const ev = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails.exception?.description || r.result.exceptionDetails));
    return r.result?.result?.value;
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const ctx = (rowText) => `(() => {
    const row = [...document.querySelectorAll("[data-card-id]")].find((e) => e.textContent.includes(${JSON.stringify(rowText)}));
    if (!row) throw new Error("row not found: ${rowText}");
    row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: row.getBoundingClientRect().x + 60, clientY: row.getBoundingClientRect().y + 10 }));
    return "ok";
  })()`;
  const practice = `[...document.querySelectorAll("button, div")].filter((e) => e.textContent.trim() === "立即练习" && e.offsetParent !== null).pop()?.click(); "clicked"`;
  await send("Runtime.enable");
  await send("Page.enable");

  // 删掉第一次失败运行残留的卡
  console.log("删残留卡:", await ev(`(async () => {
    const inv = (c, a) => window.__TAURI_INTERNALS__.invoke(c, a);
    await inv("delete_card", { id: "4ff56275-5369-4599-9c32-77eed91ed1bf" });
    return "ok";
  })()`));

  // 造验证卡：Q1 选择（验证独立解析），Q2 问答（验证答案本体）
  const cardId = await ev(`(async () => {
    const inv = (c, a) => window.__TAURI_INTERNALS__.invoke(c, a);
    const nts = await inv("list_notetypes", {});
    const kn = nts.find((n) => n.type === "KNOWLEDGE");
    const decks = await inv("list_decks", {});
    return await inv("create_card", {
      deckId: decks[0].id, notetypeId: kn.id,
      fields: { "内容": "甲乙两车从 A 城到 B 城，甲车时速 90 公里，乙车时速 60 公里。" },
      tags: ["材料测试"],
      config: { questions: [
        { kind: "CHOICE", fields: { 题干: "甲车比乙车每小时快：", 选项: "A. 20 公里\\nB. 30 公里\\nC. 40 公里\\nD. 50 公里", 答案: "B", 解析: "90-60=30 公里。" } },
        { kind: "QA", fields: { 问题: "乙车时速是多少？", 答案: "60 公里。", 解析: "材料直读。" } },
      ] },
    });
  })()`);
  console.log("造验证卡:", cardId);
  await send("Page.reload", { ignoreCache: true });
  await sleep(2000);
  for (let i = 0; i < 25; i++) { if (await ev(`document.querySelectorAll("[data-card-id]").length > 0`)) break; await sleep(300); }
  await ev(ctx("甲乙两车"));
  await sleep(450);
  await ev(practice);
  await sleep(900);
  for (let i = 0; i < 20; i++) { if (await ev(`!!document.querySelector("[data-material-pane]")`)) break; await sleep(300); }

  // Q1 选 B 提交 → Q2 提交 → 整卷出答案
  await ev(`document.querySelector('[data-material-question="0"] [data-material-option="B"]')?.click()`);
  await sleep(100);
  await ev(`document.querySelector('[data-material-question="0"] [data-material-submit]')?.click()`);
  await sleep(200);
  await ev(`document.querySelector('[data-material-questions] [data-material-submit]')?.click()`);
  await sleep(400);
  const check = await ev(`(() => {
    const all = document.querySelector("[data-material-questions]").textContent;
    return {
      analysisSeparate: all.includes("90-60=30"),
      qaAnswer: all.includes("60 公里。"),
      badge: all.includes("答对"),
    };
  })()`);
  console.log("修复验证:", JSON.stringify(check));
  const shot = await send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync("D:/Develop/TiKu/app/_verify/M5-fix-verify.png", Buffer.from(shot.result.data, "base64"));
  console.log("  📸 M5-fix-verify.png");

  // 清理
  await ev(`window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
  await sleep(600);
  for (let i = 0; i < 20; i++) { if (await ev(`document.querySelectorAll("[data-card-id]").length > 0`)) break; await sleep(300); }
  await ev(`(async () => {
    const inv = (c, a) => window.__TAURI_INTERNALS__.invoke(c, a);
    await inv("delete_card", { id: ${JSON.stringify(cardId)} });
    localStorage.removeItem("tiku.materialMode");
    return "ok";
  })()`);
  await send("Page.reload", { ignoreCache: true });
  await sleep(2000);
  for (let i = 0; i < 25; i++) { if (await ev(`document.querySelectorAll("[data-card-id]").length > 0`)) break; await sleep(300); }
  const gone = await ev(`![...document.querySelectorAll("[data-card-id]")].some((e) => e.textContent.includes("甲乙两车") || e.textContent.includes("消费品零售总额"))`);
  console.log("测试卡全部清理:", gone);
  ws.close();
})().catch((e) => { console.error("失败:", e.message); process.exit(1); });
