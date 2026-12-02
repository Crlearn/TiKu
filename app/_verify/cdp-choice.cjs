/**
 * 选择题结构化改造的端到端验证。
 *
 * 校验六件事：
 *   1. 建卡时选「选择题」，题干 / 选项（四行）/ 答案 / 解析 都能写进去
 *   2. 存库后列表出现该卡（走 doc → 标记串 → Rust 模板那条链路）
 *   3. 查看界面：四个选项各占一行、自动补 A~D 字母、答案项标绿、答案框与解析框都在
 *   4. 复习界面：正面只有题干（不剧透选项），翻面才出选项 + 答案 + 解析
 *   5. 编辑界面取消「显示字母」→ 保存后查看界面字母消失（卡片级配置真的存进 config）
 *   6. 选项为空时不出现空壳（只用题干的那种题）
 *   7. 看完把测试卡删掉
 *
 * 跑法（先起 vite + 带调试端口的 tauri dev）：
 *   npm run dev
 *   npx tauri dev --config '{"build":{"beforeDevCommand":""}}'
 *   node _verify/cdp-choice.cjs
 */

const fs = require("fs");
const path = require("path");

const OUT = path.join(__dirname);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 用来在列表里认出测试卡，前缀避开已有卡片 */
const STEM = "CHOICETEST 下列哪个是质数";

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
  await sleep(3200);

  const evaluate = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.result?.exceptionDetails) {
      throw new Error(
        "eval failed: " +
          JSON.stringify(r.result.exceptionDetails.exception ?? r.result.exceptionDetails),
      );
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

  const VK = { Home: 36, End: 35, Enter: 13, Escape: 27, Backspace: 8 };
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
  const type = async (text) => {
    await send("Input.insertText", { text });
    await sleep(160);
  };

  /** 把光标放到第 i 个字段编辑器的末尾 */
  const focusEditor = async (i) => {
    const ok = await evaluate(`(() => {
      const list = document.querySelectorAll(".tiku-editor");
      const el = list[${i}];
      if (!el) return "only-" + list.length;
      el.focus();
      const sel = window.getSelection();
      sel.selectAllChildren(el);
      sel.collapseToEnd();
      return "ok";
    })()`);
    if (ok !== "ok") throw new Error(`找不到第 ${i} 个字段编辑器：${ok}`);
    await sleep(150);
  };

  // 1) 选卡组 → 新建卡片
  await waitFor(`document.querySelectorAll("[data-card-id]").length > 0`, "卡片列表");
  await evaluate(`(() => {
    const btns = [...document.querySelectorAll("aside nav button")];
    if (btns[2]) btns[2].click();
  })()`);
  await sleep(700);
  await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim() === "新建卡片");
    if (b) b.click();
  })()`);
  await waitFor(`!!document.querySelector(".tiku-editor")`, "建卡弹窗");

  // 2) 类型切成「选择题」
  const swapped = await evaluate(`(() => {
    const sel = document.querySelector("select");
    if (!sel) return "no-select";
    const opt = [...sel.options].find(o => o.textContent.includes("选择题"));
    if (!opt) return "no-option";
    const set = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set;
    set.call(sel, opt.value);
    sel.dispatchEvent(new Event("change", { bubbles: true }));
    return "ok";
  })()`);
  if (swapped !== "ok") throw new Error("切换到选择题失败: " + swapped);
  await sleep(700);

  const fieldLabels = await evaluate(
    `[...document.querySelectorAll(".tiku-editor")].length`,
  );
  console.log("字段编辑器数量:", fieldLabels);
  if (fieldLabels !== 4) throw new Error("选择题应有题干/选项/答案/解析四个编辑器，实际 " + fieldLabels);

  // 3) 依次写四个字段
  await focusEditor(0);
  await type(STEM);

  await focusEditor(1);
  // 一行一个选项：答案项写第三行（C）
  for (const [i, line] of ["2", "1", "4", "9"].entries()) {
    if (i > 0) await key("Enter");
    await type(line);
  }

  await focusEditor(2);
  await type("C");

  await focusEditor(3);
  await type("2 是最小的质数，其余都是合数。");
  await shot("a0-choice-editor");

  // 4) 保存
  await key("Enter", 2);
  await sleep(1600);
  const saved = await evaluate(`document.body.innerText.includes("卡片已保存")`);
  console.log("保存提示:", saved);
  if (!saved) throw new Error("保存没成功（没看到「卡片已保存」）");
  await shot("a1-choice-list");

  // 5) 查看界面：选项 / 字母 / 标绿 / 答案框 / 解析框
  const opened = await evaluate(`(() => {
    const li = [...document.querySelectorAll("[data-card-id]")].find(e => e.textContent.includes("CHOICETEST"));
    if (!li) return "no-card";
    li.click();
    return "ok";
  })()`);
  if (opened !== "ok") throw new Error("列表里找不到测试卡");
  await waitFor(`!!document.querySelector(".fixed .bg-surface")`, "查看界面");
  await sleep(600);
  await shot("a2-choice-detail");

  const detail = await evaluate(`(() => {
    const items = [...document.querySelectorAll("[data-choice-option]")].map(li => ({
      letter: li.getAttribute("data-choice-option"),
      text: li.innerText.replace(/\\s+/g, " ").trim(),
      green: (li.className || "").includes("eaf3ef"),
      ring: (li.className || "").includes("a7c9bc"),
    }));
    const answerEl = document.querySelector("[data-choice-answer]");
    const analysisEl = document.querySelector("[data-analysis]");
    return {
      items,
      answer: answerEl ? answerEl.getAttribute("data-choice-answer") : "",
      answerShown: !!answerEl,
      analysisKind: analysisEl ? analysisEl.getAttribute("data-analysis") : "",
      analysisText: analysisEl ? analysisEl.innerText.replace(/\\s+/g, " ").trim().slice(0, 40) : "",
    };
  })()`);
  console.log("查看界面:", JSON.stringify(detail, null, 1));

  if (detail.items.length !== 4) throw new Error("选项没渲染成 4 行: " + detail.items.length);
  const letters = detail.items.map((i) => i.letter).join("");
  if (letters !== "ABCD") throw new Error("字母前缀不对: " + letters);
  const green = detail.items.filter((i) => i.green && i.ring).map((i) => i.letter);
  if (green.join("") !== "C") throw new Error("标绿的选项不对: " + JSON.stringify(green));
  if (detail.answer !== "C") throw new Error("答案框内容不对: " + JSON.stringify(detail.answer));
  if (detail.analysisKind !== "box") throw new Error("解析应该单独成框: " + detail.analysisKind);

  // 6) 复习：正面只有题干，翻面出选项
  await key("Escape"); // 关掉查看界面
  await sleep(500);
  const practiced = await evaluate(`(() => {
    const card = [...document.querySelectorAll("[data-card-id]")].find(e => e.textContent.includes("CHOICETEST"));
    if (!card) return "no-card";
    const r = card.getBoundingClientRect();
    card.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.left + 60, clientY: r.top + 18 }));
    return "ok";
  })()`);
  if (practiced !== "ok") throw new Error("右键菜单没弹出来");
  await sleep(400);
  await evaluate(`(() => {
    const b = [...document.querySelectorAll('[role="menuitem"]')].find(e => e.textContent.includes("练习"));
    if (b) b.click();
  })()`);
  await waitFor(`!!document.querySelector(".tiku-content")`, "复习界面");
  await sleep(800);

  const front = await evaluate(`document.querySelector(".tiku-content")?.textContent ?? ""`);
  const frontHasOptions = await evaluate(`document.querySelectorAll(".tiku-content ol").length > 0`);
  console.log("复习正面:", JSON.stringify(front.slice(0, 30)), "带选项列表:", frontHasOptions);
  if (!front.includes("CHOICETEST")) throw new Error("正面没显示题干");
  if (frontHasOptions) throw new Error("正面不该出现选项列表（会剧透答案）");
  await shot("a3-choice-review-front");

  await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim() === "显示答案");
    if (b) b.click();
  })()`);
  await sleep(800);
  const back = await evaluate(`(() => {
    const items = [...document.querySelectorAll("[data-choice-option]")].map(li => ({
      letter: li.getAttribute("data-choice-option"),
      green: (li.className || "").includes("eaf3ef"),
    }));
    return {
      items,
      answer: document.querySelector("[data-choice-answer]")?.getAttribute("data-choice-answer") ?? "",
      analysis: document.querySelector("[data-analysis]")?.getAttribute("data-analysis") ?? "",
    };
  })()`);
  console.log("复习背面:", JSON.stringify(back));
  if (back.items.length !== 4) throw new Error("背面选项数不对: " + back.items.length);
  if (back.items.filter((i) => i.green).map((i) => i.letter).join("") !== "C")
    throw new Error("背面标绿不对: " + JSON.stringify(back.items));
  if (back.answer !== "C") throw new Error("背面答案框不对: " + back.answer);
  if (!back.analysis) throw new Error("背面没显示解析");
  await shot("a4-choice-review-back");

  await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => (e.getAttribute("title") || "").startsWith("退出复习"));
    if (b) b.click();
  })()`);
  await sleep(900);

  // 7) 编辑：关掉字母开关
  await evaluate(`(() => {
    const li = [...document.querySelectorAll("[data-card-id]")].find(e => e.textContent.includes("CHOICETEST"));
    if (li) li.click();
  })()`);
  await waitFor(`!!document.querySelector(".fixed button")`, "再开查看界面");
  await sleep(500);
  await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim() === "编辑");
    if (b) b.click();
  })()`);
  await waitFor(`!!document.querySelector(".tiku-editor")`, "编辑弹窗");
  await sleep(600);

  const toggled = await evaluate(`(() => {
    const label = [...document.querySelectorAll("label")].find(e => e.textContent.includes("选项前显示"));
    if (!label) return "no-checkbox";
    const box = label.querySelector('input[type="checkbox"]');
    if (!box) return "no-input";
    box.click();
    return box.checked ? "still-on" : "off";
  })()`);
  console.log("字母开关:", toggled);
  if (toggled !== "off") throw new Error("字母开关没关掉: " + toggled);
  await shot("a5-choice-edit-config");

  await key("Enter", 2); // 保存并关闭
  await sleep(1600);

  // 8) 再看查看界面：字母消失，标绿还在
  await evaluate(`(() => {
    const li = [...document.querySelectorAll("[data-card-id]")].find(e => e.textContent.includes("CHOICETEST"));
    if (li) li.click();
  })()`);
  await waitFor(`!!document.querySelector(".fixed .bg-surface")`, "查看界面（关字母后）");
  await sleep(600);
  const noLetters = await evaluate(`(() => {
    return [...document.querySelectorAll("[data-choice-option]")].map(li => ({
      letter: li.getAttribute("data-choice-option"),
      shown: (li.querySelector("span")?.textContent ?? "").trim(),
      green: (li.className || "").includes("eaf3ef"),
      text: li.innerText.replace(/\\s+/g, " ").trim(),
    }));
  })()`);
  console.log("关掉字母后:", JSON.stringify(noLetters));
  if (noLetters.some((i) => /^[A-D]$/.test(i.shown))) throw new Error("字母还在: " + JSON.stringify(noLetters));
  if (!noLetters.some((i) => i.green)) throw new Error("标绿丢了");
  await shot("a6-choice-no-letters");

  await key("Escape");
  await sleep(500);

  // 9) 删掉测试卡
  await evaluate(`(() => {
    const li = [...document.querySelectorAll("[data-card-id]")].find(e => e.textContent.includes("CHOICETEST"));
    if (!li) return;
    const r = li.getBoundingClientRect();
    li.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.left + 60, clientY: r.top + 18 }));
  })()`);
  await sleep(400);
  await evaluate(`(() => {
    const b = [...document.querySelectorAll('[role="menuitem"]')].find(e => e.textContent.includes("删除"));
    if (b) b.click();
  })()`);
  await sleep(600);
  const deleted = await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].filter(e => e.textContent.trim() === "删除").pop();
    if (!b) return "no-confirm";
    b.click();
    return "ok";
  })()`);
  await sleep(1200);
  const gone = await evaluate(
    `![...document.querySelectorAll("[data-card-id]")].some(e => e.textContent.includes("CHOICETEST"))`,
  );
  console.log("删除测试卡:", deleted, "已消失:", gone);
  if (!gone) throw new Error("测试卡没删掉");

  // 9) 选项为空 + 解析并入答案：题干里已经写了选项的那种题
  await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim() === "新建卡片");
    if (b) b.click();
  })()`);
  await waitFor(`!!document.querySelector(".tiku-editor")`, "第二次建卡弹窗");
  await sleep(400);
  await evaluate(`(() => {
    const sel = document.querySelector("select");
    const opt = [...sel.options].find(o => o.textContent.includes("选择题"));
    const set = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set;
    set.call(sel, opt.value);
    sel.dispatchEvent(new Event("change", { bubbles: true }));
  })()`);
  await sleep(600);

  // 只在题干里写题（连选项一起写进题干），选项 / 答案 留空，只填解析
  await focusEditor(0);
  await type("CHOICETEST2 下列说法正确的是（A 甲 B 乙）");
  await focusEditor(3);
  await type("只有甲对。");

  const inlineOn = await evaluate(`(() => {
    const label = [...document.querySelectorAll("label")].find(e => e.textContent.includes("解析并入答案"));
    if (!label) return "no-checkbox";
    const box = label.querySelector('input[type="checkbox"]');
    box.click();
    return box.checked ? "on" : "off";
  })()`);
  console.log("解析并入答案:", inlineOn);
  if (inlineOn !== "on") throw new Error("勾不上「解析并入答案」: " + inlineOn);

  await shot("a7-choice-inline-editor");
  await key("Enter", 2);
  await sleep(1600);

  await evaluate(`(() => {
    const li = [...document.querySelectorAll("[data-card-id]")].find(e => e.textContent.includes("CHOICETEST2"));
    if (li) li.click();
  })()`);
  await sleep(900);
  const bare = await evaluate(`(() => ({
    options: document.querySelectorAll("[data-choice-option]").length,
    answer: !!document.querySelector("[data-choice-answer]"),
    analysis: document.querySelector("[data-analysis]")?.getAttribute("data-analysis") ?? "",
    text: (document.querySelector("[data-analysis]")?.innerText ?? "").replace(/\\s+/g, " ").trim(),
    body: document.body.innerText.includes("CHOICETEST2"),
  }))()`);
  console.log("无选项卡片:", JSON.stringify(bare));
  await shot("a8-choice-bare");

  if (bare.options !== 0) throw new Error("选项为空时不该出现选项行: " + bare.options);
  if (bare.answer) throw new Error("答案为空时不该出现答案框");
  if (bare.analysis !== "inline") throw new Error("解析应并进答案区: " + bare.analysis);
  if (!bare.text.includes("只有甲对")) throw new Error("解析内容没显示: " + bare.text);

  await key("Escape");
  await sleep(500);

  // 10) 删掉第二张测试卡
  await evaluate(`(() => {
    const li = [...document.querySelectorAll("[data-card-id]")].find(e => e.textContent.includes("CHOICETEST2"));
    if (!li) return;
    const r = li.getBoundingClientRect();
    li.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.left + 60, clientY: r.top + 18 }));
  })()`);
  await sleep(400);
  await evaluate(`(() => {
    const b = [...document.querySelectorAll('[role="menuitem"]')].find(e => e.textContent.includes("删除"));
    if (b) b.click();
  })()`);
  await sleep(700);
  await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].filter(e => e.textContent.trim() === "删除").pop();
    if (b) b.click();
  })()`);
  await sleep(1400);
  const gone2 = await evaluate(
    `![...document.querySelectorAll("[data-card-id]")].some(e => e.textContent.includes("CHOICETEST2"))`,
  );
  console.log("第二张测试卡已删:", gone2);
  if (!gone2) throw new Error("第二张测试卡没删掉");

  if (logs.length) console.log("控制台异常:\n" + logs.join("\n"));
  else console.log("控制台干净");
  ws.close();
}

main().catch((e) => {
  console.error("失败:", e.message);
  process.exit(1);
});
