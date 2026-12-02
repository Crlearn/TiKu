import { useEffect, useRef, useState } from "react";

export interface DialogSpec {
  title: string;
  description?: string;
  /** 带输入框时，用返回值提交 */
  input?: { value: string; placeholder?: string; label?: string };
  confirmText?: string;
  danger?: boolean;
  onConfirm: (value: string) => void | Promise<void>;
}

interface Props {
  spec: DialogSpec | null;
  onClose: () => void;
}

export function ConfirmDialog({ spec, onClose }: Props) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setValue(spec?.input?.value ?? "");
    setBusy(false);
    setErr(null);
    if (spec?.input) {
      requestAnimationFrame(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      });
    }
  }, [spec]);

  useEffect(() => {
    if (!spec) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [spec, onClose]);

  if (!spec) return null;

  const trimmed = value.trim();
  const blocked = spec.input ? trimmed.length === 0 : false;

  async function submit() {
    if (!spec || blocked || busy) return;
    setBusy(true);
    setErr(null);
    try {
      await spec.onConfirm(trimmed);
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
        className="w-full max-w-sm rounded-xl border border-line bg-surface p-5 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 className="text-[14px] font-medium text-ink">{spec.title}</h2>
        {spec.description && (
          <p className="mt-2 text-[12px] leading-relaxed text-ink-soft">{spec.description}</p>
        )}

        {spec.input && (
          <div className="mt-3">
            {spec.input.label && (
              <label className="mb-1 block text-[12px] text-ink-soft">{spec.input.label}</label>
            )}
            <input
              ref={inputRef}
              value={value}
              placeholder={spec.input.placeholder}
              onChange={(e) => setValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") submit();
              }}
              className="w-full rounded-md border border-line bg-paper px-2.5 py-1.5 text-[13px] outline-none focus:border-[#c9c1b5]"
            />
          </div>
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
            onClick={submit}
            disabled={blocked || busy}
            className={`rounded-md px-3.5 py-1.5 text-[12px] text-paper transition disabled:opacity-40 ${
              spec.danger ? "bg-accent hover:bg-[#a03a26]" : "bg-ink hover:bg-accent"
            }`}
          >
            {busy ? "处理中…" : (spec.confirmText ?? "确定")}
          </button>
        </div>
      </div>
    </div>
  );
}
