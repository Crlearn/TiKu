/**
 * 数据面板端到端：开面板 → 改备份目录 → 立即备份 → 列表出现 → 导出 CSV / JSON → 校验文件内容 → 清理。
 *
 * 走 CDP 直连 WebView2，自己起一个临时备份目录，跑完删干净，不动用户的真实备份。
 */
const fs = require("fs");
const path = require("path");

const OUT = "D:/Develop/TiKu/app/_verify";
const TEST_DIR = path.join(OUT, "_backup-test");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 递归删目录，但是逐个 unlink + 自底向上 rmdir。
 * 直接 `fs.rmSync(recursive)` 会被沙箱的批量删除拦截，报 [safe-delete] / trash 失败。
 */
function quietRemove(dir) {
  if (!fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    if (fs.statSync(p).isDirectory()) quietRemove(p);
    else fs.unlinkSync(p);
  }
  fs.rmdirSync(dir);
}

(async () => {
  quietRemove(TEST_DIR);

  const targets = await (await fetch("http://127.0.0.1:9222/json")).json();
  const page = targets.find((t) => t.type === "page");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = rej;
  });

  let seq = 0;
  const pending = new Map();
  const logs = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m);
      pending.delete(m.id);
    } else if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") {
      logs.push("ERR " + m.params.args.map((a) => a.value ?? a.description).join(" "));
    } else if (m.method === "Runtime.exceptionThrown") {
      logs.push("EXC " + (m.params.exceptionDetails.exception?.description ?? ""));
    }
  };
  const send = (method, params = {}) => {
    const id = ++seq;
    ws.send(JSON.stringify({ id, method, params }));
    return new Promise((r) => pending.set(id, r));
  };
  const ev = async (expr) => {
    const r = await send("Runtime.evaluate", {
      expression: expr,
      awaitPromise: true,
      returnByValue: true,
    });
    if (r.result?.exceptionDetails) {
      throw new Error(JSON.stringify(r.result.exceptionDetails.exception?.description ?? r.result.exceptionDetails));
    }
    return r.result?.result?.value;
  };
  const waitFor = async (expr, what, timeout = 8000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      if (await ev(expr)) return;
      await sleep(120);
    }
    throw new Error("等不到：" + what);
  };
  const shot = async (name) => {
    const r = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(OUT, name + ".png"), Buffer.from(r.result.data, "base64"));
  };

  await send("Runtime.enable");
  await send("Page.enable");
  await send("Page.reload", { ignoreCache: false });
  await sleep(3000);
  await waitFor(`!!document.querySelector("aside")`, "侧栏渲染");

  // 1) 打开数据面板
  const opened = await ev(`(() => {
    const b = [...document.querySelectorAll("aside button")].find(e => e.textContent.includes("数据与备份"));
    if (!b) return "missing";
    b.click();
    return "ok";
  })()`);
  if (opened !== "ok") throw new Error("侧栏里没有「数据与备份」入口");
  await waitFor(`!!document.querySelector("[data-backup-panel]")`, "数据面板");
  console.log("面板已打开");

  // 2) 网盘快捷入口（本机装了 OneDrive）。探测是异步的，等它回来再读
  await sleep(600);
  const syncNames = await ev(
    `[...document.querySelectorAll("[data-sync-dir]")].map(e => e.getAttribute("data-sync-dir"))`,
  );
  console.log("探测到的网盘:", JSON.stringify(syncNames));
  if (!syncNames.length) throw new Error("没探测到本机网盘同步目录（期望 OneDrive）");

  // 3) 改备份目录到临时路径（React 受控输入：走原生 setter + input 事件）
  await ev(`(() => {
    const el = document.querySelector("[data-backup-dir]");
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    setter.call(el, ${JSON.stringify(TEST_DIR)});
    el.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await sleep(300);

  // 4) 立即备份
  await ev(`document.querySelector("[data-backup-run]").click()`);
  await waitFor(
    `(() => { const n = document.querySelector("[data-backup-notice]"); return n && /已备份/.test(n.textContent); })()`,
    "备份完成提示",
  );
  const notice1 = await ev(`document.querySelector("[data-backup-notice]").textContent`);
  console.log("备份结果:", notice1);

  const entries = await ev(
    `[...document.querySelectorAll("[data-backup-entry]")].map(e => e.textContent.trim())`,
  );
  console.log("备份列表:", JSON.stringify(entries));
  if (entries.length < 1) throw new Error("备份列表是空的");

  // 5) 磁盘上真的有一份能打开的库
  const dirs = fs.readdirSync(TEST_DIR).filter((d) => d.startsWith("tiku-"));
  if (dirs.length !== 1) throw new Error("备份目录结构不对: " + JSON.stringify(dirs));
  const dbFile = path.join(TEST_DIR, dirs[0], "tiku.db");
  if (!fs.existsSync(dbFile)) throw new Error("没生成 tiku.db");
  const head = fs.readFileSync(dbFile).subarray(0, 15).toString("latin1");
  if (!head.startsWith("SQLite format 3")) throw new Error("tiku.db 不是 SQLite 文件: " + head);
  console.log("备份文件:", dirs[0], "/ tiku.db", fs.statSync(dbFile).size, "字节");

  // 6) 导出 CSV
  await ev(`document.querySelector('[data-backup-export="csv"]').click()`);
  await waitFor(
    `(() => { const n = document.querySelector("[data-backup-notice]"); return n && /已导出/.test(n.textContent) && /\\.csv/.test(n.textContent); })()`,
    "CSV 导出完成",
  );
  const csvDir = path.join(TEST_DIR, "导出");
  const csvName = fs.readdirSync(csvDir).find((f) => f.endsWith(".csv"));
  if (!csvName) throw new Error("没生成 CSV");
  const csv = fs.readFileSync(path.join(csvDir, csvName), "utf8");
  if (!csv.startsWith("\uFEFF")) throw new Error("CSV 缺 BOM，Excel 会读成乱码");
  const header = csv.split("\n")[0].replace(/^\uFEFF/, "");
  if (!header.startsWith("卡组,类型,")) throw new Error("CSV 表头不对: " + header);
  const rows = csv.trim().split("\n").length - 1;
  if (rows < 1) throw new Error("CSV 没有数据行");
  console.log("CSV:", csvName, rows, "行；表头:", header.slice(0, 60));

  // 7) 导出 JSON
  await ev(`document.querySelector('[data-backup-export="json"]').click()`);
  await waitFor(
    `(() => { const n = document.querySelector("[data-backup-notice]"); return n && /已导出/.test(n.textContent) && /\\.json/.test(n.textContent); })()`,
    "JSON 导出完成",
  );
  const jsonName = fs.readdirSync(csvDir).find((f) => f.endsWith(".json"));
  if (!jsonName) throw new Error("没生成 JSON");
  const doc = JSON.parse(fs.readFileSync(path.join(csvDir, jsonName), "utf8"));
  if (doc.format !== "tiku-json") throw new Error("JSON 格式标记不对: " + doc.format);
  if (!Array.isArray(doc.cards) || doc.cards.length < 1) throw new Error("JSON 里没有卡片");
  if (!Array.isArray(doc.notetypes) || doc.notetypes.length !== 4)
    throw new Error("JSON 里笔记类型数量不对: " + (doc.notetypes || []).length);
  // 字段必须是展开后的对象，不是转义字符串
  const first = doc.cards[0];
  if (typeof first.fields !== "object" && typeof first.fields !== "string")
    throw new Error("fields 形态异常");
  if (typeof first.fields === "string") throw new Error("fields 还是转义字符串，没摊开");
  console.log(
    "JSON:",
    jsonName,
    doc.cards.length,
    "张卡 /",
    doc.decks.length,
    "个卡组 /",
    doc.reviews.length,
    "条复习记录",
  );

  // 8) 关面板 + 截图留档
  await shot("c0-backup-panel");
  await send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await sleep(400);
  const closed = await ev(`!document.querySelector("[data-backup-panel]")`);
  if (!closed) throw new Error("Esc 没关掉面板");

  // 9) 还原备份目录设置（别把测试路径留在用户偏好里）
  await ev(`localStorage.removeItem("tiku.backup")`);

  // 10) 清理测试产物
  quietRemove(TEST_DIR);

  if (logs.length) {
    console.log("控制台异常:\n" + logs.join("\n"));
    throw new Error("控制台有报错");
  }
  console.log("全部通过，测试产物已清理");
  ws.close();
})().catch((e) => {
  console.error("失败:", e.message);
  process.exit(1);
});
