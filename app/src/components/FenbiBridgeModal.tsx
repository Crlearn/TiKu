/**
 * 粉笔网页版 → TiKu 的桥接开关。
 *
 * 这里只管「服务开没开、端口和令牌是多少」。真正的收题动作在浏览器扩展里：
 * 做题页点一下，预览确认后才 POST 过来，所以不需要常驻抓取，也不碰粉笔的接口。
 */

import { useEffect, useState } from "react";
import { Check, Copy, ExternalLink, Loader2, RefreshCw, X } from "lucide-react";
import { api } from "../api";
import type { FenbiBridgeStatus } from "../types";

interface Props {
  open: boolean;
  onClose: () => void;
}

export function FenbiBridgeModal({ open, onClose }: Props) {
  const [status, setStatus] = useState<FenbiBridgeStatus | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [port, setPort] = useState("37421");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState<"" | "load" | "save" | "test">("");
  const [notice, setNotice] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  useEffect(() => {
    if (!open) return;
    setNotice(null);
    setBusy("load");
    void (async () => {
      try {
        const s = await api.fenbiBridgeStatus();
        setStatus(s);
        setEnabled(s.enabled);
        setPort(String(s.port));
        setToken(s.token);
      } catch (e) {
        setNotice({ kind: "err", text: String(e) });
      } finally {
        setBusy("");
      }
    })();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  const portNum = Number(port.trim());
  const portBad = !Number.isInteger(portNum) || portNum < 1024 || portNum > 65535;

  async function save() {
    if (busy || portBad) return;
    setBusy("save");
    setNotice(null);
    try {
      const s = await api.fenbiBridgeSave({
        enabled,
        port: portNum,
        token: token.trim() || undefined,
      });
      setStatus(s);
      setToken(s.token);
      setEnabled(s.enabled);
      if (s.enabled && !s.running) {
        setNotice({ kind: "err", text: s.lastError ?? "服务没起来，检查端口是否被占用" });
      } else if (s.enabled) {
        setNotice({ kind: "ok", text: `服务已启动：http://127.0.0.1:${s.port}` });
      } else {
        setNotice({ kind: "ok", text: "已关闭桥接" });
      }
    } catch (e) {
      setNotice({ kind: "err", text: String(e) });
    } finally {
      setBusy("");
    }
  }

  async function test() {
    if (busy) return;
    setBusy("test");
    setNotice(null);
    try {
      const res = await fetch(`http://127.0.0.1:${portNum}/ping`, {
        headers: { "X-Tiku-Token": token },
      });
      const body = (await res.json()) as { ok?: boolean; error?: string };
      if (res.ok && body.ok) {
        setNotice({ kind: "ok", text: "连接正常，扩展可以开始收题" });
      } else {
        setNotice({ kind: "err", text: body.error ?? `HTTP ${res.status}` });
      }
    } catch (e) {
      setNotice({ kind: "err", text: `连不上 127.0.0.1:${portNum}：${String(e)}` });
    } finally {
      setBusy("");
    }
  }

  async function copyToken() {
    try {
      await navigator.clipboard.writeText(token);
      setNotice({ kind: "ok", text: "令牌已复制，粘到扩展设置里" });
    } catch {
      setNotice({ kind: "err", text: "复制失败，请手动选中令牌复制" });
    }
  }

  function rotateToken() {
    setToken(crypto.randomUUID().replace(/-/g, ""));
    setNotice({ kind: "ok", text: "新令牌已生成，记得保存并同步到扩展" });
  }

  return (
    <div className="fixed inset-0 z-[70] grid place-items-center bg-black/25 p-4" onClick={onClose}>
      <div
        data-fenbi-bridge-modal
        className="max-h-[88vh] w-full max-w-xl overflow-y-auto rounded-xl border border-line bg-surface p-5 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <h2 className="text-[14px] font-medium text-ink">从粉笔网页版收题</h2>
            <p className="mt-1 text-[12px] leading-relaxed text-ink-soft">
              在粉笔做题页装一个扩展，点「收进 TiKu」→ 预览修改 → 确认入库。
              题目按卡组路径归类，知识点变成标签，图片跟着题库一起存。
            </p>
          </div>
          <button
            onClick={onClose}
            aria-label="关闭"
            className="shrink-0 rounded p-1 text-ink-faint transition hover:bg-black/[0.04] hover:text-ink-soft"
          >
            <X size={15} />
          </button>
        </div>

        <section className="mt-4 rounded-lg border border-line/70 bg-[#faf8f5] px-3 py-2.5">
          <label className="flex cursor-pointer items-center gap-2.5">
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => setEnabled(e.target.checked)}
              className="h-3.5 w-3.5 accent-[#3f6f5b]"
            />
            <span className="text-[12.5px] text-ink">启用本地接收服务</span>
            <span className="ml-auto text-[11px] text-ink-faint">
              {busy === "load"
                ? "读取中…"
                : status?.running
                  ? "运行中"
                  : enabled
                    ? "已启用但未运行"
                    : "已关闭"}
            </span>
          </label>
          <p className="mt-1.5 pl-6 text-[11px] leading-relaxed text-ink-faint">
            只监听 127.0.0.1，外网访问不到；每个请求都要带下面的令牌。
          </p>
        </section>

        <div className="mt-3 grid gap-3 sm:grid-cols-[8rem_1fr]">
          <label className="grid gap-1">
            <span className="text-[12px] text-ink-soft">端口</span>
            <input
              value={port}
              inputMode="numeric"
              onChange={(e) => setPort(e.target.value.replace(/[^\d]/g, ""))}
              className="rounded-md border border-line bg-paper px-2.5 py-1.5 text-[13px] tabular-nums outline-none focus:border-[#c9c1b5]"
            />
          </label>
          <label className="grid gap-1">
            <span className="text-[12px] text-ink-soft">连接令牌</span>
            <div className="flex gap-1.5">
              <input
                value={token}
                readOnly
                onFocus={(e) => e.currentTarget.select()}
                className="min-w-0 flex-1 rounded-md border border-line bg-paper px-2.5 py-1.5 font-mono text-[11.5px] text-ink-soft outline-none"
              />
              <button
                onClick={() => void copyToken()}
                title="复制令牌"
                className="shrink-0 rounded-md border border-line px-2 text-ink-soft transition hover:bg-black/[0.03]"
              >
                <Copy size={13} strokeWidth={1.8} />
              </button>
              <button
                onClick={rotateToken}
                title="重新生成令牌"
                className="shrink-0 rounded-md border border-line px-2 text-ink-soft transition hover:bg-black/[0.03]"
              >
                <RefreshCw size={13} strokeWidth={1.8} />
              </button>
            </div>
          </label>
        </div>

        {portBad && (
          <p className="mt-2 text-[11.5px] text-accent">端口只能是 1024–65535 之间的整数。</p>
        )}
        {notice && (
          <p
            className={
              notice.kind === "ok"
                ? "mt-3 flex items-center gap-1.5 rounded-md bg-[#eef4ef] px-2.5 py-1.5 text-[12px] text-[#3f6f5b]"
                : "mt-3 break-all rounded-md bg-accent-soft px-2.5 py-1.5 text-[12px] leading-relaxed text-accent"
            }
          >
            {notice.kind === "ok" && <Check size={13} strokeWidth={2} />}
            {notice.text}
          </p>
        )}

        <div className="mt-4 flex flex-wrap items-center gap-2">
          <button
            data-fenbi-save
            onClick={() => void save()}
            disabled={busy !== "" || portBad}
            className="flex items-center gap-1.5 rounded-md bg-ink px-3.5 py-1.5 text-[12px] text-paper transition hover:bg-accent disabled:opacity-40"
          >
            {busy === "save" && <Loader2 size={13} className="animate-spin" />}
            保存并重启服务
          </button>
          <button
            onClick={() => void test()}
            disabled={busy !== "" || portBad}
            className="rounded-md border border-line px-3 py-1.5 text-[12px] text-ink-soft transition hover:bg-black/[0.03] disabled:opacity-40"
          >
            {busy === "test" ? "测试中…" : "测试连接"}
          </button>
        </div>

        <section className="mt-5 border-t border-line/70 pt-4">
          <h3 className="flex items-center gap-1.5 text-[12.5px] font-medium text-ink">
            <ExternalLink size={13} strokeWidth={1.8} />
            安装浏览器扩展（Chrome / Edge）
          </h3>
          <ol className="mt-2 list-decimal space-y-1.5 pl-5 text-[11.5px] leading-relaxed text-ink-soft">
            <li>
              打开 <code className="rounded bg-black/[0.05] px-1">chrome://extensions</code>
              ，右上角打开「开发者模式」。
            </li>
            <li>
              点「加载已解压的扩展程序」，选择项目里的{" "}
              <code className="rounded bg-black/[0.05] px-1">fenbi-bridge-extension</code>{" "}
              目录。
            </li>
            <li>点扩展图标 → 打开设置，填入上面的端口和令牌，保存。</li>
            <li>
              去粉笔网页版做题页，右下角出现「收进 TiKu」。点开 → 读取 / 拾取页面内容 →
              改好预览 → 确认入库。
            </li>
          </ol>
          <p className="mt-2 text-[11px] leading-relaxed text-ink-faint">
            扩展只搬运你自己账号下正在做的题；不做批量抓取，也不上传到任何第三方。
          </p>
        </section>
      </div>
    </div>
  );
}
