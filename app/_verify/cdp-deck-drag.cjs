/**
 * 卡组拖拽自证：合成 DragEvent 走一遍 React 的 dragstart / dragover / dragend。
 *
 * 只验证「能不能拖起来 + 落点判定对不对」，不 drop——drop 会改真实库的
 * 顺序，那部分由 db::tests::reorder_deck_before_inserts_as_sibling 覆盖。
 *
 * 前置：npm run dev（1420）+ tauri dev，且带 --remote-debugging-port=9222。
 *
 * 2026-12-05 备注：WebView2 158 上 /json 只有一个 url 为空的 page target，
 * Runtime.evaluate 一直不回包（Page.enable / getNavigationHistory 正常），
 * 所以这个脚本目前跑不出结果。落点判定已抽到 lib/deckDrop.ts 走单测，
 * 真实拖动请手动确认。
 */
const { setTimeout: sleep } = require("node:timers/promises");

const CDP = "http://127.0.0.1:9222";

async function connect() {
  let page = null;
  for (let i = 0; i < 60; i++) {
    try {
      const list = await (await fetch(`${CDP}/json`)).json();
      // WebView2 的页面 url 有时是空串，别只认 1420
      page = list.find(
        (x) => x.type === "page" && (x.url.includes("1420") || x.url.includes("tauri") || x.url === ""),
      );
      if (page) break;
    } catch {
      // 端口还没起，继续等
    }
    await sleep(1000);
  }
  if (!page) throw new Error("没找到调试页面，确认 tauri dev 已带 --remote-debugging-port=9222 启动");

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.addEventListener("open", res, { once: true });
    ws.addEventListener("error", rej, { once: true });
  });
  let id = 0;
  const pending = new Map();
  ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { res, rej } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? rej(new Error(JSON.stringify(msg.error))) : res(msg.result);
    }
  });
  const send = (method, params = {}) =>
    new Promise((res, rej) => {
      const mid = ++id;
      pending.set(mid, { res, rej });
      ws.send(JSON.stringify({ id: mid, method, params }));
    });
  return { ws, send };
}

async function evalJs(send, expr) {
  const r = await send("Runtime.evaluate", {
    expression: expr,
    awaitPromise: true,
    returnByValue: true,
  });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + " :: " + expr);
  return r.result.value;
}

(async () => {
  const { ws, send } = await connect();
  await send("Runtime.enable");
  await sleep(1500);

  const ready = await evalJs(
    send,
    `(() => {
       const rows = [...document.querySelectorAll('button[data-deck-id]')];
       return { rows: rows.length, names: rows.map(r => r.textContent.trim().slice(0, 12)) };
     })()`,
  );
  console.log("侧栏卡组行：", ready.rows, ready.names);
  if (ready.rows < 2) {
    console.log("卡组不足 2 个，跳过拖拽验证");
    ws.close();
    return;
  }

  // 1) dragstart 第一行：其余行应进入「可放置」状态（不能出现 cursor-no-drop）
  const started = await evalJs(
    send,
    `(() => {
       const rows = [...document.querySelectorAll('button[data-deck-id]')];
       const src = rows[0];
       const dt = new DataTransfer();
       src.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
       return new Promise(r => setTimeout(() => {
         const after = [...document.querySelectorAll('button[data-deck-id]')];
         r({
           srcDraggable: src.getAttribute('draggable'),
           noDropOnOthers: after.slice(1).filter(x => x.className.includes('cursor-no-drop')).length,
           others: after.length - 1,
         });
       }, 120));
     })()`,
  );
  console.log("dragstart：", started);

  // 2) 拖到最后一行上沿 → 应出现插入线；拖到中间 → 应变成「成为子组」高亮
  const hover = await evalJs(
    send,
    `(async () => {
       const rows = [...document.querySelectorAll('button[data-deck-id]')];
       const target = rows[rows.length - 1];
       const r = target.getBoundingClientRect();
       const dt = new DataTransfer();
       const fire = (y) => target.dispatchEvent(new DragEvent('dragover', {
         bubbles: true, cancelable: true, dataTransfer: dt, clientX: r.left + 20, clientY: y,
       }));
       const wait = () => new Promise(res => setTimeout(res, 120));

       fire(r.top + 2);          // 上沿
       await wait();
       const topLine = !!target.querySelector('span.pointer-events-none.absolute');
       const topClasses = target.className;
       fire(r.top + r.height / 2); // 中间
       await wait();
       const midLine = !!target.querySelector('span.pointer-events-none.absolute');
       const midClasses = target.className;
       return {
         topLine,
         topHasRing: topClasses.includes('ring-1'),
         midLine,
         midHasRing: midClasses.includes('ring-1'),
       };
     })()`,
  );
  console.log("dragover：", hover);

  // 3) dragend 收尾：插入线与高亮都要消失
  const ended = await evalJs(
    send,
    `(() => {
       const rows = [...document.querySelectorAll('button[data-deck-id]')];
       rows[0].dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true }));
       return new Promise(r => setTimeout(() => {
         const after = [...document.querySelectorAll('button[data-deck-id]')];
         r({
           lines: after.filter(x => x.querySelector('span.pointer-events-none.absolute')).length,
           rings: after.filter(x => x.className.includes('ring-1')).length,
         });
       }, 150));
     })()`,
  );
  console.log("dragend 收尾：", ended);

  const ok =
    started.srcDraggable === "true" &&
    started.noDropOnOthers === 0 &&
    hover.topLine === true &&
    hover.midLine === false &&
    hover.midHasRing === true &&
    ended.lines === 0;
  console.log(ok ? "\n✅ 拖拽链路正常：能拖起、上沿出插入线、中间变子组、松手清干净" : "\n❌ 有断言未通过，见上");
  ws.close();
  process.exit(ok ? 0 : 1);
})().catch((e) => {
  console.error("验证失败：", e.message);
  process.exit(1);
});
