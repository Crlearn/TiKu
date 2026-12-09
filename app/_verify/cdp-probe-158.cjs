/**
 * 探测当前 WebView2 的 CDP 是否可用：列 target、试着 Runtime.evaluate。
 * 用来确认「158 只给空 target」这个坑今天是否仍然存在。
 */
const PORT = process.argv[2] || "9223";

async function main() {
  const resp = await fetch(`http://127.0.0.1:${PORT}/json`);
  const targets = await resp.json();
  console.log("targets:", JSON.stringify(targets.map((t) => ({
    type: t.type,
    title: t.title,
    url: t.url,
    ws: !!t.webSocketDebuggerUrl,
  })), null, 2));

  const page = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
  if (!page) {
    console.log("NO_PAGE_TARGET");
    return;
  }
  console.log("page.url:", JSON.stringify(page.url));

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = () => rej(new Error("ws error"));
    setTimeout(() => rej(new Error("ws open timeout")), 5000);
  });
  console.log("WS_OPENED");

  let seq = 0;
  const pending = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m);
      pending.delete(m.id);
    }
  };
  const send = (method, params = {}, timeout = 4000) => {
    const id = ++seq;
    ws.send(JSON.stringify({ id, method, params }));
    return new Promise((r) => {
      const t = setTimeout(() => r({ __timeout: true, method }), timeout);
      pending.set(id, (m) => { clearTimeout(t); r(m); });
    });
  };

  const ev = await send("Runtime.evaluate", {
    expression: "({url: location.href, title: document.title, cards: document.querySelectorAll('[data-card-id]').length})",
    returnByValue: true,
  });
  console.log("Runtime.evaluate:", JSON.stringify(ev.__timeout ? "TIMEOUT" : ev.result?.result?.value ?? ev.error ?? ev));

  const cap = await send("Page.captureScreenshot", { format: "png" }, 6000);
  console.log("Page.captureScreenshot:", cap.__timeout ? "TIMEOUT" : (cap.result?.data?.length ?? JSON.stringify(cap.error ?? cap)) + " bytes(b64)");

  ws.close();
}

main().catch((e) => { console.error("FAIL:", e.message); process.exit(1); });
