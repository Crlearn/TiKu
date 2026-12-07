import clsx from "clsx";
import { Check } from "lucide-react";
import type { ChoiceOption } from "../lib/choice";
import { ContentView } from "./ContentView";

interface Props {
  options: ChoiceOption[];
  /** 答案原文；字母型答案会同时把对应选项标绿 */
  answerText: string;
  /** 命中的正确字母 */
  correct: Set<string>;
  /** 是否显示 A/B/C/D 前缀（卡片级开关） */
  letters: boolean;
  /**
   * 「解析并入答案」时传进来：解析会排在答案框内部，
   * 字号比答案小一档，只做补充说明，不跟答案抢视觉重心。
   */
  analysis?: string;
  className?: string;
}

/**
 * 选择题的选项区 + 答案框。
 *
 * 只负责「选项」和「答案」两件东西：题干由外层按普通正文渲染，
 * 解析由外层判断要不要单独成框——这样问答卡、笔记卡的「解析」也能复用同一套外观。
 *
 * 选项为空时整块消失（题干里已经写了选项的那种题，不该留一个空壳）。
 */
export function ChoiceView({
  options,
  answerText,
  correct,
  letters,
  analysis = "",
  className,
}: Props) {
  const inlineAnalysis = analysis.trim();
  if (!options.length && !answerText && !inlineAnalysis) return null;

  return (
    <div className={clsx("grid gap-2.5", className)}>
      {options.length > 0 && (
        <ol className="grid gap-1">
          {options.map((o) => {
            const right = correct.has(o.letter);
            return (
              <li
                key={o.letter}
                data-choice-option={o.letter}
                data-correct={right ? "1" : "0"}
                className={clsx(
                  "flex items-start gap-2.5 rounded-md px-2.5 py-[0.3rem] transition-colors",
                  right && "bg-[#eaf3ef] ring-1 ring-[#a7c9bc]",
                )}
              >
                {letters && (
                  <span
                    className={clsx(
                      "mt-[0.2em] grid h-5 w-5 shrink-0 place-items-center rounded-full border text-[12px] font-semibold leading-none tabular-nums",
                      right
                        ? "border-[#7fb2a0] text-[#27564a]"
                        : "border-ink-faint/70 text-ink-soft",
                    )}
                  >
                    {o.letter}
                  </span>
                )}
                <div className="min-w-0 flex-1">
                  <ContentView
                    source={o.text}
                    className={clsx(
                      "text-[15px] leading-[1.85]",
                      right ? "text-[#2f5a50]" : "text-ink",
                    )}
                  />
                </div>
                {right && (
                  <Check
                    size={13}
                    strokeWidth={2.4}
                    className="mt-[0.45em] shrink-0 text-[#3f7a68]"
                  />
                )}
              </li>
            );
          })}
        </ol>
      )}

      {(answerText || inlineAnalysis) && (
        <div
          data-choice-answer={answerText}
          className="rounded-md border border-[#e3d8c8] bg-[#fbf7f1] px-3 py-1.5"
        >
          {answerText && (
            <div className="flex items-baseline gap-2.5">
              <span className="shrink-0 text-[11px] tracking-wide text-[#8a6b4f]">答案</span>
              <span className="min-w-0 flex-1 text-[14.5px] leading-[1.7] text-ink">
                {answerText}
              </span>
            </div>
          )}
          {inlineAnalysis && (
            <div
              data-choice-analysis
              className={clsx(
                "border-t border-[#eadfce] pt-1.5",
                answerText && "mt-1.5",
              )}
            >
              <ContentView
                source={inlineAnalysis}
                className="text-[12.5px] leading-[1.75] text-ink-soft"
              />
            </div>
          )}
        </div>
      )}
    </div>
  );
}
