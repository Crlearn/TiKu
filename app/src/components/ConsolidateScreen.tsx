import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { ArrowLeft, BookOpen, Check, Layers, RotateCcw } from "lucide-react";
import { api } from "../api";
import { analysisOf, parseChoice, readConfig, shuffleOptions } from "../lib/choice";
import { readQuestions } from "../lib/knowledge";
import {
  resolveShuffle,
  setMaterialMode,
  useMaterialMode,
  useShuffleScope,
} from "../lib/prefs";
import type { ConsolidateItem, ConsolidateSettings, TagStat } from "../types";
import { AnalysisBlock } from "./AnalysisBlock";
import { ChoiceView } from "./ChoiceView";
import { ContentView } from "./ContentView";
import { KnowledgeQuestions } from "./KnowledgeQuestions";
import { MaterialReview } from "./MaterialReview";
import { TagQuizPicker } from "./TagQuizPicker";
import { timedItemOf, TimeReport, type TimedItem } from "./TimeReport";
import { TimerWidget } from "./TimerWidget";

/** 正面只摆选项、不标答案；空集合交给 ChoiceView 表示「还没揭晓」 */
const NO_CORRECT = new Set<string>();

interface Props {
  /** null = 全库 */
  deckId: string | null;
  deckName: string | null;
  settings: ConsolidateSettings;
  /** 全库标签目录，供结束页「举一反三」选考点 */
  tags?: TagStat[];
  /** 结束页选标签后按该标签新开一轮 */
  onTagQuiz?: (tag: string, count: number) => void;
  onExit: () => void;
}

const typeTone: Record<string, string> = {
  QA: "bg-[#eef2f7] text-[#5a7184]",
  NOTE: "bg-[#f2f0ec] text-[#6f6a60]",
  CHOICE: "bg-[#f3eef7] text-[#6d5a80]",
  CLOZE: "bg-[#eef4f2] text-[#4c7a6f]",
  KNOWLEDGE: "bg-[#f5f1e9] text-[#7c6a4f]",
};

/** 最多滚动 3 轮，防死循环（计划书 3.8 固定值） */
const MAX_ROUNDS = 3;

interface Session {
  /** 队首即当前要出的题 */
  queue: ConsolidateItem[];
  /** 本轮一共要出多少 */
  roundSize: number;
  /** 本轮已出多少 */
  done: number;
  round: number;
  /** 每个单元的连续答对次数，key = cardId:gid */
  streak: Record<string, number>;
  /** 本次会话从队列里清掉的单元数 */
  cleared: number;
  finished: boolean;
  /** 是否因为 3 轮上限而结束（还有剩余） */
  exhausted: boolean;
}

type Action =
  | { type: "load"; items: ConsolidateItem[] }
  | { type: "answer"; key: string; correct: boolean; require: number };

const EMPTY: Session = {
  queue: [],
  roundSize: 0,
  done: 0,
  round: 1,
  streak: {},
  cleared: 0,
  finished: true,
  exhausted: false,
};

const keyOf = (it: ConsolidateItem) => `${it.card_id}:${it.template_ord}:${it.cloze_gid}`;

/**
 * 会话推进是纯逻辑，单独抽成 reducer：答对移出队尾、答错留队尾，
 * 一轮出满 `roundSize` 个后进入下一轮，3 轮封顶。
 */
export function consolidateReducer(st: Session, a: Action): Session {
  if (a.type === "load") {
    return {
      ...EMPTY,
      queue: a.items,
      roundSize: a.items.length,
      finished: a.items.length === 0,
    };
  }

  if (st.finished || st.queue.length === 0) return st;

  const cur = st.queue[0];
  const rest = st.queue.slice(1);
  const streak = a.correct ? (st.streak[a.key] ?? 0) + 1 : 0;
  const leaves = a.correct && streak >= a.require;

  const queue = leaves ? rest : [...rest, cur];
  const done = st.done + 1;
  let { round, roundSize } = st;
  let doneNext = done;
  let finished = false;
  let exhausted = false;

  if (done >= roundSize) {
    if (queue.length === 0) {
      finished = true;
    } else if (round >= MAX_ROUNDS) {
      finished = true;
      exhausted = true;
    } else {
      round += 1;
      roundSize = queue.length;
      doneNext = 0;
    }
  }

  return {
    queue,
    roundSize,
    done: doneNext,
    round,
    streak: { ...st.streak, [a.key]: streak },
    cleared: st.cleared + (leaves ? 1 : 0),
    finished,
    exhausted,
  };
}

export function ConsolidateScreen({
  deckId,
  deckName,
  settings,
  tags = [],
  onTagQuiz,
  onExit,
}: Props) {
  const [session, dispatch] = useReducer(consolidateReducer, EMPTY);
  const [loaded, setLoaded] = useState(false);
  const [revealed, setRevealed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [remaining, setRemaining] = useState(0);
  /** 本轮每次作答的用时清单，巩固可能同一题滚多轮 */
  const [timed, setTimed] = useState<TimedItem[]>([]);
  /** 结束页举一反三：null = 不弹，数字 = 重开一轮抽几题 */
  const [restartPicker, setRestartPicker] = useState<number | null>(null);

  const shownAt = useRef(Date.now());
  /** 计时器与换题共用同一时刻，读数跟着题走 */
  const [questionStart, setQuestionStart] = useState(() => Date.now());
  const resetClock = useCallback(() => {
    shownAt.current = Date.now();
    setQuestionStart(shownAt.current);
  }, []);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const items = await api.consolidateQueue(deckId);
        if (!alive) return;
        dispatch({ type: "load", items });
        setRemaining(items.length);
        setLoaded(true);
        resetClock();
      } catch (e) {
        if (alive) {
          setError(String(e));
          setLoaded(true);
        }
      }
    })();
    return () => {
      alive = false;
    };
  }, [deckId, resetClock]);

  const card = session.queue[0] ?? null;
  const total = session.roundSize;

  // 与复习页同一套：选择题读字段排选项，其它类型走模板串
  const cfg = useMemo(() => readConfig(card?.config), [card]);
  const shufflePref = useShuffleScope();
  const shuffleOn = resolveShuffle(shufflePref, cfg.shuffle, card?.deck_id);
  const choice = useMemo(() => {
    if (!card || card.notetype_type !== "CHOICE") return null;
    const data = parseChoice(card.fields);
    return shuffleOn ? { ...data, options: shuffleOptions(data.options) } : data;
  }, [card, shuffleOn]);
  const analysis = useMemo(() => analysisOf(card?.fields), [card]);
  const knowledgeQuestions = useMemo(
    () => (card?.notetype_type === "KNOWLEDGE" ? readQuestions(card.config) : []),
    [card],
  );
  /** 材料模式判定与复习页同一套：KNOWLEDGE + 内容非空 + 带附题 */
  const materialActive =
    card?.notetype_type === "KNOWLEDGE" &&
    knowledgeQuestions.length > 0 &&
    (card.front ?? "").trim().length > 0;
  const materialMode = useMaterialMode();

  const answer = useCallback(
    async (correct: boolean) => {
      if (!card || busy) return;
      setBusy(true);
      const elapsed = Date.now() - shownAt.current;
      setRevealed(false);
      try {
        if (correct) {
          // 答错不改库，不必往返一次
          await api.consolidateResult(
            card.card_id,
            card.cloze_gid,
            true,
            card.template_ord,
          );
        }
        dispatch({
          type: "answer",
          key: keyOf(card),
          correct,
          require: settings.require_streak,
        });
        setRemaining((n) => (correct ? Math.max(0, n - 1) : n));
        const rec = timedItemOf(
          card,
          elapsed,
          `${keyOf(card)}#${session.round}-${session.done}`,
          session.round,
        );
        if (rec) setTimed((prev) => [...prev, rec]);
        resetClock();
      } catch (e) {
        setError(String(e));
      } finally {
        setBusy(false);
      }
    },
    [card, busy, settings.require_streak, resetClock, session.round, session.done],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onExit();
        return;
      }
      if (session.finished || !card) return;
      // 材料模式禁用整卡翻面：reveal 由逐题作答驱动，空格/数字键不插手
      if (materialActive && !revealed) return;
      if (e.key === " " || e.key === "Enter") {
        e.preventDefault();
        setRevealed(true);
        return;
      }
      if (!revealed) {
        if (e.key === "1" || e.key === "2") {
          e.preventDefault();
          setRevealed(true);
        }
        return;
      }
      if (e.key === "1") {
        e.preventDefault();
        void answer(false);
      } else if (e.key === "2") {
        e.preventDefault();
        void answer(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [card, revealed, session.finished, answer, onExit, materialActive]);

  const sceneName = deckName ?? "全部卡片";

  if (error) {
    return (
      <div className="grid h-full place-items-center bg-paper p-6">
        <div className="max-w-md rounded-lg border border-line bg-surface p-5">
          <p className="mb-2 text-[13px] font-medium text-accent">错题巩固出错</p>
          <p className="mb-4 break-all text-[12px] leading-relaxed text-ink-soft">{error}</p>
          <button
            onClick={onExit}
            className="rounded-md bg-ink px-3 py-1.5 text-[12px] text-paper"
          >
            返回卡片列表
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col bg-paper">
      <header className="shrink-0 border-b border-line">
        <div className="flex items-center gap-3 px-4 py-3 min-[900px]:px-6">
          <button
            onClick={onExit}
            title="退出巩固（Esc）"
            className="grid h-8 w-8 shrink-0 place-items-center rounded-md text-ink-soft transition hover:bg-black/[0.04]"
          >
            <ArrowLeft size={17} strokeWidth={1.8} />
          </button>
          <div className="min-w-0 flex-1">
            <p className="truncate text-[13px] font-medium text-ink">
              错题巩固
              <span className="ml-2 font-normal text-ink-faint">{sceneName}</span>
            </p>
            <p className="text-[11.5px] text-ink-faint">
              {!loaded
                ? "正在准备错题…"
                : session.finished
                  ? "巩固结束"
                  : `第 ${session.round} / ${MAX_ROUNDS} 轮 · 队里还剩 ${session.queue.length} 题`}
            </p>
          </div>
          {materialActive && !session.finished && (
            <button
              data-material-mode
              onClick={() => setMaterialMode(materialMode === "quiz" ? "recite" : "quiz")}
              title="做题模式：全部答完出答案；背题模式：选一个立即出对错。全局生效，点一下切换"
              className="flex shrink-0 items-center gap-1 rounded border border-line px-2 py-1 text-[11px] text-ink-soft transition hover:border-[#d8cfc2] hover:text-ink"
            >
              <BookOpen size={12} strokeWidth={1.8} />
              {materialMode === "quiz" ? "做题" : "背题"}
            </button>
          )}
          <TimerWidget
            startedAt={questionStart}
            active={loaded && !session.finished}
            notetypeType={card?.notetype_type}
            notetypeName={card?.notetype_name}
          />
          <p className="shrink-0 text-[12px] tabular-nums text-ink-mid">
            {session.finished ? total : session.done + 1}
            <span className="text-ink-faint"> / {total}</span>
          </p>
        </div>
        <div className="h-[2px] bg-line/60">
          <div
            className="h-full bg-[#8a6b4f] transition-[width] duration-300"
            style={{ width: `${total > 0 ? (session.done / total) * 100 : 0}%` }}
          />
        </div>
      </header>

      {!loaded ? null : session.finished ? (
        <div className="grid min-h-0 flex-1 place-items-center px-6 py-10">
          <div className="w-full max-w-[420px] text-center">
            <div className="mx-auto mb-4 grid h-14 w-14 place-items-center rounded-full bg-accent-soft">
              <Check size={26} strokeWidth={1.6} className="text-accent" />
            </div>
            <p className="text-[15px] font-medium text-ink">
              {total === 0
                ? "没有待巩固的错题"
                : session.exhausted
                  ? `滚满 ${MAX_ROUNDS} 轮，先到这里`
                  : "错题清完了"}
            </p>
            <p className="mt-1.5 text-[12.5px] leading-relaxed text-ink-soft">
              {total === 0
                ? "这个范围里的错题都已经消化干净。"
                : session.exhausted
                  ? `还有 ${session.queue.length} 题没记住，保留在错题集里，下次再来。`
                  : `这次清掉 ${session.cleared} 题。${
                      remaining > 0 ? `错题集里还剩 ${remaining} 题，` : ""
                    }巩固只消减错误次数，不影响正常的复习排期。`}
            </p>

            {total > 0 && (
              <div className="mt-6 grid grid-cols-2 gap-2">
                <div className="rounded-lg border border-line bg-surface py-3">
                  <p className="text-[18px] font-semibold tabular-nums text-[#4c7a6f]">
                    {session.cleared}
                  </p>
                  <p className="mt-0.5 text-[11.5px] text-ink-faint">清出队列</p>
                </div>
                <div className="rounded-lg border border-line bg-surface py-3">
                  <p className="text-[18px] font-semibold tabular-nums text-[#9a6b3a]">
                    {total - session.cleared}
                  </p>
                  <p className="mt-0.5 text-[11.5px] text-ink-faint">仍需巩固</p>
                </div>
              </div>
            )}

            <TimeReport items={timed} scene={`错题巩固 · ${sceneName}`} />

            {onTagQuiz && tags.length > 0 && (
              <div className="mt-5 rounded-lg border border-line bg-surface px-4 py-3">
                <p className="text-[12.5px] font-medium text-ink">举一反三</p>
                <p className="mt-0.5 text-[11px] leading-snug text-ink-faint">
                  选一个考点标签，抽同类题新开一轮
                </p>
                <div className="mt-2.5 flex gap-2">
                  <button
                    data-restart-tag-quiz="5"
                    onClick={() => setRestartPicker(5)}
                    className="flex-1 rounded-md border border-accent/35 py-1.5 text-[12px] text-accent transition hover:bg-accent-soft"
                  >
                    举一反三 5 题
                  </button>
                  <button
                    data-restart-tag-quiz="10"
                    onClick={() => setRestartPicker(10)}
                    className="flex-1 rounded-md border border-accent/35 py-1.5 text-[12px] text-accent transition hover:bg-accent-soft"
                  >
                    举一反三 10 题
                  </button>
                </div>
              </div>
            )}

            <button
              onClick={onExit}
              className="mt-7 w-full rounded-md bg-ink py-2 text-[13px] text-paper transition hover:bg-ink-mid"
            >
              回到卡片列表
            </button>
          </div>
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div
            className={`mx-auto flex min-h-full w-full flex-col px-4 py-5 min-[900px]:px-6 min-[900px]:py-7 ${
              materialActive ? "max-w-[1080px]" : "max-w-[720px]"
            }`}
          >
            {/* 巩固页只排「正面 + 分隔线 + 背面」两段，没有逐处揭示，点卡片翻面不会误伤 */}
            <div
              onClick={materialActive ? undefined : () => setRevealed(true)}
              className={`rounded-xl border border-line bg-surface px-5 py-6 shadow-[0_1px_2px_rgba(0,0,0,0.035)] transition min-[900px]:px-8 min-[900px]:py-8 ${
                !materialActive && !revealed ? "cursor-pointer hover:border-[#dcd4c8]" : ""
              }`}
            >
              <div className="mb-4 flex items-center gap-2">
                <span
                  className={`rounded px-1.5 py-0.5 text-[11px] tracking-wide ${
                    typeTone[card?.notetype_type ?? ""] ?? "bg-[#f2f0ec] text-[#6f6a60]"
                  }`}
                >
                  {card?.notetype_name}
                </span>
                <span className="flex items-center gap-1 rounded bg-[#f8efe6] px-1.5 py-0.5 text-[11px] text-[#9a6b3a]">
                  <RotateCcw size={10} strokeWidth={2.2} />
                  错过 {card?.wrong_count ?? 0} 次
                </span>
                {(session.streak[card ? keyOf(card) : ""] ?? 0) > 0 && (
                  <span className="rounded bg-[#eef4f2] px-1.5 py-0.5 text-[11px] text-[#4c7a6f]">
                    已对 {session.streak[card ? keyOf(card) : ""]} 次
                  </span>
                )}
              </div>

              {materialActive ? (
                <MaterialReview
                  key={card?.card_id}
                  cardId={card?.card_id}
                  material={card?.front ?? ""}
                  questions={knowledgeQuestions}
                  revealed={revealed}
                  onAllAnswered={() => setRevealed(true)}
                  letters={cfg.letters}
                  analysisInline={cfg.analysisInline}
                  shuffle={shuffleOn}
                />
              ) : (
                <>
                  <ContentView
                    source={card?.front}
                    className="text-[15.5px] leading-[1.85] text-ink min-[900px]:text-[16.5px]"
                    placeholder="（空卡片）"
                  />

                  <KnowledgeQuestions
                    questions={knowledgeQuestions}
                    revealed={revealed}
                    letters={cfg.letters}
                    analysisInline={cfg.analysisInline}
                    shuffle={shuffleOn}
                    className="mt-4"
                  />
                </>
              )}

              {choice && (
                <ChoiceView
                  options={choice.options}
                  answerText={revealed ? choice.answerText : ""}
                  correct={revealed ? choice.correct : NO_CORRECT}
                  letters={cfg.letters}
                  analysis={revealed && cfg.analysisInline ? analysis : ""}
                  className="mt-4 min-[900px]:text-[16.5px]"
                />
              )}

              {revealed && (
                <>
                  {choice || card?.notetype_type === "KNOWLEDGE" ? null : (
                    <>
                      <div className="my-5 h-px bg-line" />
                      <ContentView
                        source={card?.back}
                        className="text-[15.5px] leading-[1.85] text-ink-mid min-[900px]:text-[16.5px]"
                        placeholder="（这张卡没有背面内容）"
                      />
                    </>
                  )}
                  {!(choice && cfg.analysisInline) && (
                    <AnalysisBlock source={analysis} inline={cfg.analysisInline} />
                  )}
                </>
              )}
            </div>

            {!revealed && (
              <p className="mt-4 text-center text-[11.5px] text-ink-faint">
                {materialActive
                  ? materialMode === "quiz"
                    ? "右栏逐题作答：选答案提交，全部答完统一出答案再评分；材料在左栏，窄屏可折叠"
                    : "右栏逐题背题：选一个立即出对错和解析；材料在左栏，窄屏可折叠"
                  : "先自己回想一遍，再点卡片或按空格"}
              </p>
            )}

            <div className="flex-1" />
          </div>
        </div>
      )}

      {!session.finished && loaded && (
        <footer className="shrink-0 border-t border-line bg-paper/95 px-4 py-3 min-[900px]:px-6">
          <div
            className={`mx-auto w-full ${materialActive ? "max-w-[1080px]" : "max-w-[720px]"}`}
          >
            {!revealed ? (
              materialActive ? (
                <div className="rounded-md border border-dashed border-line py-2 text-center text-[12px] text-ink-faint">
                  逐题作答中…全部提交后出答案、评分
                </div>
              ) : (
                <button
                  onClick={() => setRevealed(true)}
                  className="w-full rounded-md bg-[#8a6b4f] py-2.5 text-[13px] text-white transition hover:brightness-95"
                >
                  显示答案
                </button>
              )
            ) : (
              <div className="grid grid-cols-2 gap-2">
                <button
                  disabled={busy}
                  onClick={() => void answer(false)}
                  className="rounded-md border border-accent/35 py-2 text-[13px] font-medium text-accent transition hover:bg-accent-soft disabled:opacity-50"
                >
                  还是不会
                  <span className="mt-0.5 block text-[11px] font-normal opacity-70">
                    留队尾再出一遍
                  </span>
                </button>
                <button
                  disabled={busy}
                  onClick={() => void answer(true)}
                  className="rounded-md border border-[#4c7a6f] bg-[#4c7a6f] py-2 text-[13px] font-medium text-white transition hover:brightness-95 disabled:opacity-50"
                >
                  记住了
                  <span className="mt-0.5 block text-[11px] font-normal opacity-80">
                    {settings.require_streak > 1
                      ? `连对 ${settings.require_streak} 次出队`
                      : "消减一次错误"}
                  </span>
                </button>
              </div>
            )}
            <p className="mt-2 text-center text-[11px] text-ink-faint">
              1 还是不会 · 2 记住了 · Esc 退出
            </p>
          </div>
        </footer>
      )}

      {!loaded && (
        <div className="grid min-h-0 flex-1 place-items-center">
          <div className="flex items-center gap-2 text-[12.5px] text-ink-faint">
            <Layers size={15} strokeWidth={1.6} />
            正在准备错题…
          </div>
        </div>
      )}

      {restartPicker !== null && (
        <TagQuizPicker
          title={`举一反三 · ${restartPicker} 题`}
          hint="选一个考点标签，抽同类题新开一轮"
          tags={tags.map((t) => ({ name: t.tag, count: t.count }))}
          onPick={(t) => {
            onTagQuiz?.(t, restartPicker);
            setRestartPicker(null);
          }}
          onClose={() => setRestartPicker(null)}
        />
      )}
    </div>
  );
}
