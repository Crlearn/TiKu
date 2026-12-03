/** .apkg 第二轮：媒体口径、错误包提示、重复保留两份。 */
const fs = require("fs");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const t = (await (await fetch("http://127.0.0.1:9222/json")).json())[0];
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  let id = 0; const p = new Map();
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && p.has(m.id)) { p.get(m.id)(m); p.delete(m.id); } };
  const send = (m, params={}) => { const i=++id; ws.send(JSON.stringify({id:i,method:m,params})); return new Promise(r=>p.set(i,r)); };
  const ev = async (x) => { const r = await send("Runtime.evaluate", { expression: x, returnByValue: true }); if (r.result.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails)); return r.result.result.value; };
  const shot = async (n) => { const s = await send("Page.captureScreenshot", { format: "png" }); fs.writeFileSync(n, Buffer.from(s.result.data, "base64")); console.log("SHOT:", n); };
  const pick = async (needle) => ev(`(() => {
    const sel = document.querySelector("[data-import-select]");
    const opt = [...sel.options].find(o => o.text.includes(${JSON.stringify(needle)}));
    if (!opt) return "NO_OPTION:" + [...sel.options].map(o=>o.text).join("|");
    sel.value = opt.value; sel.dispatchEvent(new Event("change", { bubbles: true })); return opt.text;
  })()`);
  const inspect = async () => { await ev('document.querySelector("[data-import-inspect]").click()'); await sleep(2500); return (await ev('document.querySelector("[data-import-confirm]")?.innerText || document.querySelector("[data-import-notice]")?.innerText || "NONE"')).replace(/\n+/g, " / "); };

  await send("Runtime.enable"); await send("Page.enable");
  await send("Page.reload", { ignoreCache: false }); await sleep(4000);
  await ev(`(() => { const b=[...document.querySelectorAll("button")].find(n=>n.innerText.includes("数据与备份")); b.click(); })()`);
  await sleep(1500);

  console.log("选中:", await pick("英语.apkg"));
  console.log("检查:", await inspect());
  await shot("72-apkg-media.png");
  await ev('document.querySelector("[data-import-apply]").click()'); await sleep(4000);
  console.log("结果:", await ev('document.querySelector("[data-import-notice]")?.innerText || "NONE"'));

  console.log("新版格式:", await pick("新版格式.apkg"));
  console.log("检查:", await inspect());
  await shot("73-apkg-newformat.png");

  console.log("损坏包:", await pick("损坏.apkg"));
  console.log("检查:", await inspect());
  await shot("74-apkg-corrupt.png");

  console.log("回到英语:", await pick("英语.apkg"));
  console.log("检查:", await inspect());
  await ev('document.querySelector("[data-import-keep-dup]").click()'); await sleep(2500);
  console.log("保留两份:", (await ev('document.querySelector("[data-import-confirm]")?.innerText || "NONE"')).replace(/\n+/g, " / "));
  await shot("75-apkg-keepdup.png");
  ws.close();
})().catch((e) => { console.error("FAILED:", e); process.exit(1); });
