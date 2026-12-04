/**
 * P0-4 尾巴：CSV 手工映射导入。
 *
 * 走真实界面：侧栏「导入 CSV」→ 从「导出目录」下拉选文件 → 逐列映射 →
 * 预检 → 导入 → 报告。后端断言全部走 `list_cards` / `card_detail` 的真实返回。
 *
 * 为什么走下拉而不是系统文件框：文件框是原生窗口，CDP 点不到；
 * 而「导出目录里的表格」本身就是向导的正常入口（刚导出的 CSV 改完可以导回来）。
 *
 * 前置：临时库 = 真实库副本，两份 CSV 已放进 `<数据目录>\导出\`。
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
      throw new Error(
        JSON.stringify(r.result.exceptionDetails.exception?.description || r.result.exceptionDetails),
      );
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
  const assert = (ok, msg, extra) => {
    if (!ok)
      throw new Error(`断言失败：${msg}${extra !== undefined ? " → " + JSON.stringify(extra) : ""}`);
    console.log("  ok:", msg);
  };
  const waitFor = async (sel, timeout = 8000) => {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      if (await ev(`!!document.querySelector(${JSON.stringify(sel)})`)) return true;
      await sleep(120);
    }
    return false;
  };
  const click = (sel) =>
    ev(`(() => {
      const el = document.querySelector(${JSON.stringify(sel)});
      if (!el) return "missing";
      el.click();
      return "clicked";
    })()`);
  const selectValue = (sel, value) =>
    ev(`(() => {
      const el = document.querySelector(${JSON.stringify(sel)});
      if (!el) return "missing";
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set;
      setter.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return "selected";
    })()`);

  /** 从「导出目录」下拉里按文件名挑一份 */
  const pickCandidate = async (needle) => {
    if (!(await waitFor("[data-csv-candidate]"))) return "no-select";
    const value = await ev(`(() => {
      const s = document.querySelector("[data-csv-candidate]");
      const o = [...s.options].find((x) => x.textContent.includes(${JSON.stringify(needle)}));
      return o ? o.value : null;
    })()`);
    if (!value) return "no-option";
    await selectValue("[data-csv-candidate]", value);
    return "ok";
  };

  const closePanel = async () => {
    await click('[data-csv-import-panel] header button[title="关闭"]');
    await sleep(300);
  };

  await send("Runtime.enable");
  await send("Page.enable");

  // 上一轮可能停在映射页：先关掉，保证这次从第一步开始
  if (await ev('!!document.querySelector("[data-csv-import-panel]")')) {
    await click('[data-csv-import-panel] header button[title="关闭"]');
    await sleep(400);
  }

  // ---------------- 起点 ----------------
  const version = await invoke("db_guard_state")
    .then((s) => s.version)
    .catch(() => null);
  console.log("schema:", version);
  const before = await invoke("list_cards", { deckId: null, query: null, sort: null }).then(
    (r) => r.length,
  );
  console.log("导入前卡片数:", before);

  // ---------------- 1. 打开向导 ----------------
  assert((await click("[data-open-csv]")) === "clicked", "侧栏有「导入 CSV」入口");
  assert(await waitFor("[data-csv-import-panel]"), "向导打开");
  assert(await waitFor("[data-csv-candidate]"), "列出导出目录里的 CSV");
  const opts = await ev(
    `[...document.querySelectorAll("[data-csv-candidate] option")].map((o) => o.textContent.trim())`,
  );
  console.log("候选:", opts);
  assert(opts.length === 3, "两份 CSV + 一个占位项", opts);
  await shot("94-csv-step1.png");

  // ---------------- 2. 选文件 → 映射表 ----------------
  assert((await pickCandidate("导入测试.csv")) === "ok", "选中「导入测试.csv」");
  assert(await waitFor("[data-csv-map-table]", 12000), "映射表格出现");

  const head = await ev(`(() => {
    const rows = [...document.querySelectorAll("[data-csv-map-table] tbody tr")];
    return rows.map((tr) => ({
      col: tr.querySelector("td")?.innerText.trim(),
      role: tr.querySelector("select")?.value,
      field: tr.querySelector("input")?.value ?? null,
      sample: tr.querySelector("td:last-child")?.innerText.trim().slice(0, 36),
    }));
  })()`);
  console.log("列映射:", JSON.stringify(head, null, 1));
  assert(head.length === 6, "6 列都列出来了");
  assert(head[0].role === "deck", "「卡组」自动识别成卡组列");
  assert(head[1].role === "type", "「类型」自动识别成题型列");
  assert(head[4].role === "tags", "「标签」自动识别成标签列");
  assert(head[5].role === "ignore", "「状态」自动忽略（不覆盖本地进度）");
  assert(head[2].role === "field" && head[2].field === "正面", "「正面」是字段且字段名保留");
  assert(head[2].sample.includes("dfrac") || head[2].sample.includes("比重"), "示例列有内容");

  const fileLine = await ev(`document.querySelector("[data-csv-file]")?.innerText.trim()`);
  console.log("文件行:", fileLine);
  assert(fileLine.includes("导入测试.csv"), "文件名显示正确");
  await shot("95-csv-map.png");

  // ---------------- 3. 预检 ----------------
  assert((await click("[data-csv-to-plan]")) === "clicked", "点「下一步：预检」");
  assert(await waitFor("[data-csv-plan]", 12000), "预检摘要出现");

  const summary = await ev(`(() => {
    const box = document.querySelector("[data-csv-plan]");
    return {
      nums: [...box.querySelectorAll(".tabular-nums")].map((n) => n.innerText.trim()),
      notes: [...box.querySelectorAll("li")].map((n) => n.innerText.trim()),
      decks: [...box.querySelectorAll("ul li")].map((n) => n.innerText.trim()).filter((x) => x.includes("新 ")),
    };
  })()`);
  console.log("预检:", JSON.stringify(summary, null, 1));
  assert(summary.nums[0] === "6", "预计新建 6 张卡（没内容的行不算）", summary.nums);
  assert(summary.notes.some((n) => n.includes("拍平")), "提示 CSV 是拍平的宽表");
  assert(
    summary.notes.some((n) => n.includes("新卡")),
    "提示导入的卡从新卡开始",
  );
  await shot("96-csv-plan.png");

  // ---------------- 4. 导入 ----------------
  assert((await click("[data-csv-do-import]")) === "clicked", "点「开始导入」");
  assert(await waitFor("[data-csv-report]", 15000), "导入报告出现");
  const report = await ev(
    `document.querySelector("[data-csv-report]")?.innerText.replace(/\\s+/g, " ").trim()`,
  );
  console.log("报告:", report);
  assert(report.includes("新增卡片 6 张"), "报告写明新增 6 张");
  await shot("97-csv-done.png");

  // ---------------- 5. 库里对得上 ----------------
  const cards = await invoke("list_cards", { deckId: null, query: null, sort: null });
  console.log("导入后卡片数:", cards.length);
  assert(cards.length === before + 6, "库里多了 6 张卡", { before, after: cards.length });

  const deckNames = await invoke("list_decks").then((ds) => ds.map((d) => d.name));
  assert(deckNames.includes("CSV验证"), "顶层卡组建出来了");
  assert(deckNames.includes("公式"), "子卡组建出来了（父::子 拆层级）");

  const detailOf = async (needle) => {
    const hit = cards.find((c) => JSON.stringify(c.fields).includes(needle));
    return hit ?? null;
  };

  const formula = await detailOf("dfrac");
  assert(
    JSON.stringify(formula?.fields ?? {}).includes("math_inline"),
    "公式还原成行内公式节点，不是字面 $...$",
  );

  const cloze = await detailOf("小于");
  assert(
    JSON.stringify(cloze?.fields ?? {}).includes('"cloze"'),
    "填空题的 {{c1::}} 还原成 cloze 节点",
  );

  const code = await detailOf("println");
  assert(
    JSON.stringify(code?.fields ?? {}).includes("code_block"),
    "围栏代码块还原成 code_block",
  );

  const img = await detailOf("截图");
  assert(
    JSON.stringify(img?.fields ?? {}).includes('"image"'),
    "![..](asset:..) 还原成图片节点",
  );

  // 本机已有「填空」题型且字段不同：必须另建「填空（CSV）」，否则内容全落空
  const typeNames = await invoke("list_notetypes").then((ns) => ns.map((n) => n.name));
  console.log("题型:", typeNames);
  assert(typeNames.includes("填空（CSV）"), "同名不同字段的题型另建了「填空（CSV）」", typeNames);
  assert(
    typeNames.filter((n) => n === "填空").length === 1,
    "本机的「填空」没有被改名或重复",
  );

  // ---------------- 6. 同内容再导一次：全重复，不写库 ----------------
  await closePanel();
  await click("[data-open-csv]");
  await waitFor("[data-csv-candidate]", 8000);
  assert((await pickCandidate("导入测试.csv")) === "ok", "再选同一份");
  await waitFor("[data-csv-map-table]", 12000);
  await click("[data-csv-to-plan]");
  await waitFor("[data-csv-plan]", 12000);
  const dup = await ev(
    `[...document.querySelectorAll("[data-csv-plan] .tabular-nums")].map((n) => n.innerText.trim())`,
  );
  console.log("重复预检:", dup);
  assert(dup[0] === "0" && dup[1] === "6", "同内容再导一次：0 新增 / 6 重复", dup);
  await shot("98-csv-dup.png");

  // ---------------- 7. 分号 + 无表头 ----------------
  await closePanel();
  await click("[data-open-csv]");
  await waitFor("[data-csv-candidate]", 8000);
  assert((await pickCandidate("分号无表头.csv")) === "ok", "选分号那份");
  assert(await waitFor("[data-csv-map-table]", 12000), "第二份打开");

  const semi = await ev(`(() => ({
    delim: document.querySelector("[data-csv-delimiter]")?.value,
    header: document.querySelector("[data-csv-header]")?.checked,
    cols: [...document.querySelectorAll("[data-csv-map-table] tbody tr td:first-child")].map((n) => n.innerText.trim()),
    roles: [...document.querySelectorAll("[data-csv-map-table] select")].map((n) => n.value),
    fields: [...document.querySelectorAll("[data-csv-map-table] input")].map((n) => n.value),
  }))()`);
  console.log("分号文件:", JSON.stringify(semi));
  assert(semi.delim === ";", "分隔符嗅探成分号");
  assert(semi.header === false, "首行有数字 → 判定没有表头");
  assert(semi.cols.length === 3 && semi.cols[0].includes("第 1 列"), "无表头时列名是「第 N 列」");
  assert(semi.roles[0] === "field" && semi.fields[0] === "正面", "无表头时默认第一列正面");
  await shot("99-csv-semi.png");

  console.log("\nCSV 导入实机验证全部通过");
  ws.close();
  process.exit(0);
})().catch((e) => {
  console.error("FAILED:", e.message);
  process.exit(1);
});
