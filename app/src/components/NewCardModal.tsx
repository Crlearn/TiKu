import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { X } from "lucide-react";
import type { Node as PMNode } from "prosemirror-model";
import { FieldEditor } from "../editor/FieldEditor";
import { emptyDoc } from "../editor/schema";
import {
  clozeWarnings,
  docToMarker,
  isDocEmpty,
  normalizeTypedMath,
  valueToDoc,
} from "../editor/serialize";
import { parseChoice, readConfig, type ChoiceConfig } from "../lib/choice";
import { mergeTags, parseTags, withoutTag } from "../lib/tags";
import type { CardSummary, NotetypeInfo } from "../types";
import { AnalysisBlock } from "./AnalysisBlock";
import { ChoiceView } from "./ChoiceView";
import { ContentView } from "./ContentView";

// ---------------- 新建卡的草稿（对齐 Anki 的 Draft Autosave 插件） ----------------
// 编辑已有卡片走「关闭即保存」，不需要草稿；只有新建（还没 card id）才定时存草稿，
// 防止复制进代码后误关丢内容。草稿存 localStorage，按笔记类型隔离，带时间戳防老草稿复活。

const DRAFT_PREFIX = "tiku.cardDraft.";
/** 超过 48 小时的草稿视为废弃，不恢复 */
const DRAFT_MAX_AGE_MS = 48 * 60 * 60 * 1000;

interface CardDraft {
  notetypeId: string;
  /** 各字段的 doc JSON，与 card.fields 同构 */
  fields: Record<string, unknown>;
  /** 卡片级配置（选项字母、解析并入答案），跟字段一起存，恢复时不会丢 */
  config?: ChoiceConfig;
  savedAt: number;
}

function draftKey(ntId: string): string {
  return DRAFT_PREFIX + ntId;
}

/** 草稿内容统一成 { docs, config }，读写两处共用 */
interface DraftContent {
  docs: Record<string, PMNode>;
  config: ChoiceConfig;
}

const DEFAULT_CONFIG: ChoiceConfig = { letters: true, analysisInline: false };

function readDraft(ntId: string): DraftContent | null {
  try {
    const raw = localStorage.getItem(draftKey(ntId));
    if (!raw) return null;
    const d = JSON.parse(raw) as CardDraft;
    if (Date.now() - d.savedAt > DRAFT_MAX_AGE_MS) {
      localStorage.removeItem(draftKey(ntId));
      return null;
    }
    const docs: Record<string, PMNode> = {};
    for (const [k, v] of Object.entries(d.fields)) docs[k] = valueToDoc(v);
    return { docs, config: { ...DEFAULT_CONFIG, ...(d.config ?? {}) } };
  } catch {
    return null;
  }
}

function writeDraft(ntId: string, docs: Record<string, PMNode>, config: ChoiceConfig): void {
  const fields: Record<string, unknown> = {};
  for (const [k, doc] of Object.entries(docs)) fields[k] = doc.toJSON();
  const d: CardDraft = { notetypeId: ntId, fields, config, savedAt: Date.now() };
  try {
    localStorage.setItem(draftKey(ntId), JSON.stringify(d));
  } catch {
    /* 存储满等极端情况，静默放弃草稿 */
  }
}

function clearDraft(ntId: string): void {
  localStorage.removeItem(draftKey(ntId));
}

/** 把 docs 拍平成可比较的 JSON（PMNode.toJSON），用于判断编辑后是否有改动 */
function docsJson(docs: Record<string, PMNode>): string {
  return JSON.stringify(Object.fromEntries(Object.entries(docs).map(([k, v]) => [k, v.toJSON()])));
}

/** 内容签名：字段 + 卡片配置 + 标签一起比，改过任何一项都算「有改动」 */
function contentSignature(
  docs: Record<string, PMNode>,
  cfg: ChoiceConfig,
  tags: string[] = [],
): string {
  return `${docsJson(docs)}|${cfg.letters}|${cfg.analysisInline}|${tags.join("\u0001")}`;
}

interface Props {
  open: boolean;
  notetypes: NotetypeInfo[];
  deckName: string | null;
  /** 传入则为编辑模式 */
  editing?: CardSummary | null;
  onClose: () => void;
  onSubmit: (
    notetypeId: string,
    fields: Record<string, unknown>,
    config: Record<string, unknown>,
    tags: string[],
  ) => Promise<void>;
}

export function NewCardModal({ open, notetypes, deckName, editing, onClose, onSubmit }: Props) {
  const [ntId, setNtId] = useState("");
  const [docs, setDocs] = useState<Record<string, PMNode>>({});
  const [cfg, setCfg] = useState<ChoiceConfig>(DEFAULT_CONFIG);
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** 卡片标签（新建与编辑都能改） */
  const [cardTags, setCardTags] = useState<string[]>([]);
  const [tagDraft, setTagDraft] = useState("");
  /** 切类型后的一句说明（按字段顺序搬了哪几段内容） */
  const [typeNote, setTypeNote] = useState<string | null>(null);

  /** 编辑模式打开时的内容快照，用于判断「关闭时有没有改动」 */
  const snapshotRef = useRef<string>("");
  /** 最新内容的引用，供草稿定时器读取，避免在 setState 里做副作用 */
  const docsRef = useRef<Record<string, PMNode>>({});
  const cfgRef = useRef<ChoiceConfig>(DEFAULT_CONFIG);
  useEffect(() => {
    docsRef.current = docs;
    cfgRef.current = cfg;
  }, [docs, cfg]);

  useEffect(() => {
    if (!open) {
      setDocs({});
      setBusy(false);
      setPreview(false);
      setError(null);
      return;
    }
    if (editing) {
      setNtId(editing.notetype_id);
      const next: Record<string, PMNode> = {};
      for (const [k, v] of Object.entries(editing.fields ?? {})) {
        next[k] = valueToDoc(v);
      }
      setDocs(next);
      const c = readConfig(editing.config);
      setCfg(c);
      setCardTags(editing.tags ?? []);
      snapshotRef.current = contentSignature(next, c, editing.tags ?? []);
    } else {
      const targetNt = ntId || notetypes[0]?.id || "";
      setNtId(targetNt);
      // 新建：恢复同类型草稿（有内容才恢复，空草稿当没有）
      const draft = targetNt ? readDraft(targetNt) : null;
      const restored = draft && Object.values(draft.docs).some((d) => !isDocEmpty(d));
      setDocs(restored ? draft!.docs : {});
      setCfg(restored ? draft!.config : DEFAULT_CONFIG);
      setCardTags([]);
      setTagDraft("");
      setTypeNote(null);
    }
  }, [open, editing, notetypes]);

  const current = useMemo(() => notetypes.find((n) => n.id === ntId), [notetypes, ntId]);
  const sortedFields = useMemo(
    () => (current ? [...current.fields].sort((a, b) => a.order - b.order) : []),
    [current],
  );

  const setDoc = useCallback((name: string, doc: PMNode) => {
    setDocs((d) => ({ ...d, [name]: doc }));
  }, []);

  /**
   * 换类型：把已输入内容按「字段顺序」搬到新字段上。
   *
   * 以前只改 ntId：docs 以字段名为键，换成填空后第一个字段叫「内容」，
   * 原先写在「问题」里的字就取不到了，看起来像被清空。
   * 顺序搬是唯一不猜语义的搬法（问答的「问题」→填空的「内容」，
   * 「答案」落到第二个字段，放不下就明说丢了）。
   */
  function changeNotetype(nextId: string) {
    if (nextId === ntId) return;
    const next = notetypes.find((n) => n.id === nextId);
    if (!next) return;
    const nextFields = [...next.fields].sort((a, b) => a.order - b.order).map((f) => f.name);
    const filled = sortedFields
      .map((f) => docs[f.name])
      .filter((d): d is PMNode => !!d && !isDocEmpty(d));

    const moved: Record<string, PMNode> = {};
    nextFields.forEach((name, i) => {
      const d = filled[i];
      if (d) moved[name] = d;
    });

    if (!editing) clearDraft(ntId);
    setNtId(nextId);
    setDocs(moved);
    setError(null);

    const lost = filled.length - nextFields.length;
    if (lost > 0) {
      setTypeNote(
        `新题型只有 ${nextFields.length} 个字段，最后 ${lost} 段内容没有位置，已丢掉`,
      );
    } else if (filled.length > 0) {
      setTypeNote(`已按字段顺序把内容搬到「${nextFields.slice(0, filled.length).join("」「")}」`);
    } else {
      setTypeNote(null);
    }
  }

  /** 提交草稿里的标签：支持一次粘一串（逗号 / 空格 / 顿号分隔） */
  function commitTag() {
    const add = parseTags(tagDraft);
    if (add.length === 0) {
      setTagDraft("");
      return;
    }
    setCardTags((ts) => mergeTags(ts, add));
    setTagDraft("");
  }

  /** 预览用的选择题解析：把当前 doc 摊成标记串再交给 lib/choice */
  const choicePreview = useMemo(() => {
    if (current?.type !== "CHOICE") return null;
    const flat: Record<string, string> = {};
    for (const [k, d] of Object.entries(docs)) flat[k] = docToMarker(d);
    return parseChoice(flat);
  }, [current, docs]);

  const submit = useCallback(async () => {
    if (!current || busy) return;
    const first = sortedFields[0]?.name;
    // 新建必须有第一个字段；编辑模式「关闭即保存」，允许清空字段
    if (!editing && (!first || isDocEmpty(docs[first] ?? emptyDoc()))) return;
    setBusy(true);
    try {
      const fields: Record<string, unknown> = {};
      for (const f of sortedFields) {
        // 输入法下敲的 `$…$` 不会触发输入规则，落库前统一转成公式节点
        fields[f.name] = normalizeTypedMath(docs[f.name] ?? emptyDoc()).toJSON();
      }
      await onSubmit(current.id, fields, { ...cfg }, cardTags);
      if (!editing) clearDraft(current.id);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }, [busy, cfg, current, docs, editing, onClose, onSubmit, sortedFields]);

  /** Escape / 遮罩：编辑模式 = 保存并关闭；新建模式 = 存草稿后关闭（误关可恢复） */
  const handleDismiss = useCallback(() => {
    if (!editing) {
      const latest = docsRef.current;
      if (ntId && !Object.values(latest).every((d) => isDocEmpty(d))) {
        writeDraft(ntId, latest, cfgRef.current);
      }
      onClose();
      return;
    }
    // 没改动就不重复写库、不弹「卡片已更新」
    if (contentSignature(docs, cfg, cardTags) === snapshotRef.current) {
      onClose();
      return;
    }
    void submit();
  }, [cfg, editing, docs, ntId, onClose, submit, cardTags]);

  // Escape 关闭：与 CardDetailModal 一致；编辑模式会先保存
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        handleDismiss();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, handleDismiss]);

  // 新建卡的草稿：每 30 秒存一次（编辑已有卡片走「关闭即保存」，不需要）
  useEffect(() => {
    if (!open || editing) return;
    const t = setInterval(() => {
      const latest = docsRef.current;
      if (Object.values(latest).every((d) => isDocEmpty(d))) return;
      writeDraft(ntId, latest, cfgRef.current);
    }, 30000);
    return () => clearInterval(t);
  }, [open, editing, ntId]);

  if (!open) return null;

  const firstDoc = sortedFields[0] ? (docs[sortedFields[0].name] ?? null) : null;
  const canSubmit = !!firstDoc && !isDocEmpty(firstDoc);
  const warnings = sortedFields.flatMap((f) =>
    docs[f.name] ? clozeWarnings(docs[f.name]) : [],
  );

  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-black/25 p-4" onClick={handleDismiss}>
      <div
        className="flex max-h-[88vh] w-full max-w-2xl flex-col rounded-xl border border-line bg-surface p-5 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-4 flex items-baseline justify-between">
          <h2 className="text-[15px] font-medium">{editing ? "编辑卡片" : "新建卡片"}</h2>
          <div className="flex items-center gap-3">
            <span className="text-[12px] text-ink-faint">{deckName ?? "未选择卡组"}</span>
            <button
              onClick={() => setPreview((p) => !p)}
              className={`rounded border px-2 py-0.5 text-[11.5px] transition ${
                preview
                  ? "border-ink bg-ink text-paper"
                  : "border-line text-ink-soft hover:border-[#d8cfc2] hover:text-ink"
              }`}
            >
              {preview ? "回编辑" : "预览"}
            </button>
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto pr-0.5">
          <label className="mb-1 block text-[12px] text-ink-soft">类型</label>
          <select
            value={ntId}
            onChange={(e) => changeNotetype(e.target.value)}
            disabled={!!editing}
            title={
              editing
                ? "已建好的卡片不能换题型：问答是问答，填空是填空，字段结构不同，硬转会丢内容"
                : "换题型时已输入的内容会按字段顺序搬过去"
            }
            className="w-full rounded-md border border-line bg-paper px-2.5 py-1.5 text-[13px] outline-none focus:border-[#c9c1b5] disabled:opacity-60"
          >
            {notetypes.map((n) => (
              <option key={n.id} value={n.id}>
                {n.name}
              </option>
            ))}
          </select>
          {editing && (
            <p className="-mt-2.5 mb-4 text-[11px] leading-relaxed text-ink-faint">
              题型不可改：问答卡与填空卡的字段结构不同。要换个形态，就新建一张再把这边的字贴过去。
            </p>
          )}
          {typeNote && !editing && (
            <p className="-mt-2.5 mb-4 rounded bg-[#fdf6e8] px-2 py-1 text-[11px] leading-relaxed text-[#8a6a2f]">
              {typeNote}
            </p>
          )}

          {preview ? (
            current?.type === "CHOICE" ? (
              <div className="grid gap-3">
                <div className="rounded-md border border-line bg-paper px-3 py-2.5">
                  <ContentView
                    source={docs["题干"] ? docToMarker(docs["题干"]) : ""}
                    className="text-[14.5px] leading-[1.85] text-ink"
                    placeholder="（还没有题干）"
                  />
                </div>
                <ChoiceView
                  options={choicePreview?.options ?? []}
                  answerText={choicePreview?.answerText ?? ""}
                  correct={choicePreview?.correct ?? new Set<string>()}
                  letters={cfg.letters}
                />
                <AnalysisBlock
                  source={docs["解析"] ? docToMarker(docs["解析"]) : ""}
                  inline={cfg.analysisInline}
                />
              </div>
            ) : (
              <div className="grid gap-4">
                {sortedFields.map((f) => {
                  const doc = docs[f.name];
                  return (
                    <div key={f.name}>
                      <p className="mb-1 text-[11.5px] text-ink-faint">{f.name}</p>
                      <div className="rounded-md border border-line bg-paper px-3 py-2.5">
                        <ContentView
                          source={doc ? docToMarker(doc) : ""}
                          className="text-[14px] leading-[1.8] text-ink"
                          placeholder="（空）"
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            )
          ) : (
            <div className="grid gap-4">
              {sortedFields.map((f, i) => (
                <div key={f.name}>
                  <div className="mb-1 flex items-baseline justify-between">
                    <label className="block text-[12px] text-ink-soft">{f.name}</label>
                    {i === 0 && (
                      <span className="text-[11px] text-ink-faint">
                        {current?.type === "CLOZE"
                          ? "选中文字 → 挖空（Ctrl+Shift+C）· 同组 Ctrl+Shift+X"
                          : "$公式$ · 粘贴截图 · </> 代码专区"}
                      </span>
                    )}
                  </div>
                  <FieldEditor
                    doc={docs[f.name] ?? null}
                    onChange={(doc) => setDoc(f.name, doc)}
                    onSave={() => void submit()}
                    onError={setError}
                    autoFocus={i === 0}
                    allowCloze={current?.type === "CLOZE"}
                    placeholder={
                      i === 0
                        ? current?.type === "CLOZE"
                          ? "整段话写在这里，再选中要挖空的字…"
                          : "在这里输入问题…"
                        : "在这里输入答案（可留空）…"
                    }
                  />
                </div>
              ))}
            </div>
          )}

          {!preview && (
            <div className="mt-3">
              <label className="mb-1 block text-[12px] text-ink-soft">标签</label>
              <div className="flex flex-wrap items-center gap-1 rounded-md border border-line bg-paper px-2 py-1.5">
                {cardTags.map((t) => (
                  <span
                    key={t}
                    data-modal-tag={t}
                    className="flex items-center gap-0.5 rounded bg-black/[0.055] py-0.5 pl-1.5 pr-1 text-[11.5px] text-ink-soft"
                  >
                    #{t}
                    <button
                      onClick={() => setCardTags((ts) => withoutTag(ts, t))}
                      title={`去掉 #${t}`}
                      className="grid h-3.5 w-3.5 place-items-center rounded-full text-ink-faint transition hover:bg-accent-soft hover:text-accent"
                    >
                      <X size={9} strokeWidth={2.6} />
                    </button>
                  </span>
                ))}
                <input
                  value={tagDraft}
                  onChange={(e) => setTagDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === "," || e.key === "，" || e.key === " ") {
                      e.preventDefault();
                      e.stopPropagation();
                      commitTag();
                    }
                    if (e.key === "Backspace" && !tagDraft && cardTags.length > 0) {
                      setCardTags((ts) => ts.slice(0, -1));
                    }
                  }}
                  // 失焦也收：否则打完字直接点保存，这个词就白打了
                  onBlur={commitTag}
                  data-tag-input
                  placeholder={cardTags.length > 0 ? "再加…" : "回车或空格分隔，可加多个"}
                  className="min-w-[8em] flex-1 bg-transparent px-1 text-[12px] text-ink outline-none placeholder:text-ink-faint"
                />
              </div>
            </div>
          )}

          {!preview && (
            <div className="mt-3 grid gap-1.5 rounded-md border border-line bg-paper px-2.5 py-2">
              {current?.type === "CHOICE" && (
                <label className="flex items-center gap-2 text-[11.5px] text-ink-soft">
                  <input
                    type="checkbox"
                    checked={cfg.letters}
                    onChange={(e) => setCfg((c) => ({ ...c, letters: e.target.checked }))}
                    className="accent-ink"
                  />
                  选项前显示 A / B / C / D
                  <span className="text-ink-faint">（选项一行一个，字母会自动补）</span>
                </label>
              )}
              <label className="flex items-center gap-2 text-[11.5px] text-ink-soft">
                <input
                  type="checkbox"
                  checked={cfg.analysisInline}
                  onChange={(e) => setCfg((c) => ({ ...c, analysisInline: e.target.checked }))}
                  className="accent-ink"
                />
                解析并入答案
                <span className="text-ink-faint">（不勾则单独成框，带「解析」标题）</span>
              </label>
            </div>
          )}

          {warnings.length > 0 && !preview && (
            <ul className="mt-3 grid gap-1 rounded-md bg-[#fdf6e8] px-2.5 py-2 text-[11.5px] leading-relaxed text-[#8a6a2f]">
              {warnings.map((w) => (
                <li key={w}>· {w}</li>
              ))}
            </ul>
          )}
        </div>

        {error && (
          <p className="mt-3 rounded-md bg-accent-soft px-2.5 py-1.5 text-[11.5px] leading-relaxed text-accent">
            {error}
          </p>
        )}

        <div className="mt-4 flex items-center justify-between">
          <span className="text-[11.5px] text-ink-faint">
            {editing
              ? "关闭或 Ctrl + Enter 即保存"
              : "Ctrl + Enter 保存 · 草稿每 30 秒自动保存"}
          </span>
          <div className="flex gap-2">
            {editing ? (
              <button
                onClick={() => void submit()}
                disabled={busy}
                className="rounded-md bg-ink px-3.5 py-1.5 text-[12px] text-paper transition hover:bg-accent disabled:opacity-40"
              >
                {busy ? "保存中…" : "保存并关闭"}
              </button>
            ) : (
              <>
                <button
                  onClick={() => {
                    clearDraft(ntId);
                    onClose();
                  }}
                  className="rounded-md px-3 py-1.5 text-[12px] text-ink-soft hover:bg-black/[0.04]"
                >
                  取消
                </button>
                <button
                  onClick={() => void submit()}
                  disabled={!canSubmit || busy}
                  className="rounded-md bg-ink px-3.5 py-1.5 text-[12px] text-paper transition hover:bg-accent disabled:opacity-40"
                >
                  {busy ? "保存中…" : "保存"}
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
