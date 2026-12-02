/**
 * 第六轮界面自证：加粗 / 斜体 / 下划线的编辑、存库、复习正面渲染。
 *
 * 依赖 dev 带 `--remote-debugging-port=9222` 启动。
 *   node _verify/cdp-round6.cjs
 *
 * 会往真实库里建一张卡，跑完自动删掉。
 */
const fs = require("fs");
const path = require("path");

const OUT = path.join(__dirname);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const targets = await (await fetch("http://127.0.0.1:9222/json")).json();
  const page = targets.find((t) => t.type === "page");
  if (!page) throw new Error("没有找到页面目标");

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r, j) => {
    ws.onopen = r;
    ws.onerror = j;
  });

  let seq = 0;
  const pending = new Map();
  const errors = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m);
      pending.delete(m.id);
    } else if (m.method === "Runtime.exceptionThrown") {
      errors.push(
        String(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text),
      );
    } else if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") {
      errors.push(m.params.args.map((a) => a.value ?? a.description).join(" "));
    }
  };
  const send = (method, params = {}) => {
    const id = ++seq;
    ws.send(JSON.stringify({ id, method, params }));
    return new Promise((r) => pending.set(id, r));
  };
  const evaluate = async (expression) => {
    const r = await send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails));
    return r.result?.result?.value;
  };
  const shot = async (name) => {
    const r = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(OUT, `${name}.png`), Buffer.from(r.result.data, "base64"));
    console.log("shot", name);
  };
  const type = async (text) => {
    await send("Input.insertText", { text });
    await sleep(150);
  };
  const clickBtn = async (text) =>
    evaluate(`(() => {
      const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim() === ${JSON.stringify(text)});
      if (!b) return "no-btn";
      b.click();
      return "ok";
    })()`);
  const clickTool = async (titlePrefix) =>
    evaluate(`(() => {
      const b = [...document.querySelectorAll(".tiku-toolbar button")].find(e => e.title.startsWith(${JSON.stringify(titlePrefix)}));
      if (!b) return "no-btn";
      b.click();
      return "ok";
    })()`);
  const waitFor = async (cond, what, ms = 12000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (await evaluate(cond)) return true;
      await sleep(150);
    }
    throw new Error(`等不到：${what}`);
  };

  await send("Runtime.enable");
  await send("Page.enable");
  await send("Page.reload", { ignoreCache: true });
  await sleep(2500);

  // 1) 选卡组 → 新建
  await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim().startsWith("1130"));
    if (b) b.click();
  })()`);
  await sleep(800);
  console.log("新建卡片：", await clickBtn("新建卡片"));
  await sleep(700);

  const picked = await evaluate(`(() => {
    const sel = document.querySelector(".fixed.z-50 select");
    if (!sel) return "no-select";
    const opt = [...sel.options].find(o => o.textContent.trim() === "填空");
    if (!opt) return "no-option";
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set;
    setter.call(sel, opt.value);
    sel.dispatchEvent(new Event("change", { bubbles: true }));
    return "ok";
  })()`);
  await sleep(700);
  console.log("切填空：", picked);

  // 2) 打字 + 工具条加粗 / 斜体 / 下划线
  await evaluate(`document.querySelector(".tiku-editor").focus()`);
  await sleep(150);
  await type("正常");
  console.log("加粗按钮：", await clickTool("加粗"));
  await sleep(200);
  await type("粗体");
  console.log("斜体按钮：", await clickTool("斜体"));
  await sleep(200);
  await type("斜着");
  // 取消斜体、取消加粗，再打下划线
  await clickTool("斜体");
  await clickTool("加粗");
  await sleep(200);
  await type("常态");
  await clickTool("下划线");
  await sleep(200);
  await type("划线");
  await sleep(300);

  const html = await evaluate(`document.querySelector(".tiku-editor").innerHTML`);
  const active = await evaluate(
    `[...document.querySelectorAll(".tiku-toolbar button.is-active")].map(b => b.title)`,
  );
  console.log("编辑器 HTML：", JSON.stringify(html));
  console.log("当前高亮的样式按钮：", JSON.stringify(active));
  await shot("80-editor-marks");

  // 3) 保存 → 列表预览不应露出标签
  console.log("保存：", await clickBtn("保存"));
  await waitFor(`![...document.querySelectorAll("[data-card-id]")].every(r => !r.textContent.includes("正常粗体")) === false`, "新卡进列表");
  await sleep(800);
  const row = await evaluate(`(() => {
    const li = [...document.querySelectorAll("[data-card-id]")].find(e => e.textContent.includes("正常粗体"));
    if (!li) return "no-row";
    const p = li.querySelector("p");
    return { text: p ? p.innerText : "", tags: p ? p.innerHTML.replace(/<[^>]+>/g, "").length : 0 };
  })()`);
  console.log("列表行：", JSON.stringify(row));
  await shot("81-list-marks");

  // 4) 复习正面：<strong> / <em> / <u> 真的渲染出来
  await evaluate(`(() => {
    const li = [...document.querySelectorAll("[data-card-id]")].find(e => e.textContent.includes("正常粗体"));
    const r = li.getBoundingClientRect();
    li.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.left + 60, clientY: r.top + 18 }));
  })()`);
  await sleep(350);
  await evaluate(`(() => {
    const b = [...document.querySelectorAll("[role=menuitem]")].find(e => e.textContent.includes("立即练习"));
    if (b) b.click();
  })()`);
  await waitFor(`document.querySelectorAll(".tiku-content").length > 0`, "复习界面");
  await sleep(700);
  const front = await evaluate(`(() => {
    const c = document.querySelector(".tiku-content");
    return {
      text: c.innerText.replace(/\\s+/g, " ").trim(),
      html: c.innerHTML,
      strong: c.querySelectorAll("strong").length,
      em: c.querySelectorAll("em").length,
      u: c.querySelectorAll("u").length,
      weight: c.querySelector("strong") ? getComputedStyle(c.querySelector("strong")).fontWeight : "",
      deco: c.querySelector("u") ? getComputedStyle(c.querySelector("u")).textDecorationLine : "",
    };
  })()`);
  console.log("复习正面：", JSON.stringify(front));
  await shot("82-review-marks");

  // 5) 收尾：删掉这张测试卡
  await evaluate(`window.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape"}))`);
  await sleep(900);
  await evaluate(`(() => {
    const li = [...document.querySelectorAll("[data-card-id]")].find(e => e.textContent.includes("正常粗体"));
    if (!li) return "no-row";
    const r = li.getBoundingClientRect();
    li.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.left + 60, clientY: r.top + 18 }));
  })()`);
  await sleep(350);
  await evaluate(`(() => {
    const b = [...document.querySelectorAll("[role=menuitem]")].find(e => e.textContent.includes("删除卡片"));
    if (b) b.click();
  })()`);
  await sleep(500);
  console.log("确认删除：", await clickBtn("删除"));
  await sleep(900);
  const gone = await evaluate(
    `![...document.querySelectorAll("[data-card-id]")].some(e => e.textContent.includes("正常粗体"))`,
  );
  console.log("测试卡已删除：", gone);

  console.log("控制台错误：", errors.length ? errors.slice(0, 5) : "无");
  ws.close();
}

main().catch((e) => {
  console.error("FAILED", e.message);
  process.exit(1);
});
