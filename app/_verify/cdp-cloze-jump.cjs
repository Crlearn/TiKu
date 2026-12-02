/**
 * 填空「跳着揭」的端到端验证：一道题三处挖空（同一组），能不能先看第三处、
 * 再看第一处、最后看第二处，且每步只露点到的那一处。
 *
 * 跑法（先带调试端口起 dev）：
 *   WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9222 npm run tauri dev
 *   node _verify/cdp-cloze-jump.cjs
 */

const fs = require("fs");
const path = require("path");

const OUT = path.join(__dirname);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CLOZE_NOTETYPE = "00000000-0000-0000-0000-000000000004";
const MARK = "跳揭验证";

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
  const VK = { Escape: 27 };
  const key = async (k, modifiers = 0) => {
    await send("Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key: k,
      code: k,
      windowsVirtualKeyCode: VK[k] ?? 0,
      modifiers,
    });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: k, code: k, modifiers });
    await sleep(150);
  };

  // ---------- 1) 建一张「一句话题、三处填空、同一组」的卡 ----------
  const cloze = (gid, text) => ({ type: "cloze", attrs: { gid, hint: "" }, content: [{ type: "text", text }] });
  const doc = {
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [
          { type: "text", text: MARK + "：" },
          cloze(1, "乙丙"),
          { type: "text", text: "隔" },
          cloze(1, "戊己"),
          { type: "text", text: "隔" },
          cloze(1, "辛壬"),
        ],
      },
    ],
  };

  const created = await evaluate(`(async () => {
    const inv = window.__TAURI_INTERNALS__.invoke;
    const decks = await inv("list_decks");
    if (!decks.length) return "no-deck";
    return await inv("create_card", {
      deckId: decks[0].id,
      notetypeId: ${JSON.stringify(CLOZE_NOTETYPE)},
      fields: { "内容": ${JSON.stringify(doc)} },
      tags: [],
      config: {},
    });
  })()`);
  if (!created || created === "no-deck") throw new Error("建卡失败: " + created);
  console.log("建卡:", created);

  await send("Page.reload", { ignoreCache: true });
  await sleep(2600);
  await waitFor(`document.querySelectorAll("[data-card-id]").length > 0`, "卡片列表");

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

  /** 页面上还剩几处遮着、已露出哪些答案（按正文顺序） */
  const probe = () =>
    evaluate(`(() => {
      const rows = [...document.querySelectorAll(".tiku-content > *")];
      const blanks = [...document.querySelectorAll("[data-tiku-blank]")];
      const clozes = [...document.querySelectorAll("[data-tiku-cloze]")];
      return {
        contents: document.querySelectorAll(".tiku-content").length,
        blanks: blanks.length,
        clozes: clozes.length,
        answers: clozes.map(e => e.textContent.trim()),
        inner: (document.querySelector(".tiku-content")?.innerText ?? "").replace(/\\n/g, " / "),
        rows: rows.length,
      };
    })()`);
  const hasRate = () => evaluate(`[...document.querySelectorAll("button")].some(b => b.textContent.includes("记住"))`);
  /** 点第 n 处还遮着的空白（0 基） */
  const clickBlank = (n) =>
    evaluate(`(() => {
      const bs = [...document.querySelectorAll("[data-tiku-blank]")];
      if (!bs[${n}]) return "no-blank";
      bs[${n}].click();
      return "ok";
    })()`);
  /** 点第 n 处已揭开的答案，把它收回遮罩（0 基） */
  const clickAnswer = (n) =>
    evaluate(`(() => {
      const cs = [...document.querySelectorAll('[data-tiku-cloze-clickable="1"]')];
      if (!cs[${n}]) return "no-cloze";
      cs[${n}].click();
      return "ok";
    })()`);

  const front = await probe();
  console.log("正面:", JSON.stringify(front));
  await shot("40-jump-front");
  if (front.blanks !== 3) throw new Error(`正面应有 3 处空白，实际 ${front.blanks}`);
  if (front.clozes !== 0) throw new Error("正面不该露出答案");
  if (front.inner.includes("乙丙") || front.inner.includes("戊己") || front.inner.includes("辛壬"))
    throw new Error("正面漏答案了: " + front.inner);
  if (front.contents !== 1) throw new Error(`正面不该有 ${front.contents} 段正文`);

  // ---------- 3) 先点第三处 ----------
  if ((await clickBlank(2)) !== "ok") throw new Error("点不到第三处空白");
  await sleep(600);
  const third = await probe();
  console.log("点第三处:", JSON.stringify(third));
  await shot("41-jump-third");
  if (third.answers.join("|") !== "辛壬") throw new Error("先点第三处露出的不对:「" + third.answers.join("|") + "」");
  if (third.blanks !== 2) throw new Error(`应还剩 2 处遮着，实际 ${third.blanks}`);
  if (await hasRate()) throw new Error("只揭一处就出现评分按钮，说明被当成整面翻开了");

  // ---------- 3b) 再点同一处：收回遮罩 ----------
  if ((await clickAnswer(0)) !== "ok") throw new Error("点不到刚揭开的答案，无法收回");
  await sleep(600);
  const closed = await probe();
  console.log("再点同一处:", JSON.stringify(closed));
  await shot("41b-jump-closed");
  if (closed.answers.length !== 0) throw new Error("收回后不该再有答案露出:「" + closed.answers.join("|") + "」");
  if (closed.blanks !== 3) throw new Error(`收回后应恢复 3 处遮着，实际 ${closed.blanks}`);
  if (closed.inner.includes("辛壬")) throw new Error("收回后文字里还留着答案");

  // 再揭开同一处，继续按「三 → 一 → 二」的顺序走
  if ((await clickBlank(2)) !== "ok") throw new Error("收回后点不回第三处");
  await sleep(500);
  const again = await probe();
  if (again.answers.join("|") !== "辛壬") throw new Error("第二次揭开第三处不对:「" + again.answers.join("|") + "」");

  // ---------- 4) 再点最前面那处 ----------
  if ((await clickBlank(0)) !== "ok") throw new Error("点不到第一处空白");
  await sleep(600);
  const firstThird = await probe();
  console.log("再点第一处:", JSON.stringify(firstThird));
  await shot("42-jump-first");
  if (firstThird.answers.join("|") !== "乙丙|辛壬")
    throw new Error("先三后一露出顺序不对:「" + firstThird.answers.join("|") + "」");
  if (firstThird.blanks !== 1) throw new Error(`应还剩 1 处遮着，实际 ${firstThird.blanks}`);
  if (firstThird.inner.includes("戊己")) throw new Error("第二处不该露出来");

  // ---------- 5) 最后点中间那处 ----------
  if ((await clickBlank(0)) !== "ok") throw new Error("点不到剩下的空白");
  await sleep(600);
  const allThree = await probe();
  console.log("最后点中间:", JSON.stringify(allThree));
  await shot("43-jump-all");
  if (allThree.answers.join("|") !== "乙丙|戊己|辛壬")
    throw new Error("三处全开后的顺序不对:「" + allThree.answers.join("|") + "」");
  if (allThree.blanks !== 0) throw new Error(`三处都点了还剩 ${allThree.blanks} 处遮着`);
  if (await hasRate()) throw new Error("三处都单独揭开后不该自动出现评分按钮");

  // ---------- 5b) 三处都开着时也能单独收回一处 ----------
  if ((await clickAnswer(0)) !== "ok") throw new Error("三处全开时点不到第一处答案");
  await sleep(600);
  const partlyClosed = await probe();
  console.log("全开后收回第一处:", JSON.stringify(partlyClosed));
  await shot("43b-jump-collapse-one");
  if (partlyClosed.answers.join("|") !== "戊己|辛壬")
    throw new Error("收回第一处后露出顺序不对:「" + partlyClosed.answers.join("|") + "」");
  if (partlyClosed.blanks !== 1) throw new Error(`收回一处后应剩 1 处遮着，实际 ${partlyClosed.blanks}`);

  // ---------- 6) 整面查看答案 ----------
  await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim() === "查看答案");
    if (b) b.click();
  })()`);
  await sleep(800);
  if (!(await hasRate())) throw new Error("整面揭开后应出现评分按钮");
  const back = await probe();
  console.log("查看答案后:", JSON.stringify(back));
  await shot("44-jump-revealed");
  if (back.answers.join("|") !== "乙丙|戊己|辛壬")
    throw new Error("整面揭开后答案不完整:「" + back.answers.join("|") + "」");

  // ---------- 7) 删测试卡 ----------
  await key("Escape");
  await sleep(900);
  const deleted = await evaluate(`(async () => {
    const inv = window.__TAURI_INTERNALS__.invoke;
    await inv("delete_card", { id: ${JSON.stringify(created)} });
    return "ok";
  })()`);
  await sleep(600);
  const remain = await evaluate(`(async () => {
    const inv = window.__TAURI_INTERNALS__.invoke;
    const decks = await inv("list_decks");
    const cards = await inv("list_cards", { deckId: decks[0].id });
    return cards.filter(c => JSON.stringify(c).includes(${JSON.stringify(MARK)})).length;
  })()`);
  console.log("删测试卡:", deleted, "库里还剩:", remain);
  if (remain !== 0) throw new Error("测试卡没删净");

  if (logs.length) console.log("控制台问题:\n" + logs.join("\n"));
  else console.log("控制台无错误");

  ws.close();
}

main().catch((e) => {  console.error("失败:", e.message);
  process.exit(1);
});
