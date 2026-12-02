/**
 * 代码专区的端到端验证。
 *
 * 校验六件事：
 *   1. 工具条「</>」能开一个代码块，敲进去的字落在代码块里
 *   2. 回车自动对齐（`{` 结尾多缩一级）、Tab / Shift+Tab、`}` 自动退级
 *   3. 关键字等着色真的生成了（.tok-kw / .tok-str / .tok-com）
 *   4. 工具条配色开关能一键关掉颜色，再点回来
 *   5. 存库后走 Rust 的标记串（围栏）→ 列表预览 / 查看界面 / 复习界面都能认出代码
 *   6. 看完把测试卡删掉，不留垃圾
 *
 * 跑法（先带调试端口起 dev）：
 *   WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9222 npm run tauri dev
 *   node _verify/cdp-code.cjs
 */

const fs = require("fs");
const path = require("path");

const OUT = path.join(__dirname);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

  const VK = { Home: 36, End: 35, ArrowLeft: 37, ArrowRight: 39, Enter: 13, Tab: 9, Backspace: 8, Escape: 27 };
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
    await sleep(180);
  };

  // 1) 选一个卡组，打开建卡弹窗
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

  // 2) 点工具条的「</>」开代码块，逐行敲（回车走真实键盘事件，才能测到自动缩进）
  const clicked = await evaluate(`(() => {
    const b = [...document.querySelectorAll(".tiku-toolbar button")]
      .find(e => (e.getAttribute("title") || "").includes("代码专区"));
    if (!b) return "no-button";
    b.click();
    return "ok";
  })()`);
  if (clicked !== "ok") throw new Error("工具条上没有代码专区按钮");

  await sleep(300);
  await type("int main() {");
  await key("Enter"); // 以 { 结尾 → 多缩一级（4 空格）
  await type('printf("hello");');
  await key("Enter");
  await type("}"); // 行首只有缩进空格 → 自动退一级
  await key("Enter");
  await type("// 这里写注释");
  await key("Enter");
  await type("return 0;");

  const body = await evaluate(`document.querySelector(".tiku-code-body")?.textContent ?? ""`);
  console.log("代码块内容:\n" + JSON.stringify(body));
  const expect = 'int main() {\n    printf("hello");\n}\n// 这里写注释\nreturn 0;';
  if (body !== expect) throw new Error("自动缩进结果不对，期望 " + JSON.stringify(expect));

  // 3) 着色：语言自动识别 + 关键字 / 字符串 / 注释都有 token
  const tokens = await evaluate(`(() => {
    const box = document.querySelector(".tiku-code");
    if (!box) return null;
    const n = (cls) => box.querySelectorAll(cls).length;
    return { lang: box.querySelector(".tiku-code-lang")?.value, kw: n(".tok-kw"), str: n(".tok-str"), com: n(".tok-com"), num: n(".tok-num") };
  })()`);
  console.log("着色统计:", JSON.stringify(tokens));
  if (!tokens || tokens.kw < 2) throw new Error("关键字没上色: " + JSON.stringify(tokens));
  if (tokens.str < 1 || tokens.com < 1) throw new Error("字符串或注释没上色: " + JSON.stringify(tokens));
  if (tokens.lang !== "") throw new Error("语言应保持「自动识别」，实际: " + tokens.lang);
  await shot("90-code-editor");

  // 4) Tab / Shift+Tab（在新的一行上测，缩进是行首的事）
  await key("Enter");
  await key("Tab");
  const afterTab = await evaluate(
    `(() => { const t = document.querySelector(".tiku-code-body").textContent; return t.slice(t.lastIndexOf("\\n") + 1); })()`,
  );
  if (afterTab !== "    ") throw new Error("Tab 没缩一级，实际行: " + JSON.stringify(afterTab));
  await key("Tab", 8); // Shift+Tab
  const afterOut = await evaluate(
    `(() => { const t = document.querySelector(".tiku-code-body").textContent; return t.slice(t.lastIndexOf("\\n") + 1); })()`,
  );
  if (afterOut !== "") throw new Error("Shift+Tab 没退干净，实际行: " + JSON.stringify(afterOut));
  await key("Backspace"); // 收掉这行空行
  const cleaned = await evaluate(`document.querySelector(".tiku-code-body").textContent`);
  if (cleaned !== expect) throw new Error("Tab 测试后代码被改坏了: " + JSON.stringify(cleaned));

  // 5) 段落 → 代码块：在「答案」里粘一段代码，点 </> 应把这一段整体变成代码块
  await evaluate(`(() => {
    const editors = document.querySelectorAll(".tiku-editor");
    const el = editors[1];
    el.focus();
    const sel = window.getSelection();
    sel.selectAllChildren(el);
    sel.collapseToEnd();
  })()`);
  await type('printf("%d\\n", 42);');
  const answerBlocks = await evaluate(`(() => {
    const bar = document.querySelectorAll(".tiku-toolbar")[1];
    const b = [...bar.querySelectorAll("button")].find(e => (e.getAttribute("title") || "").includes("代码专区"));
    if (!b) return "no-button";
    b.click();
    return "ok";
  })()`);
  if (answerBlocks !== "ok") throw new Error("第二个字段的工具条上没有代码按钮");
  await sleep(400);
  const converted = await evaluate(`(() => {
    const boxes = [...document.querySelectorAll(".tiku-code")];
    return { n: boxes.length, text: boxes[1]?.querySelector(".tiku-code-body")?.textContent };
  })()`);
  console.log("段落转代码:", JSON.stringify(converted));
  if (converted.n !== 2) throw new Error("答案字段没有生成代码块: " + JSON.stringify(converted));
  if (converted.text !== 'printf("%d\\n", 42);') {
    throw new Error("段落内容没整体转过来: " + JSON.stringify(converted.text));
  }

  // 6) 配色开关（工具条上的调色板）
  const toggled = await evaluate(`(() => {
    const b = [...document.querySelectorAll(".tiku-toolbar button")]
      .find(e => (e.getAttribute("title") || "").startsWith("代码配色"));
    if (!b) return "no-button";
    b.click();
    return "ok";
  })()`);
  if (toggled !== "ok") throw new Error("工具条上没有配色开关");
  await sleep(400);
  const mono = await evaluate(`(() => ({
    kw: document.querySelectorAll(".tiku-code .tok-kw").length,
    attr: document.documentElement.dataset.codeColor,
  }))()`);
  console.log("关掉配色后:", JSON.stringify(mono));
  if (mono.kw !== 0 || mono.attr !== "off") throw new Error("配色没关掉: " + JSON.stringify(mono));
  await shot("91-code-editor-mono");

  await evaluate(`(() => {
    const b = [...document.querySelectorAll(".tiku-toolbar button")]
      .find(e => (e.getAttribute("title") || "").startsWith("代码配色"));
    if (b) b.click();
  })()`);
  await sleep(400);
  const back = await evaluate(`document.querySelectorAll(".tiku-code .tok-kw").length`);
  if (back < 2) throw new Error("配色没恢复: " + back);

  // 6) 保存 → 列表预览（走 Rust 的 to_plain，不该出现围栏字符）
  const KEY_MARK = "hello";
  await evaluate(`document.querySelector(".tiku-editor").focus()`);
  await send("Input.dispatchKeyEvent", {
    type: "rawKeyDown",
    key: "Enter",
    code: "Enter",
    windowsVirtualKeyCode: 13,
    modifiers: 2,
  });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", modifiers: 2 });
  await sleep(1800);

  const preview = await evaluate(`(() => {
    const li = [...document.querySelectorAll("[data-card-id]")].find(e => e.textContent.includes("${KEY_MARK}"));
    return li ? li.innerText.replace(/\\s+/g, " ").trim() : "no-card";
  })()`);
  console.log("列表预览:", JSON.stringify(preview));
  if (preview === "no-card") throw new Error("列表里没有新卡");
  if (preview.includes("\`\`\`")) throw new Error("预览里漏出了围栏: " + preview);
  await shot("92-code-card");

  // 7) 查看界面（ContentView 渲染 + 复制按钮 + 彩色/单色）
  await evaluate(`(() => {
    const li = [...document.querySelectorAll("[data-card-id]")].find(e => e.textContent.includes("${KEY_MARK}"));
    li.click();
  })()`);
  await waitFor(`!!document.querySelector(".tiku-code")`, "查看界面里的代码块");
  await sleep(500);
  const detail = await evaluate(`(() => {
    const box = document.querySelector(".tiku-code");
    return {
      text: box.querySelector(".tiku-code-body")?.textContent,
      kw: box.querySelectorAll(".tok-kw").length,
      label: box.querySelector(".tiku-code-lang-label")?.textContent,
    };
  })()`);
  console.log("查看界面:", JSON.stringify(detail));
  if (detail.kw < 2) throw new Error("查看界面没着色: " + JSON.stringify(detail));
  if (!detail.text || !detail.text.includes("printf")) throw new Error("查看界面代码丢了: " + JSON.stringify(detail));
  await shot("93-code-detail");

  await evaluate(`(() => {
    const b = [...document.querySelectorAll(".tiku-code-actions button")].find(e => e.textContent.trim() === "彩色");
    if (b) b.click();
  })()`);
  await sleep(400);
  const detailMono = await evaluate(`(() => ({
    kw: document.querySelectorAll(".tiku-code .tok-kw").length,
    btn: document.querySelector(".tiku-code-actions button")?.textContent.trim(),
  }))()`);
  console.log("查看界面单色:", JSON.stringify(detailMono));
  if (detailMono.kw !== 0 || detailMono.btn !== "单色") throw new Error("查看界面的配色开关没生效");
  await shot("94-code-detail-mono");
  await evaluate(`(() => {
    const b = [...document.querySelectorAll(".tiku-code-actions button")].find(e => e.textContent.trim() === "单色");
    if (b) b.click();
  })()`);
  await sleep(300);
  await key("Escape");
  await sleep(400);

  // 8) 复习界面：正面走 Rust 的 to_marker（围栏）再被前端解析回代码块
  await evaluate(`(() => {
    const li = [...document.querySelectorAll("[data-card-id]")].find(e => e.textContent.includes("${KEY_MARK}"));
    const r = li.getBoundingClientRect();
    li.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.left + 60, clientY: r.top + 18 }));
  })()`);
  await sleep(350);
  await evaluate(`(() => {
    const b = [...document.querySelectorAll('[role="menuitem"]')].find(e => e.textContent.includes("立即练习"));
    if (b) b.click();
  })()`);
  await waitFor(`!!document.querySelector(".tiku-content")`, "复习界面");
  await sleep(700);
  const review = await evaluate(`(() => {
    const c = document.querySelector(".tiku-content");
    return { text: c?.innerText, code: !!c?.querySelector(".tiku-code"), kw: c?.querySelectorAll(".tok-kw").length ?? 0 };
  })()`);
  console.log("复习正面:", JSON.stringify(review));
  if (!review.code) throw new Error("复习界面没渲染成代码块（围栏可能漏出来了）: " + JSON.stringify(review.text));
  if (review.text.includes("\`\`\`")) throw new Error("复习界面漏出围栏");
  await shot("95-code-review");
  await key("Escape");
  await sleep(500);
  await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => (e.getAttribute("title") || "").startsWith("退出复习"));
    if (b) b.click();
  })()`);
  await sleep(700);

  // 9) 删掉测试卡
  await evaluate(`(() => {
    const li = [...document.querySelectorAll("[data-card-id]")].find(e => e.textContent.includes("${KEY_MARK}"));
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
    `[...document.querySelectorAll("[data-card-id]")].some(e => e.textContent.includes("${KEY_MARK}"))`,
  );
  console.log("删除测试卡:", deleted, "还在吗:", gone);

  // 10) 多段选中 → 合成一个代码块（粘贴多行代码后的真实动作：全选再点 </>）
  await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim() === "新建卡片");
    if (b) b.click();
  })()`);
  await waitFor(`!!document.querySelector(".tiku-editor")`, "第三次建卡弹窗");
  await type("a = 1;");
  await key("Enter");
  await type("b = 2;");
  await key("Enter");
  await type("c = a + b;");
  await send("Input.dispatchKeyEvent", {
    type: "rawKeyDown",
    key: "a",
    code: "KeyA",
    windowsVirtualKeyCode: 65,
    modifiers: 2,
  });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "a", code: "KeyA", modifiers: 2 });
  await sleep(300);
  await evaluate(`(() => {
    const b = [...document.querySelectorAll(".tiku-toolbar button")]
      .find(e => (e.getAttribute("title") || "").includes("代码专区"));
    if (b) b.click();
  })()`);
  await sleep(400);
  const merged = await evaluate(`(() => {
    const boxes = [...document.querySelectorAll(".tiku-code")];
    const paras = [...document.querySelectorAll(".tiku-editor p")].filter(p => p.textContent.trim());
    return { n: boxes.length, text: boxes[0]?.querySelector(".tiku-code-body")?.textContent, paras: paras.length };
  })()`);
  console.log("多段合成:", JSON.stringify(merged));
  if (merged.n !== 1) throw new Error("多段选中没有合成一个代码块: " + JSON.stringify(merged));
  if (merged.text !== "a = 1;\nb = 2;\nc = a + b;") {
    throw new Error("多段内容没拼对: " + JSON.stringify(merged.text));
  }
  if (merged.paras !== 0) throw new Error("还有段落没被收进去: " + merged.paras);
  await shot("97-code-merge");
  // NewCardModal 没有 Escape 关闭（只有 CardDetailModal 有），用「取消」按钮关掉，内容不保存
  await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim() === "取消");
    if (b) b.click();
  })()`);
  await sleep(700);

  // 11) 语言下拉：自动识别 Python → 手动改成 SQL，着色要跟着换
  await evaluate(`(() => {
    const b = [...document.querySelectorAll("button")].find(e => e.textContent.trim() === "新建卡片");
    if (b) b.click();
  })()`);
  await waitFor(`!!document.querySelector(".tiku-editor")`, "第四次建卡弹窗");
  await evaluate(`(() => {
    const b = [...document.querySelectorAll(".tiku-toolbar button")]
      .find(e => (e.getAttribute("title") || "").includes("代码专区"));
    if (b) b.click();
  })()`);
  await sleep(250);
  await type("def add(a, b):");
  await key("Enter");
  await type("return a + b");
  const py = await evaluate(`(() => {
    const box = document.querySelector(".tiku-code");
    return {
      boxes: document.querySelectorAll(".tiku-code").length,
      text: box?.querySelector(".tiku-code-body")?.textContent,
      color: document.documentElement.dataset.codeColor,
      kw: box ? [...box.querySelectorAll(".tok-kw")].map(e => e.textContent) : [],
      fn: box ? [...box.querySelectorAll(".tok-fn")].map(e => e.textContent) : [],
    };
  })()`);
  console.log("Python 着色:", JSON.stringify(py));
  if (!py.kw.includes("def") || !py.kw.includes("return")) throw new Error("Python 关键字没认出来: " + JSON.stringify(py));
  if (!py.fn.includes("add")) throw new Error("函数名没认出来: " + JSON.stringify(py));

  await evaluate(`(() => {
    const sel = document.querySelector(".tiku-code-lang");
    const set = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set;
    set.call(sel, "sql");
    sel.dispatchEvent(new Event("change", { bubbles: true }));
  })()`);
  await sleep(500);
  const sql = await evaluate(`(() => {
    const box = document.querySelector(".tiku-code");
    return { value: box.querySelector(".tiku-code-lang").value, kw: [...box.querySelectorAll(".tok-kw")].map(e => e.textContent) };
  })()`);
  console.log("改成 SQL 后:", JSON.stringify(sql));
  if (sql.value !== "sql") throw new Error("下拉没切过去");
  if (!sql.kw.includes("SELECT") && sql.kw.includes("def")) throw new Error("着色没跟着语言变: " + JSON.stringify(sql));
  await shot("96-code-lang-sql");
  await key("Escape");
  await sleep(500);

  if (logs.length) console.log("控制台异常:\n" + logs.join("\n"));
  if (gone) throw new Error("测试卡没删掉，记得手动清理");
  console.log("全部通过");
  ws.close();
}

main().catch((e) => {
  console.error("FAILED:", e.message);
  process.exit(1);
});
