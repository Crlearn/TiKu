/**
 * 卡组换父级 + 卡片批量操作（移动 / 加标签 / 删除）的端到端验证。
 *
 * 这两块是计划书 P0-B-1 的验收项（B-1 卡组移动级联、B-2 批量操作事务）。
 * 脚本自己造两个根卡组、一个子卡组、三张问答卡，跑完按名字删干净。
 *
 * 断言分两层：
 *   - 界面层：拖拽高亮、底部操作条文字、勾选圈、弹窗
 *   - 数据层：list_decks 的 path/depth/parent_id、list_cards 的 deck_id/tags
 * 只信界面会说谎，所以关键结论都回库里核对。
 *
 * 跑法（先带调试端口起 dev）：
 *   WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9222 npm run tauri dev
 *   node _verify/cdp-batch.cjs
 */

const fs = require("fs");
const path = require("path");

const OUT = path.join(__dirname);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const QA_NOTETYPE = "00000000-0000-0000-0000-000000000001";

const PREFIX = "批量验证";
const DECK_A = PREFIX + "甲";
const DECK_B = PREFIX + "乙";
const DECK_C = PREFIX + "丙";
const CARD_MARK = "批量验证用卡";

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
      logs.push(
        "EXC " +
          JSON.stringify(m.params.exceptionDetails?.exception?.description ?? m.params),
      );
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
  await sleep(2800);

  const evaluate = async (expression) => {
    const r = await send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (r.result?.exceptionDetails) {
      throw new Error(
        "eval failed: " + JSON.stringify(r.result.exceptionDetails.exception ?? r.result.exceptionDetails),
      );
    }
    return r.result?.result?.value;
  };
  const shot = async (name) => {
    const r = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(OUT, name + ".png"), Buffer.from(r.result.data, "base64"));
    console.log("shot:", name);
  };
  const waitFor = async (expr, label, timeout = 10000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      if (await evaluate(expr)) return true;
      await sleep(150);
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

  /** 按名字前缀删卡组（级联软删其中的卡），返回删掉的组数。
   *  必须从最深的开始删：先删父级会把子级一起软删，再回头删子级就查不到了。 */
  const cleanupDecks = () =>
    evaluate(`(async () => {
      const inv = window.__TAURI_INTERNALS__.invoke;
      const decks = (await inv("list_decks"))
        .filter((d) => d.name.startsWith(${JSON.stringify(PREFIX)}))
        .sort((x, y) => y.depth - x.depth);
      let n = 0;
      for (const d of decks) {
        await inv("delete_deck", { id: d.id });
        n += 1;
      }
      return n;
    })()`);

  const deckInfo = () =>
    evaluate(`(async () => {
      const inv = window.__TAURI_INTERNALS__.invoke;
      const ds = await inv("list_decks");
      return ds
        .filter((d) => d.name.startsWith(${JSON.stringify(PREFIX)}))
        .map((d) => ({ id: d.id, name: d.name, parent: d.parent_id, path: d.path, depth: d.depth }));
    })()`);

  const cardsIn = (deckName) =>
    evaluate(`(async () => {
      const inv = window.__TAURI_INTERNALS__.invoke;
      const ds = await inv("list_decks");
      const deck = ds.find((d) => d.name === ${JSON.stringify(deckName)});
      if (!deck) return [];
      const cs = await inv("list_cards", { deckId: deck.id });
      return cs.map((c) => ({ id: c.id, tags: c.tags, deck: c.deck_id }));
    })()`);

  const byName = (name) =>
    evaluate(`(async () => {
      const inv = window.__TAURI_INTERNALS__.invoke;
      const ds = await inv("list_decks");
      return ds.find((d) => d.name === ${JSON.stringify(name)})?.id ?? null;
    })()`);

  /** 侧栏里按名字点卡组 */
  const clickDeck = async (name) => {
    const ok = await evaluate(`(() => {
      const btns = [...document.querySelectorAll("aside nav button")];
      const b = btns.find((x) => x.textContent.trim().startsWith(${JSON.stringify(name)}));
      if (!b) return false;
      b.click();
      return true;
    })()`);
    if (!ok) throw new Error("侧栏找不到卡组: " + name);
    await sleep(700);
  };

  /**
   * 程序化拖拽：dragstart 单独一次 evaluate，让 React 把 dragId 写进 state，
   * 再发 dragover/drop。同一个任务里连发三个事件的话，drop 读到的还是 null。
   */
  const dragDeckTo = async (from, to) => {
    const started = await evaluate(`(() => {
      const btns = [...document.querySelectorAll("aside nav button")];
      const b = btns.find((x) => x.textContent.trim().startsWith(${JSON.stringify(from)}));
      if (!b) return "no-source";
      window.__dragDt = new DataTransfer();
      b.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer: window.__dragDt }));
      return "ok";
    })()`);
    if (started !== "ok") throw new Error("拖动源找不到: " + from);
    await sleep(200);

    const dropped = await evaluate(`(() => {
      const btns = [...document.querySelectorAll("aside nav button")];
      const b = btns.find((x) => x.textContent.trim().startsWith(${JSON.stringify(to)}));
      if (!b) return "no-target";
      const dt = window.__dragDt;
      b.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: dt }));
      b.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
      return "ok";
    })()`);
    if (dropped !== "ok") throw new Error("拖动目标找不到: " + to);
    await sleep(900);
    // 收尾：清掉拖拽态，免得影响后面的点击
    await evaluate(`(() => {
      const btns = [...document.querySelectorAll("aside nav button")];
      const b = btns.find((x) => x.textContent.trim().startsWith(${JSON.stringify(from)}));
      b?.dispatchEvent(new DragEvent("dragend", { bubbles: true }));
    })()`);
    await sleep(400);
  };

  const clickCard = (idx, mods = {}) =>
    evaluate(`(() => {
      const els = [...document.querySelectorAll("[data-card-id]")];
      const el = els[${idx}];
      if (!el) return "no-card";
      el.dispatchEvent(new MouseEvent("click", {
        bubbles: true,
        ctrlKey: ${!!mods.ctrl},
        metaKey: false,
        shiftKey: ${!!mods.shift},
      }));
      return el.getAttribute("data-card-id");
    })()`);

  const barText = () =>
    evaluate(`(() => {
      const b = document.querySelector("[data-batch-bar]");
      return b ? b.textContent.replace(/\\s+/g, " ").trim() : null;
    })()`);

  const clickInBar = async (label) => {
    const ok = await evaluate(`(() => {
      const bar = document.querySelector("[data-batch-bar]");
      if (!bar) return false;
      const b = [...bar.querySelectorAll("button")].find((x) => x.textContent.includes(${JSON.stringify(label)}));
      if (!b) return false;
      b.click();
      return true;
    })()`);
    if (!ok) throw new Error("底部操作条里找不到: " + label);
    await sleep(500);
  };

  // ---------- 0) 清掉上一轮残留 ----------
  console.log("预清残留卡组:", await cleanupDecks());
  await evaluate(`(async () => {
    const inv = window.__TAURI_INTERNALS__.invoke;
    for (const d of await inv("list_decks")) {
      for (const c of await inv("list_cards", { deckId: d.id })) {
        if (JSON.stringify(c).includes(${JSON.stringify(CARD_MARK)})) {
          await inv("delete_card", { id: c.id });
        }
      }
    }
  })()`);

  // ---------- 1) 造数据：两个根 + 一个子，三张卡 ----------
  const setup = await evaluate(`(async () => {
    const inv = window.__TAURI_INTERNALS__.invoke;
    const a = await inv("create_deck", { name: ${JSON.stringify(DECK_A)}, parentId: null });
    const b = await inv("create_deck", { name: ${JSON.stringify(DECK_B)}, parentId: null });
    const c = await inv("create_deck", { name: ${JSON.stringify(DECK_C)}, parentId: b.id });
    const ids = [];
    for (let i = 0; i < 3; i += 1) {
      ids.push(await inv("create_card", {
        deckId: a.id,
        notetypeId: ${JSON.stringify(QA_NOTETYPE)},
        fields: { "问题": ${JSON.stringify(CARD_MARK)} + " " + i, "答案": "答" + i, "解析": "" },
        tags: [],
        config: {},
      }));
    }
    return { a: a.id, b: b.id, c: c.id, cards: ids };
  })()`);
  console.log("造数据:", JSON.stringify(setup));

  await send("Page.reload", { ignoreCache: true });
  await sleep(2600);
  await waitFor(`document.querySelectorAll("[data-card-id]").length >= 0`, "列表");

  const tree0 = await deckInfo();
  console.log("初始树:", JSON.stringify(tree0));
  const a0 = tree0.find((d) => d.name === DECK_A);
  const b0 = tree0.find((d) => d.name === DECK_B);
  const c0 = tree0.find((d) => d.name === DECK_C);
  if (!a0 || !b0 || !c0) throw new Error("三个卡组没建出来");
  if (c0.parent !== b0.id || c0.depth !== 1) throw new Error("子卡组初始位置不对");

  // ---------- 2) 把「丙」拖到「甲」上：换父级并级联 ----------
  await dragDeckTo(DECK_C, DECK_A);
  let tree = await deckInfo();
  let c = tree.find((d) => d.name === DECK_C);
  console.log("拖后树:", JSON.stringify(tree));
  if (c.parent !== setup.a) throw new Error("拖到甲之后 parent 没变");
  if (c.path !== `/${setup.a}/${setup.c}/`) throw new Error("path 没级联更新: " + c.path);
  if (c.depth !== 1) throw new Error("depth 不对: " + c.depth);

  // 界面上缩进也要跟着变：丙的 paddingLeft 比甲的深
  const pads = await evaluate(`(() => {
    const btns = [...document.querySelectorAll("aside nav button")];
    const get = (n) => {
      const b = btns.find((x) => x.textContent.trim().startsWith(n));
      return b ? parseInt(getComputedStyle(b).paddingLeft, 10) : -1;
    };
    return { a: get(${JSON.stringify(DECK_A)}), c: get(${JSON.stringify(DECK_C)}) };
  })()`);
  console.log("缩进:", JSON.stringify(pads));
  if (!(pads.c > pads.a)) throw new Error("侧栏缩进没跟着深度变");
  await shot("50-batch-deck-moved");

  // ---------- 3) 反向拖：把「甲」拖到「丙」上应被拒绝 ----------
  await dragDeckTo(DECK_A, DECK_C);
  tree = await deckInfo();
  const aAfter = tree.find((d) => d.name === DECK_A);
  if (aAfter.parent !== null) throw new Error("把父卡组拖进自己的子卡组竟然成功了");
  console.log("反向拖动被拒绝 ✓");

  // ---------- 4) 打开「甲」，多选三张 ----------
  await clickDeck(DECK_A);
  await waitFor(`document.querySelectorAll("[data-card-id]").length === 3`, "甲的 3 张卡");
  const first = await clickCard(1, { ctrl: true }); // 第二张
  await sleep(300);
  if (!first || first === "no-card") throw new Error("点不到卡片");
  console.log("Ctrl 点第二张后:", await barText());

  await clickCard(2, { shift: true }); // Shift 到第三张 → 2~3 两张
  await sleep(300);
  let bar = await barText();
  console.log("Shift 点第三张后:", bar);
  if (!bar || !bar.includes("已选 2 张")) throw new Error("Shift 区间选择不对: " + bar);

  await clickCard(0, { ctrl: true }); // 补上第一张
  await sleep(300);
  bar = await barText();
  console.log("再 Ctrl 点第一张:", bar);
  if (!bar || !bar.includes("已选 3 张")) throw new Error("Ctrl 单选不对: " + bar);
  await shot("51-batch-selected");

  // ---------- 5) 取消一张，剩两张，加标签 ----------
  await clickCard(1, { ctrl: true }); // 取消第二张
  await sleep(300);
  bar = await barText();
  console.log("取消一张后:", bar);
  if (!bar || !bar.includes("已选 2 张")) throw new Error("取消勾选没生效: " + bar);

  await clickInBar("加标签");
  await waitFor(`!!document.querySelector("input[placeholder*='易错']")`, "标签输入框");
  await evaluate(`(() => {
    const el = [...document.querySelectorAll("input")].find((i) => i.placeholder && i.placeholder.includes("易错"));
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    setter.call(el, "批量甲, 批量乙");
    el.dispatchEvent(new Event("input", { bubbles: true }));
    return el.value;
  })()`);
  await sleep(200);
  const tagged = await evaluate(`(() => {
    const btns = [...document.querySelectorAll("button")];
    const b = btns.find((x) => x.textContent.trim() === "加上");
    if (!b) return false;
    b.click();
    return true;
  })()`);
  if (!tagged) throw new Error("找不到「加上」按钮");
  await sleep(1200);

  const aCards = await cardsIn(DECK_A);
  console.log("加标签后卡片:", JSON.stringify(aCards));
  const two = aCards.filter((x) => x.tags.includes("批量甲") && x.tags.includes("批量乙"));
  if (two.length !== 2) throw new Error("加标签的卡数不对: " + two.length);
  if (await evaluate(`document.querySelector("[data-batch-bar]") !== null`))
    throw new Error("加完标签操作条没关掉");
  await shot("52-batch-tagged");

  // ---------- 6) 移动到「乙」 ----------
  await clickCard(0, { ctrl: true });
  await clickCard(1, { ctrl: true });
  await sleep(300);
  bar = await barText();
  if (!bar || !bar.includes("已选 2 张")) throw new Error("重新多选失败: " + bar);

  await clickInBar("移动到");
  await waitFor(`!!document.querySelector("[data-deck-picker]")`, "卡组选择器");
  await shot("53-batch-move-picker");
  const picked = await evaluate(`(() => {
    const panel = document.querySelector("[data-deck-picker]");
    const b = [...panel.querySelectorAll("button")].find((x) =>
      x.textContent.trim().startsWith(${JSON.stringify(DECK_B)}));
    if (!b) return false;
    b.click();
    return true;
  })()`);
  if (!picked) throw new Error("选择器里找不到目标卡组");
  await sleep(1400);

  const inB = await cardsIn(DECK_B);
  const leftInA = await cardsIn(DECK_A);
  console.log("乙里的卡:", JSON.stringify(inB), " 甲剩:", leftInA.length);
  if (inB.length !== 2) throw new Error("没有两张移到乙");
  if (leftInA.length !== 1) throw new Error("甲里应该只剩一张: " + leftInA.length);
  if (await evaluate(`document.querySelector("[data-deck-picker]") !== null`))
    throw new Error("选完卡组选择器没关");
  await shot("54-batch-moved");

  // ---------- 7) 在「乙」里选一张删掉 ----------
  await clickDeck(DECK_B);
  await waitFor(`document.querySelectorAll("[data-card-id]").length === 2`, "乙里的 2 张卡");
  await clickCard(0, { ctrl: true });
  await sleep(300);
  await clickInBar("删除");
  await waitFor(
    `[...document.querySelectorAll("h2")].some((h) => h.textContent.includes("删除选中的"))`,
    "删除确认框",
  );
  await shot("55-batch-delete-confirm");
  const confirmed = await evaluate(`(() => {
    const h = [...document.querySelectorAll("h2")].find((x) => x.textContent.includes("删除选中的"));
    const panel = h.parentElement;
    const b = [...panel.querySelectorAll("button")].find((x) => x.textContent.trim() === "删除");
    if (!b) return false;
    b.click();
    return true;
  })()`);
  if (!confirmed) throw new Error("找不到确认删除按钮");
  await sleep(1500);

  const inB2 = await cardsIn(DECK_B);
  console.log("删除后乙剩:", inB2.length);
  if (inB2.length !== 1) throw new Error("批量删除没生效: " + inB2.length);
  await shot("56-batch-deleted");

  // ---------- 8) Esc 退出多选 ----------
  await clickCard(0, { ctrl: true });
  await sleep(250);
  if (!(await barText())) throw new Error("Ctrl 点击没进多选");
  await key("Escape");
  await sleep(400);
  if (await barText()) throw new Error("Esc 没退出多选");
  console.log("Esc 退出多选 ✓");

  // ---------- 9) 清理 ----------
  console.log("清掉测试卡组:", await cleanupDecks());
  await sleep(500);
  const remain = await deckInfo();
  console.log("剩余测试卡组:", remain.length);
  if (remain.length !== 0) throw new Error("测试卡组没删净");

  if (logs.length) {
    console.log("控制台错误:", logs);
    throw new Error("控制台有报错");
  }
  console.log("全部断言通过");
  ws.close();
}

main().catch((e) => {
  console.error("FAILED:", e.message);
  process.exit(1);
});
