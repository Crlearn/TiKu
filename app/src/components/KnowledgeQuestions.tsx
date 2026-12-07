/**
 * 知识卡里的附题展示。
 *
 * 外层卡型徽标（知识卡）照常显示，这里刻意不写「选择题 / 填空 / 问答」——
 * 附题是什么形态，从题本身就看出来了，没必要再贴一层标签。
 */

import { useMemo } from "react";
import { AnalysisBlock } from "./AnalysisBlock";
import { ChoiceView } from "./ChoiceView";
import { ContentView } from "./ContentView";
import { analysisOf, parseChoice, shuffleOptions } from "../lib/choice";
import { hideClozeAnswers, questionMarkers, type KnowledgeQuestion } from "../lib/knowledge";

interface Props {
  questions: KnowledgeQuestion[];
  /** 复习时：false = 还没翻面，答案区留白；查看详情时传 true */
  revealed: boolean;
  letters?: boolean;
  analysisInline?: boolean;
  /** 选择题选项乱序（字母跟着选项走） */
  shuffle?: boolean;
  className?: string;
}

export function KnowledgeQuestions({
  questions,
  revealed,
  letters = true,
  analysisInline = false,
  shuffle = false,
  className = "",
}: Props) {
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
  if (parsed.length === 0) return null;

  return (
    <div className={`grid gap-3 ${className}`} data-knowledge-questions>
      {parsed.map(({ q, markers, choice }, i) => {
        const analysis = analysisOf(markers);
        return (
          <section
            key={q.id}
            className="rounded-lg border border-line/80 bg-paper px-3 py-2.5"
            data-knowledge-question={i}
          >
            <div className="mb-1.5 flex items-center gap-2">
              <span className="grid h-4 w-4 place-items-center rounded-full bg-ink/85 text-[10px] leading-none text-paper">
                {i + 1}
              </span>
            </div>

            {choice ? (
              <>
                <ContentView
                  source={markers["题干"]}
                  className="text-[14px] leading-[1.8] text-ink"
                  placeholder="（还没有题干）"
                />
                <ChoiceView
                  options={choice.options}
                  answerText={revealed ? choice.answerText : ""}
                  correct={revealed ? choice.correct : new Set<string>()}
                  letters={letters}
                  analysis={revealed && analysisInline ? analysis : ""}
                  className="mt-2 text-[14px]"
                />
                {revealed && !analysisInline && <AnalysisBlock source={analysis} />}
              </>
            ) : q.kind === "CLOZE" ? (
              <>
                <ContentView
                  source={revealed ? markers["内容"] : hideClozeAnswers(markers["内容"])}
                  reveal={revealed}
                  className="text-[14px] leading-[1.8] text-ink"
                  placeholder="（还没有填空内容）"
                />
                {revealed && <AnalysisBlock source={analysis} inline={analysisInline} />}
              </>
            ) : (
              <>
                <ContentView
                  source={markers["问题"]}
                  className="text-[14px] leading-[1.8] text-ink"
                  placeholder="（还没有问题）"
                />
                {revealed && (
                  <>
                    <div className="my-2 h-px bg-line" />
                    <ContentView
                      source={markers["答案"]}
                      className="text-[14px] leading-[1.8] text-ink-mid"
                      placeholder="（还没有答案）"
                    />
                    <AnalysisBlock source={analysis} inline={analysisInline} />
                  </>
                )}
              </>
            )}
          </section>
        );
      })}
    </div>
  );
}
