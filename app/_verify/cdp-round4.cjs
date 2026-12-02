/**
 * 第四轮界面自证：列表渲染公式、点卡片看详情、填空留白 / 方括号、编辑器右键菜单。
 *
 * 依赖 dev 带 `--remote-debugging-port=9222` 启动。
 *   node _verify/cdp-round4.cjs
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
      errors.push(String(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text));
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
    const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails));
    return r.result?.result?.value;
  };
  const shot = async (name) => {
    const r = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(OUT, `${name}.png`), Buffer.from(r.result.data, "base64"));
    console.log("shot", name);
  };
  const waitFor = async (cond, what, ms = 8000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (await evaluate(cond)) return true;
      await sleep(120);
    }
    throw new Error(`等不到：${what}`);
  };

  await send("Runtime.enable");
  await send("Page.enable");
  await send("Page.reload", { ignoreCache: true });
  await sleep(2500);

  // 1) 列表：公式是否真的排出来、计数是否真实
  await waitFor(`document.querySelectorAll("[data-card-id]").length > 0`, "卡片列表");
  await sleep(800);

  const listed = await evaluate(`(() => {
    const rows = [...document.querySelectorAll("[data-card-id]")];
    return rows.map(r => ({
      text: r.innerText.replace(/\\s+/g, " ").trim().slice(0, 80),
      svg: r.querySelectorAll("svg").length,
    }));
  })()`);
  console.log("列表行：", JSON.stringify(listed, null, 1));

  const header = await evaluate(
    `document.querySelector("header p.text-\\\\[12px\\\\]")?.innerText ?? ""`,
  );
  const learnBtn = await evaluate(
    `(() => { const b=[...document.querySelectorAll("button")].find(e=>e.textContent.trim().startsWith("学习")); return b ? b.innerText.replace(/\\s+/g," ") : "no-btn"; })()`,
  );
  console.log("计数行：", JSON.stringify(header), " 按钮：", JSON.stringify(learnBtn));
  await shot("60-list-formula");

  // 2) 点卡片 → 查看界面
  const clicked = await evaluate(`(() => {
    const li = [...document.querySelectorAll("[data-card-id]")].find(e => e.textContent.includes("两期比重差的公式怎么写"));
    if (!li) return "no-card";
    li.click();
    return "ok";
  })()`);
  if (clicked !== "ok") throw new Error("找不到公式卡");
  await waitFor(`!!document.querySelector(".fixed.z-50")`, "查看弹窗");
  await sleep(700);
  const detail = await evaluate(`(() => {
    const box = document.querySelector(".fixed.z-50");
    return {
      text: box.innerText.replace(/\\s+/g, " ").slice(0, 160),
      svg: box.querySelectorAll("svg").length,
      hasEdit: [...box.querySelectorAll("button")].some(b => b.textContent.trim() === "编辑"),
      fields: [...box.querySelectorAll("section > p")].map(p => p.innerText),
    };
  })()`);
  console.log("查看界面：", JSON.stringify(detail));
  await shot("61-detail");

  // 查看界面里点「编辑」应该进编辑器
  const toEdit = await evaluate(`(() => {
    const b = [...document.querySelectorAll(".fixed.z-50 button")].find(e => e.textContent.trim() === "编辑");
    if (!b) return "no-edit";
    b.click();
    return "ok";
  })()`);
  await sleep(900);
  const editorOpen = await evaluate(`(() => {
    const box = [...document.querySelectorAll(".fixed")].find(e => e.textContent.includes("编辑卡片"));
    return box ? box.innerText.replace(/\\s+/g," ").slice(0, 60) : "no-editor";
  })()`);
  console.log("从查看进编辑：", toEdit, JSON.stringify(editorOpen));
  await shot("62-detail-edit");
  await evaluate(`(() => { document.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape"})); })()`);
  await evaluate(`(() => { const b=[...document.querySelectorAll("button")].find(e=>e.textContent.trim()==="取消"); if(b) b.click(); })()`);
  await sleep(500);

  // 3) 填空遮挡：留白 / 方括号
  await evaluate(`(() => {
    const li = [...document.querySelectorAll("[data-card-id]")].find(e => e.textContent.includes("两期比重差里"));
    const r = li.getBoundingClientRect();
    li.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.left + 60, clientY: r.top + 18 }));
  })()`);
  await sleep(300);
  await evaluate(`(() => {
    const b = [...document.querySelectorAll("[role=menuitem]")].find(e => e.textContent.includes("立即练习"));
    if (b) b.click();
  })()`);
  await waitFor(`document.querySelectorAll(".tiku-content").length > 0`, "复习界面");
  await sleep(800);

  const blank = await evaluate(`(() => {
    const els = [...document.querySelectorAll(".tiku-blank")];
    const content = document.querySelector(".tiku-content");
    return {
      count: els.length,
      widths: els.map(e => Math.round(e.getBoundingClientRect().width)),
      text: content ? content.innerText.replace(/\\s+/g, " ").trim() : "",
      toggle: [...document.querySelectorAll("button")].map(b => b.textContent.trim()).find(t => t.startsWith("遮挡")),
    };
  })()`);
  console.log("留白模式：", JSON.stringify(blank));
  await shot("63-cloze-underline");

  await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim().startsWith("遮挡"));
    if (b) b.click();
  })()`);
  await sleep(600);
  const bracket = await evaluate(`(() => {
    const content = document.querySelector(".tiku-content");
    return {
      blanks: document.querySelectorAll(".tiku-blank").length,
      text: content ? content.innerText.replace(/\\s+/g, " ").trim() : "",
      toggle: [...document.querySelectorAll("button")].map(b => b.textContent.trim()).find(t => t.startsWith("遮挡")),
    };
  })()`);
  console.log("方括号模式：", JSON.stringify(bracket));
  await shot("64-cloze-bracket");
  // 切回留白，保持默认
  await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim().startsWith("遮挡"));
    if (b) b.click();
  })()`);
  await sleep(400);
  await evaluate(`(() => { window.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape"})); })()`);
  await sleep(900);

  // 4) 新建卡片：填空类型才有挖空按钮，右键有菜单
  //    「全部卡片」下不允许建卡（没有目标卡组），先选一个卡组
  const deckPicked = await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim().startsWith("1130"));
    if (!b) return "no-deck";
    b.click();
    return "ok";
  })()`);
  await sleep(900);
  console.log("选卡组：", deckPicked);

  await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim() === "新建卡片");
    if (b) b.click();
  })()`);
  await sleep(600);

  const pickType = async (label) =>
    evaluate(`(() => {
      const sel = document.querySelector(".fixed.z-50 select");
      if (!sel) return "no-select";
      const opt = [...sel.options].find(o => o.textContent.trim() === ${JSON.stringify(label)});
      if (!opt) return "no-option";
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set;
      setter.call(sel, opt.value);
      sel.dispatchEvent(new Event("change", { bubbles: true }));
      return "ok";
    })()`);

  const tooltips = async () =>
    evaluate(`[...document.querySelectorAll(".tiku-toolbar button")].map(b => b.title)`);

  console.log("问答卡工具条：", JSON.stringify(await tooltips()));
  console.log("切到填空：", await pickType("填空"));
  await sleep(700);
  console.log("填空卡工具条：", JSON.stringify(await tooltips()));
  await shot("65-modal-cloze-toolbar");

  // 右键菜单
  const menu = await evaluate(`(() => {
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
  console.log("编辑器右键菜单：", menu, JSON.stringify(menuText));
  await shot("66-editor-menu");

  console.log("控制台错误：", errors.length ? errors.slice(0, 5) : "无");
  ws.close();
}

main().catch((e) => {
  console.error("FAILED", e.message);
  process.exit(1);
});
