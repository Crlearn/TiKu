/**
 * 清理 cdp-round6 遗留的测试卡（内容含「正常粗体」），走界面删除路径，保持 FTS / review 一致。
 *   node _verify/cdp-cleanup.cjs
 */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const targets = await (await fetch("http://127.0.0.1:9222/json")).json();
  const page = targets.find((t) => t.type === "page");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r, j) => {
    ws.onopen = r;
    ws.onerror = j;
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
  const evaluate = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails));
    return r.result?.result?.value;
  };

  await send("Runtime.enable");
  await send("Page.enable");
  await send("Page.reload", { ignoreCache: true });
  await sleep(2500);

  // 先切到「全部卡片」，避免只在某个卡组里看漏
  await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim() === "全部卡片");
    if (b) b.click();
  })()`);
  await sleep(900);

  for (let round = 0; round < 6; round++) {
    const left = await evaluate(
      `[...document.querySelectorAll("[data-card-id]")].filter(e => e.textContent.includes("正常粗体")).length`,
    );
    if (!left) break;
    await evaluate(`(() => {
      const li = [...document.querySelectorAll("[data-card-id]")].find(e => e.textContent.includes("正常粗体"));
      const r = li.getBoundingClientRect();
      li.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.left + 60, clientY: r.top + 18 }));
    })()`);
    await sleep(350);
    await evaluate(`(() => {
      const b = [...document.querySelectorAll("[role=menuitem]")].find(e => e.textContent.includes("删除卡片"));
      if (b) b.click();
    })()`);
    await sleep(500);
    await evaluate(`(() => {
      const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim() === "删除");
      if (b) b.click();
    })()`);
    await sleep(900);
  }

  const left = await evaluate(
    `[...document.querySelectorAll("[data-card-id]")].filter(e => e.textContent.includes("正常粗体")).length`,
  );
  console.log("界面上剩余：", left);
  ws.close();
}

main().catch((e) => {
  console.error("FAILED", e.message);
  process.exit(1);
});
