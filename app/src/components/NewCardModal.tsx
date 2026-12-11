import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Plus, Trash2, X } from "lucide-react";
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
import {
  KNOWLEDGE_FIELDS,
  KNOWLEDGE_LABELS,
  newQuestion,
  readQuestions,
  withQuestions,
  type KnowledgeKind,
  type KnowledgeQuestion,
} from "../lib/knowledge";
import { mergeTags, parseTags, withoutTag } from "../lib/tags";
import type { CardSummary, NotetypeInfo, TagStat } from "../types";
import { AnalysisBlock } from "./AnalysisBlock";
import { ChoiceView } from "./ChoiceView";
import { ContentView } from "./ContentView";
import { KnowledgeQuestions } from "./KnowledgeQuestions";

// ---------------- 新建卡的草稿（对齐 Anki 的 Draft Autosave 插件） ----------------
// 编辑已有卡片走「关闭即保存」，不需要草稿；只有新建（还没 card id）才定时存草稿，
// 防止复制进代码后误关丢内容。草稿存 localStorage，按笔记类型隔离，带时间戳防老草稿复活。

const DRAFT_PREFIX = "tiku.cardDraft.";
/** 超过 48 小时的草稿视为废弃，不恢复 */
const DRAFT_MAX_AGE_MS = 48 * 60 * 60 * 1000;
/** 用过这么多次的标签算「常用」，在标签区给快捷入口 */
const COMMON_TAG_MIN_COUNT = 5;

interface CardDraft {
  notetypeId: string;
  /** 各字段的 doc JSON，与 card.fields 同构 */
  fields: Record<string, unknown>;
  /** 卡片级配置（选项字母、解析并入答案），跟字段一起存，恢复时不会丢 */
  config?: ChoiceConfig;
  /** 标签也要跟着草稿存：否则关掉再打开，内容回来了标签却没了 */
  tags?: string[];
  savedAt: number;
}

function draftKey(ntId: string): string {
  return DRAFT_PREFIX + ntId;
}

/** 草稿内容统一成 { docs, config, tags }，读写两处共用 */
interface DraftContent {
  docs: Record<string, PMNode>;
  config: ChoiceConfig;
  tags: string[];
}

const DEFAULT_CONFIG: ChoiceConfig = { letters: true, analysisInline: false, shuffle: false };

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
    return {
      docs,
      config: { ...DEFAULT_CONFIG, ...(d.config ?? {}) },
      tags: Array.isArray(d.tags) ? d.tags : [],
    };
  } catch {
    return null;
  }
}

function writeDraft(
  ntId: string,
  docs: Record<string, PMNode>,
  config: ChoiceConfig,
  tags: string[],
): void {
  const fields: Record<string, unknown> = {};
  for (const [k, doc] of Object.entries(docs)) fields[k] = doc.toJSON();
  const d: CardDraft = { notetypeId: ntId, fields, config, tags, savedAt: Date.now() };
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
  ntId: string,
  docs: Record<string, PMNode>,
  cfg: ChoiceConfig,
  tags: string[] = [],
): string {
  return `${ntId}|${docsJson(docs)}|${JSON.stringify(cfg)}|${tags.join("\u0001")}`;
}

interface Props {
  open: boolean;
  notetypes: NotetypeInfo[];
  deckName: string | null;
  /** 全库标签清单，用来在标签区给出「常用标签」快捷选择 */
  tags?: TagStat[];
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

export function NewCardModal({ open, notetypes, deckName, tags: allTags = [], editing, onClose, onSubmit }: Props) {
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
  const tagsRef = useRef<string[]>([]);
  useEffect(() => {
    docsRef.current = docs;
    cfgRef.current = cfg;
    tagsRef.current = cardTags;
  }, [docs, cfg, cardTags]);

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
      snapshotRef.current = contentSignature(editing.notetype_id, next, c, editing.tags ?? []);
    } else {
      const targetNt = ntId || notetypes[0]?.id || "";
      setNtId(targetNt);
      // 新建：恢复同类型草稿（有内容才恢复，空草稿当没有）
      const draft = targetNt ? readDraft(targetNt) : null;
      const restored = draft && Object.values(draft.docs).some((d) => !isDocEmpty(d));
      setDocs(restored ? draft!.docs : {});
      setCfg(restored ? draft!.config : DEFAULT_CONFIG);
      setCardTags(restored ? draft!.tags : []);
      setTagDraft("");
      setTypeNote(null);
    }
  }, [open, editing, notetypes]);

  const current = useMemo(() => notetypes.find((n) => n.id === ntId), [notetypes, ntId]);
  const sortedFields = useMemo(
    () => (current ? [...current.fields].sort((a, b) => a.order - b.order) : []),
    [current],
  );
  /** 预览只摆有内容的字段：填空的解析为空时不再占一块「（空）」 */
  const previewFields = useMemo(
    () => sortedFields.filter((f) => docs[f.name] && !isDocEmpty(docs[f.name])),
    [sortedFields, docs],
  );
  const questions = useMemo(
    () => (current?.type === "KNOWLEDGE" ? readQuestions(cfg) : []),
    [current, cfg],
  );
  /** 常用标签：用过阈值次数的、且这张卡上还没有的，直接点一下就加上 */
  const commonTags = useMemo(
    () =>
      allTags
        .filter((t) => t.count >= COMMON_TAG_MIN_COUNT && !cardTags.includes(t.tag))
        .map((t) => t.tag),
    [allTags, cardTags],
  );

  const setDoc = useCallback((name: string, doc: PMNode) => {
    setDocs((d) => ({ ...d, [name]: doc }));
  }, []);

  const setQuestions = useCallback((next: KnowledgeQuestion[] | ((cur: KnowledgeQuestion[]) => KnowledgeQuestion[])) => {
    setCfg((c) =>
      withQuestions(c, typeof next === "function" ? next(readQuestions(c)) : next) as ChoiceConfig,
    );
  }, []);

  const setQuestionField = useCallback((id: string, name: string, doc: PMNode) => {
    setQuestions((cur) =>
      cur.map((q) => (q.id === id ? { ...q, fields: { ...q.fields, [name]: doc } } : q)),
    );
  }, [setQuestions]);

  const changeQuestionKind = useCallback((id: string, kind: KnowledgeKind) => {
    setQuestions((cur) =>
      cur.map((q) => {
        if (q.id !== id) return q;
        const fields: Record<string, unknown> = {};
        for (const name of KNOWLEDGE_FIELDS[kind]) {
          if (q.fields[name] !== undefined) fields[name] = q.fields[name];
        }
        return { ...q, kind, fields };
      }),
    );
  }, [setQuestions]);

  /**
   * 把剪贴板截图插到第一个字段末尾。图推题在粉笔里截图后，
   * 点一下这里就能直接开始画遮罩，不用「存图 → 找文件 → 插入」。
   */

  /**
   * 换类型：先把同名字段原样留下，其余按字段顺序搬。
   *
   * 以前只按顺序搬：填空「内容 / 解析」换成问答「问题 / 答案 / 解析」时，
   * 旧解析落到「答案」，新「解析」反而是空的——名字明明一样却对不上。
   * 现在同名字段优先，剩下的再按顺序填空位，放不下才明说丢了。
   */
  function changeNotetype(nextId: string) {
    if (nextId === ntId) return;
    const next = notetypes.find((n) => n.id === nextId);
    if (!next) return;
    const nextFields = [...next.fields].sort((a, b) => a.order - b.order).map((f) => f.name);
    const filled = sortedFields
      .map((f) => ({ name: f.name, doc: docs[f.name] }))
      .filter((x): x is { name: string; doc: PMNode } => !!x.doc && !isDocEmpty(x.doc));

    const moved: Record<string, PMNode> = {};
    const used = new Set<number>();
    // 同名字段直接留下：「解析」换到另一种题型还是解析
    nextFields.forEach((name) => {
      const at = filled.findIndex((p, i) => !used.has(i) && p.name === name);
      if (at >= 0) {
        moved[name] = filled[at].doc;
        used.add(at);
      }
    });
    // 剩下的按顺序填空位
    const rest = filled.filter((_, i) => !used.has(i)).map((p) => p.doc);
    const free = nextFields.filter((n) => !moved[n]);
    free.forEach((name, i) => {
      if (rest[i]) moved[name] = rest[i];
    });

    if (!editing) clearDraft(ntId);
    setNtId(nextId);
    setDocs(moved);
    // 附题只在一带多里有意义；离开时丢掉，回来时给一个空数组。
    // 更新函数里直接读旧 cfg，避免连着切两次时拿到过期状态。
    setCfg((c) => {
      const { questions: _old, ...cfgRest } = c;
      return (next.type === "KNOWLEDGE"
        ? withQuestions(cfgRest, readQuestions(c))
        : cfgRest) as ChoiceConfig;
    });
    setError(null);

    const lost = filled.length - Object.keys(moved).length;
    if (lost > 0) {
      setTypeNote(
        `新题型只有 ${nextFields.length} 个字段，最后 ${lost} 段内容没有位置，已丢掉`,
      );
    } else if (filled.length > 0) {
      setTypeNote(`已把内容搬到「${nextFields.filter((n) => moved[n]).join("」「")}」（同名字段保留，其余按顺序）`);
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
      // 标签框里还没回车的文字也要算进来：直接点保存 / Ctrl+Enter 时不会先触发收标签
      const nextTags = mergeTags(cardTags, parseTags(tagDraft));
      await onSubmit(current.id, fields, { ...cfg }, nextTags);
      if (!editing) clearDraft(current.id);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }, [busy, cardTags, cfg, current, docs, editing, onClose, onSubmit, sortedFields, tagDraft]);

  /** Escape / 遮罩：编辑模式 = 保存并关闭；新建模式 = 存草稿后关闭（误关可恢复） */
  const handleDismiss = useCallback(() => {
    // 标签框里还没回车的文字，关闭 / 存草稿时一并算上
    const nextTags = mergeTags(cardTags, parseTags(tagDraft));
    if (!editing) {
      const latest = docsRef.current;
      if (ntId && !Object.values(latest).every((d) => isDocEmpty(d))) {
        writeDraft(ntId, latest, cfgRef.current, nextTags);
      }
      onClose();
      return;
    }
    // 没改动就不重复写库、不弹「卡片已更新」
    if (contentSignature(ntId, docs, cfg, nextTags) === snapshotRef.current) {
      onClose();
      return;
    }
    void submit();
  }, [cfg, editing, docs, ntId, onClose, submit, cardTags, tagDraft]);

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
      writeDraft(ntId, latest, cfgRef.current, tagsRef.current);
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
          <label className="mb-1.5 block text-[12px] text-ink-soft">类型</label>
          <select
            value={ntId}
            onChange={(e) => changeNotetype(e.target.value)}
            title="换题型时同名字段直接保留，其余按字段顺序搬过去；同组的复习进度保留"
            className="w-full rounded-md border border-line bg-paper px-2.5 py-1.5 text-[13px] outline-none focus:border-[#c9c1b5] disabled:opacity-60"
          >
            {notetypes.map((n) => (
              <option key={n.id} value={n.id}>
                {n.name}
              </option>
            ))}
          </select>
          {editing && (
            <p className="mt-2 mb-2 text-[11px] leading-relaxed text-ink-faint">
              可换题型：同名字段直接保留，其余按原顺序搬入；放不下的末尾内容会丢，同一组复习进度保留。
            </p>
          )}
          {typeNote && (
            <p className={`mt-1.5 mb-4 rounded px-2.5 py-1.5 text-[11px] leading-relaxed ${
              typeNote.includes("丢掉")
                ? "bg-accent-soft text-accent"
                : "bg-[#fdf6e8] text-[#8a6a2f]"
            }`}>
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
                  analysis={
                    cfg.analysisInline
                      ? docs["解析"]
                        ? docToMarker(docs["解析"])
                        : ""
                      : ""
                  }
                />
                {!cfg.analysisInline && (
                  <AnalysisBlock
                    source={docs["解析"] ? docToMarker(docs["解析"]) : ""}
                    inline={false}
                  />
                )}
              </div>
            ) : (
              <div className="grid gap-4">
                {previewFields.map((f) => {
                  const doc = docs[f.name];
                  return (
                    <div key={f.name}>
                      <p className="mb-1 text-[11.5px] text-ink-faint">{f.name}</p>
                      <div className="rounded-md border border-line bg-paper px-3 py-2.5">
                        <ContentView
                          source={doc ? docToMarker(doc) : ""}
                          className="text-[14px] leading-[1.8] text-ink"
                        />
                      </div>
                    </div>
                  );
                })}
                {previewFields.length === 0 && (
                  <p className="text-[12px] text-ink-faint">（还没有内容）</p>
                )}
                <KnowledgeQuestions
                  questions={questions}
                  revealed
                  letters={cfg.letters}
                  analysisInline={cfg.analysisInline}
                />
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
                          : current?.type === "KNOWLEDGE"
                            ? "材料正文写在这里：几个小题共用的题干/资料；配题在下方「附题」"
                            : "在这里输入问题…"
                        : "在这里输入答案（可留空）…"
                    }
                  />
                </div>
              ))}
            </div>
          )}

          {!preview && current?.type === "KNOWLEDGE" && (
            <section className="mt-4 grid gap-2" data-knowledge-editor>
              <div className="flex items-center justify-between gap-2">
                <label className="text-[12px] text-ink-soft">附题（可留空）</label>
                <button
                  onClick={() =>
                    setQuestions((cur) => [
                      ...cur,
                      newQuestion(cur[cur.length - 1]?.kind ?? "CHOICE"),
                    ])
                  }
                  className="flex items-center gap-1 rounded-md border border-line px-2 py-1 text-[11.5px] text-ink-soft transition hover:border-[#d8cfc2] hover:text-ink"
                >
                  <Plus size={11} strokeWidth={2} />
                  加一道题
                </button>
              </div>

              {questions.length === 0 && (
                <p className="rounded-md border border-dashed border-line px-2.5 py-2 text-[11.5px] leading-relaxed text-ink-faint">
                  这张卡可以只写内容。要配题就点「加一道题」，选择题 / 填空 / 问答都行。
                </p>
              )}

              {questions.map((q, i) => (
                <div
                  key={q.id}
                  className="grid gap-2 rounded-lg border border-line bg-paper p-2.5"
                  data-knowledge-question={i}
                >
                  <div className="flex items-center gap-2">
                    <span className="grid h-4 w-4 place-items-center rounded-full bg-ink/85 text-[10px] leading-none text-paper">
                      {i + 1}
                    </span>
                    <select
                      value={q.kind}
                      onChange={(e) => changeQuestionKind(q.id, e.target.value as KnowledgeKind)}
                      className="rounded border border-line bg-surface px-1.5 py-0.5 text-[11.5px] outline-none focus:border-[#c9c1b5]"
                    >
                      {(Object.keys(KNOWLEDGE_LABELS) as KnowledgeKind[]).map((kind) => (
                        <option key={kind} value={kind}>
                          {KNOWLEDGE_LABELS[kind]}
                        </option>
                      ))}
                    </select>
                    <button
                      onClick={() => setQuestions((cur) => cur.filter((x) => x.id !== q.id))}
                      title="删掉这道题"
                      className="ml-auto grid h-5 w-5 place-items-center rounded text-ink-faint transition hover:bg-accent-soft hover:text-accent"
                    >
                      <Trash2 size={11} strokeWidth={1.8} />
                    </button>
                  </div>
                  {KNOWLEDGE_FIELDS[q.kind].map((name, fi) => (
                    <div key={name}>
                      <label className="mb-0.5 block text-[11.5px] text-ink-soft">{name}</label>
                      <FieldEditor
                        doc={q.fields[name] ? valueToDoc(q.fields[name]) : null}
                        onChange={(doc) => setQuestionField(q.id, name, doc)}
                        onSave={() => void submit()}
                        onError={setError}
                        allowCloze={q.kind === "CLOZE" && name === "内容"}
                        placeholder={
                          q.kind === "CHOICE" && name === "选项"
                            ? "一行一个选项…"
                            : fi === 0
                              ? "在这里输入…"
                              : "可留空"
                        }
                      />
                    </div>
                  ))}
                </div>
              ))}
            </section>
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
              {commonTags.length > 0 && (
                <div className="mt-1.5 flex flex-wrap items-center gap-1">
                  <span className="text-[11px] text-ink-faint">常用</span>
                  {commonTags.map((t) => (
                    <button
                      key={t}
                      type="button"
                      onClick={() => setCardTags((ts) => mergeTags(ts, [t]))}
                      title={`加上 #${t}`}
                      data-common-tag={t}
                      className="rounded border border-line px-1.5 py-0.5 text-[11px] text-ink-soft transition hover:border-[#d8cfc2] hover:text-ink"
                    >
                      #{t}
                    </button>
                  ))}
                </div>
              )}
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
              {(current?.type === "CHOICE" || current?.type === "KNOWLEDGE") && (
                <label className="flex items-center gap-2 text-[11.5px] text-ink-soft">
                  <input
                    type="checkbox"
                    checked={cfg.shuffle}
                    onChange={(e) => setCfg((c) => ({ ...c, shuffle: e.target.checked }))}
                    className="accent-ink"
                  />
                  本卡强制乱序
                  <span className="text-ink-faint">（全局开关在设置里，可按卡组设范围）</span>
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
