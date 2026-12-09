/**
 * 走查 delete_tags 命令是否注册成功、可经 Tauri IPC 调用。
 * 传空数组：命令会开事务但不动任何行，零副作用。
 * 删除+墓碑+FTS 由 Rust 单测覆盖，撤销由 api.deleteTags 的 tagWrite 包装（与单删同一条路）覆盖。
 */
const PORT = process.argv[2] || "9224";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
  await sleep(500);
  const out = await ev(`(async()=>{
    try {
      const n = await window.__TAURI_INTERNALS__.invoke("delete_tags", { tags: [] });
      return { ok: true, n };
    } catch (e) { return { ok: false, err: String(e) }; }
  })()`);
  console.log("delete_tags IPC:", JSON.stringify(out));
  ws.close();
  if (!out.ok || out.n !== 0) process.exit(1);
  console.log("命令注册与调用通过");
}
main().catch((e) => { console.error("失败:", e.message); process.exit(1); });
