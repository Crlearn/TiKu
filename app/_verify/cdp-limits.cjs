/**
 * 每日限额的端到端验证：菜单入口 → 弹窗 → 三种来源提示 → 落库 → 队列生效。
 *
 * 需要 dev 带调试端口跑着：
 *   WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9222 npm run tauri dev
 * 然后 node _verify/cdp-limits.cjs
 *
 * 会建「限额验证父 / 限额验证子」两个卡组，跑完自删。
 */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const targets = await (await fetch("http://127.0.0.1:9222/json")).json();
  const page = targets.find((t) => t.type === "page");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = rej;
  });

  let seq = 0;
  const pending = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m);
      pending.delete(m.id);
    }
  };
  const send = (method, params = {}) => {
    const id = ++seq;
    ws.send(JSON.stringify({ id, method, params }));
    return new Promise((r) => pending.set(id, r));
  };

  await send("Runtime.enable");
  await send("Page.enable");

  const evaluate = async (expr) => {
    const r = await send("Runtime.evaluate", {
      expression: expr,
      awaitPromise: true,
      returnByValue: true,
    });
    if (r.result?.exceptionDetails) {
      throw new Error(
        String(
          r.result.exceptionDetails.exception?.description ??
            JSON.stringify(r.result.exceptionDetails),
        ),
      );
    }
    return r.result?.result?.value;
  };
  const invoke = (cmd, args = {}) =>
    evaluate(`window.__TAURI_INTERNALS__.invoke(${JSON.stringify(cmd)}, ${JSON.stringify(args)})`);

  const waitFor = async (expr, ms = 6000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      const v = await evaluate(expr).catch(() => false);
      if (v) return true;
      await sleep(120);
    }
    return false;
  };

  let pass = 0;
  let fail = 0;
  const ok = (cond, name, extra = "") => {
    if (cond) {
      pass++;
      console.log("✓", name);
    } else {
      fail++;
      console.log("✗", name, extra);
    }
  };

  // ── 造两个卡组 ────────────────────────────────────────────
  const parent = await invoke("create_deck", { name: "限额验证父", parentId: null });
  const child = await invoke("create_deck", { name: "限额验证子", parentId: parent.id });
  await send("Page.reload");
  await waitFor(`!!document.querySelector('[data-collapse-toggle="${child.id}"]')`, 10000);

  // ── UI 辅助 ──────────────────────────────────────────────
  // 侧栏的卡组行没挂 data-deck-id，只能按名字找（只有折叠箭头带 id）
  const deckRow = (name) =>
    `[...document.querySelectorAll('aside button')].find(b => (b.textContent||'').includes(${JSON.stringify(name)}))`;

  const openLimits = async (name) => {
    await evaluate(`(() => {
      const el = ${deckRow(name)};
      if (!el) return false;
      el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 200, clientY: 240 }));
      return true;
    })()`);
    await waitFor(`!!document.querySelector('[role="menu"]')`, 3000);
    await evaluate(`(() => {
      const b = [...document.querySelectorAll('[role="menuitem"]')].find(e => e.textContent.includes('今日限额'));
      if (!b) return false;
      b.click();
      return true;
    })()`);
    return waitFor(`!!document.querySelector('[data-limits-modal]')`, 4000);
  };

  const closeLimits = async () => {
    await evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);
    return waitFor(`!document.querySelector('[data-limits-modal]')`, 3000);
  };

  const setInput = (kind, val) =>
    evaluate(`(() => {
      const el = document.querySelector('[data-limit-input="${kind}"]');
      if (!el) return "no-input";
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(el, ${JSON.stringify(val)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return el.value;
    })()`);

  const save = async () => {
    await evaluate(`document.querySelector('[data-limits-save]')?.click()`);
    await sleep(700);
  };

  const srcNew = () =>
    evaluate(`document.querySelector('[data-limit-source="new"]')?.textContent ?? ''`);

  // ── ① 菜单里有入口，首次打开是全局默认 ──────────────────
  ok(await openLimits("限额验证子"), "右键卡组菜单里有「今日限额…」，能打开弹窗");
  let t = await srcNew();
  ok(t.includes("全局默认"), "子卡组尚未继承任何设定时，提示是全局默认", t);
  ok(t.includes("20"), "全局默认值是 20", t);
  const inputVal = await evaluate(
    `document.querySelector('[data-limit-input="new"]')?.value ?? 'x'`,
  );
  ok(inputVal === "", "跟随上级时输入框为空（不是填 0）", JSON.stringify(inputVal));
  await closeLimits();

  // ── ② 给父卡组设 8 ──────────────────────────────────────
  ok(await openLimits("限额验证父"), "父卡组的弹窗也能打开");
  await setInput("new", "8");
  await save();
  ok(!(await evaluate(`!!document.querySelector('[data-limits-modal]')`)), "保存后弹窗自动关闭");

  const parentLimits = await invoke("deck_limits", { deckId: parent.id });
  ok(
    parentLimits.new.source === "self" && parentLimits.new.value === 8,
    "父卡组自己设的值标为「本卡组」",
    JSON.stringify(parentLimits.new),
  );

  // ── ③ 子卡组继承父级的 8 ────────────────────────────────
  ok(await openLimits("限额验证子"), "子卡组再开弹窗");
  t = await srcNew();
  ok(t.includes("继承自"), "子卡组标为「继承自」", t);
  ok(t.includes("限额验证父"), "继承提示里写清来源卡组名", t);
  ok(t.includes("8"), "继承到的值是 8", t);
  await closeLimits();

  // ── ④ 子卡组自己覆盖成 3 ────────────────────────────────
  await openLimits("限额验证子");
  await setInput("new", "3");
  await save();
  const childLimits = await invoke("deck_limits", { deckId: child.id });
  ok(
    childLimits.new.source === "self" && childLimits.new.value === 3,
    "子卡组覆盖后标为「本卡组」并取 3",
    JSON.stringify(childLimits.new),
  );

  // ── ⑤ 清空回到继承 ──────────────────────────────────────
  await openLimits("限额验证子");
  await evaluate(`(() => {
    const b = [...document.querySelectorAll('[data-limits-modal] button')].find(e => e.textContent.includes('清空，跟随上级'));
    b?.click();
    return !!b;
  })()`);
  await save();
  const cleared = await invoke("deck_limits", { deckId: child.id });
  ok(
    cleared.new.source === "inherited" && cleared.new.value === 8,
    "清空后重新跟随父级（8），不是变成 0",
    JSON.stringify(cleared.new),
  );

  // ── ⑥ 库里的原始值：子为 NULL，父为 8 ───────────────────
  const rows = await invoke("list_decks", {});
  const getDeck = (id) => rows.find((d) => d.id === id);
  ok(getDeck(child.id)?.daily_new_limit === null, "子卡组的原始限额留空（NULL = 跟随）");
  ok(getDeck(parent.id)?.daily_new_limit === 8, "父卡组的原始限额是 8");

  // ── ⑦ 队列与配额跟着走 ──────────────────────────────────
  const quota = await invoke("review_quota", { deckId: child.id });
  ok(quota.new_limit === 8, "配额接口按继承后的 8 算", String(quota.new_limit));

  // ── ⑧ 负数被拒绝 ────────────────────────────────────────
  const err = await evaluate(`(async () => {
    try {
      await window.__TAURI_INTERNALS__.invoke("set_deck_limits", { deckId: ${JSON.stringify(child.id)}, newLimit: -5, reviewLimit: null });
      return "no-error";
    } catch (e) { return String(e); }
  })()`);
  ok(err.includes("负数"), "负数限额被后端拒绝，不是静默截断", err);

  // ── 清理 ────────────────────────────────────────────────
  await invoke("delete_deck", { id: child.id });
  await invoke("delete_deck", { id: parent.id });
  await send("Page.reload");
  await sleep(800);

  const left = await evaluate(`[...document.querySelectorAll('aside button')].filter(e => (e.textContent||'').includes('限额验证')).length`);
  ok(left === 0, "测试卡组已清理", String(left));

  // ── 控制台错误 ──────────────────────────────────────────
  const errs = await evaluate(`window.__cdpErrors ? window.__cdpErrors.length : 0`).catch(() => 0);
  if (errs) console.log("（页面记到脚本错误，见控制台）");

  console.log(`\n${pass} 通过, ${fail} 失败`);
  ws.close();
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error("FAIL:", e.message);
  process.exit(1);
});
