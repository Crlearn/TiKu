/**
 * 备份恢复的端到端验证：造备份 → 删数据 → 界面恢复 → 数据回来 + 留了退路。
 *
 * 需要 dev 带调试端口跑着。
 *
 * 会动真库，所以流程设计成「可逆」：
 *   1. 记下当前卡数 N
 *   2. 建「恢复验证」卡组 + 1 张卡（此时 N+1）
 *   3. 造一份含它的备份 B
 *   4. 删掉卡组（模拟误删）
 *   5. 用界面恢复 B → 断言卡组回来、卡数 N+1
 *   6. 删测试卡组 → 回到 N
 *   7. 只删脚本自己造的两份备份（B 和「恢复前-…」），用户原有备份一份不碰
 */
const fs = require("fs");
const path = require("path");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const BACKUP_DIR = "D:/Develop/TiKu/data/backups";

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

  const waitFor = async (expr, ms = 8000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      const v = await evaluate(expr).catch(() => false);
      if (v) return true;
      await sleep(150);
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
  const cardCount = async () =>
    (await invoke("list_cards", { deckId: null, tag: null, notetypeType: null })).length;

  // ── 0. 现状 ──────────────────────────────────────────────
  const N = await cardCount();
  const backupsBefore = fs
    .readdirSync(BACKUP_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);
  console.log(`起始：${N} 张卡，${backupsBefore.length} 份备份`);

  let B = null;
  let safetyDir = null;
  const deckName = "恢复验证";

  try {
    // ── 1. 造数据 ──────────────────────────────────────────
    const deck = await invoke("create_deck", { name: deckName, parentId: null });
    const nts = await invoke("list_notetypes", {});
    const nt = nts.find((n) => n.type === "NOTE") ?? nts[0];
    await invoke("create_card", {
      deckId: deck.id,
      notetypeId: nt.id,
      fields: { 正面: "恢复测试卡", 背面: "备份时刻的内容" },
      tags: ["恢复验证标签"],
      config: {},
    });
    ok((await cardCount()) === N + 1, "测试卡建好了（卡数 +1）", String(await cardCount()));

    // ── 2. 造备份 ──────────────────────────────────────────
    const bk = await invoke("backup_now", {
      dir: BACKUP_DIR,
      includeMedia: true,
      keep: 999,
    });
    B = bk.entry.name;
    ok(bk.entry.db_bytes > 0, "备份文件非空", String(bk.entry.db_bytes));
    ok(bk.removed.length === 0, "造这份备份没顺手删掉用户原有的备份", bk.removed.join(","));
    ok(
      fs.existsSync(path.join(BACKUP_DIR, B, "tiku.db")),
      "备份目录里有 tiku.db",
      path.join(BACKUP_DIR, B),
    );

    // ── 3. 删掉（模拟误删） ────────────────────────────────
    await invoke("delete_deck", { id: deck.id });
    const afterDel = (await invoke("list_decks", {})).map((d) => d.name);
    ok(!afterDel.includes(deckName), "删掉后卡组不在列表里");
    ok((await cardCount()) === N, "删掉后卡数回到 N", String(await cardCount()));

    // ── 4. 界面上恢复 ──────────────────────────────────────
    // 打开「数据与备份」
    await evaluate(`(() => {
      const b = [...document.querySelectorAll('aside button')].find(e => e.textContent.includes('数据与备份'));
      b?.click();
      return !!b;
    })()`);
    ok(await waitFor(`!!document.querySelector('[data-backup-list]')`), "数据面板的备份列表出来了");

    const listed = await evaluate(`(() => {
      const el = document.querySelector('[data-backup-restore="${B}"]');
      return !!el;
    })()`);
    ok(listed, "刚造的备份出现在列表里", B);

    // 第一次点「恢复」只出二次确认，不直接动手
    await evaluate(`document.querySelector('[data-backup-restore="${B}"]')?.click()`);
    await sleep(300);
    const confirmed = await evaluate(
      `!!document.querySelector('[data-backup-restore-confirm="${B}"]')`,
    );
    ok(confirmed, "点「恢复」先出二次确认，没有立刻覆盖");

    const restoreErr = await evaluate(`(() => {
      const b = document.querySelector('[data-backup-restore-confirm="${B}"]');
      b?.click();
      return !!b;
    })()`);
    ok(restoreErr, "确认按钮可点");

    // 等界面刷新完（reloadAll 会重拉卡组/卡片）
    ok(
      await waitFor(
        `[...document.querySelectorAll('aside button')].some(b => (b.textContent||'').includes('${deckName}'))`,
        12000,
      ),
      "恢复后侧栏里又出现「恢复验证」卡组",
    );

    const back = await cardCount();
    ok(back === N + 1, "恢复后卡数回到备份时刻（N+1）", String(back));

    // ── 5. 恢复前那一份要留着 ──────────────────────────────
    const safety = fs
      .readdirSync(BACKUP_DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name.startsWith("恢复前-"))
      .map((d) => d.name);
    safetyDir = safety[0] ?? null;
    ok(safety.length > 0, "自动留了一份「恢复前-…」快照", safety.join(","));
    if (safetyDir) {
      ok(
        fs.existsSync(path.join(BACKUP_DIR, safetyDir, "tiku.db")),
        "「恢复前-…」里有 tiku.db",
      );
      const size = fs.statSync(path.join(BACKUP_DIR, safetyDir, "tiku.db")).size;
      ok(size > 0, "「恢复前-…」不是空文件", String(size));
    }

    // ── 6. WAL 没被旧内容污染 ──────────────────────────────
    const walPath = "D:/Develop/TiKu/data/tiku.db-wal";
    const walOk = !fs.existsSync(walPath) || fs.statSync(walPath).size < 20 * 1024 * 1024;
    ok(walOk, "恢复后 WAL 没有异常膨胀", String(fs.existsSync(walPath) ? fs.statSync(walPath).size : 0));
  } finally {
    // ── 清理：回到测试前的状态 ────────────────────────────
    try {
      const decks = await invoke("list_decks", {});
      const junk = decks.filter((d) => d.name === deckName).sort((a, b) => b.depth - a.depth);
      for (const d of junk) await invoke("delete_deck", { id: d.id });
      const now = await cardCount();
      console.log(`清理后：${now} 张卡（起始 ${N}）`);
      if (now !== N) console.log("⚠ 卡数没回到起始值，请手工核对");

      // 只删脚本自己造的两个目录，名字精确匹配
      for (const name of [B, safetyDir]) {
        if (!name) continue;
        const p = path.join(BACKUP_DIR, name);
        if (fs.existsSync(p)) {
          fs.rmSync(p, { recursive: true, force: true });
          console.log("已删测试备份：", name);
        }
      }

      const left = fs
        .readdirSync(BACKUP_DIR, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name);
      ok(
        left.length === backupsBefore.length,
        "备份目录回到起始份数",
        `${left.length} vs ${backupsBefore.length}`,
      );
    } catch (e) {
      console.log("清理出错：", e.message);
    }
  }

  console.log(`\n${pass} 通过, ${fail} 失败`);
  ws.close();
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error("FAIL:", e.message);
  process.exit(1);
});
