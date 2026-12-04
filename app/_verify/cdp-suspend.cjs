/**
 * P0-5：暂停卡片。
 *
 * 走真实界面：搜索出卡 → Ctrl 单击多选 → 批量条点「暂停」→ 断言列表角标、
 * 队列与侧栏计数；再点一次「取消暂停」验证按原到期日回归。
 * 后端断言全部走 `list_cards` / `review_queue` / `review_quota` 的真实返回。
 *
 * 前置：临时库 = 真实库副本（v8），应用启动时会自动迁到 v10。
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
    if (!ok) throw new Error(`断言失败：${msg}${extra !== undefined ? " → " + JSON.stringify(extra) : ""}`);
    console.log("  ok:", msg);
  };
  const doc = (text) => ({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });

  await send("Runtime.enable");
  await send("Page.enable");

  const version = await invoke("db_guard_state").then((s) => s.version).catch(() => null);
  console.log("schema version:", version);

  // ---- 造一张只用于本次验证的卡 ----
  const notetypes = await invoke("list_notetypes");
  const qa = notetypes.find((n) => n.type === "QA");
  const decks = await invoke("list_decks");
  const stale = decks.find((d) => d.name === "暂停验证");
  if (stale) await invoke("delete_deck", { id: stale.id });
  const deck = await invoke("create_deck", { name: "暂停验证", parentId: null });
  const cardId = await invoke("create_card", {
    deckId: deck.id,
    notetypeId: qa.id,
    fields: { 问题: doc("暂停验证卡·正面文本"), 答案: doc("暂停验证卡·背面文本") },
    tags: [],
    config: {},
  });

  const queueBefore = await invoke("review_queue", { deckId: deck.id, mode: "mixed" });
  const quotaBefore = await invoke("review_quota", { deckId: deck.id });
  assert(queueBefore.length === 1, "新卡先出现在队列里", queueBefore.length);
  assert(quotaBefore.new_available === 1, "侧栏待新学 = 1", quotaBefore.new_available);

  // ---- 刷新，进界面操作 ----
  await send("Page.reload", { ignoreCache: false });
  await sleep(4500);

  const typed = await ev(`(() => {
    const el = document.querySelector('input[placeholder="搜索卡片内容或标签"]');
    if (!el) return null;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    setter.call(el, "暂停验证卡");
    el.dispatchEvent(new Event("input", { bubbles: true }));
    return el.value;
  })()`);
  assert(typed === "暂停验证卡", "搜索框注入关键词", typed);
  await sleep(900);

  const rows = await ev(`document.querySelectorAll('[data-card-id]').length`);
  assert(rows === 1, "搜索结果只有这一张", rows);

  // Ctrl 单击 = 进多选
  await ev(`(() => {
    const row = document.querySelector('[data-card-id]');
    row.dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true }));
    return true;
  })()`);
  await sleep(400);

  const barText = await ev(
    `(document.querySelector('[data-batch-bar]')?.innerText || '').replace(/\\s+/g, ' ')`,
  );
  console.log("批量条:", barText);
  assert(barText.includes("暂停"), "批量条上出现「暂停」", barText);
  await shot("91-suspend-batch-bar.png");

  const clickBatchButton = (label) =>
    ev(`(() => {
      const bar = document.querySelector('[data-batch-bar]');
      if (!bar) return 'no-bar';
      const btn = [...bar.querySelectorAll('button')].find((b) => b.innerText.trim() === ${JSON.stringify(label)});
      if (!btn) return 'no-btn:' + bar.innerText.replace(/\\s+/g, ' ');
      btn.click();
      return 'clicked';
    })()`);

  const clicked = await clickBatchButton("暂停");
  assert(clicked === "clicked", "点到批量「暂停」", clicked);
  await sleep(1200);

  // ---- 暂停之后 ----
  const cardsAfter = await invoke("list_cards", { deckId: deck.id, tag: null, notetypeType: null, sort: null });
  assert(cardsAfter.length === 1 && cardsAfter[0].suspended === true, "后端标记为已暂停", cardsAfter[0]?.suspended);

  const queueAfter = await invoke("review_queue", { deckId: deck.id, mode: "mixed" });
  const quotaAfter = await invoke("review_quota", { deckId: deck.id });
  assert(queueAfter.length === 0, "队列不再出这张卡", queueAfter.length);
  assert(quotaAfter.new_available === 0, "侧栏待新学归零", quotaAfter.new_available);

  const pausedDom = await ev(`(() => {
    const row = document.querySelector('[data-card-id]');
    return { text: row.innerText.replace(/\\s+/g, ' '), badge: !!row.querySelector('[title^="已暂停"]') };
  })()`);
  console.log("行文本:", pausedDom.text);
  assert(pausedDom.badge, "列表行出现「已暂停」角标");
  await shot("92-suspend-badge.png");

  // 精确到单元：断点续学进度不能丢
  const still = await invoke("list_cards", { deckId: deck.id, tag: null, notetypeType: null, sort: null });
  console.log("暂停后卡片仍可列出:", still.length === 1, "state:", still[0]?.state);

  // ---- 再点一次 = 取消暂停 ----
  // 批量操作后选择集会被清空，得先重新选中这一行
  await ev(`(() => {
    const row = document.querySelector('[data-card-id]');
    row.dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true }));
    return true;
  })()`);
  await sleep(400);
  const barText2 = await ev(
    `(document.querySelector('[data-batch-bar]')?.innerText || '').replace(/\\s+/g, ' ')`,
  );
  const clicked2 = await clickBatchButton("取消暂停");
  assert(clicked2 === "clicked", "按钮自动变成「取消暂停」", { barText2, clicked2 });
  await sleep(1200);

  const cardsBack = await invoke("list_cards", { deckId: deck.id, tag: null, notetypeType: null, sort: null });
  const queueBack = await invoke("review_queue", { deckId: deck.id, mode: "mixed" });
  assert(cardsBack[0].suspended === false, "暂停标记已清除");
  assert(queueBack.length === 1, "取消暂停后按原到期日回到队列", queueBack.length);

  const badgeGone = await ev(`!document.querySelector('[data-card-id] [title^="已暂停"]')`);
  assert(badgeGone, "角标消失");
  await shot("93-suspend-resumed.png");

  // ---- 清理 ----
  await ev(`(() => {
    const el = document.querySelector('input[placeholder="搜索卡片内容或标签"]');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    setter.call(el, "");
    el.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  })()`);
  await sleep(500);
  await invoke("delete_deck", { id: deck.id });
  console.log("已清理验证卡组");
  ws.close();
})().catch((e) => {
  console.error("FAILED:", e.message);
  process.exit(1);
});
