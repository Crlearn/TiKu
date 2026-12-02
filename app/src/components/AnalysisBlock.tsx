import clsx from "clsx";
import { ContentView } from "./ContentView";

interface Props {
  /** 解析正文（标记字符串），空串时不渲染 */
  source: string;
  /** true = 并进答案区（不单独成框）；false = 单独成框，带「解析」标题与分隔线 */
  inline?: boolean;
  className?: string;
}

/**
 * 「解析」字段的统一外观。
 *
 * 问答 / 笔记 / 选择 / 填空四类都有这个字段，复习页与查看页共用这里，
 * 才不会出现「选择题有框、问答题没框」这种不一致。
 */
export function AnalysisBlock({ source, inline = false, className }: Props) {
  if (!source.trim()) return null;

  if (inline) {
    return (
      <div data-analysis="inline">
        <ContentView
          source={source}
          className={clsx("mt-1.5 text-[15px] leading-[1.85] text-ink-mid", className)}
        />
      </div>
    );
  }

  return (
    <div data-analysis="box" className={clsx("mt-4 border-t border-line pt-3", className)}>
      <p className="mb-1 text-[11px] tracking-wide text-ink-faint">解析</p>
      <ContentView source={source} className="text-[15px] leading-[1.85] text-ink-mid" />
    </div>
  );
}
