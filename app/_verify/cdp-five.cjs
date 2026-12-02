/**
 * 本轮五件事的端到端验证：卡组折叠 / 标签管理 / 搜索历史与高亮 / 保存前改题型 / 导出五开关。
 *
 * 造数据全走 invoke（卡组、卡片），界面行为用真实点击验证；
 * 跑完把造的卡片、卡组与导出的文件都删干净（导出目录里的旧文件不动，只删本次新增的）。
 *
 * 跑法（先带调试端口起 dev）：node _verify/cdp-five.cjs
 */

const fs = require("fs");
const path = require("path");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const EXPORT_DIR = path.join(__dirname, "..", "..", "data", "backups", "导出");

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

  const evaluate = async (expression, awaitPromise = true) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise, returnByValue: true });
    if (r.result?.exceptionDetails) {
      throw new Error("eval failed: " + JSON.stringify(r.result.exceptionDetails.exception ?? r.result.exceptionDetails));
    }
    return r.result?.result?.value;
  };
  const invoke = (cmd, args = {}) =>
    evaluate(`window.__TAURI_INTERNALS__.invoke(${JSON.stringify(cmd)}, ${JSON.stringify(args)})`);
  const waitFor = async (expr, label, timeout = 12000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      if (await evaluate(expr, false)) return true;
      await sleep(120);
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
    await sleep(120);
  };

  const checks = [];
  const ok = (cond, label, extra = "") => {
    checks.push({ ok: !!cond, label, extra });
    console.log(`${cond ? "✓" : "✗"} ${label}${extra ? "  " + extra : ""}`);
    if (!cond) throw new Error("断言失败: " + label + (extra ? " " + extra : ""));
  };

  /** React 受控 input 要设原生 value 再派发 input，直接改 .value 不会触发 onChange */
  const setInput = (selector, value) =>
    evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return "no-el";
      const set = Object.getOwnPropertyDescriptor(
        el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype,
        "value",
      ).set;
      set.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
      return "ok";
    })()`);

  const clickSel = (selector) =>
    evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return "no-el";
      el.click();
      return "ok";
    })()`);

  const doc = (text) => ({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });

  // ── 0. 造数据 ────────────────────────────────────────────────
  const nts = await invoke("list_notetypes");
  const qa = nts.find((n) => n.type === "QA").id;
  const cloze = nts.find((n) => n.type === "CLOZE").id;

  const deckA = await invoke("create_deck", { name: "折叠验证甲", parentId: null });
  const deckB = await invoke("create_deck", { name: "折叠验证乙", parentId: deckA.id });
  const deckC = await invoke("create_deck", { name: "标签验证丙", parentId: null });

  const card1 = await invoke("create_card", {
    deckId: deckC.id,
    notetypeId: qa,
    fields: { 问题: doc("比重差的口诀记法测试"), 答案: doc("两期比重差") },
    tags: ["验证标签甲"],
    config: {},
  });
  const card2 = await invoke("create_card", {
    deckId: deckC.id,
    notetypeId: qa,
    fields: { 问题: "年均增长率的估算法测试", 答案: doc("略") },
    tags: ["验证标签乙"],
    config: {},
  });
  console.log("已建：2 个根卡组 + 1 个子卡组 + 2 张卡");

  // 刷新界面，让侧栏读到新数据
  await send("Page.reload", { ignoreCache: false });
  await sleep(2600);
  await waitFor(`document.querySelectorAll("[data-card-id]").length > 0`, "卡片列表");

  // ── 1. 折叠 ─────────────────────────────────────────────────
  const childVisible = `!![...document.querySelectorAll("button")].find(b => b.textContent.trim().startsWith("折叠验证乙"))`;
  ok(await evaluate(childVisible), "折叠前：子卡组可见");

  await clickSel(`[data-collapse-toggle="${deckA.id}"]`);
  await sleep(150);
  ok(!(await evaluate(childVisible)), "点箭头后：子卡组从侧栏消失");

  let decks = await invoke("list_decks");
  ok(decks.find((d) => d.id === deckA.id).collapsed === true, "折叠状态写进了库");

  await send("Page.reload", { ignoreCache: false });
  await sleep(2600);
  ok(!(await evaluate(childVisible)), "刷新后：仍然折叠（不是纯界面状态）");

  await clickSel(`[data-collapse-toggle="${deckA.id}"]`);
  await sleep(150);
  ok(await evaluate(childVisible), "再点一次：子卡组回来");
  decks = await invoke("list_decks");
  ok(decks.find((d) => d.id === deckA.id).collapsed === false, "展开也写回了库");

  // ── 2. 标签 ─────────────────────────────────────────────────
  ok(await evaluate(`!!document.querySelector('[data-tag="验证标签甲"]')`), "侧栏出现标签区与 #验证标签甲");

  await clickSel(`[data-tag="验证标签甲"]`);
  await sleep(500);
  let shown = await evaluate(`[...document.querySelectorAll("[data-card-id]")].map(e => e.dataset.cardId)`);
  ok(shown.length === 1 && shown[0] === card1, "点标签后只剩这一张", JSON.stringify(shown));

  await clickSel(`[data-tag="验证标签甲"]`);
  await sleep(500);
  shown = await evaluate(`[...document.querySelectorAll("[data-card-id]")].map(e => e.dataset.cardId)`);
  // 取消筛选回到「全部卡片」，两张测试卡都该回来（不再只有甲）
  ok(shown.includes(card1) && shown.includes(card2), "再点一次取消筛选", String(shown.length));

  // 下拉筛选
  await setInput("[data-filter-tag]", "验证标签乙");
  await sleep(500);
  shown = await evaluate(`[...document.querySelectorAll("[data-card-id]")].map(e => e.dataset.cardId)`);
  ok(shown.length === 1 && shown[0] === card2, "标签下拉筛出生效", JSON.stringify(shown));

  // 叠一个不匹配的题型 → 0 张
  await setInput("[data-filter-type]", "CLOZE");
  await sleep(500);
  ok(
    (await evaluate(`document.querySelectorAll("[data-card-id]").length`)) === 0,
    "标签 + 题型叠加筛选生效",
  );
  await setInput("[data-filter-type]", "");
  await setInput("[data-filter-tag]", "");
  await sleep(400);

  // 重命名标签：右键 → 重命名
  const openTagMenu = `(() => {
    const el = document.querySelector('[data-tag="验证标签甲"]');
    if (!el) return "no-el";
    const r = el.getBoundingClientRect();
    el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.left + 30, clientY: r.top + 10 }));
    return "ok";
  })()`;
  await evaluate(openTagMenu);
  await sleep(250);
  const renameClicked = await evaluate(`(() => {
    const b = [...document.querySelectorAll('[role="menuitem"]')].find(e => e.textContent.includes("重命名标签"));
    if (!b) return "no-item";
    b.click();
    return "ok";
  })()`);
  ok(renameClicked === "ok", "标签右键菜单里有「重命名标签」");
  await sleep(300);
  await setInput('div[class*="max-w-sm"] input', "验证标签改");
  await sleep(100);
  await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim() === "保存");
    if (b) b.click();
  })()`);
  await sleep(900);
  ok(
    await evaluate(`!!document.querySelector('[data-tag="验证标签改"]')`),
    "改名后侧栏换成新名",
  );

  // 删除标签
  const openRenamedMenu = openTagMenu.replace('data-tag="验证标签甲"', 'data-tag="验证标签改"');
  await evaluate(openRenamedMenu);
  await sleep(250);
  await evaluate(`(() => {
    const b = [...document.querySelectorAll('[role="menuitem"]')].find(e => e.textContent.includes("删除这个标签"));
    if (b) b.click();
  })()`);
  await sleep(300);
  await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim() === "删除");
    if (b) b.click();
  })()`);
  await sleep(900);
  ok(
    !(await evaluate(`!!document.querySelector('[data-tag="验证标签改"]')`)),
    "删除后标签从侧栏消失",
  );
  decks = await invoke("list_decks");

  // ── 3. 搜索：历史 + 高亮 ─────────────────────────────────────
  await setInput('input[placeholder="搜索卡片内容或标签"]', "比重差");
  await sleep(900);
  const marks = await evaluate(`[...document.querySelectorAll("mark")].map(e => e.textContent)`);
  ok(marks.length > 0 && marks.some((m) => m.includes("比重差")), "搜索命中处涂了高亮", JSON.stringify(marks.slice(0, 5)));

  // 清空 → 聚焦 → 历史面板里应该有刚才那次
  await setInput('input[placeholder="搜索卡片内容或标签"]', "");
  await sleep(300);
  await evaluate(`document.querySelector('input[placeholder="搜索卡片内容或标签"]').focus()`);
  await sleep(300);
  ok(
    await evaluate(`!!document.querySelector('[data-history="比重差"]')`),
    "最近搜索里记下了「比重差」",
  );

  await clickSel('[data-history="比重差"]');
  await sleep(800);
  ok(
    (await evaluate(`document.querySelector('input[placeholder="搜索卡片内容或标签"]').value`)) === "比重差",
    "点历史项回填搜索框",
  );
  await setInput('input[placeholder="搜索卡片内容或标签"]', "");
  await sleep(300);

  // ── 4. 保存前改题型：内容要跟过去 ───────────────────────────
  await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim().startsWith("标签验证丙"));
    if (b) b.click();
  })()`);
  await sleep(600);
  await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim() === "新建卡片");
    if (b) b.click();
  })()`);
  await sleep(700);
  await evaluate(`(() => {
    const el = document.querySelector(".tiku-editor");
    el.focus();
    const sel = window.getSelection();
    sel.selectAllChildren(el);
    sel.collapseToEnd();
    return 1;
  })()`);
  await send("Input.insertText", { text: "切题型不该丢这段字" });
  await sleep(400);

  // 类型 → 填空
  await setInput('div[class*="max-w-2xl"] select', cloze);
  await sleep(500);
  const afterSwitch = await evaluate(`document.querySelector(".tiku-editor")?.innerText ?? ""`);
  ok(afterSwitch.includes("切题型不该丢这段字"), "切到填空后内容还在", JSON.stringify(afterSwitch));
  ok(
    await evaluate(`!!document.body.innerText.match(/已按字段顺序把内容搬到/)`),
    "切类型时给出了「搬了哪些字段」的提示",
  );

  // 再切回问答，仍然在
  await setInput('div[class*="max-w-2xl"] select', qa);
  await sleep(500);
  ok(
    (await evaluate(`document.querySelector(".tiku-editor")?.innerText ?? ""`)).includes("切题型不该丢这段字"),
    "切回问答内容还在",
  );

  // 顺手验一下弹窗里的标签输入
  await evaluate(`(() => {
    const el = document.querySelector("[data-tag-input]");
    el.focus();
    return 1;
  })()`);
  await send("Input.insertText", { text: "弹窗标签,第二个" });
  await key("Enter");
  await sleep(300);
  const modalTags = await evaluate(`[...document.querySelectorAll("[data-modal-tag]")].map(e => e.dataset.modalTag)`);
  ok(modalTags.includes("弹窗标签") && modalTags.includes("第二个"), "弹窗里加标签（逗号分隔）", JSON.stringify(modalTags));

  // 取消，别把测试卡留下
  await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim() === "取消");
    if (b) b.click();
  })()`);
  await sleep(400);

  // ── 5. 导出五开关 ───────────────────────────────────────────
  const before = new Set(
    fs.existsSync(EXPORT_DIR) ? fs.readdirSync(EXPORT_DIR).filter((n) => n.endsWith(".csv")) : [],
  );

  await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.includes("数据与备份"));
    if (b) b.click();
  })()`);
  await waitFor(`!!document.querySelector("[data-export-section]")`, "数据面板");
  await sleep(500);

  await setInput("[data-export-scope]", "deck");
  await clickSel('[data-export-flag="tags"]');
  await clickSel('[data-export-flag="progress"]');
  await sleep(200);
  await clickSel('[data-backup-export="csv"]');
  await waitFor(`document.body.innerText.includes("已导出")`, "导出完成提示", 15000);
  const notice = await evaluate(`(document.body.innerText.match(/已导出[^\\n]*/) ?? [""])[0]`);
  console.log("  导出提示:", notice);
  const exported = await evaluate(
    `(document.body.innerText.match(/到 (.+?\\.csv)/) ?? [null, ""])[1]`,
  );

  await sleep(400);
  const after = fs.readdirSync(EXPORT_DIR).filter((n) => n.endsWith(".csv"));
  const fresh = after.filter((n) => !before.has(n));
  ok(fresh.length === 1, "导出目录里多了一份 CSV", fresh.join(","));

  const text = fs.readFileSync(path.join(EXPORT_DIR, fresh[0]), "utf8");
  const header = text.split("\n")[0].replace(/^\uFEFF/, "");
  ok(header.startsWith("卡组,类型,"), "表头以卡组/类型开头", header);
  ok(!header.includes("标签"), "关掉「带标签」后没有标签列", header);
  ok(!header.includes("错误次数"), "关掉「带进度」后没有进度列", header);
  ok(
    text.split("\n").filter((l) => l.trim()).length === 3,
    "范围=当前卡组，只导了该卡组的 2 张卡",
    String(text.split("\n").filter((l) => l.trim()).length),
  );

  // 再导一份 JSON，确认开关写进了 scope
  const beforeJson = new Set(fs.existsSync(EXPORT_DIR) ? fs.readdirSync(EXPORT_DIR).filter((n) => n.endsWith(".json")) : []);
  await clickSel('[data-backup-export="json"]');
  await waitFor(`document.body.innerText.includes(".json")`, "JSON 导出提示", 15000);
  await sleep(400);
  const freshJson = fs.readdirSync(EXPORT_DIR).filter((n) => n.endsWith(".json") && !beforeJson.has(n));
  ok(freshJson.length === 1, "导出目录里多了一份 JSON");
  const parsed = JSON.parse(fs.readFileSync(path.join(EXPORT_DIR, freshJson[0]), "utf8"));
  ok(parsed.scope.deck_id === deckC.id, "JSON 里记下了范围 deck_id");
  ok(parsed.cards.length === 2, "JSON 只含当前卡组的 2 张卡", String(parsed.cards.length));

  // 关掉面板
  await key("Escape");
  await sleep(300);

  // ── 6. 清理 ─────────────────────────────────────────────────
  await invoke("delete_card", { id: card1 });
  await invoke("delete_card", { id: card2 });
  // 先删子再删父：delete_deck 对已软删的 id 不幂等
  await invoke("delete_deck", { id: deckB.id });
  await invoke("delete_deck", { id: deckC.id });
  await invoke("delete_deck", { id: deckA.id });
  for (const n of [...fresh, ...freshJson]) fs.unlinkSync(path.join(EXPORT_DIR, n));
  // 清掉本轮塞进去的搜索历史，别留在界面上
  await evaluate(`localStorage.removeItem("tiku.searchHistory")`);
  await send("Page.reload", { ignoreCache: false });
  await sleep(2000);

  console.log("\n控制台错误:", logs.length ? logs.join("\n") : "无");
  const failed = checks.filter((c) => !c.ok).length;
  console.log(`\n共 ${checks.length} 项断言，失败 ${failed} 项`);
  if (logs.length) throw new Error("控制台有错误");
  ws.close();
}

main().catch((e) => {
  console.error("FAIL:", e.message);
  process.exit(1);
});
