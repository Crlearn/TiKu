/** 走查收尾：撤销刚才那次评分，恢复计时偏好到走查前（原为 null=全关） */
const PORT = process.argv[2] || "9223";

async function main() {
  const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
  const page = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error("ws err")); });
  let seq = 0; const pending = new Map();
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
  const send = (method, params = {}, timeout = 8000) => {
    const id = ++seq; ws.send(JSON.stringify({ id, method, params }));
    return new Promise((r) => { const t = setTimeout(() => r({ __timeout: true }), timeout); pending.set(id, (m) => { clearTimeout(t); r(m); }); });
  };
  const ev = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails.exception?.description || r.result.exceptionDetails));
    return r.result?.result?.value;
  };
  await send("Runtime.enable");

  // 列表里含「计算机三级」的那张卡（走查时打分的就是它）
  const cardId = await ev(`(() => {
    const li=[...document.querySelectorAll("[data-card-id]")].find(e=>e.textContent.includes("计算机三级"));
    return li ? li.getAttribute("data-card-id") : null;
  })()`);
  console.log("目标卡 id:", cardId);
  if (!cardId) throw new Error("找不到走查打分的卡，不擅自撤销");

  const r = await ev(`(async () => {
    const out = await window.__TAURI_INTERNALS__.invoke("undo_grade", { cardId: ${JSON.stringify(cardId)}, clozeGid: -1, templateOrd: 0 });
    return out;
  })()`);
  console.log("撤销评分结果:", JSON.stringify(r));

  const restored = await ev(`(() => { localStorage.removeItem("tiku.timer"); return localStorage.getItem("tiku.timer"); })()`);
  console.log("偏好键恢复为:", restored);
  ws.close();
}
main().catch((e) => { console.error("失败:", e.stack || e.message); process.exit(1); });
