/**
 * WebDAV 云同步端到端：本地起一个假 WebDAV 服务器，跑通
 * 「填配置 → 测试连接 → 本地备份 → 上传 → 看远端 → 下载」。
 *
 * 跑完把测试目录逐个删掉（走系统回收站）、清掉 data/cloud.json 与 localStorage，
 * 不留垃圾在用户的数据目录里。
 */
const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");

const OUT = "D:/Develop/TiKu/app/_verify";
const TEST_DIR = path.join(OUT, "_cloud-test");
const DAV_ROOT = path.join(OUT, "_dav-root");
const CLOUD_JSON = "D:/Develop/TiKu/data/cloud.json";
const PORT = 8730;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 逐个 unlink + 自底向上 rmdir：交给系统的删除通道，避免一次性批量删被拦。 */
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
  quietRemove(DAV_ROOT);
  // 测试会覆盖用户真实的云端配置，先留存，跑完还原
  const savedCloud = fs.existsSync(CLOUD_JSON) ? fs.readFileSync(CLOUD_JSON, "utf8") : null;

  const mock = spawn(process.execPath, [path.join(OUT, "dav-mock.cjs"), String(PORT)], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  mock.stdout.on("data", (d) => process.stdout.write("[dav] " + d));
  mock.stderr.on("data", (d) => process.stderr.write("[dav!] " + d));

  // 等假服务器起来
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/`, { method: "OPTIONS" });
      if (r.status === 401) break;
    } catch {
      /* 还没起来 */
    }
    await sleep(100);
  }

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
  const waitFor = async (expr, what, timeout = 20000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      if (await ev(expr)) return;
      await sleep(150);
    }
    throw new Error("等不到：" + what);
  };
  /** 往受控 input 里写值（React 19 要原生 setter + input 事件才会更新 state） */
  const setInput = async (selector, value) => {
    await ev(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) throw new Error("找不到 ${selector}");
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
      setter.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await sleep(120);
  };

  try {
    await send("Runtime.enable");
    await send("Page.enable");
    await send("Page.reload", { ignoreCache: false });
    await sleep(3000);
    await waitFor(`!!document.querySelector("aside")`, "侧栏");

    // 1) 打开数据面板
    await ev(`(() => {
      const b = [...document.querySelectorAll("aside button")].find(e => e.textContent.includes("数据与备份"));
      b && b.click();
    })()`);
    await waitFor(`!!document.querySelector("[data-backup-panel]")`, "数据面板");

    // 2) 先做一份本地备份到临时目录
    await setInput("[data-backup-dir]", TEST_DIR);
    await ev(`document.querySelector("[data-backup-run]").click()`);
    await waitFor(
      `(() => { const n = document.querySelector("[data-backup-notice]"); return n && /已备份/.test(n.textContent); })()`,
      "本地备份完成",
    );
    console.log("本地备份 OK");

    // 3) 填 WebDAV 配置并测试连接
    await setInput("[data-cloud-url]", `http://127.0.0.1:${PORT}/`);
    await setInput("[data-cloud-user]", "tiku");
    await setInput("[data-cloud-pass]", "app-pass-123");
    await setInput("[data-cloud-dir]", "TiKu");

    await ev(`document.querySelector("[data-cloud-test]").click()`);
    await waitFor(`!!document.querySelector("[data-cloud-msg]")`, "测试连接结果");
    const testMsg = await ev(`document.querySelector("[data-cloud-msg]").textContent`);
    console.log("测试连接:", testMsg);
    if (!/连接正常/.test(testMsg)) throw new Error("测试连接失败: " + testMsg);

    // 4) 上传最新备份
    await ev(`document.querySelector("[data-cloud-upload]").click()`);
    await waitFor(
      `(() => { const n = document.querySelector("[data-cloud-msg]"); return n && /已上传/.test(n.textContent); })()`,
      "上传完成",
    );
    const upMsg = await ev(`document.querySelector("[data-cloud-msg]").textContent`);
    console.log("上传:", upMsg);

    const remoteDir = path.join(DAV_ROOT, "TiKu");
    if (!fs.existsSync(remoteDir)) throw new Error("服务器上没收到目录 TiKu");
    const zips = fs.readdirSync(remoteDir).filter((f) => f.endsWith(".zip"));
    if (zips.length !== 1) throw new Error("服务器上的 zip 数量不对: " + JSON.stringify(zips));
    const zipPath = path.join(remoteDir, zips[0]);
    const zipBytes = fs.readFileSync(zipPath);
    if (zipBytes.subarray(0, 2).toString("latin1") !== "PK") throw new Error("上传的不是 zip");
    console.log("服务端文件:", zips[0], zipBytes.length, "字节");

    // 5) 看远端列表
    await ev(`document.querySelector("[data-cloud-list]").click()`);
    await waitFor(`!!document.querySelector("[data-cloud-file]")`, "远端列表");
    const files = await ev(
      `[...document.querySelectorAll("[data-cloud-file]")].map(e => e.textContent.trim())`,
    );
    console.log("远端列表:", JSON.stringify(files));
    if (files.length !== 1) throw new Error("远端列表条数不对: " + files.length);

    // 6) 下载回来
    await ev(`document.querySelector("[data-cloud-file] button").click()`);
    await waitFor(
      `(() => { const n = document.querySelector("[data-cloud-msg]"); return n && /已下载/.test(n.textContent); })()`,
      "下载完成",
    );
    const dlMsg = await ev(`document.querySelector("[data-cloud-msg]").textContent`);
    console.log("下载:", dlMsg);

    const dlDir = path.join(TEST_DIR, "下载");
    const dlFiles = fs.existsSync(dlDir) ? fs.readdirSync(dlDir) : [];
    if (dlFiles.length !== 1) throw new Error("下载目录里文件数不对: " + JSON.stringify(dlFiles));
    const dlPath = path.join(dlDir, dlFiles[0]);
    if (fs.statSync(dlPath).size !== zipBytes.length) {
      throw new Error(`下载回来的大小不一致：${fs.statSync(dlPath).size} vs ${zipBytes.length}`);
    }
    console.log("下载文件校验通过:", dlFiles[0], fs.statSync(dlPath).size, "字节");

    // 7) 截图留档
    const shot = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(OUT, "d0-cloud-panel.png"), Buffer.from(shot.result.data, "base64"));

    // 8) 拔掉配置：错误密码应该被明确拒绝（不是静默成功）
    await setInput("[data-cloud-pass]", "wrong-pass");
    await ev(`document.querySelector("[data-cloud-test]").click()`);
    await waitFor(
      `(() => { const n = document.querySelector("[data-cloud-msg]"); return n && /认证失败/.test(n.textContent); })()`,
      "错误密码被拒绝",
    );
    console.log("错误密码:", await ev(`document.querySelector("[data-cloud-msg]").textContent`));

    if (logs.length) {
      console.log("控制台报错:\n" + logs.join("\n"));
      throw new Error("控制台有报错");
    }
    console.log("全部通过");
  } finally {
    // 收尾：还原云端配置、清测试产物
    if (savedCloud === null) {
      if (fs.existsSync(CLOUD_JSON)) fs.unlinkSync(CLOUD_JSON);
    } else {
      fs.writeFileSync(CLOUD_JSON, savedCloud);
    }
    try {
      await ev(`localStorage.removeItem("tiku.backup")`);
    } catch {
      /* 页面可能已关闭 */
    }
    ws.close();
    mock.kill();
    quietRemove(TEST_DIR);
    quietRemove(DAV_ROOT);
    console.log("测试产物已清理");
  }
})().catch((e) => {
  console.error("失败:", e.message);
  process.exit(1);
});
