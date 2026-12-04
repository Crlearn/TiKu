/**
 * P1-8：一张笔记两个模板 → 队列出两次、正反面各自渲染、评分互不影响。
 *
 * 前置：临时库已把 QA 题型改成「正向 / 反向」两个模板（prep 阶段用 Python 改的）。
 * 断言全部走 `review_queue` 的真实返回，界面只用来截图证明能渲染。
 */
const fs = require("fs");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const targets = await (await fetch("http://127.0.0.1:9222/json")).json();
  const t = targets.find((x) => x.type === "page") || targets[0];
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  let id = 0;
  const pending = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m);
      pending.delete(m.id);
    }
  };
  const send = (method, params = {}) => {
    const i = ++id;
    ws.send(JSON.stringify({ id: i, method, params }));
    return new Promise((r) => pending.set(i, r));
  };
  const ev = async (expression, awaitPromise = false) => {
    const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise });
    if (r.result.exceptionDetails) {
      throw new Error(
        JSON.stringify(r.result.exceptionDetails.exception?.description || r.result.exceptionDetails),
      );
    }
    return r.result.result.value;
  };
  const invoke = (cmd, args = {}) =>
    ev(`window.__TAURI_INTERNALS__.invoke(${JSON.stringify(cmd)}, ${JSON.stringify(args)})`, true);
  const shot = async (name) => {
    const s = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(name, Buffer.from(s.result.data, "base64"));
    console.log("SHOT:", name);
  };
  const assert = (ok, msg, extra) => {
    if (!ok) throw new Error(`断言失败：${msg}${extra ? " → " + JSON.stringify(extra) : ""}`);
    console.log("  ok:", msg);
  };

  await send("Runtime.enable");
  await send("Page.enable");
  await send("Page.reload", { ignoreCache: false });
  await sleep(4000);

  const notetypes = await invoke("list_notetypes");
  const qa = notetypes.find((n) => n.type === "QA");
  console.log("QA 模板:", JSON.stringify(qa.templates.map((x) => x.name)));
  assert(qa.templates.length === 2, "QA 题型有两个模板");

  // 造一个专用卡组，跑完删掉
  const decks = await invoke("list_decks");
  let deck = decks.find((d) => d.name === "模板序号验证");
  if (deck) await invoke("delete_deck", { id: deck.id });
  deck = await invoke("create_deck", { name: "模板序号验证", parentId: null });

  const cardId = await invoke("create_card", {
    deckId: deck.id,
    notetypeId: qa.id,
    fields: {
      问题: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "正向提问" }] }] },
      答案: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "反向提问" }] }] },
    },
    tags: [],
    config: {},
  });
  console.log("建卡:", cardId);

  const queue = await invoke("review_queue", { deckId: deck.id, mode: "new" });
  console.log("队列:", queue.map((q) => `ord=${q.template_ord} front=${q.front}`));
  assert(queue.length === 2, "一张笔记在队列里出现两次", queue.length);
  assert(
    queue.every((q) => q.card_id === cardId),
    "两条队列项指向同一张笔记",
  );

  const fwd = queue.find((q) => q.template_ord === 0);
  const rev = queue.find((q) => q.template_ord === 1);
  assert(!!fwd && !!rev, "模板序号是 0 和 1");
  assert(fwd.front.includes("正向提问"), "ord=0 用正向模板", fwd.front);
  assert(rev.front.includes("反向提问"), "ord=1 用反向模板", rev.front);
  assert(fwd.front !== rev.front, "正反面不同");

  // 评 ord=0，ord=1 必须还是新卡
  const out = await invoke("grade_review", {
    cardId,
    templateOrd: 0,
    clozeGid: -1,
    rating: "good",
    durationMs: 1200,
  });
  console.log("评分 ord=0 →", out.state, out.interval_label);

  const after = await invoke("review_queue", { deckId: deck.id, mode: "new" });
  assert(after.length === 1, "评完一个模板后只剩另一张", after.length);
  assert(after[0].template_ord === 1, "剩下的正是 ord=1");

  // 撤销也只能撤自己那一个
  const undone = await invoke("undo_grade", { cardId, templateOrd: 0, clozeGid: -1 });
  assert(!!undone, "ord=0 的评分能撤销");
  assert(undone.template_ord === 0, "撤销结果带回了对的模板序号");

  const restored = await invoke("review_queue", { deckId: deck.id, mode: "new" });
  assert(restored.length === 2, "撤销后两个模板都回到新卡", restored.length);

  // 截图：进复习界面看一眼真实渲染
  await invoke("review_queue", { deckId: deck.id, mode: "new" });
  await ev(`location.hash = ""`);
  await sleep(300);
  const nav = await ev(`(() => {
    const btn = [...document.querySelectorAll("button")].find(b => b.textContent.includes("模板序号验证"));
    if (btn) { btn.click(); return "clicked-deck"; }
    return "no-deck-button";
  })()`);
  console.log("导航:", nav);
  await sleep(800);
  await shot("90-v9-deck.png");

  // 清理
  await invoke("delete_card", { id: cardId });
  await invoke("delete_deck", { id: deck.id });
  console.log("已清理测试卡与卡组");

  ws.close();
  console.log("PASS");
})().catch((e) => {
  console.error("FAIL:", e.message);
  process.exit(1);
});
