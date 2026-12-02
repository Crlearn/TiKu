/**
 * 网盘备份的「删旧包」链路验证——不需要真网盘：脚本里起一个假的 WebDAV 服务，
 * 让界面把它当成坚果云。
 *
 * 验四件事：
 *   1) 远端列表能列出来，每行有「删除」
 *   2) 点删除先弹确认框；Esc 只关确认框，不把数据面板一起关掉
 *   3) 确认后真的发了 DELETE，列表少一行
 *   4) 上传时带 keep：传完自动把超出 keep 的旧包删掉（后端 UploadResult.removed）
 *
 * 跑法（先带调试端口起 dev）：node _verify/cdp-backup-prune.cjs
 */

const fs = require("fs");
const http = require("http");
const path = require("path");

const OUT = path.join(__dirname);
const PORT = 5399;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 假 WebDAV：只在内存里存文件，够 list / PUT / DELETE / GET 用 */
function startFakeDav(seed) {
  const files = new Map(seed.map((n) => [n, Buffer.alloc(1024)]));
  const methods = [];
  const server = http.createServer((req, res) => {
    const url = decodeURIComponent(req.url.split("?")[0]);
    const name = url.split("/").filter(Boolean).pop() ?? "";
    methods.push(`${req.method} ${url}`);
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (req.method === "PROPFIND") {
        const body =
          `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">` +
          `<d:response><d:href>/dav/TiKu/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>` +
          [...files.entries()]
            .map(
              ([n, buf]) =>
                `<d:response><d:href>/dav/TiKu/${n}</d:href><d:propstat><d:prop><d:resourcetype/>` +
                `<d:getcontentlength>${buf.length}</d:getcontentlength>` +
                `<d:getlastmodified>Mon, 01 Dec 2026 08:00:00 GMT</d:getlastmodified>` +
                `</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`,
            )
            .join("") +
          `</d:multistatus>`;
        res.writeHead(207, { "Content-Type": "application/xml; charset=utf-8" });
        res.end(body);
        return;
      }
      if (req.method === "PUT") {
        files.set(name, Buffer.concat(chunks));
        res.writeHead(201).end();
        return;
      }
      if (req.method === "DELETE") {
        if (!files.has(name)) {
          res.writeHead(404).end();
          return;
        }
        files.delete(name);
        res.writeHead(204).end();
        return;
      }
      if (req.method === "MKCOL") {
        res.writeHead(201).end();
        return;
      }
      if (req.method === "GET") {
        const buf = files.get(name);
        if (!buf) {
          res.writeHead(404).end();
          return;
        }
        res.writeHead(200, { "Content-Type": "application/zip" }).end(buf);
        return;
      }
      res.writeHead(200).end();
    });
  });
  return new Promise((resolve) => {
    server.listen(PORT, "127.0.0.1", () =>
      resolve({ server, files, methods, close: () => server.close() }),
    );
  });
}

async function main() {
  const dav = await startFakeDav([
    "tiku-20261128-0900.zip",
    "tiku-20261129-0800.zip",
    "tiku-20261130-0900.zip",
    "tiku-20261201-0800.zip",
  ]);
  console.log("假 WebDAV 起在", PORT, "已有", dav.files.size, "份");

  const targets = await (await fetch("http://127.0.0.1:9222/json")).json();
  const page = targets.find((t) => t.type === "page");
  if (!page) throw new Error("没找到页面 target");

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
    } else if (m.method === "Runtime.exceptionThrown") {
      logs.push("EXC " + JSON.stringify(m.params.exceptionDetails?.exception?.description ?? m.params));
    } else if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") {
      logs.push("ERR " + m.params.args.map((a) => a.value ?? a.description).join(" "));
    }
  };
  const send = (method, params = {}) => {
    const id = ++seq;
    ws.send(JSON.stringify({ id, method, params }));
    return new Promise((r) => pending.set(id, r));
  };

  await send("Runtime.enable");
  await send("Page.enable");
  await send("Page.reload", { ignoreCache: true });
  await sleep(3000);

  const evaluate = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.result?.exceptionDetails) {
      throw new Error("eval failed: " + JSON.stringify(r.result.exceptionDetails.exception ?? r.result.exceptionDetails));
    }
    return r.result?.result?.value;
  };
  const shot = async (name) => {
    const r = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(OUT, name + ".png"), Buffer.from(r.result.data, "base64"));
    console.log("shot:", name);
  };
  const waitFor = async (expr, label, timeout = 15000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      if (await evaluate(expr)) return true;
      await sleep(200);
    }
    throw new Error("等待超时: " + label);
  };
  const key = async (k) => {
    const VK = { Escape: 27 };
    await send("Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key: k,
      code: k,
      windowsVirtualKeyCode: VK[k] ?? 0,
    });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: k, code: k });
    await sleep(250);
  };

  // ---------- 1) 打开数据面板，把 WebDAV 指向假服务器 ----------
  await waitFor(`document.querySelectorAll("[data-card-id]").length >= 0`, "界面就绪");
  const opened = await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.includes("数据与备份"));
    if (!b) return "no-btn";
    b.click();
    return "ok";
  })()`);
  if (opened !== "ok") throw new Error("找不到「数据与备份」按钮");
  await waitFor(`!!document.querySelector("[data-backup-panel]")`, "数据面板");
  await sleep(500);

  const filled = await evaluate(`(() => {
    const set = (sel, val) => {
      const el = document.querySelector(sel);
      if (!el) return false;
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
      setter.call(el, val);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    };
    const a = set("[data-cloud-url]", "http://127.0.0.1:${PORT}/dav");
    const b = set("[data-cloud-user]", "tester");
    const c = set("[data-cloud-pass]", "secret");
    const d = set("[data-cloud-dir]", "TiKu");
    return [a, b, c, d].every(Boolean) ? "ok" : "no-input";
  })()`);
  if (filled !== "ok") throw new Error("WebDAV 输入框没找到");
  await sleep(200);

  await evaluate(`document.querySelector("[data-cloud-list]").click()`);
  await waitFor(`document.querySelectorAll("[data-cloud-file]").length === 4`, "远端列表 4 行");
  await shot("46-dav-list");
  console.log("远端列表行数:", await evaluate(`document.querySelectorAll("[data-cloud-file]").length`));
  if ((await evaluate(`document.querySelectorAll("[data-cloud-delete]").length`)) !== 4)
    throw new Error("每行都该有「删除」按钮");
  // 列表在面板下半截，滚到可见处再拍一张，确认「下载 / 删除」两个按钮没挤在一起
  await evaluate(`document.querySelector("[data-cloud-files]")?.scrollIntoView({ block: "center" })`);
  await sleep(400);
  await shot("46b-dav-list");

  // ---------- 2) 点删除 → 确认框；Esc 只关确认框 ----------
  await evaluate(`document.querySelectorAll("[data-cloud-delete]")[0].click()`);
  await sleep(400);
  const hasConfirm = await evaluate(
    `!!([...document.querySelectorAll("h2")].find(h => h.textContent.includes("删掉这份远端备份")))`,
  );
  if (!hasConfirm) throw new Error("点删除没弹出确认框");
  await shot("47-delete-confirm");

  await key("Escape");
  await sleep(500);
  const afterEsc = await evaluate(`({
    confirm: !![...document.querySelectorAll("h2")].find(h => h.textContent.includes("删掉这份远端备份")),
    panel: !!document.querySelector("[data-backup-panel]"),
    rows: document.querySelectorAll("[data-cloud-file]").length,
  })`);
  console.log("Esc 之后:", JSON.stringify(afterEsc));
  if (afterEsc.confirm) throw new Error("Esc 没关掉确认框");
  if (!afterEsc.panel) throw new Error("Esc 把数据面板一起关了（应该只关确认框）");
  if (afterEsc.rows !== 4) throw new Error("只是关确认框，列表不该变");

  // ---------- 3) 真的删一份 ----------
  await evaluate(`document.querySelectorAll("[data-cloud-delete]")[0].click()`);
  await sleep(300);
  const name = await evaluate(`document.querySelectorAll("[data-cloud-file]")[0]?.querySelector("span")?.textContent?.trim() ?? ""`);
  const clicked = await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim() === "删除" && !e.hasAttribute("data-cloud-delete"));
    if (!b) return "no-btn";
    b.click();
    return "ok";
  })()`);
  if (clicked !== "ok") throw new Error("确认框里没有「删除」按钮");
  await waitFor(`document.querySelectorAll("[data-cloud-file]").length === 3`, "列表少一行");
  await sleep(400);
  console.log("删掉:", name, "服务端剩:", [...dav.files.keys()].join(","));
  if (dav.files.has(name)) throw new Error("服务端没真删：" + name);
  if (dav.files.size !== 3) throw new Error("服务端文件数不对：" + dav.files.size);
  const delReqs = dav.methods.filter((m) => m.startsWith("DELETE"));
  console.log("DELETE 请求:", delReqs.join(" | "));
  if (delReqs.length !== 1) throw new Error(`DELETE 发了 ${delReqs.length} 次`);
  await shot("48-deleted");

  // ---------- 4) 上传时按 keep 清旧包（直接走后端，不写用户的网盘配置） ----------
  const pruned = await evaluate(`(async () => {
    const inv = window.__TAURI_INTERNALS__.invoke;
    const dir = await inv("default_backup_dir");
    let list = await inv("list_backups", { dir });
    if (!list.length) {
      const r = await inv("backup_now", { dir, includeMedia: false, keep: 10 });
      list = [r.entry];
    }
    const res = await inv("cloud_upload", {
      config: { url: "http://127.0.0.1:${PORT}/dav", username: "tester", password: "secret", remote_dir: "TiKu" },
      backupPath: list[0].path,
      keep: 2,
    });
    return { uploaded: res.file.name, removed: res.removed, warning: res.prune_warning };
  })()`);
  console.log("上传结果:", JSON.stringify(pruned));
  await sleep(300);
  if (!pruned || !pruned.uploaded) throw new Error("上传没返回");
  if (pruned.warning) throw new Error("清理报了警：" + pruned.warning);
  if (dav.files.size !== 2) throw new Error(`keep=2 之后远端应剩 2 份，实际 ${dav.files.size}`);
  if (!dav.files.has(pruned.uploaded)) throw new Error("刚传上去的那份不在了");
  if (pruned.removed.length !== 2) throw new Error(`应删 2 份旧包，实际 ${pruned.removed.length}`);
  for (const n of pruned.removed) {
    if (dav.files.has(n)) throw new Error("说删了但还在：" + n);
  }

  // ---------- 5) 收尾 ----------
  await key("Escape");
  await sleep(400);
  if (await evaluate(`!!document.querySelector("[data-backup-panel]")`))
    throw new Error("面板没关掉");
  dav.close();
  await sleep(200);

  if (logs.length) console.log("控制台问题:\n" + logs.join("\n"));
  else console.log("控制台无错误");
  console.log("全部通过");
  ws.close();
}

main().catch((e) => {
  console.error("失败:", e.message);
  process.exit(1);
});
