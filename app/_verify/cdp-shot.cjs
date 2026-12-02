/**
 * 用 WebView2 的远程调试端口（--remote-debugging-port=9222）对运行中的界面截图。
 *
 * 这只是本地验证手段，不参与打包。跑法：
 *   WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9222 npm run tauri dev
 *   node _verify/cdp-shot.cjs
 */

const fs = require("fs");
const path = require("path");

const OUT = path.join(__dirname);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
  // 每轮都从干净状态开始：HMR 留下的弹窗/会话状态会干扰点击
  await send("Page.reload", { ignoreCache: true });
  await sleep(2500);

  const evaluate = async (expression) => {
    const r = await send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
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

  const openPractice = async (needle) => {
    const opened = await evaluate(`(() => {
      const li = [...document.querySelectorAll("[data-card-id]")].find(e => e.textContent.includes(${JSON.stringify(needle)}));
      if (!li) return "no-card";
      const r = li.getBoundingClientRect();
      li.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.left + 60, clientY: r.top + 18 }));
      return "ok";
    })()`);
    if (opened !== "ok") throw new Error("找不到卡片: " + needle);
    await sleep(250);
    const clicked = await evaluate(`(() => {
      const b = [...document.querySelectorAll('[role="menuitem"]')].find(e => e.textContent.includes("立即练习"));
      if (!b) return "no-item";
      b.click();
      return "ok";
    })()`);
    if (clicked !== "ok") throw new Error("菜单里没有「立即练习」");
    await waitFor(`!!document.querySelector(".tiku-content")`, "复习界面");
    await sleep(700);
  };

  const reveal = async () => {
    await evaluate(`(() => {
      const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim() === "显示答案");
      if (!b) return "no-btn";
      b.click();
      return "ok";
    })()`);
    await sleep(600);
  };

  const escape = async () => {
    await evaluate(
      `window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`,
    );
    await sleep(700);
  };

  // 1) 列表
  await waitFor(`document.querySelectorAll("[data-card-id]").length > 0`, "卡片列表");
  await sleep(600);
  await shot("01-list");

  // 2) 图片卡
  await openPractice("［图：提交历史］");
  await shot("02-image-front");
  await reveal();
  await shot("03-image-back");
  await escape();

  // 3) 公式卡
  await openPractice("两期比重差的公式怎么写");
  await shot("04-formula-front");
  await reveal();
  await shot("05-formula-back");
  await escape();

  // 4) 编辑器 + 公式弹窗（先选一个卡组，否则「新建卡片」会被拦下）
  console.log(
    "选中 1130:",
    await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim().startsWith("1130"));
    if (!b) return "no-deck";
    b.click();
    return "ok";
  })()`),
  );
  await sleep(800);
  console.log(
    "打开新建卡片:",
    await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim() === "新建卡片");
    if (!b) return "no-btn";
    b.click();
    return "ok";
  })()`),
  );
  await sleep(400);
  await evaluate(`(() => {
    const b = document.querySelector('button[title="插入公式"]');
    if (!b) return "no-btn";
    b.click();
    return "ok";
  })()`);
  await sleep(400);
  await evaluate(`(() => {
    const ta = [...document.querySelectorAll("textarea")].pop();
    if (!ta) return "no-ta";
    const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
    set.call(ta, "\\\\dfrac{A}{B} \\\\times \\\\dfrac{a-b}{1+a}");
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    return "ok";
  })()`);
  await sleep(500);
  await shot("06-formula-dialog");

  // 5) 结果自检
  const stats = await evaluate(`(() => {
    const c = document.querySelector(".tiku-content");
    return {
      title: document.title,
      cards: document.querySelectorAll("[data-card-id]").length,
      svgInDialog: document.querySelectorAll('.fixed textarea ~ * svg, .fixed svg').length,
    };
  })()`);
  console.log("stats:", JSON.stringify(stats));
  if (logs.length) console.log("控制台日志:\n" + logs.join("\n"));
  else console.log("控制台无错误");

  ws.close();
}

main().catch((e) => {
  console.error("失败:", e.message);
  process.exit(1);
});
