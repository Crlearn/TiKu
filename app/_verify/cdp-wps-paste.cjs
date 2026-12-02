/**
 * WPS 公式粘贴端到端验证：用本机 WPS 复制公式时抓到的真实剪贴板数据
 * （word-clipboard-fragment.html + 真实 text/plain 线性串）模拟粘贴进新建卡片编辑器，
 * 断言生成公式节点、LaTeX 是还原出的堆叠分式。
 *
 * 前置：dev 带调试端口跑着（9222）。只开弹窗不保存，最后点「取消」清草稿，不碰库。
 */
const fs = require("fs");
const path = require("path");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const FRAG = fs.readFileSync(path.join(__dirname, "word-clipboard-fragment.html"), "utf8");
// 真实 text/plain（本机 WPS 抓取），含占位符尾巴——转换器要能吃掉它
const PLAIN = "基期=现期-增长量=现期/(1+增长率)=增长量/增长率在此处键入公式。";
// 调试端口可用环境变量覆盖（默认 9223，测试实例用隔离数据目录）
const PORT = process.env.CDP_PORT || "9223";

(async () => {
  const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
  const page = targets.find((t) => t.type === "page");
  if (!page) throw new Error("没有找到页面 target");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = rej;
  });

  let seq = 0;
  const pending = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m);
      pending.delete(m.id);
    }
  };
  const send = (method, params = {}) => {
    const id = ++seq;
    ws.send(JSON.stringify({ id, method, params }));
    return new Promise((r) => pending.set(id, r));
  };
  await send("Runtime.enable");

  const evaluate = async (expr) => {
    const r = await send("Runtime.evaluate", {
      expression: expr,
      awaitPromise: true,
      returnByValue: true,
    });
    if (r.result?.exceptionDetails) {
      throw new Error(
        String(
          r.result.exceptionDetails.exception?.description ??
            JSON.stringify(r.result.exceptionDetails),
        ),
      );
    }
    return r.result?.result?.value;
  };

  // 等应用就绪
  for (let i = 0; i < 60; i++) {
    if (await evaluate(`document.querySelectorAll("[data-card-id]").length > 0`)) break;
    await sleep(300);
  }

  // 先进一个卡组（新建卡片入口需要在卡组视图里），再开新建卡片弹窗
  await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim().startsWith("1130"));
    if (b) b.click();
  })()`);
  await sleep(600);

  // 开新建卡片弹窗
  await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim() === "新建卡片");
    if (!b) throw new Error("找不到「新建卡片」按钮");
    b.click();
  })()`);

  let editorReady = false;
  for (let i = 0; i < 20; i++) {
    await sleep(300);
    editorReady = await evaluate(`!!document.querySelector(".tiku-editor")`);
    if (editorReady) break;
  }
  if (!editorReady) throw new Error("编辑器没出现");

  // 聚焦到编辑器开头
  await evaluate(`(() => {
    const ed = document.querySelector(".tiku-editor");
    ed.focus();
    const sel = window.getSelection();
    sel.selectAllChildren(ed);
    sel.collapseToStart();
  })()`);
  await sleep(200);

  // 模拟粘贴：DataTransfer 装 WPS 抓到的真实 html + text
  const result = await evaluate(`(() => {
    const dt = new DataTransfer();
    dt.setData("text/html", ${JSON.stringify(FRAG)});
    dt.setData("text/plain", ${JSON.stringify(PLAIN)});
    const ev = new ClipboardEvent("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(ev, "clipboardData", { value: dt });
    const ed = document.querySelector(".tiku-editor");
    ed.dispatchEvent(ev);
    const mathEls = [...ed.querySelectorAll(".tiku-math-inline")];
    return {
      mathCount: mathEls.length,
      latexList: mathEls.map(e => e.dataset.latex),
      text: ed.innerText,
    };
  })()`);
  await sleep(300);
  console.log("粘贴结果:", JSON.stringify(result, null, 2));

  const expected =
    "\\text{基期} = \\text{现期} - \\text{增长量} = \\frac{\\text{现期}}{1 + \\text{增长率}} = \\frac{\\text{增长量}}{\\text{增长率}}";
  if (result.mathCount !== 1) throw new Error(`应生成 1 个公式节点，实际 ${result.mathCount}`);
  if (result.latexList[0] !== expected) {
    throw new Error("LaTeX 不符:\n  实际 " + result.latexList[0] + "\n  期望 " + expected);
  }
  if (result.text.includes("键入公式")) throw new Error("占位符文字漏进正文了");

  // 点「取消」清草稿，不写库
  await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim() === "取消");
    if (b) b.click();
  })()`);
  await sleep(400);
  console.log("✅ E2E 通过：WPS 线性串粘贴 → 单个公式节点，分式结构完整；草稿已取消，未写库");
  ws.close();
})().catch((e) => {
  console.error("失败:", e.message);
  process.exit(1);
});
