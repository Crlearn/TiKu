/** 探针：量独立公式块里 svg 的实际位置。 */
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
  const out = await send("Runtime.evaluate", {
    expression: `(() => {
      const rows = [];
      document.querySelectorAll(".tiku-editor .tiku-math-block").forEach((b) => {
        const svg = b.querySelector("svg");
        rows.push({
          blockLeft: Math.round(b.getBoundingClientRect().left),
          blockWidth: Math.round(b.getBoundingClientRect().width),
          svgLeft: svg ? Math.round(svg.getBoundingClientRect().left) : null,
          svgWidth: svg ? Math.round(svg.getBoundingClientRect().width) : null,
          svgDisplay: svg ? getComputedStyle(svg).display : null,
          align: getComputedStyle(b).textAlign,
        });
      });
      return rows;
    })()`,
    returnByValue: true,
  });
  console.log(JSON.stringify(out.result.result.value, null, 1));
  ws.close();
})();
