// P1-10 实机只读验证：不评分、不改库，只查队列预览文案与到期时刻口径。
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const targets = await (await fetch("http://127.0.0.1:9222/json")).json();
  const page = targets.find((x) => x.type === "page" && x.url.includes("1420"));
  if (!page) throw new Error("找不到 dev 页面");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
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
  const ev = async (expression) => {
    const r = await send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (r.result.exceptionDetails) {
      throw new Error(JSON.stringify(r.result.exceptionDetails.exception?.description));
    }
    return r.result.result.value;
  };

  await sleep(1200);
  const data = await ev(`(async () => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    const quota = await invoke("review_quota", { deckId: null });
    const fresh = await invoke("review_queue", { deckId: null, mode: "new" });
    const due = await invoke("review_queue", { deckId: null, mode: "review" });
    const mixed = await invoke("review_queue", { deckId: null, mode: "mixed" });
    return {
      quota: { newAvailable: quota.new_available, reviewAvailable: quota.review_available },
      fresh: fresh[0] ? {
        again: fresh[0].preview_again,
        hard: fresh[0].preview_hard,
        good: fresh[0].preview_good,
      } : null,
      due: due.map((x) => ({ state: x.state, due: x.due_date })),
      mixed: mixed.map((x) => x.state),
      now: Date.now(),
    };
  })()`);

  let pass = 0;
  let fail = 0;
  const ok = (name, cond, detail = "") => {
    if (cond) {
      pass++;
      console.log(`PASS ${name}`);
    } else {
      fail++;
      console.log(`FAIL ${name} ${detail}`);
    }
  };

  console.log("数据:", JSON.stringify(data));
  ok("新卡答错预览是分钟", data.fresh?.again === "1 分钟", JSON.stringify(data.fresh));
  ok("新卡模糊预览是分钟", data.fresh?.hard === "1 分钟", JSON.stringify(data.fresh));
  ok("新卡记住预览是天", data.fresh?.good === "4 天", JSON.stringify(data.fresh));
  ok(
    "到期队列不含未来时刻的卡",
    data.due.every((x) => x.due <= data.now + 1000),
    JSON.stringify(data.due)
  );
  ok("配额可用量非负", data.quota.reviewAvailable >= 0 && data.quota.newAvailable >= 0);
  ok("混合队列含新卡", data.mixed.includes("new"), JSON.stringify(data.mixed));

  console.log(`\n${pass} passed, ${fail} failed`);
  ws.close();
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
