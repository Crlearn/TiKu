import { useEffect, useState } from "react";
import { api } from "../api";
import type { DeckLimits, DeckNode, LimitInfo } from "../types";

interface Props {
  /** 要设置限额的卡组；null = 弹窗关闭 */
  deck: DeckNode | null;
  onClose: () => void;
  onSaved: () => void;
}

/**
 * 「今日限额」设置。留空 = 跟随上级（父卡组 → 更上层 → 全局默认），
 * 所以输入框为空是正常状态，不是没填。
 *
 * 限额只决定队列出多少张，不删卡、不改到期日——把上限调到 0 只是今天不出新卡。
 */
export function DeckLimitsModal({ deck, onClose, onSaved }: Props) {
  const [info, setInfo] = useState<DeckLimits | null>(null);
  const [newVal, setNewVal] = useState("");
  const [reviewVal, setReviewVal] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    if (!deck) return;
    setInfo(null);
    setErr(null);
    setBusy(false);
    setNewVal(deck.daily_new_limit == null ? "" : String(deck.daily_new_limit));
    setReviewVal(deck.daily_review_limit == null ? "" : String(deck.daily_review_limit));
    void (async () => {
      try {
        setInfo(await api.deckLimits(deck.id));
      } catch (e) {
        setErr(String(e));
      }
    })();
  }, [deck]);

  useEffect(() => {
    if (!deck) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [deck, onClose]);

  if (!deck) return null;

  const parse = (s: string): number | null => (s.trim() === "" ? null : Number(s.trim()));
  const bad = [newVal, reviewVal].some((s) => {
    const v = parse(s);
    return v !== null && (!Number.isInteger(v) || v < 0);
  });

  /** 「当前生效 20 · 继承自「资料分析」」这类说明 */
  function sourceText(i: LimitInfo | undefined): string {
    if (!i) return "读取中…";
    if (i.source === "self") return `当前生效 ${i.value} · 本卡组设定`;
    if (i.source === "inherited") return `当前生效 ${i.value} · 继承自「${i.deck_name ?? "上级"}」`;
    return `当前生效 ${i.value} · 全局默认`;
  }

  async function submit() {
    if (busy || bad) return;
    setBusy(true);
    setErr(null);
    try {
      await api.setDeckLimits(deck!.id, parse(newVal), parse(reviewVal));
      onSaved();
      onClose();
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-[70] grid place-items-center bg-black/25 p-4"
      onClick={onClose}
    >
      <div
        data-limits-modal
        className="w-full max-w-sm rounded-xl border border-line bg-surface p-5 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 className="text-[14px] font-medium text-ink">「{deck.name}」的今日限额</h2>
        <p className="mt-2 text-[12px] leading-relaxed text-ink-soft">
          每天最多出多少张。留空表示跟随上级卡组，一路都没设就用全局默认。
          限额只决定队列出多少张，不会删卡、也不改到期日。
        </p>

        <div className="mt-4 grid gap-3.5">
          <label className="grid gap-1">
            <span className="text-[12px] text-ink-soft">新卡 / 天</span>
            <input
              data-limit-input="new"
              value={newVal}
              inputMode="numeric"
              placeholder="留空 = 跟随上级"
              onChange={(e) => setNewVal(e.target.value.replace(/[^\d]/g, ""))}
              onKeyDown={(e) => {
                if (e.key === "Enter") void submit();
              }}
              className="w-28 rounded-md border border-line bg-paper px-2.5 py-1.5 text-[13px] tabular-nums outline-none focus:border-[#c9c1b5]"
            />
            <span data-limit-source="new" className="text-[11px] text-ink-faint">
              {sourceText(info?.new)}
            </span>
          </label>

          <label className="grid gap-1">
            <span className="text-[12px] text-ink-soft">复习 / 天</span>
            <input
              data-limit-input="review"
              value={reviewVal}
              inputMode="numeric"
              placeholder="留空 = 跟随上级"
              onChange={(e) => setReviewVal(e.target.value.replace(/[^\d]/g, ""))}
              onKeyDown={(e) => {
                if (e.key === "Enter") void submit();
              }}
              className="w-28 rounded-md border border-line bg-paper px-2.5 py-1.5 text-[13px] tabular-nums outline-none focus:border-[#c9c1b5]"
            />
            <span data-limit-source="review" className="text-[11px] text-ink-faint">
              {sourceText(info?.review)}
            </span>
          </label>
        </div>

        <div className="mt-3 flex gap-2">
          <button
            onClick={() => {
              setNewVal("");
              setReviewVal("");
            }}
            className="rounded px-1.5 py-0.5 text-[11.5px] text-ink-faint transition hover:bg-black/[0.04] hover:text-ink-soft"
          >
            清空，跟随上级
          </button>
        </div>

        {bad && (
          <p className="mt-3 rounded-md bg-accent-soft px-2.5 py-1.5 text-[12px] text-accent">
            只能填非负整数；不想限制就留空。
          </p>
        )}
        {err && (
          <p className="mt-3 break-all rounded-md bg-accent-soft px-2.5 py-1.5 text-[12px] leading-relaxed text-accent">
            {err}
          </p>
        )}

        <div className="mt-5 flex justify-end gap-2">
          <button
            onClick={onClose}
            className="rounded-md px-3 py-1.5 text-[12px] text-ink-soft transition hover:bg-black/[0.04]"
          >
            取消
          </button>
          <button
            data-limits-save
            onClick={() => void submit()}
            disabled={busy || bad}
            className="rounded-md bg-ink px-3.5 py-1.5 text-[12px] text-paper transition hover:bg-accent disabled:opacity-40"
          >
            {busy ? "保存中…" : "保存"}
          </button>
        </div>
      </div>
    </div>
  );
}
