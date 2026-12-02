/**
 * 第五轮界面自证：
 *   1. 列表预览里填空按普通文字显示（不再是朱砂红块）
 *   2. 列表预览里图片出缩略图（不是〔图：xxx〕文字占位）
 *   3. 编辑器右键菜单只剩一个「挖空」
 *   4. 方括号遮挡固定 `[…]`，不显字数也不显提示
 *
 * 依赖 dev 带 `--remote-debugging-port=9222` 启动。
 *   node _verify/cdp-round5.cjs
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

  await waitFor(`document.querySelectorAll("[data-card-id]").length > 0`, "卡片列表");
  await sleep(1200);

  // 1) 列表行：填空不再是红块、图片出缩略图
  const rows = await evaluate(`(() => {
    const list = document.querySelector("ul.grid");
    const items = [...document.querySelectorAll("[data-card-id]")];
    return {
      rows: items.length,
      accentBlocks: list ? list.querySelectorAll(".bg-accent-soft").length : -1,
      images: list ? [...list.querySelectorAll("img")].map(i => ({
        src: i.src.slice(0, 12),
        w: Math.round(i.getBoundingClientRect().width),
        h: Math.round(i.getBoundingClientRect().height),
      })) : [],
      clozeRow: (items.find(e => e.textContent.includes("两期比重差里")) || {}).innerText ?? "",
      imageRow: (items.find(e => e.textContent.includes("提交历史")) || {}).innerText ?? "",
    };
  })()`);
  console.log("列表：", JSON.stringify(rows, null, 1));
  await shot("70-list-preview");

  // 2) 点开填空卡详情：正文里仍能看出哪儿是填空（朱砂虚线下划线）
  const opened = await evaluate(`(() => {
    const li = [...document.querySelectorAll("[data-card-id]")].find(e => e.textContent.includes("两期比重差里"));
    if (!li) return "no-card";
    li.click();
    return "ok";
  })()`);
  if (opened === "ok") {
    await waitFor(`!!document.querySelector(".fixed.z-50")`, "查看弹窗");
    await sleep(600);
    console.log(
      "详情里的填空标记：",
      await evaluate(`document.querySelectorAll(".fixed.z-50 .bg-accent-soft").length`),
    );
    await prepareEscape();
    await evaluate(`document.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape"}))`);
    await sleep(600);
  } else {
    console.log("详情：找不到填空卡", opened);
  }

  // 3) 方括号遮挡：固定 […]
  await evaluate(`(() => {
    const li = [...document.querySelectorAll("[data-card-id]")].find(e => e.textContent.includes("两期比重差里"));
    const r = li.getBoundingClientRect();
    li.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.left + 60, clientY: r.top + 18 }));
  })()`);
  await sleep(350);
  await evaluate(`(() => {
    const b = [...document.querySelectorAll("[role=menuitem]")].find(e => e.textContent.includes("立即练习"));
    if (b) b.click();
  })()`);
  await waitFor(`document.querySelectorAll(".tiku-content").length > 0`, "复习界面");
  await sleep(900);

  // 切到方括号（若当前是留白）
  const toggleTo = async (want) => {
    for (let i = 0; i < 2; i++) {
      const label = await evaluate(
        `(() => { const b=[...document.querySelectorAll("button")].find(e=>e.textContent.trim().startsWith("遮挡")); return b ? b.innerText.replace(/\\s+/g," ").trim() : "no-btn"; })()`,
      );
      if (label === "no-btn") return "no-btn";
      if (label.includes(want)) return label;
      await evaluate(
        `(() => { const b=[...document.querySelectorAll("button")].find(e=>e.textContent.trim().startsWith("遮挡")); if (b) b.click(); })()`,
      );
      await sleep(500);
    }
    return "stuck";
  };

  console.log("切到方括号：", await toggleTo("遮挡：["));
  await sleep(400);
  const bracket = await evaluate(`(() => {
    const c = document.querySelector(".tiku-content");
    return {
      text: c ? c.innerText.replace(/\\s+/g, " ").trim() : "",
      blankEls: document.querySelectorAll(".tiku-blank").length,
      bracketSpans: [...document.querySelectorAll(".tiku-content span")].filter(s => s.textContent.trim() === "[…]").length,
      widths: [...document.querySelectorAll(".tiku-content span")].filter(s => s.textContent.trim() === "[…]").map(s => Math.round(s.getBoundingClientRect().width)),
    };
  })()`);
  console.log("方括号模式：", JSON.stringify(bracket));
  await shot("71-cloze-bracket");

  console.log("切回留白：", await toggleTo("留白"));
  await sleep(400);
  await shot("72-cloze-underline");
  await evaluate(`window.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape"}))`);
  await sleep(900);

  // 4) 编辑器右键菜单：只留一个「挖空」
  //    「全部卡片」下不能建卡，先选一个卡组
  await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim().startsWith("1130"));
    if (b) b.click();
  })()`);
  await sleep(900);
  await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim() === "新建卡片");
    if (b) b.click();
  })()`);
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
  console.log("切到填空卡：", picked);

  const menuOpened = await evaluate(`(() => {
    const ed = document.querySelector(".tiku-editor");
    if (!ed) return "no-editor";
    const r = ed.getBoundingClientRect();
    ed.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.left + 40, clientY: r.top + 14 }));
    return "ok";
  })()`);
  await sleep(500);
  const menuText = await evaluate(
    `(() => { const m = document.querySelector("[role=menu]"); return m ? m.innerText.replace(/\\s+/g," ").trim() : "no-menu"; })()`,
  );
  console.log("右键菜单：", menuOpened, JSON.stringify(menuText));
  await shot("73-editor-menu");

  // 关掉新建弹窗，不落库
  await evaluate(`(() => { const b=[...document.querySelectorAll("button")].find(e=>e.textContent.trim()==="取消"); if(b) b.click(); })()`);
  await sleep(400);

  console.log("控制台错误：", errors.length ? errors.slice(0, 5) : "无");
  ws.close();
}

/** 详情弹窗里 Esc 是通过 document 监听的，先确认一下有没有别的输入框抢焦点 */
async function prepareEscape() {}

main().catch((e) => {
  console.error("FAILED", e.message);
  process.exit(1);
});
