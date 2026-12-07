import { useEffect, useState } from "react";
import { X } from "lucide-react";
import { api } from "../api";
import type { NotetypeInfo, TemplatePreview } from "../types";

interface Props {
  open: boolean;
  onClose: () => void;
  onSaved?: () => void;
}

/** 只编辑现有题型的模板正反面，不改字段、不增删模板。 */
export function TemplateEditorModal({ open, onClose, onSaved }: Props) {
  const [types, setTypes] = useState<NotetypeInfo[]>([]);
  const [selId, setSelId] = useState("");
  const [ord, setOrd] = useState(0);
  const [draft, setDraft] = useState<NotetypeInfo["templates"]>([]);
  const [preview, setPreview] = useState<TemplatePreview | null>(null);
  const [target, setTarget] = useState<"front" | "back">("front");
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    void (async () => {
      try {
        const list = await api.listNotetypes();
        if (!alive || list.length === 0) return;
        const first = list.find((n) => n.id === selId) ?? list[0];
        setTypes(list);
        setSelId(first.id);
        setOrd(0);
        setDraft(first.templates.map((t) => ({ ...t })));
        setDirty(false);
        setPreview(null);
        setWarnings([]);
        setErr(null);
      } catch (e) {
        if (alive) setErr(String(e));
      }
    })();
    return () => {
      alive = false;
    };
  }, [open]); // 只在打开时重新拉一次，编辑中途不覆盖用户输入

  const current = types.find((n) => n.id === selId);
  const tpl = draft[ord];

  // 输入后自动刷新预览；用真卡渲染，库里没卡则由后端用字段名占位。
  useEffect(() => {
    if (!open || !selId || !tpl) return;
    let alive = true;
    const timer = window.setTimeout(() => {
      void api
        .templatePreview(selId, ord, tpl.front, tpl.back)
        .then((p) => {
          if (alive) setPreview(p);
        })
        .catch((e) => {
          if (alive) setErr(String(e));
        });
    }, 350);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [open, selId, ord, tpl?.front, tpl?.back]);

  function pickType(id: string) {
    const nt = types.find((n) => n.id === id);
    if (!nt) return;
    setSelId(id);
    setOrd(0);
    setDraft(nt.templates.map((t) => ({ ...t })));
    setPreview(null);
    setWarnings([]);
    setErr(null);
    setDirty(false);
  }

  function edit(key: "front" | "back", value: string) {
    setDraft((old) => old.map((t, i) => (i === ord ? { ...t, [key]: value } : t)));
    setDirty(true);
    setWarnings([]);
  }

  function insertField(name: string) {
    if (!tpl) return;
    edit(target, `${tpl[target]}${tpl[target].trim() ? "\n" : ""}{{${name}}}`);
  }

  function close() {
    if (dirty && !window.confirm("有未保存的模板修改，确定放弃吗？")) return;
    onClose();
  }

  async function save() {
    if (!selId || busy) return;
    setBusy(true);
    setErr(null);
    try {
      const w = await api.updateNotetypeTemplates(selId, draft);
      setWarnings(w);
      setDirty(false);
      onSaved?.();
      if (w.length === 0) onClose();
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(false);
    }
  }

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-[70] grid place-items-center bg-black/25 p-4"
      onClick={close}
      data-template-editor
    >
      <div
        className="flex max-h-[88vh] w-full max-w-4xl flex-col overflow-hidden rounded-xl border border-line bg-surface shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex shrink-0 items-start justify-between border-b border-line px-5 py-4">
          <div>
            <h2 className="text-[14px] font-medium text-ink">模板编辑</h2>
            <p className="mt-1 text-[11.5px] leading-relaxed text-ink-faint">
              只改现有模板的正反面。字段、模板数量和模板名都不能改——它们牵动复习单元与存量卡片。
            </p>
          </div>
          <button
            onClick={close}
            title="关闭"
            className="rounded-md p-1 text-ink-faint transition hover:bg-black/[0.04] hover:text-ink"
          >
            <X size={16} strokeWidth={1.7} />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {err && (
            <p className="mb-3 rounded-md border border-accent/30 bg-accent-soft px-3 py-2 text-[12px] text-accent">
              {err}
            </p>
          )}
          {warnings.length > 0 && (
            <div className="mb-3 rounded-md border border-[#d8cfc2] bg-paper px-3 py-2 text-[11.5px] leading-relaxed text-ink-soft">
              <p className="mb-1 font-medium text-ink">已保存，但渲染有提醒：</p>
              <ul className="list-disc space-y-0.5 pl-4">
                {warnings.map((w, i) => (
                  <li key={i}>{w}</li>
                ))}
              </ul>
            </div>
          )}

          <div className="mb-4 flex flex-wrap gap-1.5">
            {types.map((nt) => (
              <button
                key={nt.id}
                onClick={() => pickType(nt.id)}
                className={`rounded-md border px-2.5 py-1 text-[12px] transition ${
                  nt.id === selId
                    ? "border-accent bg-accent-soft text-accent"
                    : "border-line text-ink-soft hover:border-[#d8cfc2] hover:text-ink"
                }`}
              >
                {nt.name}
              </button>
            ))}
          </div>

          {current && draft.length > 0 && tpl ? (
            <>
              <div className="mb-3 flex items-center gap-2">
                <span className="text-[11.5px] text-ink-faint">模板</span>
                {draft.map((t, i) => (
                  <button
                    key={t.name}
                    onClick={() => {
                      setOrd(i);
                      setPreview(null);
                    }}
                    className={`rounded px-2 py-0.5 text-[12px] ${
                      i === ord ? "bg-ink text-paper" : "text-ink-soft hover:bg-black/[0.04]"
                    }`}
                  >
                    {t.name || `模板 ${i + 1}`}
                  </button>
                ))}
              </div>

              <div className="mb-3 flex flex-wrap items-center gap-1.5">
                <span className="mr-1 text-[11.5px] text-ink-faint">插入字段</span>
                {current.fields.map((f) => (
                  <button
                    key={f.name}
                    onClick={() => insertField(f.name)}
                    title={`插入到${target === "front" ? "正面" : "背面"}`}
                    className="rounded border border-line px-1.5 py-0.5 font-mono text-[11px] text-ink-soft transition hover:border-accent hover:text-accent"
                  >
                    {`{{${f.name}}}`}
                  </button>
                ))}
              </div>

              <div className="grid gap-4 min-[760px]:grid-cols-2">
                <div className="space-y-3">
                  {(["front", "back"] as const).map((key) => (
                    <div key={key}>
                      <label className="mb-1 block text-[11.5px] text-ink-faint">
                        {key === "front" ? "正面模板" : "背面模板"}
                      </label>
                      <textarea
                        value={tpl[key]}
                        onFocus={() => setTarget(key)}
                        onChange={(e) => edit(key, e.target.value)}
                        spellCheck={false}
                        rows={7}
                        data-template-input={key}
                        className="w-full resize-y rounded-md border border-line bg-paper px-2.5 py-2 font-mono text-[12px] leading-relaxed text-ink outline-none transition focus:border-accent"
                      />
                    </div>
                  ))}
                  <p className="text-[11px] leading-relaxed text-ink-faint">
                    可用写法：<code className="font-mono">{"{{字段}}"}</code>、
                    <code className="font-mono">{"{{cloze:字段}}"}</code>、
                    <code className="font-mono">{"{{#字段}}…{{/字段}}"}</code>、
                    <code className="font-mono">{"{{FrontSide}}"}</code>。
                  </p>
                </div>

                <div>
                  <div className="mb-1 flex items-center justify-between">
                    <span className="text-[11.5px] text-ink-faint">实时预览</span>
                    <span className="text-[11px] text-ink-faint">
                      {preview?.sample === "placeholder" ? "示例内容（库里还没有这种卡）" : "用最近一张卡"}
                    </span>
                  </div>
                  <div
                    data-template-preview
                    className="min-h-[260px] rounded-md border border-line bg-paper px-3 py-2 text-[12px] leading-relaxed text-ink"
                  >
                    {preview ? (
                      <>
                        <p className="text-[11px] text-ink-faint">正面</p>
                        <p className="mb-3 whitespace-pre-wrap break-words">{preview.front || "（空）"}</p>
                        <p className="text-[11px] text-ink-faint">背面</p>
                        <p className="whitespace-pre-wrap break-words">{preview.back || "（空）"}</p>
                        {preview.warnings.length > 0 && (
                          <ul className="mt-3 list-disc space-y-0.5 pl-4 text-[11px] text-accent">
                            {preview.warnings.map((w, i) => (
                              <li key={i}>{w}</li>
                            ))}
                          </ul>
                        )}
                      </>
                    ) : (
                      <span className="text-ink-faint">正在渲染…</span>
                    )}
                  </div>
                </div>
              </div>
            </>
          ) : (
            <p className="py-10 text-center text-[12px] text-ink-faint">没有可编辑的题型模板</p>
          )}
        </div>

        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-line px-5 py-3">
          <button
            onClick={close}
            className="rounded-md border border-line px-3 py-1.5 text-[12px] text-ink-soft transition hover:text-ink"
          >
            关闭
          </button>
          <button
            onClick={() => void save()}
            disabled={busy || !dirty || draft.length === 0}
            data-template-save
            className="rounded-md bg-ink px-3 py-1.5 text-[12px] text-paper transition disabled:opacity-40"
          >
            {busy ? "保存中…" : "保存模板"}
          </button>
        </div>
      </div>
    </div>
  );
}
