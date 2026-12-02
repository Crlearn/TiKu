/**
 * 「点卡片空白什么都不变」的端到端验证。
 *
 * 卡片容器曾挂过 onClick=整面翻开：想点某一处填空时稍一偏就点到 padding 或
 * 段落之间的空隙，全部答案一次性露出来。现在改成只有底部按钮 / 空格才翻面。
 * 这个脚本证明三件事：
 *   1) 点卡片 padding、正文右侧空白 → 状态完全不动（空白数、答案数、按钮都不变）
 *   2) 点非当前复习组的空白 → 也不动（它本来就不能单独揭）
 *   3) 点当前组的空白、点底部按钮 → 各自照常工作
 *
 * 跑法（先带调试端口起 dev）：node _verify/cdp-misclick.cjs
 */

const fs = require("fs");
const path = require("path");

const OUT = path.join(__dirname);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CLOZE_NOTETYPE = "00000000-0000-0000-0000-000000000004";
const MARK = "误点验证用卡";
const MARK2 = "误点验证问答卡";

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
  const key = async (k) => {
    const VK = { Escape: 27 };
    await send("Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key: k,
      code: k,
      windowsVirtualKeyCode: VK[k] ?? 0,
    });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: k, code: k });
    await sleep(200);
  };

  // ---------- 1) 建一张两组的填空卡：1 组两处（当前组）、2 组一处（非当前组） ----------
  // 上一次跑崩了会留卡，先按标记清一遍，免得列表里挑错卡
  console.log("预清残留:", await cleanup());
  const cloze = (gid, text) => ({
    type: "cloze",
    attrs: { gid, hint: "" },
    content: [{ type: "text", text }],
  });
  const doc = {
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [
          { type: "text", text: MARK + "：" },
          cloze(1, "甲一"),
          { type: "text", text: "隔" },
          cloze(1, "乙二"),
          { type: "text", text: "隔" },
          cloze(2, "丙三"),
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
  await sleep(900);

  /** 当前这一刻界面的全部可观察状态 */
  const probe = () =>
    evaluate(`(() => {
      const blanks = [...document.querySelectorAll("[data-tiku-blank]")];
      const clozes = [...document.querySelectorAll("[data-tiku-cloze]")];
      const btns = [...document.querySelectorAll("button")].map(b => b.textContent.trim());
      return {
        blanks: blanks.length,
        answers: clozes.map(e => e.textContent.trim()),
        rate: btns.some(t => t.includes("记住")),
        showBtn: btns.some(t => t === "查看答案" || t === "显示答案"),
        text: (document.querySelector(".tiku-content")?.innerText ?? "").replace(/\\n/g, " / "),
      };
    })()`);
  const hasRate = () => evaluate(`[...document.querySelectorAll("button")].some(b => b.textContent.includes("记住"))`);

  /** 按标记把测试卡全删掉，返回这回删了几张 */
  async function cleanup() {
    const marks = JSON.stringify([MARK, MARK2]);
    const deleted = await evaluate(`(async () => {
      const inv = window.__TAURI_INTERNALS__.invoke;
      const marks = ${marks};
      const decks = await inv("list_decks");
      let n = 0;
      for (const d of decks) {
        const cards = await inv("list_cards", { deckId: d.id });
        for (const c of cards) {
          const j = JSON.stringify(c);
          if (!marks.some((m) => j.includes(m))) continue;
          await inv("delete_card", { id: c.id });
          n += 1;
        }
      }
      return n;
    })()`);
    await sleep(400);
    return deleted;
  }

  /** 在卡片容器的某个相对位置点一下（模拟人眼看到的「空白处」） */
  const clickPoint = (where) =>
    evaluate(`(() => {
      const card = document.querySelector(".tiku-content")?.closest("div.rounded-xl");
      if (!card) return "no-card";
      const r = card.getBoundingClientRect();
      const pt = {
        "padding-top": [r.left + 16, r.top + 12],
        "padding-left": [r.left + 8, r.top + r.height / 2],
        "padding-bottom": [r.left + r.width / 2, r.bottom - 8],
        "right-space": [r.right - 6, r.top + r.height / 2],
      }[${JSON.stringify(where)}];
      if (!pt) return "bad-place";
      const el = document.elementFromPoint(pt[0], pt[1]);
      if (!el) return "no-el";
      el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, clientX: pt[0], clientY: pt[1] }));
      return el.className.slice(0, 40);
    })()`);

  const front = await probe();
  console.log("正面:", JSON.stringify(front));
  await shot("45-misclick-front");
  if (front.blanks !== 3) throw new Error(`正面应有 3 处空白，实际 ${front.blanks}`);
  if (front.answers.length !== 0) throw new Error("正面不该露答案");

  // ---------- 3) 四处空白处各点一下：什么都不该变 ----------
  for (const where of ["padding-top", "padding-left", "padding-bottom", "right-space"]) {
    const hit = await clickPoint(where);
    await sleep(450);
    const after = await probe();
    console.log(`点 ${where}（命中 ${hit}）:`, JSON.stringify(after));
    if (after.blanks !== front.blanks || after.answers.length !== 0 || after.rate || !after.showBtn) {
      throw new Error(`点卡片空白（${where}）后界面变了: ${JSON.stringify(after)}`);
    }
  }
  await shot("45b-misclick-nothing");

  // ---------- 4) 点非当前组的空白：也不该揭 ----------
  const other = await evaluate(`(() => {
    const bs = [...document.querySelectorAll("[data-tiku-blank]")];
    // 三处里前两处属 1 组、第三处属 2 组；第三处不带手型，点了也不该动
    const b = bs[2];
    if (!b) return "no-blank";
    b.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    return b.getAttribute("title") ?? "";
  })()`);
  await sleep(450);
  const afterOther = await probe();
  console.log("点非当前组空白:", JSON.stringify(afterOther), "title:", other);
  if (afterOther.answers.length !== 0 || afterOther.rate)
    throw new Error("点非当前组的空白竟然揭开了: " + JSON.stringify(afterOther));

  // ---------- 5) 点当前组的空白：照旧只揭这一处 ----------
  await evaluate(`document.querySelectorAll("[data-tiku-blank]")[0].click()`);
  await sleep(500);
  const one = await probe();
  console.log("点第一处空白:", JSON.stringify(one));
  await shot("45c-misclick-one-blank");
  if (one.answers.join("|") !== "甲一") throw new Error("点第一处揭开的不是它:「" + one.answers.join("|") + "」");
  if (one.blanks !== 2) throw new Error(`应还剩 2 处遮着，实际 ${one.blanks}`);
  if (await hasRate()) throw new Error("只揭一处就出现评分按钮");

  // ---------- 6) 底部按钮：整面翻开 ----------
  await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim() === "查看答案");
    if (b) b.click();
  })()`);
  await sleep(700);
  if (!(await hasRate())) throw new Error("点「查看答案」后应出现评分按钮");
  const back = await probe();
  console.log("查看答案后:", JSON.stringify(back));
  await shot("45d-misclick-revealed");
  // 整面翻开只露**当前复习组**（gid 1 的两处），另一组照旧遮着——这是既定语义
  if (back.answers.join("|") !== "甲一|乙二")
    throw new Error("整面揭开的答案不对（应只露当前组）:「" + back.answers.join("|") + "」");
  if (back.blanks !== 1) throw new Error(`非当前组的 1 处应仍遮着，实际剩 ${back.blanks} 处`);
  if (back.text.includes("丙三")) throw new Error("整面翻开把别组的答案也漏了: " + back.text);

  // ---------- 6b) 问答卡相反：点卡片任意位置都能翻面（和填空卡刻意不一样） ----------
  await key("Escape");
  await sleep(900);
  await waitFor(`document.querySelectorAll("[data-card-id]").length > 0`, "回列表");

  const qaDoc = (t) => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: t }] }] });
  const qa = await evaluate(`(async () => {
    const inv = window.__TAURI_INTERNALS__.invoke;
    const decks = await inv("list_decks");
    const nts = await inv("list_notetypes");
    const nt = nts.find(n => n.type === "QA");
    if (!nt) return "no-notetype";
    return await inv("create_card", {
      deckId: decks[0].id,
      notetypeId: nt.id,
      fields: {
        "问题": ${JSON.stringify(qaDoc(MARK2 + "的问题"))},
        "答案": ${JSON.stringify(qaDoc(MARK2 + "的答案"))},
      },
      tags: [],
      config: {},
    });
  })()`);
  if (!qa || qa === "no-notetype") throw new Error("建问答卡失败: " + qa);
  console.log("建问答卡:", qa);

  await send("Page.reload", { ignoreCache: true });
  await sleep(2600);
  await waitFor(`document.querySelectorAll("[data-card-id]").length > 0`, "卡片列表");
  const qaOpened = await evaluate(`(() => {
    const li = [...document.querySelectorAll("[data-card-id]")].find(e => e.textContent.includes(${JSON.stringify(MARK2)}));
    if (!li) return "no-card";
    const r = li.getBoundingClientRect();
    li.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.left + 60, clientY: r.top + 18 }));
    return "ok";
  })()`);
  if (qaOpened !== "ok") throw new Error("列表里没找到问答卡");
  await sleep(350);
  await evaluate(`(() => {
    const b = [...document.querySelectorAll('[role="menuitem"]')].find(e => e.textContent.includes("立即练习"));
    if (b) b.click();
  })()`);
  await waitFor(`!!document.querySelector(".tiku-content")`, "问答复习界面");
  await sleep(800);

  // 点卡片空白 = 翻面：答案与评分按钮都应出现
  const hit = await clickPoint("padding-top");
  await sleep(500);
  const flipped = await probe();
  const cardText =
    (await evaluate(
      `(document.querySelector(".tiku-content")?.closest("div.rounded-xl")?.innerText ?? "").replace(/\\n/g, " / ")`,
    )) ?? "";
  console.log(`问答卡点卡片空白（命中 ${hit}）:`, JSON.stringify(flipped), "卡片文字:", cardText);
  if (!cardText.includes("的答案")) throw new Error("问答卡点卡片没有翻面: " + cardText);
  if (!flipped.rate) throw new Error("问答卡翻面后应出现评分按钮");
  if (flipped.showBtn) throw new Error("翻面后不该还留着「显示答案」按钮");
  await shot("45e-misclick-qa");

  // ---------- 7) 删测试卡 ----------
  await key("Escape");
  await sleep(900);
  console.log("删测试卡:", await cleanup());
  const left = await cleanup();
  if (left !== 0) throw new Error("测试卡没删净，还剩 " + left);

  if (logs.length) console.log("控制台问题:\n" + logs.join("\n"));
  else console.log("控制台无错误");
  console.log("全部通过");
  ws.close();
}

main().catch((e) => {
  console.error("失败:", e.message);
  process.exit(1);
});
