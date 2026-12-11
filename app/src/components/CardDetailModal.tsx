import { useEffect, useMemo } from "react";
import { Pencil, Play, X } from "lucide-react";
import { analysisOf, fieldToMarker, parseChoice, readConfig, shuffleOptions } from "../lib/choice";
import { docToMarker, isDocEmpty, valueToDoc } from "../editor/serialize";
import { readQuestions } from "../lib/knowledge";
import { resolveShuffle, useShuffleScope } from "../lib/prefs";
import type { CardSummary, NotetypeInfo } from "../types";
import { AnalysisBlock } from "./AnalysisBlock";
import { ChoiceView } from "./ChoiceView";
import { ContentView } from "./ContentView";
import { KnowledgeQuestions } from "./KnowledgeQuestions";

interface Props {
  card: CardSummary | null;
  notetypes: NotetypeInfo[];
  onClose: () => void;
  onEdit: (card: CardSummary) => void;
  onPractice: (card: CardSummary) => void;
  /** 点标签上的 × 立刻摘掉这个标签（不用进编辑器） */
  onRemoveTag?: (card: CardSummary, tag: string) => void;
}

const typeTone: Record<string, string> = {
  QA: "bg-[#eef2f7] text-[#5a7184]",
  NOTE: "bg-[#f2f0ec] text-[#6f6a60]",
  CHOICE: "bg-[#f3eef7] text-[#6d5a80]",
  CLOZE: "bg-[#eef4f2] text-[#4c7a6f]",
  KNOWLEDGE: "bg-[#f5f1e9] text-[#7c6a4f]",
};

/**
 * 点卡片打开的查看界面。
 *
 * 只读：把每个字段按最终效果渲染出来（公式、图片、填空都在），
 * 要改就点右上角「编辑」进编辑器。复习是另一个入口（右键或底部的「练习」）。
 */
export function CardDetailModal({
  card,
  notetypes,
  onClose,
  onEdit,
  onPractice,
  onRemoveTag,
}: Props) {
  // 字段顺序按模板来；模板里没有的键（旧数据）接在后面
  const fields = useMemo(() => {
    if (!card) return [];
    const nt = notetypes.find((n) => n.id === card.notetype_id);
    const order = [...(nt?.fields ?? [])].sort((a, b) => a.order - b.order).map((f) => f.name);
    const keys = Object.keys(card.fields ?? {});
    const names = [...order.filter((k) => keys.includes(k)), ...keys.filter((k) => !order.includes(k))];
    return names.flatMap((name) => {
      // 空解析不占一块区域；其它字段仍显示空占位，方便一眼看到缺了什么
      if (name === "解析" && isDocEmpty(valueToDoc(card.fields?.[name]))) return [];
      return [{ name, marker: docToMarker(valueToDoc(card.fields?.[name])) }];
    });
  }, [card, notetypes]);

  // 选择题不按字段逐条列：题干、选项、答案、解析排成一张题的样子
  const cfg = useMemo(() => readConfig(card?.config), [card]);
  const shufflePref = useShuffleScope();
  const shuffleOn = resolveShuffle(shufflePref, cfg.shuffle, card?.deck_id);
  const choice = useMemo(() => {
    if (!card || card.notetype_type !== "CHOICE") return null;
    const data = parseChoice(card.fields);
    return shuffleOn ? { ...data, options: shuffleOptions(data.options) } : data;
  }, [card, shuffleOn]);
  const questions = useMemo(
    () => (card?.notetype_type === "KNOWLEDGE" ? readQuestions(card.config) : []),
    [card],
  );
  const analysis = useMemo(() => analysisOf(card?.fields), [card]);

  useEffect(() => {
    if (!card) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [card, onClose]);

  if (!card) return null;

  return (
    <div
      className="fixed inset-0 z-50 grid place-items-center bg-black/25 p-4"
      onClick={onClose}
    >
      <div
        className="flex max-h-[88vh] w-full max-w-2xl flex-col rounded-xl border border-line bg-surface shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="flex items-start gap-3 border-b border-line px-5 py-3.5">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span
                className={`rounded px-1.5 py-0.5 text-[11px] tracking-wide ${
                  typeTone[card.notetype_type] ?? "bg-[#f2f0ec] text-[#6f6a60]"
                }`}
              >
                {card.notetype_name}
              </span>
              {card.tags.map((t) => (
                <span
                  key={t}
                  data-detail-tag={t}
                  className="group/tag flex items-center gap-0.5 rounded bg-black/[0.035] py-0.5 pl-1.5 pr-1 text-[11px] text-ink-soft"
                >
                  #{t}
                  {onRemoveTag && (
                    <button
                      onClick={() => onRemoveTag(card, t)}
                      title={`摘掉 #${t}`}
                      className="grid h-3.5 w-3.5 place-items-center rounded-full text-ink-faint transition hover:bg-accent-soft hover:text-accent"
                    >
                      <X size={9} strokeWidth={2.6} />
                    </button>
                  )}
                </span>
              ))}
            </div>
          </div>
          <button
            onClick={() => onEdit(card)}
            className="flex shrink-0 items-center gap-1.5 rounded-md bg-ink px-3 py-1.5 text-[12px] text-paper transition hover:bg-ink-mid"
          >
            <Pencil size={13} strokeWidth={1.8} />
            编辑
          </button>
          <button
            onClick={onClose}
            title="关闭（Esc）"
            className="grid h-7 w-7 shrink-0 place-items-center rounded-md text-ink-soft transition hover:bg-black/[0.04]"
          >
            <X size={15} strokeWidth={1.8} />
          </button>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {choice ? (
            <div className="grid gap-3">
              <ContentView
                source={fieldToMarker(card.fields?.["题干"])}
                className="text-[15px] leading-[1.85] text-ink"
                placeholder="（这张卡还没有题干）"
              />
              <ChoiceView
                options={choice.options}
                answerText={choice.answerText}
                correct={choice.correct}
                letters={cfg.letters}
                analysis={cfg.analysisInline ? analysis : ""}
              />
              {!cfg.analysisInline && (
                <AnalysisBlock source={analysis} inline={false} />
              )}
            </div>
          ) : (
            <div className="grid gap-5">
              {fields.map((f) => (
                <section key={f.name}>
                  <p className="mb-1.5 text-[11.5px] tracking-wide text-ink-faint">{f.name}</p>
                  <ContentView
                    source={f.marker}
                    className="text-[14.5px] leading-[1.85] text-ink"
                    placeholder="（这个字段是空的）"
                  />
                </section>
              ))}
              <KnowledgeQuestions
                questions={questions}
                revealed
                letters={cfg.letters}
                analysisInline={cfg.analysisInline}
                shuffle={shuffleOn}
              />
            </div>
          )}
        </div>

        <footer className="flex items-center justify-between border-t border-line px-5 py-3">
          <span className="text-[11.5px] text-ink-faint">Esc 关闭 · 编辑后按 Ctrl + Enter 保存</span>
          <button
            onClick={() => onPractice(card)}
            className="flex items-center gap-1.5 rounded-md border border-line px-3 py-1.5 text-[12px] text-ink-soft transition hover:border-[#d8cfc2] hover:text-ink"
          >
            <Play size={12} strokeWidth={2.2} fill="currentColor" />
            立即练习
          </button>
        </footer>
      </div>
    </div>
  );
}
