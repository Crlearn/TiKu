/** 界面上走一遍 .apkg：选中 → 检查（含媒体明细）→ 确认合并 → 结果提示 → 再检查应全重复。 */
const fs = require("fs");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const t = (await (await fetch("http://127.0.0.1:9222/json")).json())[0];
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  let id = 0;
  const p = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && p.has(m.id)) {
      p.get(m.id)(m);
      p.delete(m.id);
    }
  };
  const send = (method, params = {}) => {
    const i = ++id;
    ws.send(JSON.stringify({ id: i, method, params }));
    return new Promise((r) => p.set(i, r));
  };
  const evalJs = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, returnByValue: true });
    if (r.result.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails));
    return r.result.result.value;
  };
  const shot = async (name) => {
    const s = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(name, Buffer.from(s.result.data, "base64"));
    console.log("SHOT:", name);
  };

  await send("Runtime.enable");
  await send("Page.enable");
  await send("Page.reload", { ignoreCache: false });
  await sleep(4000);

  await evalJs(`(() => { const b=[...document.querySelectorAll("button")].find(n=>n.innerText.includes("数据与备份")); b.click(); })()`);
  await sleep(1500);

  console.log(
    "文件列表:",
    await evalJs(`(() => {
      const sel = document.querySelector("[data-import-select]");
      return sel ? [...sel.options].map(o => o.text).join(" | ") : "NO_SELECT";
    })()`),
  );

  console.log(
    "选中:",
    await evalJs(`(() => {
      const sel = document.querySelector("[data-import-select]");
      if (!sel) return "NO_SELECT";
      const opt = [...sel.options].find(o => o.text.includes(".apkg"));
      if (!opt) return "NO_APKG";
      sel.value = opt.value;
      sel.dispatchEvent(new Event("change", { bubbles: true }));
      return opt.text;
    })()`),
  );
  await sleep(400);
  await evalJs('document.querySelector("[data-import-inspect]").click()');
  await sleep(2500);
  console.log(
    "确认框:",
    (await evalJs('document.querySelector("[data-import-confirm]")?.innerText || "NONE"')).replace(/\n+/g, " / "),
  );
  await shot("69-apkg-plan.png");

  await evalJs('document.querySelector("[data-import-apply]").click()');
  await sleep(4000);
  console.log(
    "导入结果:",
    await evalJs('document.querySelector("[data-import-notice]")?.innerText || "NONE"'),
  );
  await shot("70-apkg-done.png");

  // 再检查一次：应显示「本地都有了」，且没有确认按钮
  await evalJs('document.querySelector("[data-import-inspect]").click()');
  await sleep(2500);
  console.log(
    "二次检查:",
    (await evalJs('document.querySelector("[data-import-confirm]")?.innerText || "NONE"')).replace(/\n+/g, " / "),
  );
  console.log(
    "还有确认按钮吗:",
    await evalJs('!!document.querySelector("[data-import-apply]")'),
  );
  await shot("71-apkg-again.png");
  ws.close();
})().catch((e) => {
  console.error("FAILED:", e);
  process.exit(1);
});
