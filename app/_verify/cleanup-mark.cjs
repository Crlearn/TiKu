/**
 * 清理验证脚本留下的测试卡：按正文关键字批量删。
 *
 * 先走后端（list_cards + delete_card）把库里所有命中的卡删掉——只看 DOM 会漏：
 * 卡片不在当前筛选/分页里时列表根本不渲染它，于是「剩下 0 张」却删不掉，
 * 下一轮脚本就可能匹配到旧卡（踩过一次：断言拿到的答案是上一轮残留卡的）。
 * 后端这一步之后再走一遍界面右键删除，保证界面状态也跟着更新。
 *
 * 用法：node _verify/cleanup-mark.cjs "比重差小于增长率差"
 */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MARK = process.argv[2] || "比重差小于增长率差";

async function main() {
  const targets = await (await fetch("http://127.0.0.1:9222/json")).json();
  const page = targets.find((t) => t.type === "page");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = rej;
  });
  let seq = 0;
  const pending = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m);
      pending.delete(m.id);
    }
  };
  const send = (method, params = {}) => {
    const id = ++seq;
    ws.send(JSON.stringify({ id, method, params }));
    return new Promise((r) => pending.set(id, r));
  };
  await send("Runtime.enable");
  const evaluate = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    return r.result?.result?.value;
  };

  // 先在后端清干净：这条路不受界面筛选、分页、列表刷新影响
  const backend = await evaluate(`(async () => {
    const inv = window.__TAURI_INTERNALS__.invoke;
    const mark = ${JSON.stringify(MARK)};
    const done = [];
    for (const d of await inv("list_decks")) {
      for (const c of await inv("list_cards", { deckId: d.id })) {
        if (!JSON.stringify(c.fields ?? c).includes(mark)) continue;
        try { await inv("delete_card", { id: c.id }); done.push(c.id); }
        catch (e) { done.push("ERR " + e); }
      }
    }
    return done;
  })()`);
  if (Array.isArray(backend) && backend.length) console.log("后端已删:", backend.length, "张");

  // 回到「全部卡片」，保证所有组里的测试卡都在视野里
  await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim() === "全部卡片");
    if (b) b.click();
  })()`);
  await sleep(1200);

  for (let round = 1; round <= 15; round++) {
    const left = await evaluate(
      `[...document.querySelectorAll("[data-card-id]")].filter(e => e.textContent.includes(${JSON.stringify(MARK)})).length`,
    );
    console.log(`第 ${round} 轮，剩下 ${left} 张`);
    if (!left) break;

    await evaluate(`(() => {
      const li = [...document.querySelectorAll("[data-card-id]")].find(e => e.textContent.includes(${JSON.stringify(MARK)}));
      if (!li) return;
      const r = li.getBoundingClientRect();
      li.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.left + 60, clientY: r.top + 18 }));
    })()`);
    await sleep(350);
    await evaluate(`(() => {
      const b = [...document.querySelectorAll('[role="menuitem"]')].find(e => e.textContent.includes("删除"));
      if (b) b.click();
    })()`);
    await sleep(500);
    await evaluate(`(() => {
      const b = [...document.querySelectorAll("button")].filter(e => e.textContent.trim() === "删除").pop();
      if (b) b.click();
    })()`);
    await sleep(1200);
  }

  const rest = await evaluate(
    `[...document.querySelectorAll("[data-card-id]")].filter(e => e.textContent.includes(${JSON.stringify(MARK)})).length`,
  );
  console.log("清理完成，剩余:", rest);
  ws.close();
  if (rest) process.exit(1);
}

main().catch((e) => {
  console.error("失败:", e.message);
  process.exit(1);
});
