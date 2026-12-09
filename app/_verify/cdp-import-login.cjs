/**
 * 复核三件事（都是用户报的）：
 *   1. 数据面板里「从导出文件 / Anki 牌组导入（合并）」确实在「导出」上面，且空列表时会写出正在查的目录；
 *   2. 只配了百度、没配 WebDAV 时，打开面板应当直接是「已登录」，不再显示授权码输入框；
 *   3. 复习记录的时间不再是 NaN-NaN-NaN，题干筛选框敲字不炸。
 *
 * 走临时 WebView2 数据目录（WEBVIEW2_USER_DATA_FOLDER），
 * 这样用户自己的安装版开着也能起第二个实例。
 */
const fs = require("fs");
const path = require("path");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const OUT = __dirname;

(async () => {
  const targets = await (await fetch("http://127.0.0.1:9222/json")).json();
  const t = targets.find((x) => x.type === "page") || targets[0];
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  let id = 0;
  const pending = new Map();
  const exceptions = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.method === "Runtime.exceptionThrown") {
      exceptions.push(m.params.exceptionDetails?.exception?.description || "unknown");
    }
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m);
      pending.delete(m.id);
    }
  };
  const send = (method, params = {}) => {
    const i = ++id;
    ws.send(JSON.stringify({ id: i, method, params }));
    return new Promise((r) => pending.set(i, r));
  };
  const ev = async (expression, awaitPromise = false) => {
    const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise });
    if (r.result.exceptionDetails) {
      throw new Error(
        JSON.stringify(r.result.exceptionDetails.exception?.description || r.result.exceptionDetails),
      );
    }
    return r.result.result.value;
  };
  const shot = async (name) => {
    const r = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(OUT, name), Buffer.from(r.result.data, "base64"));
    console.log("截图", name);
  };
  const waitFor = async (expr, ms = 8000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (await ev(expr)) return true;
      await sleep(120);
    }
    return false;
  };

  await send("Runtime.enable");
  await send("Page.enable");

  const ok = (label, cond, extra = "") =>
    console.log(`${cond ? "PASS" : "FAIL"} ${label}${extra ? " — " + extra : ""}`);

  // 侧栏按钮按文字点，避免依赖顺序
  const clickText = (text) => `
    (() => {
      const b = [...document.querySelectorAll("button")].find(
        (x) => x.textContent.trim() === ${JSON.stringify(text)},
      );
      if (!b) return false;
      b.click();
      return true;
    })()
  `;

  ok("界面已加载", await waitFor(`!!document.querySelector("button")`), "");

  ok("点开「数据与备份」", await ev(clickText("数据与备份")));
  ok("面板出现", await waitFor(`!!document.querySelector("[data-backup-panel]")`));

  // ---- 1. 导入区块的位置与空态 ----
  const geo = await ev(`
    (() => {
      const imp = document.querySelector("[data-import-section]");
      const exp = document.querySelector("[data-export-section]");
      const cloud = document.querySelector("[data-cloud-section]");
      const bk = document.querySelector("[data-backup-list]");
      if (!imp || !exp) return { missing: true };
      const top = (el) => el.getBoundingClientRect().top;
      return {
        impTop: Math.round(top(imp)),
        expTop: Math.round(top(exp)),
        cloudTop: cloud ? Math.round(top(cloud)) : null,
        backupTop: bk ? Math.round(top(bk)) : null,
        importHeading: imp.querySelector("p")?.textContent.trim() || "",
        importText: imp.innerText.replace(/\\s+/g, " ").slice(0, 400),
        hasSelect: !!imp.querySelector("[data-import-select]"),
      };
    })()
  `);
  console.log("  区块位置：", JSON.stringify(geo, null, 2));
  ok("导入区块存在", !geo.missing);
  ok("导入在导出上面", geo.impTop < geo.expTop, `imp=${geo.impTop} exp=${geo.expTop}`);
  ok("导入标题正确", (geo.importHeading || "").includes("导入（合并）"), geo.importHeading);
  ok(
    "空态写出了正在查的目录",
    geo.hasSelect || /正在查：.*\\导出/.test(geo.importText) || /正在查：.*导出/.test(geo.importText),
    geo.importText,
  );

  await ev(`document.querySelector("[data-import-section]").scrollIntoView({block:"center"})`);
  await sleep(300);
  await shot("A1-import-section.png");

  // ---- 2. 百度登录态 ----
  const switched = await ev(`
    (() => {
      const b = document.querySelector('[data-cloud-provider="baidu"]');
      if (!b) return false;
      b.click();
      return true;
    })()
  `);
  ok("切到百度网盘页签", switched);
  await sleep(500);
  const baidu = await ev(`
    (() => {
      const acc = document.querySelector("[data-baidu-account]");
      const auth = document.querySelector("[data-baidu-authorize]");
      const code = document.querySelector("[data-baidu-code]");
      const dir = document.querySelector("[data-baidu-dir]");
      return {
        loggedIn: !!acc,
        accountText: acc ? acc.innerText.replace(/\\s+/g, " ").trim() : "",
        authorizeShown: !!auth,
        codeShown: !!code,
        remoteDir: dir ? dir.value : null,
      };
    })()
  `);
  console.log("  百度状态：", JSON.stringify(baidu, null, 2));
  ok("显示为已登录（不再要授权码）", baidu.loggedIn && !baidu.authorizeShown && !baidu.codeShown);
  ok("远端目录有值", !!baidu.remoteDir, String(baidu.remoteDir));

  await ev(`document.querySelector("[data-cloud-section]").scrollIntoView({block:"center"})`);
  await sleep(300);
  await shot("A2-baidu-logged-in.png");

  // 关面板
  await ev(`
    (() => {
      const b = [...document.querySelectorAll("[data-backup-panel] button")].find(
        (x) => x.getAttribute("title") === "关闭",
      );
      if (b) { b.click(); return true; }
      return false;
    })()
  `);
  await sleep(400);

  // ---- 3. 复习记录 ----
  ok("点开「复习记录」", await ev(`(() => {
    const b = document.querySelector("[data-open-review-log]");
    if (!b) return false;
    b.click();
    return true;
  })()`));
  ok("记录面板出现", await waitFor(`!!document.querySelector("[data-review-log-rows]")`));
  await sleep(600);

  const log = await ev(`
    (() => {
      const rows = [...document.querySelectorAll("[data-review-log-rows] li")];
      const first = rows[0];
      const stamp = first ? first.querySelector("span")?.textContent.trim() : "";
      const meta = first ? first.querySelectorAll("p")[1]?.textContent.trim() : "";
      return {
        count: rows.length,
        stamp,
        meta,
        anyNaN: /NaN/.test(document.querySelector("[data-review-log-rows]").innerText),
      };
    })()
  `);
  console.log("  复习记录：", JSON.stringify(log, null, 2));
  ok("没有 NaN", !log.anyNaN, log.stamp);
  ok("时间格式正常", /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(log.stamp || ""), log.stamp);

  // 筛选框敲字：以前 r.card_id 是 undefined，这里会直接抛异常
  await ev(`
    (() => {
      const el = document.querySelector("[data-review-log-query]");
      if (!el) return false;
      const set = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
      set.call(el, "a");
      el.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    })()
  `);
  await sleep(400);
  const filtered = await ev(`
    (() => {
      const box = document.querySelector("[data-review-log-rows]");
      return {
        alive: !!box && box.innerText.length > 0,
        text: box ? box.innerText.replace(/\\s+/g, " ").slice(0, 120) : "",
      };
    })()
  `);
  ok("筛选框敲字不炸", filtered.alive, filtered.text);
  ok("无未捕获异常", exceptions.length === 0, exceptions.slice(0, 2).join(" | "));

  await shot("A3-review-log.png");

  ws.close();
  process.exit(0);
})().catch((e) => {
  console.error("脚本失败：", e.message);
  process.exit(1);
});
