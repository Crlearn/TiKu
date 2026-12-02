/**
 * IPC 性能基线：raw 通道传 10 MB 图片（P0-A-5）。
 *
 * 验四件事：
 *   1. 后端 `save_media` 只收原始字节：还按老写法 `invoke('save_media', { data })` 必须被拒，
 *      否则说明跑的是旧二进制，后面的数字都不算数。
 *   2. 1 MB / 10 MB 各做一次上传 + 读回往返，字节数一致、内容抽样一致。
 *   3. JSON 通道的代价：同样这批字节摊成 `[137,80,...]` 后请求体有多大（老写法的体积）。
 *   4. 界面真路径：往编辑器里粘贴一张 10 MB 图片，看图片节点是否出现、盘上是否落了 10 MB 文件。
 *
 * 顺带记录 webview 的 JS 堆占用（上传前 / 过程中峰值 / 传完），数字抄进 docs/PERF.md。
 *
 * 跑法（先带调试端口起 dev）：node _verify/cdp-perf.cjs
 * 脚本不删盘上的测试图片，跑完按打印出来的 id 手工删 `data/media/<id>`。
 */

const fs = require("fs");
const path = require("path");

const OUT = path.join(__dirname);
const MEDIA = path.join(__dirname, "..", "..", "data", "media");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MB = 1024 * 1024;

async function main() {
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
  await send("Performance.enable");

  const evaluate = async (expression, awaitPromise = true) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise, returnByValue: true });
    if (r.result?.exceptionDetails) {
      throw new Error("eval failed: " + JSON.stringify(r.result.exceptionDetails.exception ?? r.result.exceptionDetails));
    }
    return r.result?.result?.value;
  };
  const heap = async () => {
    const r = await send("Performance.getMetrics");
    const m = Object.fromEntries((r.result?.metrics ?? []).map((x) => [x.name, x.value]));
    const h = await send("Runtime.getHeapUsage");
    return {
      used: m.JSHeapUsedSize ?? 0,
      total: m.JSHeapTotalSize ?? 0,
      // ArrayBuffer 的底层存储不计入 JSHeapUsedSize，要单独看 backingStorageSize
      backing: h.result?.backingStorageSize ?? 0,
    };
  };
  const fmtMb = (n) => (n / MB).toFixed(2) + " MB";
  const listTenMb = () =>
    fs.existsSync(MEDIA)
      ? fs
          .readdirSync(MEDIA)
          .filter((n) => fs.statSync(path.join(MEDIA, n)).size === 10 * MB)
      : [];

  // 在页面里造一张「看起来是 PNG」的大图：后端只嗅前 8 个字节，不解码
  await evaluate(`(() => {
    window.__mkPng = (bytes) => {
      const b = new Uint8Array(bytes);
      b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]);
      for (let i = 16; i < bytes; i++) b[i] = (i * 31 + 7) & 0xff;
      return b;
    };
    window.__assetIds = [];
    return 1;
  })()`);

  // ── 1. 旧写法必须被拒 ──────────────────────────────────────────
  const legacyErr = await evaluate(`(async () => {
    const { invoke } = window.__TAURI__ ?? {};
    try {
      const bytes = window.__mkPng(1024);
      const r = await window.__TAURI_INTERNALS__.invoke("save_media", { data: bytes });
      return "旧写法居然成功了，返回 " + r;
    } catch (e) {
      return String(e);
    }
  })()`);
  console.log("旧写法 { data } 的结果:", legacyErr);
  if (!/原始字节|raw/i.test(legacyErr)) {
    throw new Error("后端不是新版本（应该拒绝 JSON 通道），先让它重编译");
  }
  if (legacyErr.startsWith("旧写法居然成功")) throw new Error(legacyErr);

  // ── 2/3. 往返计时 + JSON 体积 ────────────────────────────────
  const rows = [];
  for (const mb of [1, 10]) {
    const h0 = await heap();
    await evaluate(`(() => {
      window.__run = null;
      (async () => {
        const bytes = window.__mkPng(${mb} * ${MB});
        const t0 = performance.now();
        let id, err = null;
        try { id = await window.__TAURI_INTERNALS__.invoke("save_media", bytes); }
        catch (e) { err = String(e); }
        const up = performance.now() - t0;
        window.__assetIds.push(id);
        const t1 = performance.now();
        let back = null, bytesBack = 0;
        if (id) {
          back = await window.__TAURI_INTERNALS__.invoke("read_media", { id });
          bytesBack = back.byteLength;
        }
        const down = performance.now() - t1;
        // 抽样比对：首尾 + 中间各 8 个字节
        const src = new Uint8Array(bytes);
        const dst = back ? new Uint8Array(back) : new Uint8Array(0);
        const at = [0, 8, 4096, (src.length >> 1), src.length - 8];
        const same = dst.length === src.length && at.every((i) => src[i] === dst[i]);
        window.__run = { id, err, up, down, bytesBack, same, srcLen: src.length };
      })();
      return 1;
    })()`);

    // 上传期间采样 JS 堆，取峰值
    let peak = h0.used;
    let peakBacking = h0.backing;
    for (let i = 0; i < 200; i++) {
      const done = await evaluate(`window.__run !== null`, false);
      const h = await heap();
      if (h.used > peak) peak = h.used;
      if (h.backing > peakBacking) peakBacking = h.backing;
      if (done) break;
      await sleep(30);
    }
    const run = await evaluate(`window.__run`);
    if (!run || run.err) throw new Error(`${mb} MB 上传失败: ${run && run.err}`);
    if (!run.same) throw new Error(`${mb} MB 往返内容不一致`);
    if (run.bytesBack !== run.srcLen) throw new Error(`${mb} MB 读回字节数不对`);

    const h1 = await heap();
    rows.push({ mb, up: run.up, down: run.down, id: run.id, peak, base: h0.used, after: h1.used, peakBacking });
    console.log(
      `${String(mb).padStart(2)} MB  raw: 上传 ${run.up.toFixed(0)} ms / 读回 ${run.down.toFixed(0)} ms` +
        `  堆 ${fmtMb(h0.used)} → 峰 ${fmtMb(peak)} / 缓冲区峰 ${fmtMb(peakBacking)}  id=${run.id}`,
    );
  }

  // JSON 通道体积与代价：1 MB 摊成数字数组，再按 10 倍外推
  // （旧写法 `invoke('save_media', { data: bytes })` 走的就是这条路）
  const jsonCost = await evaluate(`(() => {
    const b = window.__mkPng(1 * ${MB});
    const t0 = performance.now();
    const arr = Array.from(b);
    const t1 = performance.now();
    const body = JSON.stringify({ data: arr });
    const t2 = performance.now();
    return { raw: b.length, json: body.length, expand: t1 - t0, stringify: t2 - t1 };
  })()`);
  const ratio = jsonCost.json / jsonCost.raw;
  console.log(
    `JSON 通道: 1 MB 字节 → ${fmtMb(jsonCost.json)} 请求体（${ratio.toFixed(2)} 倍），` +
      `JS 侧 Array.from ${jsonCost.expand.toFixed(0)} ms + stringify ${jsonCost.stringify.toFixed(0)} ms，` +
      `10 MB 外推 ${fmtMb(jsonCost.json * 10)}`,
  );

  // ── 4. 界面真路径：粘贴 10 MB 进编辑器 ────────────────────────
  // 建卡要先选卡组，否则按钮只会提示「先选一个卡组」
  const deckPicked = await evaluate(`(() => {
    // 侧栏按钮的文字是「卡组名 + 张数」拼在一起的，按前缀找
    const b = [...document.querySelectorAll("button")].find((e) => e.textContent.trim().startsWith("1130"));
    if (!b) return "no-deck";
    b.click();
    return "ok";
  })()`);
  if (deckPicked !== "ok") throw new Error("侧栏找不到卡组 1130");
  await sleep(800);
  await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find((e) => e.textContent.trim() === "新建卡片");
    if (!b) return "no-btn";
    b.click();
    return "ok";
  })()`);
  await sleep(700);
  const editorOk = await evaluate(`(() => {
    const el = document.querySelector(".tiku-editor");
    if (!el) return "no-editor";
    el.focus();
    return "ok";
  })()`);
  if (editorOk !== "ok") throw new Error("建卡弹窗里找不到编辑器");

  const before = fs.existsSync(MEDIA) ? fs.readdirSync(MEDIA).length : 0;
  const tenBefore = listTenMb();
  await evaluate(`(() => {
    const el = document.querySelector(".tiku-editor");
    const bytes = window.__mkPng(10 * ${MB});
    const file = new File([bytes], "big.png", { type: "image/png" });
    const dt = new DataTransfer();
    dt.items.add(file);
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
    return 1;
  })()`);
  let pasted = null;
  for (let i = 0; i < 200; i++) {
    pasted = await evaluate(`(() => {
      const img = document.querySelector(".tiku-editor img.tiku-image");
      return img && img.src.startsWith("blob:") ? { src: img.src.slice(0, 24), w: img.naturalWidth } : null;
    })()`);
    if (pasted) break;
    await sleep(100);
  }
  if (!pasted) throw new Error("粘贴 10 MB 图片后编辑器里没出图片节点");
  const after = fs.existsSync(MEDIA) ? fs.readdirSync(MEDIA).length : 0;
  console.log(`粘贴链路: 编辑器出图 ${pasted.src}…，media 目录 ${before} → ${after} 个文件`);

  // media 里新增的那个应当正好 10 MB（后面按 id 手工清）
  const fresh = listTenMb().filter((n) => !tenBefore.includes(n));
  console.log("粘贴新增的 10 MB 文件:", fresh.join(", ") || "（没有）");
  if (fresh.length !== 1) throw new Error(`粘贴应恰好新增 1 个 10 MB 文件，实际 ${fresh.length} 个`);

  // 关掉弹窗（取消 = 清草稿，不写库）
  await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find((e) => e.textContent.trim() === "取消");
    if (b) b.click();
    return 1;
  })()`);
  await sleep(400);

  console.log("\n=== 基线 ===");
  for (const r of rows) {
    console.log(
      `${r.mb} MB  上传 ${r.up.toFixed(0)} ms  读回 ${r.down.toFixed(0)} ms  堆峰值 ${fmtMb(r.peak)}  缓冲区峰值 ${fmtMb(r.peakBacking)}`,
    );
  }
  const ids = [...(await evaluate(`window.__assetIds`)), ...fresh];
  console.log("本次新增的 asset id:", ids.join(" "));
  console.log("控制台错误:", logs.length ? logs.join("\n") : "无");
  if (logs.length) throw new Error("控制台有错误");
  console.log("\n清理: 删掉 data/media 下上面这些 id");
  ws.close();
}

main().catch((e) => {
  console.error("FAIL:", e.message);
  process.exit(1);
});
