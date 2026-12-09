import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, BookOpen, Check, GitBranch, Layers, Redo2, Undo2 } from "lucide-react";
import { api } from "../api";
import { analysisOf, parseChoice, readConfig, shuffleOptions } from "../lib/choice";
import { readQuestions } from "../lib/knowledge";
import {
  resolveShuffle,
  setClozeStyle,
  setMaterialMode,
  useClozeStyle,
  useMaterialMode,
  useShuffleScope,
} from "../lib/prefs";
import { formatBinding, matchesBinding, readBindings } from "../lib/shortcuts";
import type { QueueItem, QueueMode, Rating, TagStat } from "../types";
import { AnalysisBlock } from "./AnalysisBlock";
import { ChoiceView } from "./ChoiceView";
import { ContentView, type BlankPlay } from "./ContentView";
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
  mode: QueueMode;
  /** 非空时为「立即练习」：只练这一张卡，无视限额与到期日 */
  practiceCardId?: string | null;
  /** 非空时为「随机测验」：从当前范围随机抽 N 张卡，评分照常推进调度 */
  quizCount?: number | null;
  /** 测验的卡组范围（各含子组），null/空 = 全库；与 deckId 独立，可跨组组合 */
  quizDeckIds?: string[] | null;
  /** 举一反三：按标签抽题，排除当前这张 */
  quizTag?: string | null;
  quizExcludeCardId?: string | null;
  /** 举一反三按「实际出题数」截断（后端按卡抽会展开多单元） */
  quizUnitLimit?: number | null;
  /** 本轮出完后是否自动进入错题巩固 */
  autoConsolidate?: boolean;
  /** 全库标签目录，供结束页「举一反三」选考点 */
  tags?: TagStat[];
  /** 结束页选标签后按该标签新开一轮（题数由调用方定） */
  onTagQuiz?: (tag: string, count: number) => void;
  /** 进入错题巩固（阶段二） */
  onConsolidate?: () => void;
  onExit: () => void;
}

const RATINGS: { key: Rating; label: string; cls: string }[] = [
  {
    key: "again",
    label: "重来",
    cls: "border-accent/35 text-accent hover:bg-accent-soft",
  },
  {
    key: "hard",
    label: "模糊",
    cls: "border-line text-ink-mid hover:bg-black/[0.035]",
  },
  {
    key: "good",
    label: "记住",
    cls: "border-ink bg-ink text-paper hover:bg-ink-mid",
  },
];

const typeTone: Record<string, string> = {
  QA: "bg-[#eef2f7] text-[#5a7184]",
  NOTE: "bg-[#f2f0ec] text-[#6f6a60]",
  CHOICE: "bg-[#f3eef7] text-[#6d5a80]",
  CLOZE: "bg-[#eef4f2] text-[#4c7a6f]",
  KNOWLEDGE: "bg-[#f5f1e9] text-[#7c6a4f]",
};

/** 一次评分的现场：撤销与重做都要靠它把界面退回去 / 再推进一格 */
interface GradeSnapshot {
  cardId: string;
  ord: number;
  gid: number;
  idx: number;
  rating: Rating;
}

export function ReviewScreen({
  deckId,
  deckName,
  mode,
  practiceCardId = null,
  quizCount = null,
  quizDeckIds = null,
  quizTag = null,
  quizExcludeCardId = null,
  quizUnitLimit = null,
  autoConsolidate = true,
  tags = [],
  onTagQuiz,
  onConsolidate,
  onExit,
}: Props) {
  /** 进入复习时读一次：设置弹窗不在复习页里，本轮内不会变 */
  const keys = useMemo(() => readBindings(), []);
  const [queue, setQueue] = useState<QueueItem[] | null>(null);
  const [idx, setIdx] = useState(0);
  const [revealed, setRevealed] = useState(false);
  /**
   * 正面里已经单独揭开的填空，记的是**第几处**（下标对应 `card.blank_units`），
   * 不是组号——同一道题挖三处也能先看第三处再看第一处。
   * 和 `revealed` 是两件事：`revealed` 是整面翻开（换成背面渲染），
   * 这里只把某一处换成答案，其余照旧遮着。
   */
  const [opened, setOpened] = useState<Set<number>>(() => new Set());
  /** 图片遮罩揭开了哪些：每块遮罩本身就是一个独立组，按 gid 记 */
  const [openedRegions, setOpenedRegions] = useState<Set<number>>(() => new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** leech 自动暂停等非错误提示：跟 error 分开，不占整页出错视图 */
  const [notice, setNotice] = useState<string | null>(null);
  const [tally, setTally] = useState({ again: 0, hard: 0, good: 0 });
  /** 本轮每题用时；撤销会删掉对应条目，不写库 */
  const [timed, setTimed] = useState<Record<string, TimedItem>>({});
  /**
   * 上一次评分的现场：撤销时要把进度条、计数、背面状态一起退回去。
   * 单槽——只支持「撤销最近一次」，连评两次后只能撤最后那次，与 Anki 一致。
   */
  const [lastGrade, setLastGrade] = useState<GradeSnapshot | null>(null);
  /** 刚撤销掉的那一次评分：Ctrl+Y / 重做按钮按同样的档位再评一次 */
  const [undoneGrade, setUndoneGrade] = useState<GradeSnapshot | null>(null);
  /** 阶段二可出的错题数（本轮结束后再查一次，比进会话时的旧值准） */
  const [wrongLeft, setWrongLeft] = useState(0);
  /** 用户主动跳过巩固，本次会话不再自动跳转 */
  const [skipped, setSkipped] = useState(false);
  /** 举一反三弹层：做题中选当前卡标签插队，结束页选全库标签重开一轮 */
  const [inlinePicker, setInlinePicker] = useState(false);
  /** null = 不弹；数字 = 重开一轮要抽的题数 */
  const [restartPicker, setRestartPicker] = useState<number | null>(null);

  const shownAt = useRef(Date.now());
  /** 计时器与评分共用同一道题的起点，避免两个读数对不上 */
  const [questionStart, setQuestionStart] = useState(() => Date.now());
  const resetClock = useCallback(() => {
    shownAt.current = Date.now();
    setQuestionStart(shownAt.current);
  }, []);
  /** `grade` 的依赖里不含 idx，用 ref 取「评分发生在第几张」 */
  const idxRef = useRef(0);
  idxRef.current = idx;
  const clozeStyle = useClozeStyle();

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const items = practiceCardId
          ? await api.practiceQueue(practiceCardId)
          : quizTag
            ? await api.tagQuizQueue(quizTag, quizExcludeCardId ?? "", quizCount ?? 20)
            : quizCount
              ? await api.quizQueue(quizDeckIds ?? (deckId ? [deckId] : null), quizCount)
              : await api.reviewQueue(deckId, mode);
        if (!alive) return;
        setQueue(quizUnitLimit ? items.slice(0, quizUnitLimit) : items);
        resetClock();
      } catch (e) {
        if (alive) setError(String(e));
      }
    })();
    return () => {
      alive = false;
    };
  }, [deckId, mode, practiceCardId, quizCount, quizDeckIds, quizTag, quizExcludeCardId, quizUnitLimit, resetClock]);

  const total = queue?.length ?? 0;
  const card = queue?.[idx] ?? null;
  const finished = queue !== null && (idx >= total || total === 0);

  // 选择题：选项与答案从字段结构里排，不走模板串（模板只管题干）
  const cfg = useMemo(() => readConfig(card?.config), [card]);
  const shufflePref = useShuffleScope();
  const shuffleOn = resolveShuffle(shufflePref, cfg.shuffle, card?.deck_id);
  const choice = useMemo(() => {
    if (!card || card.notetype_type !== "CHOICE") return null;
    const data = parseChoice(card.fields);
    return shuffleOn ? { ...data, options: shuffleOptions(data.options) } : data;
  }, [card, shuffleOn]);
  const analysis = useMemo(() => analysisOf(card?.fields), [card]);
  /** 填空卡两面只差被遮的那几处，翻面走「原地替换」而不是上下两段 */
  const isCloze = card?.notetype_type === "CLOZE";
  const knowledgeQuestions = useMemo(
    () => (card?.notetype_type === "KNOWLEDGE" ? readQuestions(card.config) : []),
    [card],
  );
  /**
   * 材料模式：KNOWLEDGE 卡写了「内容」（材料正文）且带附题时启用——
   * 左栏材料、右栏逐题作答，禁用整卡翻面，评分仍是整卡一评。
   * 没写内容的一带多卡维持原来的竖排 + 整卡翻面。
   */
  const materialActive =
    card?.notetype_type === "KNOWLEDGE" &&
    knowledgeQuestions.length > 0 &&
    (card.front ?? "").trim().length > 0;
  const materialMode = useMaterialMode();

  /** 当前复习组：只有它能在正面被单独揭开（文字空与图片遮罩同一套编号） */
  const activeGid = revealed ? 0 : (card?.cloze_gid ?? 0);

  /** 点一下揭开这一处，再点一下收回。三处各管各的，互不牵连 */
  const toggleBlank = useCallback((at: number) => {
    setOpened((prev) => {
      const next = new Set(prev);
      if (next.has(at)) next.delete(at);
      else next.add(at);
      return next;
    });
  }, []);

  /** 正面「点一处揭一处」的状态；answers 由后端随队列给出（marker 里没有答案） */
  const play = useMemo<BlankPlay | undefined>(() => {
    if (!isCloze || revealed) return undefined;
    const units = card?.blank_units ?? [];
    if (!units.length) return undefined;
    return { units, opened, onToggle: toggleBlank };
  }, [isCloze, revealed, card, opened, toggleBlank]);

  /**
   * 图片遮罩的揭开状态。整面翻开时当前组也在集合里，所以换成背面渲染后
   * 那几块仍然露着；单独点开的只影响自己那一块。
   */
  const openGids = useMemo(() => {
    const s = new Set(openedRegions);
    if (revealed && card?.cloze_gid) s.add(card.cloze_gid);
    return s;
  }, [openedRegions, revealed, card]);

  const toggleRegion = useCallback(
    (gid: number) => {
      if (revealed) return;
      if (gid !== card?.cloze_gid) return;
      setOpenedRegions((prev) => {
        const next = new Set(prev);
        if (next.has(gid)) next.delete(gid);
        else next.add(gid);
        return next;
      });
    },
    [revealed, card],
  );

  const counts = useMemo(() => {
    if (!queue) return { fresh: 0, review: 0 };
    let fresh = 0;
    for (const q of queue) if (q.state === "new") fresh += 1;
    return { fresh, review: queue.length - fresh };
  }, [queue]);

  const grade = useCallback(
    async (rating: Rating) => {
      if (!card || busy) return;
      setBusy(true);
      const duration = Date.now() - shownAt.current;
      const unitKey = `${card.card_id}:${card.template_ord}:${card.cloze_gid}`;
      setNotice(null);
      try {
        const out = await api.gradeReview(
          card.card_id,
          card.cloze_gid,
          rating,
          duration,
          card.template_ord,
        );
        if (out.leech) {
          setNotice("累计遗忘 8 次，这张卡已自动暂停；撤销评分不会自动取消暂停");
        }
        // 记下现场，供 Ctrl+Z 撤销（单槽：只撤最近一次）
        setLastGrade({
          cardId: card.card_id,
          ord: card.template_ord,
          gid: card.cloze_gid,
          idx: idxRef.current,
          rating,
        });
        // 有了新动作，旧的「可重做」就作废——和通用编辑器的 redo 栈一致
        setUndoneGrade(null);
        setTally((t) => ({ ...t, [rating]: t[rating] + 1 }));
        const rec = timedItemOf(card, duration, unitKey);
        if (rec) setTimed((prev) => ({ ...prev, [unitKey]: rec }));
        setIdx((i) => i + 1);
        setRevealed(false);
        setOpened(new Set());
        setOpenedRegions(new Set());
        resetClock();
      } catch (e) {
        setError(String(e));
      } finally {
        setBusy(false);
      }
    },
    [card, busy, resetClock],
  );

  /** 撤销最近一次评分：调度回滚由后端做，这里只把界面退回去 */
  const undo = useCallback(async () => {
    if (!lastGrade || busy) return;
    setBusy(true);
    try {
      const out = await api.undoGrade(lastGrade.cardId, lastGrade.gid, lastGrade.ord);
      if (!out) {
        setLastGrade(null);
        setError("没有可撤销的评分记录（可能已被撤销过）");
        return;
      }
      setTally((t) => ({
        ...t,
        [lastGrade.rating]: Math.max(0, t[lastGrade.rating] - 1),
      }));
      setTimed((prev) => {
        const next = { ...prev };
        delete next[`${lastGrade.cardId}:${lastGrade.ord}:${lastGrade.gid}`];
        return next;
      });
      setIdx(lastGrade.idx);
      // 回到「刚看完背面」的状态，可以直接重评；不回到正面再点一次
      setRevealed(true);
      setOpened(new Set());
      setOpenedRegions(new Set());
      // 留着这一步，Ctrl+Y 可以原样再评一次
      setUndoneGrade(lastGrade);
      setLastGrade(null);
      setError(null);
      resetClock();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }, [lastGrade, busy, resetClock]);

  /**
   * 重做刚撤销的评分：按同一档位重新评一次。
   * 撤销已把调度回写原值，重评算出来的间隔与原来一致；这里只把界面再推进一格。
   */
  const redo = useCallback(async () => {
    if (!undoneGrade || busy) return;
      setBusy(true);
      setNotice(null);
      const redoDuration = Date.now() - shownAt.current;
      const redoKey = `${undoneGrade.cardId}:${undoneGrade.ord}:${undoneGrade.gid}`;
      try {
        const out = await api.gradeReview(
          undoneGrade.cardId,
        undoneGrade.gid,
        undoneGrade.rating,
        0,
        undoneGrade.ord,
      );
      if (out.leech) {
        setNotice("累计遗忘 8 次，这张卡已自动暂停；撤销评分不会自动取消暂停");
      }
      setTally((t) => ({ ...t, [undoneGrade.rating]: t[undoneGrade.rating] + 1 }));
      const redoRec = timedItemOf(queue?.[undoneGrade.idx], redoDuration, redoKey);
      if (redoRec) setTimed((prev) => ({ ...prev, [redoKey]: redoRec }));
      setIdx(undoneGrade.idx + 1);
      setRevealed(false);
      setOpened(new Set());
      setOpenedRegions(new Set());
      // 重做之后又变成「可撤销」，Ctrl+Z / Ctrl+Y 可以来回切
      setLastGrade({ ...undoneGrade });
      setUndoneGrade(null);
      setError(null);
      resetClock();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }, [undoneGrade, busy, resetClock, queue]);

  /**
   * 做题中举一反三：按选中的标签从全库抽 3 题，插到当前这张之后。
   * 只插队列、不评分不动调度，进度分母随之变大；插进来的题正常评分。
   */
  const addInlineQuiz = useCallback(
    async (tag: string) => {
      setInlinePicker(false);
      if (!card || busy) return;
      setBusy(true);
      setNotice(null);
      try {
        // 后端按「卡」抽样，但一张卡可能展开多个复习单元（填空多组/多模板），
        // 这里按用户口径截断到 3 个实际出题单元。
        const items = (await api.tagQuizQueue(tag, card.card_id, 3)).slice(0, 3);
        if (!items.length) {
          setNotice(`#${tag} 下没有可练的题（排除当前这张后）`);
          return;
        }
        setQueue((prev) => {
          if (!prev) return prev;
          const at = idxRef.current + 1;
          const next = [...prev];
          next.splice(at, 0, ...items);
          return next;
        });
        setNotice(`已加入 ${items.length} 道「#${tag}」同类题，接着这轮练`);
      } catch (e) {
        setError(String(e));
      } finally {
        setBusy(false);
      }
    },
    [card, busy],
  );

  // 本轮出完后再查一次错题量：阶段一里评「重来」会让它变大
  useEffect(() => {
    if (!finished || practiceCardId) return;
    let alive = true;
    (async () => {
      try {
        const q = await api.reviewQuota(deckId);
        if (alive) setWrongLeft(q.wrong_available);
      } catch {
        // 巩固入口拿不到数量就不显示，不阻断会话结束
      }
    })();
    return () => {
      alive = false;
    };
  }, [finished, deckId, practiceCardId]);

  // 自动进入：给 1.6 秒看清「本轮结束」，期间可以跳过
  useEffect(() => {
    if (!finished || !onConsolidate || skipped) return;
    if (!autoConsolidate || wrongLeft <= 0) return;
    const t = setTimeout(onConsolidate, 1600);
    return () => clearTimeout(t);
  }, [finished, onConsolidate, skipped, autoConsolidate, wrongLeft]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onExit();
        return;
      }
      // 撤销放在 finished 之前：最后一张评错了也要能退回来
      if (matchesBinding(e, keys.undo)) {
        e.preventDefault();
        void undo();
        return;
      }
      // 重做与全局一致：Ctrl+Y 或 Ctrl+Shift+Z，只对刚撤销的那一次评分有效
      const redoKey = e.key.toLowerCase();
      if (
        (e.ctrlKey || e.metaKey) &&
        !e.altKey &&
        ((redoKey === "z" && e.shiftKey) || redoKey === "y")
      ) {
        e.preventDefault();
        void redo();
        return;
      }
      if (finished || !card) return;
      // 材料模式禁用整卡翻面：reveal 由逐题作答驱动，空格/评分键不插手
      if (materialActive && !revealed) return;
      if (matchesBinding(e, keys.reveal) || e.key === "Enter") {
        e.preventDefault();
        if (!revealed) setRevealed(true);
        return;
      }
      const hit = RATINGS.find(
        (r) =>
          (r.key === "again" && matchesBinding(e, keys.again)) ||
          (r.key === "hard" && matchesBinding(e, keys.hard)) ||
          (r.key === "good" && matchesBinding(e, keys.good)),
      );
      if (hit) {
        e.preventDefault();
        if (!revealed) setRevealed(true);
        else void grade(hit.key);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [card, revealed, finished, grade, onExit, undo, redo, keys, materialActive]);

  const progress = total > 0 ? Math.min(1, idx / total) : 0;
  const isQuiz = !practiceCardId && !!quizCount;
  /** 测验按「卡」抽样，队列里的单元数不等于卡数（cloze 多组） */
  const quizCards = useMemo(
    () => (isQuiz && queue ? new Set(queue.map((q) => q.card_id)).size : 0),
    [isQuiz, queue],
  );
  /** 测验范围的真实描述：可能是多组组合，不一定等于当前浏览的卡组 */
  const quizScope = isQuiz
    ? quizTag
      ? `#${quizTag}`
      : quizDeckIds && quizDeckIds.length
        ? quizDeckIds.length === 1 && quizDeckIds[0] === deckId
          ? (deckName ?? "卡组")
          : `${quizDeckIds.length} 个卡组`
        : "全部卡片"
    : null;
  const sceneName = practiceCardId
    ? "立即练习"
    : isQuiz
      ? `${quizTag ? "举一反三" : "随机测验"} · ${quizScope}`
      : (deckName ?? "全部卡片");

  if (error) {
    return (
      <div className="grid h-full place-items-center bg-paper p-6">
        <div className="max-w-md rounded-lg border border-line bg-surface p-5">
          <p className="mb-2 text-[13px] font-medium text-accent">复习出错</p>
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
      {/* 顶部：进度 */}
      <header className="shrink-0 border-b border-line">
        <div className="flex items-center gap-3 px-4 py-3 min-[900px]:px-6">
          <button
            onClick={onExit}
            title="退出复习（Esc）"
            className="grid h-8 w-8 shrink-0 place-items-center rounded-md text-ink-soft transition hover:bg-black/[0.04]"
          >
            <ArrowLeft size={17} strokeWidth={1.8} />
          </button>
          <div className="min-w-0 flex-1">
            <p className="truncate text-[13px] font-medium text-ink">{sceneName}</p>
            <p className="text-[11.5px] text-ink-faint">
              {queue === null
                ? "正在准备队列…"
                : finished
                  ? "本轮结束"
                  : isQuiz
                    ? `共 ${total} 个复习单元`
                    : `新卡 ${counts.fresh} · 复习 ${counts.review}`}
            </p>
          </div>
          <button
            onClick={() => setClozeStyle(clozeStyle === "underline" ? "bracket" : "underline")}
            title="填空被遮住时的样子：留白（宽度按字数）或方括号占位。点一下切换"
            className="shrink-0 rounded border border-line px-2 py-1 text-[11px] text-ink-soft transition hover:border-[#d8cfc2] hover:text-ink"
          >
            {clozeStyle === "underline" ? "遮挡：留白" : "遮挡：[…]"}
          </button>
          {materialActive && !finished && (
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
          {!finished && card && card.tags.length > 0 && (
            <button
              data-inline-tag-quiz
              onClick={() => setInlinePicker(true)}
              title="举一反三：按这张卡的标签抽 3 道同类题，插到后面接着练"
              className="flex shrink-0 items-center gap-1 rounded border border-line px-2 py-1 text-[11px] text-ink-soft transition hover:border-accent/40 hover:text-accent"
            >
              <GitBranch size={12} strokeWidth={1.8} />
              举一反三
            </button>
          )}
          <TimerWidget
            startedAt={questionStart}
            active={queue !== null && !finished}
            notetypeType={card?.notetype_type}
            notetypeName={card?.notetype_name}
          />
          <p className="shrink-0 text-[12px] tabular-nums text-ink-mid">
            {finished ? total : idx + 1}
            <span className="text-ink-faint"> / {total}</span>
          </p>
        </div>
        <div className="h-[2px] bg-line/60">
          <div
            className="h-full bg-accent transition-[width] duration-300"
            style={{ width: `${progress * 100}%` }}
          />
        </div>
      </header>

      {notice && (
        <div className="shrink-0 border-b border-accent/20 bg-accent-soft px-4 py-2 text-[12px] leading-relaxed text-accent min-[900px]:px-6">
          {notice}
        </div>
      )}

      {/* 主体 */}
      {finished ? (
        <div className="grid min-h-0 flex-1 place-items-center px-6 py-10">
          <div className="w-full max-w-[420px] text-center">
            <div className="mx-auto mb-4 grid h-14 w-14 place-items-center rounded-full bg-accent-soft">
              <Check size={26} strokeWidth={1.6} className="text-accent" />
            </div>
            <p className="text-[15px] font-medium text-ink">
              {total === 0
                ? isQuiz
                  ? "这个范围里还没有卡片"
                  : "现在没有要学的内容"
                : isQuiz
                  ? "测验完成"
                  : "这一轮学完了"}
            </p>
            <p className="mt-1.5 text-[12.5px] leading-relaxed text-ink-soft">
              {total === 0
                ? isQuiz
                  ? "先在列表里建几张卡，再来抽卡测验。"
                  : "这个卡组今天的新卡额度用完了，也没有到期需要复习的卡片。"
                : isQuiz
                  ? `抽了 ${quizCards} 张卡 · 共 ${total} 个复习单元，评分已按间隔重复排好。`
                  : "已经记下的卡片会按间隔重复自动排到后面，不必再操心。"}
            </p>

            {isQuiz && total > 0 && (
              <p className="mt-4 text-[13px] tabular-nums text-ink">
                正确率{" "}
                <span
                  className={`font-medium ${
                    (tally.good + tally.hard) / total >= 0.8 ? "text-[#4c7a6f]" : "text-accent"
                  }`}
                >
                  {Math.round(((tally.good + tally.hard) / total) * 100)}%
                </span>
                <span className="text-ink-faint">（记住 + 模糊算对）</span>
              </p>
            )}

            {total > 0 && (
              <div className="mt-6 grid grid-cols-3 gap-2">
                {[
                  { k: "重来", v: tally.again, tone: "text-accent" },
                  { k: "模糊", v: tally.hard, tone: "text-ink-mid" },
                  { k: "记住", v: tally.good, tone: "text-[#4c7a6f]" },
                ].map((it) => (
                  <div key={it.k} className="rounded-lg border border-line bg-surface py-3">
                    <p className={`text-[18px] font-semibold tabular-nums ${it.tone}`}>{it.v}</p>
                    <p className="mt-0.5 text-[11.5px] text-ink-faint">{it.k}</p>
                  </div>
                ))}
              </div>
            )}

            <TimeReport items={Object.values(timed)} scene={sceneName} />

            {/* 最后一张评错了也得能救：结束页这里给一个显式入口 */}
            {lastGrade && total > 0 && (
              <button
                onClick={() => void undo()}
                disabled={busy}
                data-undo-grade
                className="mt-2 flex w-full items-center justify-center gap-1.5 rounded-md border border-line py-1.5 text-[12px] text-ink-soft transition hover:bg-black/[0.035] disabled:opacity-50"
              >
                <Undo2 size={12} strokeWidth={1.8} />
                撤销最后一次评分（{RATINGS.find((r) => r.key === lastGrade.rating)?.label}）
              </button>
            )}

            {undoneGrade && total > 0 && (
              <button
                onClick={() => void redo()}
                disabled={busy}
                data-redo-grade
                title="重做刚才撤销的评分（Ctrl+Y）"
                className="mt-2 flex w-full items-center justify-center gap-1.5 rounded-md border border-line py-1.5 text-[12px] text-ink-soft transition hover:bg-black/[0.035] disabled:opacity-50"
              >
                <Redo2 size={12} strokeWidth={1.8} />
                重做刚才撤销的评分（{RATINGS.find((r) => r.key === undoneGrade.rating)?.label}）
              </button>
            )}

            {wrongLeft > 0 && onConsolidate && (
              <div className="mt-4 rounded-lg border border-[#e6d9c8] bg-[#fbf7f1] px-4 py-3.5 text-left">
                <p className="text-[12.5px] font-medium text-[#8a6b4f]">
                  还有 {wrongLeft} 道错题
                </p>
                <p className="mt-1 text-[11.5px] leading-relaxed text-ink-soft">
                  {autoConsolidate && !skipped
                    ? "马上进入错题巩固，答错的会留到队尾再出，最多滚 3 轮。"
                    : "巩固只消减错误次数，不会改动正常的复习排期。"}
                </p>
                <div className="mt-2.5 flex gap-2">
                  <button
                    onClick={onConsolidate}
                    className="flex-1 rounded-md bg-[#8a6b4f] py-1.5 text-[12px] text-white transition hover:brightness-95"
                  >
                    进入错题巩固
                  </button>
                  {autoConsolidate && !skipped && (
                    <button
                      onClick={() => setSkipped(true)}
                      className="rounded-md border border-line px-3 py-1.5 text-[12px] text-ink-soft transition hover:border-[#d8cfc2] hover:text-ink"
                    >
                      跳过
                    </button>
                  )}
                </div>
              </div>
            )}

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
            {/*
              点卡片翻面：问答/选择这类「整卡一翻到底」的卡保留（点空白也等于翻面，够顺手）；
              填空卡不接点击——它的正面是「点一处揭一处」，卡片 padding、正文行间这些空白
              被误点就会把当前组全露了，所以那边只认底部按钮与空格。
            */}
            <div
              onClick={isCloze || materialActive ? undefined : () => setRevealed(true)}
              className={`rounded-xl border border-line bg-surface px-5 py-6 shadow-[0_1px_2px_rgba(0,0,0,0.035)] transition min-[900px]:px-8 min-[900px]:py-8 ${
                !isCloze && !materialActive && !revealed ? "cursor-pointer hover:border-[#dcd4c8]" : ""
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
                {card?.state === "new" && (
                  <span className="rounded bg-accent-soft px-1.5 py-0.5 text-[11px] text-accent">
                    新卡
                  </span>
                )}
                {card?.state === "relearning" && (
                  <span className="rounded bg-[#f8efe6] px-1.5 py-0.5 text-[11px] text-[#9a6b3a]">
                    重学
                  </span>
                )}
              </div>

              {/*
                cloze 卡不摆「正面 + 分隔线 + 背面」两份：
                两面的差异只在被遮的那几处，重叠摆放会让同一段文字出现两遍。
                翻开时把同一块区域换成背面的渲染，空白处就地变答案，
                和 Anki / Enhanced Cloze 的手感一致（点空白即原处展开）。
              */}
              {materialActive ? (
                /* 材料模式：左材料右逐题，作答完触发 revealed */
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
                    source={isCloze && revealed ? card?.back : card?.front}
                    interactive={!revealed}
                    reveal={revealed}
                    play={play}
                    oiMask={isCloze}
                    openGids={openGids}
                    activeGid={activeGid}
                    onToggleRegion={toggleRegion}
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
                  {isCloze || choice || card?.notetype_type === "KNOWLEDGE" ? null : (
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
                  : isCloze
                    ? "点空白或图上的遮罩揭一处，再点一下收回；下方按钮或 Shift+空格看全部"
                    : "点卡片或按空格显示答案"}
              </p>
            )}

            <div className="flex-1" />
          </div>
        </div>
      )}

      {/* 底部：评分 */}
      {!finished && queue !== null && (
        <footer className="shrink-0 border-t border-line bg-paper/95 px-4 py-3 min-[900px]:px-6">
          <div
            className={`mx-auto w-full ${
              materialActive ? "max-w-[1080px]" : "max-w-[720px]"
            }`}
          >
            {!revealed ? (
              materialActive ? (
                <div className="rounded-md border border-dashed border-line py-2 text-center text-[12px] text-ink-faint">
                  逐题作答中…全部提交后出答案、评分
                </div>
              ) : (
                <button
                  onClick={() => setRevealed(true)}
                  title={`快捷键：${formatBinding(keys.reveal)}`}
                  className="w-full rounded-md bg-ink py-2.5 text-[13px] text-paper transition hover:bg-ink-mid"
                >
                  {isCloze ? "查看答案" : "显示答案"}
                </button>
              )
            ) : (
              <div className="grid grid-cols-3 gap-2">
                {RATINGS.map((r) => {
                  const hint =
                    r.key === "again"
                      ? card?.preview_again
                      : r.key === "hard"
                        ? card?.preview_hard
                        : card?.preview_good;
                  return (
                    <button
                      key={r.key}
                      disabled={busy}
                      onClick={() => void grade(r.key)}
                      title={`快捷键：${formatBinding(
                        r.key === "again" ? keys.again : r.key === "hard" ? keys.hard : keys.good,
                      )}`}
                      className={`rounded-md border py-2 transition disabled:opacity-50 ${r.cls}`}
                    >
                      <span className="block text-[13px] font-medium">{r.label}</span>
                      <span className="mt-0.5 block text-[11px] opacity-70">{hint}</span>
                    </button>
                  );
                })}
              </div>
            )}

            {lastGrade && (
              <button
                onClick={() => void undo()}
                disabled={busy}
                data-undo-grade
                title="撤销后这张卡会回到刚看完背面的状态，可以重新评"
                className="mt-2 flex w-full items-center justify-center gap-1.5 rounded-md border border-line py-1.5 text-[12px] text-ink-soft transition hover:bg-black/[0.035] disabled:opacity-50"
              >
                <Undo2 size={12} strokeWidth={1.8} />
                撤销上一次评分（{RATINGS.find((r) => r.key === lastGrade.rating)?.label}）
              </button>
            )}

            {undoneGrade && (
              <button
                onClick={() => void redo()}
                disabled={busy}
                data-redo-grade
                title="重做刚才撤销的评分（Ctrl+Y）"
                className="mt-2 flex w-full items-center justify-center gap-1.5 rounded-md border border-line py-1.5 text-[12px] text-ink-soft transition hover:bg-black/[0.035] disabled:opacity-50"
              >
                <Redo2 size={12} strokeWidth={1.8} />
                重做刚才撤销的评分（{RATINGS.find((r) => r.key === undoneGrade.rating)?.label}）
              </button>
            )}

            <p className="mt-2 text-center text-[11px] text-ink-faint">
              {formatBinding(keys.again)} 重来 · {formatBinding(keys.hard)} 模糊 ·{" "}
              {formatBinding(keys.good)} 记住 · {formatBinding(keys.undo)} 撤销 · Ctrl+Y 重做 · Esc 退出
            </p>
          </div>
        </footer>
      )}

      {queue === null && !error && (
        <div className="grid min-h-0 flex-1 place-items-center">
          <div className="flex items-center gap-2 text-[12.5px] text-ink-faint">
            <Layers size={15} strokeWidth={1.6} />
            正在准备队列…
          </div>
        </div>
      )}

      {inlinePicker && card && (
        <TagQuizPicker
          title={`举一反三 · #${card.tags[0] ?? ""}`}
          hint="选这张卡的一个标签，抽 3 道同类题插到后面"
          tags={card.tags.map((t) => ({ name: t }))}
          onPick={(t) => void addInlineQuiz(t)}
          onClose={() => setInlinePicker(false)}
        />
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
