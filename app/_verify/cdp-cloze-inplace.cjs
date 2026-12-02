/**
 * 填空「原处揭示」的端到端验证。
 *
 * 要验的是：复习正面挖空处是一条按字数撑开的浅色块，点它就地在原处变成答案，
 * 页面里不再出现「上面遮着、下面又整段重复一遍」的第二份内容。
 *
 * 跑法（先带调试端口起 dev）：
 *   WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9222 npm run tauri dev
 *   node _verify/cdp-cloze-inplace.cjs
 */

const fs = require("fs");
const path = require("path");

const OUT = path.join(__dirname);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CLOZE_NOTETYPE = "00000000-0000-0000-0000-000000000004";
const TEXT = "比重差小于增长率差";
const MARK = "比重差小于增长率差";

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
  await send("Page.reload", { ignoreCache: true });
  await sleep(3000);

  const evaluate = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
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

  const VK = { Home: 36, End: 35, ArrowLeft: 37, ArrowRight: 39, Enter: 13, Escape: 27 };
  const key = async (k, modifiers = 0) => {
    await send("Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key: k,
      code: k,
      windowsVirtualKeyCode: VK[k] ?? 0,
      modifiers,
    });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: k, code: k, modifiers });
    await sleep(120);
  };

  const clickByText = async (text) =>
    evaluate(`(() => {
      const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim() === ${JSON.stringify(text)});
      if (!b) return "no-btn";
      b.click();
      return "ok";
    })()`);

  /** 把光标移到行首再右移 n 个位置，然后向右选 n 个字，点挖空按钮 */
  const cloze = async (offset, len) => {
    await key("Home");
    for (let i = 0; i < offset; i++) await key("ArrowRight");
    for (let i = 0; i < len; i++) await key("ArrowRight", 8);
    const picked = await evaluate(`window.getSelection().toString()`);
    const ok = await evaluate(`(() => {
      const b = [...document.querySelectorAll("button")].find(e => (e.title || "").startsWith("挖空"));
      if (!b) return "no-btn";
      b.click();
      return "ok";
    })()`);
    if (ok !== "ok") throw new Error("找不到挖空按钮");
    await sleep(400);
    return picked;
  };

  // ---------- 1) 建一张有两处填空的卡 ----------
  await waitFor(`document.querySelectorAll("[data-card-id]").length > 0`, "卡片列表");
  // 「全部卡片」是跨组视图，新建需要落在某个具体卡组上，先进 1130
  const deckOk = await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim().startsWith("1130"));
    if (!b) return "no-deck";
    b.click();
    return "ok";
  })()`);
  if (deckOk !== "ok") throw new Error("找不到卡组 1130");
  await sleep(900);
  if ((await clickByText("新建卡片")) !== "ok") throw new Error("找不到新建卡片按钮");
  await waitFor(`!!document.querySelector("select")`, "建卡弹窗");

  const swapped = await evaluate(`(() => {
    const sel = document.querySelector("select");
    const set = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set;
    set.call(sel, ${JSON.stringify(CLOZE_NOTETYPE)});
    sel.dispatchEvent(new Event("change", { bubbles: true }));
    return "ok";
  })()`);
  if (swapped !== "ok") throw new Error("切到填空类型失败");
  await sleep(600);

  await evaluate(`(() => {
    const el = document.querySelector(".tiku-editor");
    el.focus();
    const sel = window.getSelection();
    sel.selectAllChildren(el);
    sel.collapseToEnd();
    return "ok";
  })()`);
  await send("Input.insertText", { text: TEXT });
  await sleep(400);

  const first = await cloze(3, 2);
  console.log("第一处挖空选中:", JSON.stringify(first));
  if (first !== "小于") throw new Error("第一处选区不对: " + first);

  // 填空包住「小于」后，光标位置是 比(1)重(2)差(3)小(4)于(5)增(6)…，所以第二处在偏移 5
  const second = await cloze(5, 4);
  console.log("第二处挖空选中:", JSON.stringify(second));
  if (second !== "增长率差") throw new Error("第二处选区不对: " + second);
  await shot("20-cloze-editor-two");

  await key("Enter", 2);
  await sleep(1600);
  if (!(await evaluate(`document.body.innerText.includes("卡片已保存")`))) throw new Error("没保存成功");

  // ---------- 2) 立即练习 ----------
  const opened = await evaluate(`(() => {
    const li = [...document.querySelectorAll("[data-card-id]")].find(e => e.textContent.includes(${JSON.stringify(MARK)}));
    if (!li) return "no-card";
    const r = li.getBoundingClientRect();
    li.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.left + 60, clientY: r.top + 18 }));
    return "ok";
  })()`);
  if (opened !== "ok") throw new Error("列表里没找到刚建的卡");
  await sleep(350);
  await evaluate(`(() => {
    const b = [...document.querySelectorAll('[role="menuitem"]')].find(e => e.textContent.includes("立即练习"));
    if (b) b.click();
  })()`);
  await waitFor(`!!document.querySelector(".tiku-content")`, "复习界面");
  await sleep(700);

  const probe = () =>
    evaluate(`(() => {
      const content = document.querySelector(".tiku-content");
      const rect = (el) => {
        const r = el?.getBoundingClientRect();
        return r ? { left: Math.round(r.left), top: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) } : null;
      };
      const blanks = [...document.querySelectorAll("[data-tiku-blank]")];
      const clozes = [...document.querySelectorAll("[data-tiku-cloze]")];
      return {
        contents: document.querySelectorAll(".tiku-content").length,
        blanks: blanks.length,
        clozes: clozes.length,
        blankText: clozes.map(e => e.textContent).join("|"),
        // 位置比的是「第一处挖空」和「第一处揭开的答案」，不能各取数组第一个就比
        firstBlank: rect(blanks[0]),
        firstCloze: rect(clozes[0]),
        inner: (content?.innerText ?? "").replace(/\\n/g, " / "),
      };
    })()`);

  const front = await probe();
  console.log("正面:", JSON.stringify(front));
  await shot("21-cloze-front-inplace");

  if (front.contents !== 1) throw new Error(`正面不该有 ${front.contents} 段正文`);
  if (front.blanks !== 2) throw new Error(`正面应有 2 处空白，实际 ${front.blanks}`);
  if (front.clozes !== 0) throw new Error("正面不该露出答案");
  if (front.inner.includes("小于") || front.inner.includes("增长率差")) throw new Error("正面漏答案了: " + front.inner);

  const btnText = () =>
    evaluate(
      `[...document.querySelectorAll("footer button, button")].map(b => b.textContent.trim()).find(t => t) ?? ""`,
    );
  const hasRate = () => evaluate(`[...document.querySelectorAll("button")].some(b => b.textContent.includes("记住"))`);
  if (await hasRate()) throw new Error("正面不该出现评分按钮");
  const bottom = await evaluate(
    `[...document.querySelectorAll("button")].map(b => b.textContent.trim()).find(t => t.includes("答案")) ?? ""`,
  );
  console.log("底部按钮:", JSON.stringify(bottom));
  if (bottom !== "查看答案") throw new Error("底部按钮文案不是「查看答案」:" + bottom);

  // ---------- 3) 点第一处空白：只揭这一处 ----------
  await evaluate(`(() => {
    const b = document.querySelector("[data-tiku-blank]");
    if (b) b.click();
  })()`);
  await sleep(700);

  const one = await probe();
  console.log("点一处后:", JSON.stringify(one));
  await shot("22-cloze-one-opened");

  if (one.contents !== 1) throw new Error(`揭示后正文段数 = ${one.contents}，说明仍在上下重复展示`);
  if (one.clozes !== 1) throw new Error(`应只露出 1 处，实际 ${one.clozes}`);
  if (one.blankText !== "小于") throw new Error("露出的不是第一处:「" + one.blankText + "」");
  if (one.blanks !== 1) throw new Error(`其余空白应仍遮着，实际 ${one.blanks}`);
  if (await hasRate()) throw new Error("只揭一处就出现了评分按钮，说明被当成整面翻开了");

  const a = front.firstBlank;
  const b = one.firstCloze;
  const dx = Math.abs(a.left - b.left);
  const dy = Math.abs(a.top - b.top);
  console.log(`位置对比：正面空白 (${a.left},${a.top}) → 揭示后 (${b.left},${b.top})，dx=${dx} dy=${dy}`);
  if (dx > 8 || dy > 8) throw new Error("揭示后的答案不在原处（位置漂移过大）");

  // ---------- 3b) 底部「查看答案」：整面揭开 ----------
  await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim() === "查看答案");
    if (b) b.click();
  })()`);
  await sleep(700);
  const all = await probe();
  console.log("查看答案后:", JSON.stringify(all));
  await shot("23-cloze-all-revealed");
  if (!(await hasRate())) throw new Error("整面揭开后应出现评分按钮");
  if (all.blanks !== 1) throw new Error(`另一组仍应遮着，实际空白数 ${all.blanks}`);

  // ---------- 4) 退出并删掉测试卡 ----------
  await key("Escape");
  await sleep(900);
  await evaluate(`(() => {
    const li = [...document.querySelectorAll("[data-card-id]")].find(e => e.textContent.includes(${JSON.stringify(MARK)}));
    if (!li) return;
    const r = li.getBoundingClientRect();
    li.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.left + 60, clientY: r.top + 18 }));
  })()`);
  await sleep(350);
  await evaluate(`(() => {
    const b = [...document.querySelectorAll('[role="menuitem"]')].find(e => e.textContent.includes("删除"));
    if (b) b.click();
  })()`);
  await sleep(500);
  const deleted = await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].filter(e => e.textContent.trim() === "删除").pop();
    if (!b) return "no-confirm";
    b.click();
    return "ok";
  })()`);
  await sleep(1200);
  const gone = await evaluate(
    `[...document.querySelectorAll("[data-card-id]")].some(e => e.textContent.includes(${JSON.stringify(MARK)}))`,
  );
  console.log("删测试卡:", deleted, "还在吗:", gone);
  if (gone) throw new Error("测试卡没删掉");

  if (logs.length) console.log("控制台问题:\n" + logs.join("\n"));
  else console.log("控制台无错误");

  ws.close();
}

main().catch((e) => {
  console.error("失败:", e.message);
  process.exit(1);
});
