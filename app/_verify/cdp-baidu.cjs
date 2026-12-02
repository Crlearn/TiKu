/**
 * 百度网盘通道的界面验证（不碰真账号）。
 *
 * 只验「面板能切换、两套表单互斥、未登录态的按钮齐全」这几件事——
 * 真正的授权要人到浏览器里点同意，脚本代不了，那一步留给人工。
 *
 * 前提：`WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9222 npx tauri dev`
 */
const fs = require("fs");
const path = require("path");

const OUT = "D:/Develop/TiKu/app/_verify";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const checks = [];
function check(name, ok, extra = "") {
  checks.push({ name, ok, extra });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${extra ? "  " + extra : ""}`);
}

(async () => {
  const targets = await (await fetch("http://127.0.0.1:9222/json")).json();
  const page = targets.find((t) => t.type === "page");
  if (!page) throw new Error("没找到页面，dev 窗口起来了吗");

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = rej;
  });

  let seq = 0;
  const pending = new Map();
  const errors = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m);
      pending.delete(m.id);
    } else if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") {
      errors.push(m.params.args.map((a) => a.value ?? a.description).join(" "));
    } else if (m.method === "Runtime.exceptionThrown") {
      errors.push(m.params.exceptionDetails.text);
    }
  };

  const send = (method, params = {}) =>
    new Promise((res) => {
      const id = ++seq;
      pending.set(id, res);
      ws.send(JSON.stringify({ id, method, params }));
    });

  await send("Runtime.enable");
  await send("Page.enable");

  /** 在页面里跑一段表达式，返回值 */
  async function js(expr) {
    const r = await send("Runtime.evaluate", {
      expression: expr,
      awaitPromise: true,
      returnByValue: true,
    });
    if (r.result?.exceptionDetails) {
      throw new Error(r.result.exceptionDetails.exception?.description ?? "evaluate 失败");
    }
    return r.result?.result?.value;
  }

  const shot = async (name) => {
    const r = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(OUT, name), Buffer.from(r.result.data, "base64"));
  };

  // 1) 打开「数据与备份」
  const opened = await js(`(() => {
    const b = [...document.querySelectorAll("button")].find(x => x.textContent.includes("数据与备份"));
    if (!b) return false;
    b.click();
    return true;
  })()`);
  check("侧栏有「数据与备份」入口", opened === true);
  await sleep(600);

  check("面板已打开", (await js(`!!document.querySelector("[data-cloud-section]")`)) === true);

  // 2) 默认是 WebDAV
  check(
    "默认显示 WebDAV 表单",
    (await js(`!!document.querySelector("[data-cloud-url]")`)) === true,
  );
  check(
    "默认没有百度表单",
    (await js(`!document.querySelector("[data-baidu-authorize]")`)) === true,
  );

  // 3) 切到百度网盘
  await js(`document.querySelector('[data-cloud-provider="baidu"]').click()`);
  await sleep(300);

  check(
    "切到百度后出现「打开百度授权页」",
    (await js(`!!document.querySelector("[data-baidu-authorize]")`)) === true,
  );
  check(
    "切到百度后出现授权码输入框",
    (await js(`!!document.querySelector("[data-baidu-code]")`)) === true,
  );
  check(
    "切到百度后出现「完成登录」",
    (await js(`!!document.querySelector("[data-baidu-exchange]")`)) === true,
  );
  check(
    "WebDAV 的地址输入框已隐藏",
    (await js(`!document.querySelector("[data-cloud-url]")`)) === true,
  );
  check(
    "上传/看远端按钮仍在（两通道共用）",
    (await js(`!!document.querySelector("[data-cloud-upload]") && !!document.querySelector("[data-cloud-list]")`)) === true,
  );

  // 4) 未登录时「完成登录」应该是禁用的
  check(
    "没填授权码时「完成登录」禁用",
    (await js(`document.querySelector("[data-baidu-exchange]").disabled === true`)) === true,
  );

  // 5) 上传按钮在没有本地备份/未登录时应禁用（cloudReady=false 走 baidu 分支）
  check(
    "未登录时「上传」按钮禁用",
    (await js(`document.querySelector("[data-cloud-upload]").disabled === true`)) === true,
  );

  await shot("baidu-panel.png");

  // 6) 切回 WebDAV，表单要回来
  await js(`document.querySelector('[data-cloud-provider="dav"]').click()`);
  await sleep(300);
  check(
    "切回 WebDAV 表单恢复",
    (await js(`!!document.querySelector("[data-cloud-url]") && !document.querySelector("[data-baidu-authorize]")`)) === true,
  );

  // 7) 收尾：关掉面板
  await js(`window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
  await sleep(300);
  check("Escape 能关上面板", (await js(`!document.querySelector("[data-cloud-section]")`)) === true);

  check("控制台无报错", errors.length === 0, errors.slice(0, 3).join(" | "));

  const bad = checks.filter((c) => !c.ok).length;
  console.log(`\n${checks.length - bad}/${checks.length} 通过`);
  ws.close();
  process.exit(bad ? 1 : 0);
})().catch((e) => {
  console.error("脚本崩了：", e);
  process.exit(1);
});
