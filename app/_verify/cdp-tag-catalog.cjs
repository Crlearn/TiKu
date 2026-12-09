/**
 * P1-9 独立标签目录的实机复核：
 *   1. v10 → v11 迁移后，存量 5 个标签出现在侧栏
 *   2. 能新建空标签（count = 0）
 *   3. 右键改色后色点出现
 *   4. 拖拽排序改变顺序
 *   5. 点标签能筛选；刷新后标签与颜色仍在
 *
 * 依赖 dev 实例已起（CDP 9222）。验证产生的「验证新标签」由脚本末尾自行删除。
 */
const fs = require("fs");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const targets = await (await fetch("http://127.0.0.1:9222/json")).json();
  const page = targets.find((x) => x.type === "page") || targets[0];
  const ws = new WebSocket(page.webSocketDebuggerUrl);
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
  const ev = async (expr) => {
    const r = await send("Runtime.evaluate", {
      expression: expr,
      returnByValue: true,
      awaitPromise: true,
    });
    return r.result?.result?.value;
  };
  const ok = (name, cond, extra = "") => {
    console.log(`${cond ? "PASS" : "FAIL"} ${name}${extra ? " | " + extra : ""}`);
    if (!cond) process.exitCode = 1;
  };
  const names = () =>
    ev(`[...document.querySelectorAll("[data-tag]")].map(e => e.dataset.tag)`);
  const attrs = () =>
    ev(`[...document.querySelectorAll("[data-tag]")].map(e => ({
      tag: e.dataset.tag, id: e.dataset.tagId, color: e.dataset.tagColor,
      text: e.innerText.replace(/\\s+/g, " ").trim()
    }))`);

  await send("Runtime.enable");
  await sleep(800);

  const before = await attrs();
  console.log("初始标签:", before.map((t) => `${t.tag}(${t.text})`).join("、"));
  ok("v11 迁移后的存量标签都在", before.length >= 5, `${before.length} 个`);
  ok("标签区不再因空而隐藏", await ev(`!!document.querySelector("[data-tag-add]")`));

  // 1. 新建空标签
  await ev(`document.querySelector("[data-tag-add]").click()`);
  await sleep(250);
  ok("新建输入框出现", await ev(`!!document.querySelector("[data-tag-input]")`));
  await send("Input.insertText", { text: "验证新标签" });
  await sleep(150);
  await send("Input.dispatchKeyEvent", {
    type: "keyDown",
    key: "Enter",
    code: "Enter",
    windowsVirtualKeyCode: 13,
  });
  await sleep(900);
  const afterAdd = await attrs();
  const fresh = afterAdd.find((t) => t.tag === "验证新标签");
  ok("空标签出现在侧栏", !!fresh);
  ok("空标签计数为 0", fresh?.text.endsWith("0"), fresh?.text);

  // 2. 右键改色
  await ev(`(() => {
    const e = [...document.querySelectorAll("[data-tag]")].find(x => x.dataset.tag === "验证新标签");
    e.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 180, clientY: 260 }));
    return true;
  })()`);
  await sleep(350);
  ok("标签右键菜单出现", await ev(`!!document.querySelector("[role=menu]")`));
  const colors = await ev(`[...document.querySelectorAll("[role=menuitem]")].map(e => e.innerText.trim())`);
  ok("菜单里有预设颜色", colors.includes("朱砂"), colors.join("/"));
  await ev(`(() => {
    const item = [...document.querySelectorAll("[role=menuitem]")].find(e => e.innerText.trim() === "朱砂");
    item.click(); return true;
  })()`);
  await sleep(900);
  let tinted = (await attrs()).find((t) => t.tag === "验证新标签");
  ok("色点写进了标签目录", tinted?.color === "#b8452f", tinted?.color);

  // 3. 拖拽排序：把最后一个拖到第一位
  const pre = await names();
  await ev(`(() => {
    const els = [...document.querySelectorAll("[data-tag]")];
    const dt = new DataTransfer();
    els[els.length - 1].dispatchEvent(new DragEvent("dragstart", { bubbles: true, dataTransfer: dt }));
    return true;
  })()`);
  await sleep(200);
  await ev(`(() => {
    const els = [...document.querySelectorAll("[data-tag]")];
    const dt = new DataTransfer();
    els[0].dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: dt }));
    return true;
  })()`);
  await sleep(150);
  await ev(`(() => {
    const els = [...document.querySelectorAll("[data-tag]")];
    const dt = new DataTransfer();
    els[0].dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
    return true;
  })()`);
  await sleep(900);
  const post = await names();
  ok("拖动后顺序改变", post[0] === pre[pre.length - 1], `${pre.join(",")} → ${post.join(",")}`);

  // 4. 点标签筛选
  await ev(`(() => {
    const e = [...document.querySelectorAll("[data-tag]")].find(x => x.dataset.tag === "验证新标签");
    e.click(); return true;
  })()`);
  await sleep(700);
  const activeClass = await ev(`(() => {
    const e = [...document.querySelectorAll("[data-tag]")].find(x => x.dataset.tag === "验证新标签");
    return e.className.includes("bg-accent-soft");
  })()`);
  ok("点标签进入筛选态", activeClass);

  // 5. 刷新后仍在（后端持久化）
  await ev(`location.reload(); true`);
  await sleep(3000);
  const afterReload = await attrs();
  const persisted = afterReload.find((t) => t.tag === "验证新标签");
  ok("刷新后空标签仍在", !!persisted);
  ok("刷新后颜色仍在", persisted?.color === "#b8452f", persisted?.color);

  // 清掉验证用的标签（只存在于 tag 表，没有贴到卡上）
  await ev(`(() => {
    const e = [...document.querySelectorAll("[data-tag]")].find(x => x.dataset.tag === "验证新标签");
    if (!e) return false;
    e.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 180, clientY: 260 }));
    return true;
  })()`);
  await sleep(300);
  await ev(`(() => {
    const item = [...document.querySelectorAll("[role=menuitem]")].find(e => e.innerText.includes("删除这个标签"));
    if (!item) return false;
    item.click(); return true;
  })()`);
  await sleep(300);
  await ev(`(() => {
    const btn = [...document.querySelectorAll("button")].find(e => e.innerText.trim() === "删除");
    if (!btn) return false;
    btn.click(); return true;
  })()`);
  await sleep(800);
  ok("验证标签已清掉", !(await names()).includes("验证新标签"));

  ok("全程无未捕获异常", exceptions.length === 0, exceptions.slice(0, 2).join(" | "));

  const shot = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
  fs.writeFileSync(`${__dirname}/B1-tag-catalog.png`, Buffer.from(shot.result.data, "base64"));

  ws.close();
  process.exit(process.exitCode || 0);
})().catch((e) => {
  console.error("验证脚本自身出错:", e);
  process.exit(2);
});
