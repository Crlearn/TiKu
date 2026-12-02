/** 探针：看独立公式块的计算样式与位置。 */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const targets = await (await fetch("http://127.0.0.1:9222/json")).json();
  const page = targets.find((t) => t.type === "page");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  let seq = 0;
  const pending = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (pending.has(m.id)) {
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
  const evalJs = async (expr) => {
    const r = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
    return r.result?.result?.value;
  };

  await evalJs(`(() => {
    const li = [...document.querySelectorAll("[data-card-id]")].find(e => e.textContent.includes("两期比重差的公式怎么写"));
    if (!li) return "no-card";
    const r = li.getBoundingClientRect();
    li.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.left + 60, clientY: r.top + 18 }));
    return "ok";
  })()`);
  await sleep(400);
  await evalJs(`(() => {
    const b = [...document.querySelectorAll('[role="menuitem"]')].find(e => e.textContent.trim() === "编辑");
    if (b) b.click();
  })()`);
  await sleep(1200);

  console.log(
    JSON.stringify(
      await evalJs(`(() => {
        const b = document.querySelector(".tiku-editor .tiku-math-block");
        if (!b) return "no-block";
        const cs = getComputedStyle(b);
        const rect = b.getBoundingClientRect();
        const pr = b.parentElement.getBoundingClientRect();
        return {
          display: cs.display,
          align: cs.textAlign,
          rect: [Math.round(rect.left), Math.round(rect.width)],
          parent: [Math.round(pr.left), Math.round(pr.width), b.parentElement.className || b.parentElement.tagName],
          tag: b.tagName,
          svg: !!b.querySelector("svg"),
        };
      })()`),
      null,
      1,
    ),
  );
  ws.close();
})();
