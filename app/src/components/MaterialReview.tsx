/**
 * 材料模式做题（粉笔式一带多）。
 *
 * 进入条件由外层判断：KNOWLEDGE 卡「内容」非空且带附题。
 * 两栏布局——左栏材料（宽屏常驻可滚动，窄屏折叠），右栏逐题作答：
 *   quiz   做题——选中 → 提交 → 下一题，全部提交完由上层统一出答案；
 *   recite 背题——选一个立即出对错和解析；
 * 评分仍是整卡一评：全部提交完调 onAllAnswered()，上层亮评分栏。
 * 整卡翻面在材料模式下被上层禁用，作答流程自己驱动 reveal。
 */

import clsx from "clsx";
import { Check, X } from "lucide-react";
import { useCallback, useMemo, useState } from "react";
import type { ChoiceData } from "../lib/choice";
import { analysisOf, parseChoice, shuffleOptions } from "../lib/choice";
import { useMaterialMode } from "../lib/prefs";
import { hideClozeAnswers, questionMarkers, type KnowledgeQuestion } from "../lib/knowledge";
import { AnalysisBlock } from "./AnalysisBlock";
import { ContentView } from "./ContentView";
import { DraftPad } from "./DraftPad";

interface Props {
  /** 当前卡 id：有就显示草稿板，并按它单独存 localStorage */
  cardId?: string;
  /** 材料正文（标记串），来自 KNOWLEDGE 的「内容」 */
  material: string;
  questions: KnowledgeQuestion[];
  /** 上层翻面状态：做题模式全部提交完置 true，整卷出答案 */
  revealed: boolean;
  /** 全部小题提交完，请上层亮评分栏 */
  onAllAnswered: () => void;
  letters?: boolean;
  analysisInline?: boolean;
  shuffle?: boolean;
  className?: string;
}

/** 单题判分结果：对 / 错 / 答案不是选项字母型（无法自动判） */
type Verdict = "right" | "wrong" | "manual";

export function MaterialReview({
  cardId,
  material,
  questions,
  revealed,
  onAllAnswered,
  letters = true,
  analysisInline = true,
  shuffle = false,
  className = "",
}: Props) {
  const mode = useMaterialMode();
  /** 当前题号（右栏一次只聚焦一道） */
  const [cur, setCur] = useState(0);
  /** 每题选中的字母（CHOICE） */
  const [picked, setPicked] = useState<Record<string, string[]>>({});
  /** 已提交的题 id */
  const [done, setDone] = useState<Set<string>>(new Set());
  /** 窄屏材料折叠（宽屏常由 CSS 常显） */
  const [matOpen, setMatOpen] = useState(false);

  const parsed = useMemo(
    () =>
      questions.map((q) => {
        const markers = questionMarkers(q);
        const data = q.kind === "CHOICE" ? parseChoice(markers) : null;
        return {
          q,
          markers,
          choice: data && shuffle ? { ...data, options: shuffleOptions(data.options) } : data,
        };
      }),
    [questions, shuffle],
  );

  const total = parsed.length;
  const allDone = done.size >= total;

  const goPrev = useCallback(() => setCur((i) => Math.max(0, i - 1)), []);
  const goNext = useCallback(() => setCur((i) => Math.min(total - 1, i + 1)), [total]);

  /** 单题是否已出答案：做题模式等整卷翻面；背题模式提交即出 */
  const revealedQ = (id: string) => revealed || (mode === "recite" && done.has(id));

  const verdictOf = (choice: ChoiceData, id: string): Verdict => {
    const mine = picked[id] ?? [];
    if (!choice.correct.size || mine.length === 0) return "manual";
    const a = [...mine].sort().join("");
    const b = [...choice.correct].sort().join("");
    return a === b ? "right" : "wrong";
  };

  const togglePick = (id: string, letter: string) => {
    setPicked((p) => {
      const cur0 = p[id] ?? [];
      const next = cur0.includes(letter) ? cur0.filter((l) => l !== letter) : [...cur0, letter];
      return { ...p, [id]: next };
    });
  };

  /**
   * 记为已提交。quiz 模式提交后自动跳到最近一道没答的题；
   * recite 模式揭示后停在原地，让用户把解析看完。
   */
  const markDone = (id: string, advance: boolean) => {
    if (done.has(id)) return;
    const next = new Set(done);
    next.add(id);
    setDone(next);
    if (next.size >= total) {
      onAllAnswered();
      return;
    }
    if (!advance) return;
    const idx = parsed.findIndex(({ q }) => !next.has(q.id));
    if (idx >= 0) setCur(idx);
  };

  /** 背题模式：点选项立即判。多选题第一下就揭示，接受这个简化 */
  const pickLetter = (id: string, letter: string) => {
    if (mode === "recite") {
      setPicked((p) => ({ ...p, [id]: [letter] }));
      markDone(id, false);
      return;
    }
    togglePick(id, letter);
  };

  const submitCurrent = () => {
    const item = parsed[cur];
    if (!item) return;
    if (item.choice && (picked[item.q.id] ?? []).length === 0) return;
    markDone(item.q.id, true);
  };

  if (total === 0) return null;

  const item = parsed[Math.min(cur, total - 1)];
  const qRevealed = revealedQ(item.q.id);
  const qDone = done.has(item.q.id);
  const mine = picked[item.q.id] ?? [];
  const verdict = item.choice ? verdictOf(item.choice, item.q.id) : "manual";
  const analysis = analysisOf(item.markers);
  const hasPrev = cur > 0;
  const hasNext = cur < total - 1;

  return (
    <div className={clsx("mt-4 grid gap-4 min-[980px]:grid-cols-[minmax(0,5fr)_minmax(0,6fr)]", className)}>
      {/* ---------------- 左栏：材料 ---------------- */}
      <aside className={clsx(matOpen ? "block" : "hidden", "min-[980px]:block")} data-material-pane>
        <div className="rounded-lg border border-line bg-paper px-3.5 py-3 min-[980px]:sticky min-[980px]:top-2 min-[980px]:max-h-[calc(100vh-140px)] min-[980px]:overflow-y-auto">
          <div className="mb-1.5 flex items-center gap-2 text-[11px] tracking-wide text-ink-faint">
            <span>材料</span>
            {cardId && (
              <DraftPad
                cardId={cardId}
                cur={cur}
                total={total}
                onPrev={goPrev}
                onNext={goNext}
                className="ml-auto"
              />
            )}
          </div>
          <ContentView
            source={material}
            className="text-[14px] leading-[1.85] text-ink"
            placeholder="（这张卡没有材料正文）"
          />
        </div>
      </aside>

      {/* ---------------- 右栏：逐题作答 ---------------- */}
      <section data-material-questions>
        {/* 窄屏才出现的材料折叠开关 */}
        <button
          onClick={() => setMatOpen((o) => !o)}
          className="mb-2 w-full rounded-md border border-line bg-surface py-1.5 text-[11.5px] text-ink-soft transition hover:border-[#d8cfc2] hover:text-ink min-[980px]:hidden"
        >
          {matOpen ? "收起材料" : "查看材料"}
        </button>

        {/* 题号导航 */}
        <div className="mb-2.5 flex items-center gap-1.5" data-material-pills>
          {parsed.map(({ q }, i) => {
            const isDone = done.has(q.id);
            const v = q.kind === "CHOICE" && isDone ? verdictOf(parsed[i].choice!, q.id) : "manual";
            return (
              <button
                key={q.id}
                data-material-pill={i}
                onClick={() => setCur(i)}
                title={`第 ${i + 1} 题`}
                className={clsx(
                  "grid h-6 w-6 place-items-center rounded-full border text-[11px] font-medium tabular-nums transition",
                  i === cur
                    ? "border-ink bg-ink text-paper"
                    : isDone && revealedQ(q.id)
                      ? v === "right"
                        ? "border-[#a7c9bc] bg-[#eaf3ef] text-[#27564a]"
                        : v === "wrong"
                          ? "border-[#d8a89a] bg-[#f9ece7] text-[#8c4a34]"
                          : "border-line bg-surface text-ink-soft"
                      : isDone
                        ? "border-ink/40 bg-surface text-ink-mid"
                        : "border-line bg-surface text-ink-faint hover:border-[#d8cfc2]",
                )}
              >
                {i + 1}
              </button>
            );
          })}
          <span className="ml-1 text-[11px] tabular-nums text-ink-faint">
            {done.size} / {total} 已提交
          </span>
        </div>

        {/* 当前题 */}
        <div className="rounded-lg border border-line bg-paper px-3.5 py-3" data-material-question={cur}>
          <ContentView
            source={
              item.q.kind === "CLOZE"
                ? qRevealed
                  ? item.markers["内容"]
                  : hideClozeAnswers(item.markers["内容"])
                : item.q.kind === "QA"
                  ? item.markers["问题"]
                  : item.markers["题干"]
            }
            reveal={item.q.kind === "CLOZE" && qRevealed}
            className="text-[14px] leading-[1.85] text-ink"
            placeholder={
              item.q.kind === "CLOZE"
                ? "（还没有填空内容）"
                : item.q.kind === "QA"
                  ? "（还没有问题）"
                  : "（还没有题干）"
            }
          />

          {/* 选择题选项：未揭示可点选，揭示后对错高亮 */}
          {item.choice && item.choice.options.length > 0 && (
            <ol className="mt-2 grid gap-1">
              {item.choice.options.map((o) => {
                const right = qRevealed && item.choice!.correct.has(o.letter);
                const wrongPick = qRevealed && !right && mine.includes(o.letter);
                const sel = !qRevealed && mine.includes(o.letter);
                return (
                  <li key={o.letter}>
                    <button
                      data-material-option={o.letter}
                      disabled={qRevealed || qDone}
                      onClick={() => pickLetter(item.q.id, o.letter)}
                      className={clsx(
                        "flex w-full items-start gap-2.5 rounded-md px-2.5 py-[0.3rem] text-left transition-colors",
                        right && "bg-[#eaf3ef] ring-1 ring-[#a7c9bc]",
                        wrongPick && "bg-[#f9ece7] ring-1 ring-[#d8a89a]",
                        sel && "bg-accent-soft ring-1 ring-accent/40",
                        !right && !wrongPick && !sel && !qDone && "hover:bg-black/[0.035]",
                      )}
                    >
                      {letters && (
                        <span
                          className={clsx(
                            "mt-[0.2em] grid h-5 w-5 shrink-0 place-items-center rounded-full border text-[12px] font-semibold leading-none tabular-nums",
                            right
                              ? "border-[#7fb2a0] text-[#27564a]"
                              : wrongPick
                                ? "border-[#c98d76] text-[#8c4a34]"
                                : sel
                                  ? "border-accent text-accent"
                                  : "border-ink-faint/70 text-ink-soft",
                          )}
                        >
                          {o.letter}
                        </span>
                      )}
                      <ContentView
                        source={o.text}
                        className={clsx(
                          "min-w-0 flex-1 text-[14px] leading-[1.8]",
                          right ? "text-[#2f5a50]" : wrongPick ? "text-[#8c4a34]" : "text-ink",
                        )}
                      />
                      {right && (
                        <Check size={13} strokeWidth={2.4} className="mt-[0.45em] shrink-0 text-[#3f7a68]" />
                      )}
                      {wrongPick && (
                        <X size={13} strokeWidth={2.4} className="mt-[0.45em] shrink-0 text-[#a85d41]" />
                      )}
                    </button>
                  </li>
                );
              })}
            </ol>
          )}

          {/* 揭示后的答案框与解析 */}
          {qRevealed && (
            <>
              {item.choice && (item.choice.answerText || (!analysisInline && analysis)) && (
                <div className="mt-2 rounded-md border border-[#e3d8c8] bg-[#fbf7f1] px-3 py-1.5">
                  <div className="flex items-baseline gap-2.5">
                    {verdict !== "manual" && (
                      <span
                        className={clsx(
                          "shrink-0 rounded px-1.5 py-0.5 text-[10.5px] font-medium",
                          verdict === "right"
                            ? "bg-[#eaf3ef] text-[#27564a]"
                            : "bg-[#f9ece7] text-[#8c4a34]",
                        )}
                      >
                        {verdict === "right" ? "答对" : "答错"}
                      </span>
                    )}
                    {item.choice.answerText && (
                      <>
                        <span className="shrink-0 text-[11px] tracking-wide text-[#8a6b4f]">答案</span>
                        <span className="min-w-0 flex-1 text-[14px] leading-[1.7] text-ink">
                          {item.choice.answerText}
                        </span>
                      </>
                    )}
                  </div>
                  {analysisInline && analysis && (
                    <div className="mt-1.5 border-t border-[#eadfce] pt-1.5">
                      <ContentView source={analysis} className="text-[12.5px] leading-[1.75] text-ink-soft" />
                    </div>
                  )}
                </div>
              )}
              {item.choice && !analysisInline && analysis && (
                <div className="mt-2">
                  <AnalysisBlock source={analysis} />
                </div>
              )}
              {item.q.kind !== "CHOICE" && (
                <>
                  {item.q.kind === "QA" && (
                    <>
                      <div className="my-2 h-px bg-line" />
                      <ContentView
                        source={item.markers["答案"]}
                        className="text-[14px] leading-[1.85] text-ink-mid"
                        placeholder="（还没有答案）"
                      />
                    </>
                  )}
                  <AnalysisBlock source={analysis} inline={analysisInline} />
                </>
              )}
            </>
          )}

          {/* 操作区：提交 / 上一题 / 下一题 */}
          <div className="mt-3 flex items-center gap-2">
            <button
              onClick={goPrev}
              disabled={!hasPrev}
              className="rounded-md border border-line px-3 py-1.5 text-[12px] text-ink-soft transition hover:border-[#d8cfc2] hover:text-ink disabled:opacity-40"
            >
              上一题
            </button>
            {!qRevealed && (
              <button
                onClick={submitCurrent}
                disabled={item.choice !== null && mine.length === 0}
                data-material-submit
                className="flex-1 rounded-md bg-ink py-1.5 text-[12px] text-paper transition hover:bg-ink-mid disabled:opacity-40"
              >
                {mode === "recite"
                  ? item.choice
                    ? "点选项看对错"
                    : "显示答案"
                  : cur === total - 1
                    ? "提交并完成"
                    : "提交并下一题"}
              </button>
            )}
            {qRevealed && !allDone && (
              <button
                onClick={goNext}
                disabled={!hasNext}
                className="flex-1 rounded-md bg-ink py-1.5 text-[12px] text-paper transition hover:bg-ink-mid disabled:opacity-40"
              >
                下一题
              </button>
            )}
            {allDone && (
              <p className="flex-1 text-center text-[11.5px] text-ink-faint">
                {revealed ? "全部完成，在下方评分" : "全部提交，即将出答案…"}
              </p>
            )}
            {!qRevealed && !qDone && item.choice && mode === "quiz" && mine.length > 1 && (
              <span className="shrink-0 text-[11px] text-ink-faint">多选</span>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
