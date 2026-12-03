/**
 * P1-7 渲染收口：条件块 / FrontSide / 缺字段 / cloze 的前后端一致性。
 *
 * 数据由 `prep-tpl.py` 造好（三张卡：有解析、无解析、两组填空）。
 * 断言走 `review_queue` 的真实返回——队列是复习界面唯一的数据来源，
 * 它对了界面就对了；界面只用来截一张图证明能渲染。
 */
const fs = require("fs");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const targets = await (await fetch("http://127.0.0.1:9222/json")).json();
  const t = targets.find((x) => x.type === "page") || targets[0];
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  let id = 0;
  const pending = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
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
  const ev = async (expression, awaitPromise = false) => {
    const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise });
    if (r.result.exceptionDetails) {
      throw new Error(JSON.stringify(r.result.exceptionDetails.exception?.description || r.result.exceptionDetails));
    }
    return r.result.result.value;
  };
  const invoke = (cmd, args = {}) =>
    ev(`window.__TAURI_INTERNALS__.invoke(${JSON.stringify(cmd)}, ${JSON.stringify(args)})`, true);
  const shot = async (name) => {
    const s = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(name, Buffer.from(s.result.data, "base64"));
    console.log("SHOT:", name);
  };

  await send("Runtime.enable");
  await send("Page.enable");
  await send("Page.reload", { ignoreCache: false });
  await sleep(4000);

  const decks = await invoke("list_decks");
  const deck = decks.find((d) => d.name === "模板验证");
  if (!deck) throw new Error("没找到「模板验证」卡组：" + JSON.stringify(decks.map((d) => d.name)));

  const queue = await invoke("review_queue", { deckId: deck.id, mode: "new" });
  console.log("队列条数:", queue.length);
  if (queue.length !== 4) throw new Error("应当 4 个复习单元（2 张问答 + 2 组填空）");

  const pick = (needle) => {
    const hit = queue.find((q) => q.front.includes(needle));
    if (!hit) throw new Error(`队列里没有「${needle}」：` + queue.map((q) => q.front).join(" / "));
    return hit;
  };

  // 1) 有解析：条件块显示，反向块隐藏
  const withNote = pick("有解析的卡");
  console.log("有解析 back:", JSON.stringify(withNote.back));
  if (!withNote.back.includes("解析：送分题")) throw new Error("条件块没显示解析");
  if (withNote.back.includes("（暂无解析）")) throw new Error("反向块不该显示");
  if (withNote.back.includes("有解析的卡")) {
    throw new Error("背面又渲染了一遍题干（FrontSide 重复）：" + withNote.back);
  }
  if (withNote.back.includes("不存在的字段") || withNote.back.includes("不该出现")) {
    throw new Error("缺失字段的条件块漏出来了");
  }

  // 2) 无解析：反向块显示
  const bare = pick("没解析的卡");
  console.log("无解析 back:", JSON.stringify(bare.back));
  if (!bare.back.includes("（暂无解析）")) throw new Error("反向块没显示");
  if (bare.back.includes("解析：")) throw new Error("空字段的条件块不该显示");

  // 3) 填空：正面遮当前组，背面只露当前组
  const g1 = queue.find((q) => q.cloze_gid === 1);
  const g2 = queue.find((q) => q.cloze_gid === 2);
  if (!g1 || !g2) throw new Error("两组填空没各出一个单元");
  console.log("gid1 front:", JSON.stringify(g1.front), "| back:", JSON.stringify(g1.back));
  console.log("gid2 front:", JSON.stringify(g2.front), "| back:", JSON.stringify(g2.back));
  if (g1.front.includes("小于")) throw new Error("正面漏了第 1 组答案");
  if (!g1.back.includes("小于")) throw new Error("背面没露第 1 组答案");
  if (g1.back.includes("下降")) throw new Error("背面不该露第 2 组答案");
  if (!g2.back.includes("下降") || g2.back.includes("小于")) {
    throw new Error("第 2 组的正反面露错了");
  }

  // 4) 填空单元要跟着模板引用的字段走（内容），序号与 {{blank:…}} 对得上
  console.log(
    "gid1 units:",
    JSON.stringify(g1.blank_units.map((u) => ({ gid: u.gid, current: u.current, answer: u.answer }))),
  );
  if (g1.blank_units.length !== 2) throw new Error("填空单元数不对");
  if (!g1.blank_units[0].current || g1.blank_units[0].answer !== "小于") {
    throw new Error("第 1 个填空单元应是当前组并带答案");
  }
  if (g1.blank_units[1].current) throw new Error("第 2 个填空单元不该是当前组");

  // 5) 界面：真的把这张卡渲染出来
  await ev(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => (e.title || "") === "开始学新卡");
    if (!b) return "no-btn";
    b.click();
    return "ok";
  })()`);
  for (let i = 0; i < 40 && !(await ev(`!!document.querySelector(".tiku-content")`)); i++) {
    await sleep(150);
  }
  const screen = await ev(`document.querySelector(".tiku-content")?.innerText || ""`);
  console.log("界面正面:", JSON.stringify(screen));
  if (!screen) throw new Error("复习界面没渲染出来");
  await shot("76-tpl-front.png");

  await ev(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim() === "显示答案");
    if (b) b.click();
  })()`);
  await sleep(600);
  const back = await ev(`[...document.querySelectorAll(".tiku-content")].map(e => e.innerText).join(" ||| ")`);
  console.log("界面背面:", JSON.stringify(back));
  await shot("77-tpl-back.png");

  console.log("全部断言通过");
  ws.close();
})().catch((e) => {
  console.error("失败:", e.message);
  process.exit(1);
});
