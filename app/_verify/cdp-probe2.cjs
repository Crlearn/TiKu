/** 探针：看一眼当前界面结构（卡组名、按钮文字），不点任何东西。 */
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

  console.log("--- 页面文字 ---");
  console.log((await evaluate(`document.body.innerText`))?.slice(0, 600));
  console.log("--- 侧栏按钮 ---");
  console.log(
    await evaluate(
      `JSON.stringify([...document.querySelectorAll("aside button, nav button")].map(b => b.textContent.trim()).filter(Boolean).slice(0, 30))`,
    ),
  );
  console.log("--- 卡片数 ---", await evaluate(`document.querySelectorAll("[data-card-id]").length`));
  ws.close();
}

main().catch((e) => {
  console.error("失败:", e.message);
  process.exit(1);
});
