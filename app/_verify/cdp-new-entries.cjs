/**
 * 新入口端到端验证：确认上一轮补的命令都注册进了 Tauri handler，
 * 并且复习记录 / 趋势 / 回收站 / 导出预览在界面上真的能打开。
 *
 * 需要 dev 带调试端口跑着：
 *   WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9222 npm run tauri dev
 * 然后 node _verify/cdp-new-entries.cjs
 *
 * 只读，不造数据、不改库。
 */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const targets = await (await fetch("http://127.0.0.1:9222/json")).json();
  const page = targets.find((t) => t.type === "page");
  if (!page) throw new Error("没有找到页面 target");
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
    // 允许直接传 CSS 选择器（以 [ 开头），自动包成 JS 表达式
    const js = expr.startsWith("[")
      ? `!!document.querySelector(${JSON.stringify(expr)})`
      : expr;
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (await evaluate(js).catch(() => false)) return true;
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

  // ── 1. 命令注册表：未注册会抛 "command not found" ──────────
  const probes = [
    ["review_history", { cardId: null, days: 7, limit: 5 }],
    ["review_efficiency", { days: 7 }],
    ["list_trash", {}],
    ["media_gc", { apply: false }],
    ["export_preview", { options: {} }],
  ];
  for (const [cmd, args] of probes) {
    const r = await invoke(cmd, args).catch((e) => `ERR:${e.message ?? e}`);
    ok(typeof r !== "string" || !r.startsWith("ERR:"), `${cmd} 已注册且可调`, String(r).slice(0, 120));
  }
  // restore 会改库，只用不存在的 id 探一下：报错可以，命令不存在不行
  for (const cmd of ["restore_card", "restore_deck"]) {
    const r = await invoke(cmd, { id: "cdp-nonexistent-id" }).catch(
      (e) => `ERR:${e.message ?? e}`,
    );
    const msg = String(r);
    ok(!/not found|unknown command|no such command/i.test(msg), `${cmd} 已注册`, msg.slice(0, 120));
  }

  // ── 2. 复习记录 → 明细 / 趋势 ─────────────────────────────
  const clickText = (selector, text) =>
    evaluate(`(() => {
      const b = [...document.querySelectorAll(${JSON.stringify(selector)})]
        .find(e => (e.textContent||'').includes(${JSON.stringify(text)}));
      if (!b) return false;
      b.click();
      return true;
    })()`);

  ok(await clickText("aside button", "复习记录"), "侧栏有复习记录入口");
  ok(await waitFor("[data-review-log-panel]"), "复习记录面板打开");
  ok(await waitFor("[data-review-log-rows]"), "明细列表渲染");
  ok(await clickText("[data-review-view]", "趋势"), "切到趋势视图");
  ok(await waitFor("[data-efficiency-chart] svg"), "趋势折线图渲染");
  await evaluate(
    `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`,
  );
  await sleep(200);

  // ── 3. 回收站：打开即显示预计释放空间 ─────────────────────
  ok(await clickText("aside button", "回收站"), "侧栏有回收站入口");
  ok(await waitFor("[data-trash-panel]"), "回收站面板打开");
  ok(await waitFor("[data-gc-result]"), "预计释放空间自动加载");
  const gcText = await evaluate(`document.querySelector('[data-gc-result]')?.textContent || ''`);
  ok(/预计可释放|没有可清理的图片/.test(gcText), "GC 文案正确", gcText);
  await evaluate(
    `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`,
  );
  await sleep(200);

  // ── 4. 导出预览 ──────────────────────────────────────────
  ok(await clickText("aside button", "数据与备份"), "侧栏有数据与备份入口");
  ok(await waitFor("[data-backup-panel], [data-backup-modal]"), "数据面板打开");
  ok(await waitFor("[data-export-preview]"), "导出预览小窗渲染");
  const previewText = await evaluate(
    `document.querySelector('[data-export-preview]')?.textContent || ''`,
  );
  ok(/完整/.test(previewText) && /导出后/.test(previewText), "预览含完整/导出后两栏", previewText.slice(0, 120));
  // 关掉「带解析」，预览应出现警示
  await evaluate(`(() => {
    const el = document.querySelector('[data-export-flag="analysis"]');
    if (!el) return false;
    el.click();
    return true;
  })()`);
  ok(await waitFor(`document.querySelector('[data-export-preview]')?.textContent.includes('会丢掉解析')`), "关掉带解析时出现警示");

  // ── 5. 首页统计把两个概念分开 ────────────────────────────
  const stats = await evaluate(
    `document.querySelector('[data-daily-stats]')?.textContent || ''`,
  );
  ok(/连续打卡/.test(stats) && /累计学习/.test(stats), "首页区分连续打卡与累计学习", stats);

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  ws.close();
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => {
  console.error("验证脚本异常：", e);
  process.exit(1);
});
