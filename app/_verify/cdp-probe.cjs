/** 重载页面并抓控制台，排查白屏。 */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const t = (await (await fetch("http://127.0.0.1:9222/json")).json())[0];
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  let id = 0;
  const p = new Map();
  const logs = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && p.has(m.id)) {
      p.get(m.id)(m);
      p.delete(m.id);
    } else if (m.method === "Runtime.exceptionThrown") {
      const d = m.params.exceptionDetails;
      logs.push("EXC " + (d.exception?.description ?? d.text));
    } else if (m.method === "Runtime.consoleAPICalled") {
      logs.push(
        m.params.type.toUpperCase() + " " + m.params.args.map((a) => a.value ?? a.description).join(" "),
      );
    } else if (m.method === "Log.entryAdded") {
      logs.push("LOG " + m.params.entry.level + " " + m.params.entry.text);
    }
  };
  const send = (method, params = {}) => {
    const i = ++id;
    ws.send(JSON.stringify({ id: i, method, params }));
    return new Promise((r) => p.set(i, r));
  };

  await send("Runtime.enable");
  await send("Log.enable");
  await send("Page.enable");
  await send("Page.reload", { ignoreCache: true });
  await sleep(5000);

  const root = await send("Runtime.evaluate", {
    expression:
      '(document.getElementById("root")?.innerHTML || "").slice(0, 160) + " || overlay:" + !!document.querySelector("vite-error-overlay") + " || scripts:" + document.querySelectorAll("script").length',
    returnByValue: true,
  });
  console.log("ROOT:", JSON.stringify(root.result.result.value));
  console.log(logs.slice(0, 20).join("\n") || "（无控制台输出）");
  ws.close();
})();
