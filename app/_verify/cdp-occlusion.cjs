/**
 * 图片贴纸式挖空的端到端验证。
 *
 * 不走编辑器插图（要弹系统文件框），直接调后端建一张带遮罩的填空卡，
 * 然后看两件事：正面遮罩是否盖住图、点「查看答案」后当前组是否在原处露出来。
 * 最后再从界面上进编辑器点一次「＋ 遮罩」，确认能加块并落库。
 *
 * 跑法（先带调试端口起 dev）：node _verify/cdp-occlusion.cjs
 */

const fs = require("fs");
const path = require("path");

const OUT = path.join(__dirname);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CLOZE_NOTETYPE = "00000000-0000-0000-0000-000000000004";
const ASSET = "894e345f-2bfa-49b6-86e5-74491771cce4.png";
const MARK = "遮罩验证用卡";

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
  const VK = { Escape: 27, Enter: 13 };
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

  // ---------- 1) 直接建一张「图片 + 两处遮罩」的填空卡 ----------
  const doc = {
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [
          {
            type: "text",
            text: MARK + "：",
          },
          {
            type: "image",
            attrs: {
              asset: ASSET,
              alt: "遮罩测试图",
              regions: [
                // 窄框 + 长答案：用来验证「超字数自动缩字号并折行、不溢出」
                { gid: 1, x: 40, y: 40, w: 340, h: 230, answer: "这一块的答案比较长需要自动换行分成两行显示" },
                { gid: 2, x: 520, y: 460, w: 280, h: 200, answer: "第二块" },
              ],
            },
          },
        ],
      },
    ],
  };

  const created = await evaluate(`(async () => {
    const inv = window.__TAURI_INTERNALS__.invoke;
    const decks = await inv("list_decks");
    if (!decks.length) return "no-deck";
    const id = await inv("create_card", {
      deckId: decks[0].id,
      notetypeId: ${JSON.stringify(CLOZE_NOTETYPE)},
      fields: { "内容": ${JSON.stringify(doc)} },
      tags: [],
      config: {},
    });
    return id;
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

  const oi = () =>
    evaluate(`(() => {
      const list = [...document.querySelectorAll("[data-tiku-oi-region]")].map(e => ({
        gid: e.getAttribute("data-oi-gid"),
        open: e.getAttribute("data-oi-open"),
        clickable: e.getAttribute("data-oi-clickable"),
        text: e.textContent.trim(),
        cls: e.className,
      }));
      return { total: list.length, list };
    })()`);

  const front = await oi();
  console.log("正面遮罩:", JSON.stringify(front));
  await shot("30-oi-front-covered");
  if (front.total !== 2) throw new Error(`应有 2 块遮罩，实际 ${front.total}`);
  if (front.list.some((r) => r.open === "1")) throw new Error("正面不该有揭开的遮罩");
  if (front.list.some((r) => r.text)) throw new Error("正面遮罩上不应出现答案文字");
  if (front.list.find((r) => r.gid === "1")?.clickable !== "1")
    throw new Error("当前组的遮罩应可点揭开");
  if (front.list.find((r) => r.gid === "2")?.clickable !== "0")
    throw new Error("非当前组的遮罩不该可点");

  const hasRate = () =>
    evaluate(
      `[...document.querySelectorAll("button")].some(b => b.textContent.includes("记住"))`,
    );

  // ---------- 2.5) 点第一块遮罩：只揭这一块，不整面翻 ----------
  await evaluate(`(() => {
    const el = document.querySelector('[data-tiku-oi-region][data-oi-gid="1"]');
    if (el) el.click();
  })()`);
  await sleep(600);
  const one = await oi();
  console.log("点遮罩后:", JSON.stringify(one));
  await shot("31-oi-one-opened");
  const o1 = one.list.find((r) => r.gid === "1");
  const o2 = one.list.find((r) => r.gid === "2");
  if (o1?.open !== "1") throw new Error("点了第一块却没揭开");
  if (o1.text !== "这一块的答案比较长需要自动换行分成两行显示") throw new Error("揭开的答案不对:「" + o1.text + "」");
  if (o2?.open !== "0") throw new Error("第二块不该跟着揭开");
  if (await hasRate()) throw new Error("只点遮罩就出现了评分按钮，说明被当成整面翻开了");

  // ---------- 2.6) 再点同一块：收回遮罩 ----------
  await evaluate(`(() => {
    const el = document.querySelector('[data-tiku-oi-region][data-oi-gid="1"]');
    if (el) el.click();
  })()`);
  await sleep(600);
  const closed = await oi();
  console.log("再点同一块:", JSON.stringify(closed));
  await shot("31b-oi-closed");
  const c1 = closed.list.find((r) => r.gid === "1");
  if (c1?.open !== "0") throw new Error("再点一下没有收回遮罩");
  if (c1?.text) throw new Error("收回后遮罩上还留着答案文字:" + c1.text);
  if (closed.list.find((r) => r.gid === "2")?.open !== "0") throw new Error("收回时把第二块也动了");
  if (await hasRate()) throw new Error("收回遮罩却触发了整面翻开");

  // 重新揭开，后面继续验长答案的排版
  await evaluate(`(() => {
    const el = document.querySelector('[data-tiku-oi-region][data-oi-gid="1"]');
    if (el) el.click();
  })()`);
  await sleep(500);
  const reopened = await oi();
  if (reopened.list.find((r) => r.gid === "1")?.open !== "1") throw new Error("收回后点不开了");

  // 长答案：字号被框压小、文字折行，且没有溢出框外
  const fit = await evaluate(`(() => {
    const cell = document.querySelector('[data-tiku-oi-region][data-oi-gid="1"]');
    const ans = cell?.querySelector(".tiku-oi-answer");
    if (!cell || !ans) return "no-answer";
    const cs = getComputedStyle(ans);
    return {
      fontPx: parseFloat(cs.fontSize),
      lines: Math.round(ans.getBoundingClientRect().height / (parseFloat(cs.fontSize) * 1.25)),
      overW: ans.scrollWidth - cell.clientWidth,
      overH: ans.scrollHeight - cell.clientHeight,
      cellW: Math.round(cell.clientWidth),
      textW: Math.round(ans.scrollWidth),
    };
  })()`);
  console.log("长答案排布:", JSON.stringify(fit));
  if (fit === "no-answer") throw new Error("揭开的遮罩里没有答案文字");
  if (fit.fontPx > 14.1) throw new Error(`字号没被框压住：${fit.fontPx}px`);
  if (fit.lines < 2) throw new Error(`长答案没折行（实际 ${fit.lines} 行）`);
  if (fit.overW > 1 || fit.overH > 1) throw new Error(`答案溢出框外：宽 +${fit.overW} 高 +${fit.overH}`);

  // ---------- 3) 查看答案：整体翻开 ----------
  await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim() === "查看答案");
    if (b) b.click();
  })()`);
  await sleep(800);

  const back = await oi();
  console.log("背面遮罩:", JSON.stringify(back));
  await shot("32-oi-back-revealed");
  if (!(await hasRate())) throw new Error("整面揭开后应出现评分按钮");
  if (back.total !== 2) throw new Error(`翻面后仍应有 2 块，实际 ${back.total}`);
  const g1 = back.list.find((r) => r.gid === "1");
  const g2 = back.list.find((r) => r.gid === "2");
  if (g1?.open !== "1") throw new Error("当前组（gid 1）没揭开");
  if (g2?.open !== "0") throw new Error("另一组不该揭开");

  // ---------- 4) 编辑器：选中图片能加遮罩 ----------
  await key("Escape");
  await sleep(900);
  const openedDetail = await evaluate(`(() => {
    const li = [...document.querySelectorAll("[data-card-id]")].find(e => e.textContent.includes(${JSON.stringify(MARK)}));
    if (!li) return "no-card";
    li.click();
    return "ok";
  })()`);
  if (openedDetail !== "ok") throw new Error("打不开卡片详情");
  await sleep(700);
  await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => (e.title || "").includes("编辑") || e.textContent.trim() === "编辑");
    if (b) b.click();
  })()`);
  await waitFor(`!!document.querySelector(".tiku-editor")`, "编辑器");
  await sleep(600);

  const before = await evaluate(`document.querySelectorAll(".tiku-oi-box").length`);
  // 真把鼠标移上去：按钮是 hover / 选中时才出来的
  const center = await evaluate(`(() => {
    const el = document.querySelector(".tiku-editor .tiku-image-wrap");
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  })()`);
  if (!center) throw new Error("编辑器里没有图片");
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: center.x, y: center.y, button: "none" });
  await sleep(300);
  const addVisible = await evaluate(`(() => {
    const b = document.querySelector(".tiku-oi-add");
    if (!b) return "no-btn";
    const cs = getComputedStyle(b);
    return cs.display === "none" ? "hidden" : "shown";
  })()`);
  console.log("加遮罩按钮:", addVisible, "（加之前框数:", before, "）");
  if (addVisible !== "shown") throw new Error("悬停图片后没出现「＋ 遮罩」按钮");

  await evaluate(`(() => { const b = document.querySelector(".tiku-oi-add"); if (b) b.click(); })()`);
  await sleep(700);
  const after = await evaluate(`document.querySelectorAll(".tiku-oi-box").length`);
  console.log("加遮罩后框数:", after);
  await shot("33-oi-editor-added");
  if (after !== before + 1) throw new Error(`加遮罩没生效：${before} → ${after}`);

  // ---------- 5) 清理 ----------
  await key("Escape");
  await sleep(600);
  await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim() === "取消");
    if (b) b.click();
  })()`);
  await sleep(600);

  // 列表刷新比删除请求慢，一轮没删掉就再来一轮（最多 3 轮）
  let gone = true;
  for (let round = 1; round <= 3; round += 1) {
    await evaluate(`(() => {
      const li = [...document.querySelectorAll("[data-card-id]")].find(e => e.textContent.includes(${JSON.stringify(MARK)}));
      if (!li) return;
      const r = li.getBoundingClientRect();
      li.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.left + 60, clientY: r.top + 18 }));
    })()`);
    await sleep(400);
    await evaluate(`(() => {
      const b = [...document.querySelectorAll('[role="menuitem"]')].find(e => e.textContent.includes("删除"));
      if (b) b.click();
    })()`);
    await sleep(500);
    await evaluate(`(() => {
      const b = [...document.querySelectorAll("button")].filter(e => e.textContent.trim() === "删除").pop();
      if (b) b.click();
    })()`);
    await sleep(1200);
    gone = await evaluate(
      `![...document.querySelectorAll("[data-card-id]")].some(e => e.textContent.includes(${JSON.stringify(MARK)}))`,
    );
    console.log(`删测试卡 第 ${round} 轮，已消失:`, gone);
    if (gone) break;
  }

  if (logs.length) console.log("控制台问题:\n" + logs.join("\n"));
  else console.log("控制台无错误");

  ws.close();
  if (!gone) process.exit(1);
}

main().catch((e) => {
  console.error("失败:", e.message);
  process.exit(1);
});
