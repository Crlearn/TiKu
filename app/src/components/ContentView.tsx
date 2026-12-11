import clsx from "clsx";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { parseContent, type MarkName, type OiRegion, type Segment } from "../lib/content";
import { texToSvgSafe } from "../lib/mathjax";
import { useMediaUrl } from "../lib/media";
import { useClozeStyle } from "../lib/prefs";
import type { BlankUnit } from "../types";
import { CodeBlock } from "./CodeBlock";

interface FormulaProps {
  latex: string;
  display: boolean;
  /** 公式渲染失败时的兜底是否只是行内小字 */
  compact?: boolean;
}

/** LaTeX → 内联 SVG。引擎懒加载（见 lib/mathjax），加载完成前先显示 LaTeX 原文。 */
export function Formula({ latex, display, compact = false }: FormulaProps) {
  const [r, setR] = useState<{ svg: string | null; error: string | null } | null>(null);
  useEffect(() => {
    let alive = true;
    void texToSvgSafe(latex, display).then((v) => {
      if (alive) setR(v);
    });
    return () => {
      alive = false;
    };
  }, [latex, display]);

  if (!r) {
    // 引擎还在加载：先占位显示原文（灰字），SVG 到位后自动替换
    return (
      <code className="rounded bg-black/[0.04] px-1 align-middle text-[0.88em] text-ink-faint">
        {latex}
      </code>
    );
  }

  if (!r.svg) {
    // 语法错误不吞掉：原样显示 LaTeX 并标红，用户能看出哪写错了
    return (
      <code
        title={r.error ?? ""}
        className={clsx(
          "rounded bg-accent-soft px-1 align-middle text-[0.88em] text-accent",
          compact && "text-[0.8em]",
        )}
      >
        {latex}
      </code>
    );
  }

  if (display) {
    return (
      <span
        className="my-3 block overflow-x-auto overflow-y-hidden py-0.5 text-center"
        dangerouslySetInnerHTML={{ __html: r.svg }}
      />
    );
  }
  return (
    <span
      className="mx-[0.12em] inline-block max-w-full align-middle"
      dangerouslySetInnerHTML={{ __html: r.svg }}
    />
  );
}

/**
 * 被遮住的填空。空白宽度按字数撑，方括号模式则只留一个占位。
 *
 * `interactive` 只在复习正面为 true：表示「这块处在可以点的场合」，
 * 但真正可点的只有归当前复习组的那几处（有 `onOpen` 才有手型与悬停反馈）。
 * 其余填空只是静态留白——卡片整体不接点击，误点不会翻面。
 * `onOpen` 有值时是「点一处揭一处」：只揭开这一处，不触发整卡翻面。
 */
function Blank({
  width,
  hint,
  interactive,
  onOpen,
}: {
  width: number;
  hint: string;
  interactive?: boolean;
  /** 这一处归当前复习组，能单独揭开 */
  onOpen?: () => void;
}) {
  const style = useClozeStyle();
  const title = hint
    ? `提示：${hint}`
    : onOpen
      ? "点一下只揭开这一处（空格看全部）"
      : interactive
        ? "这一处不在本次复习组里（空格看全部）"
        : "被遮住的填空";
  const hot = onOpen
    ? "cursor-pointer transition hover:bg-accent-soft hover:text-accent hover:border-accent"
    : "";

  const open = onOpen
    ? (e: React.MouseEvent) => {
        // 不冒泡：这一下只揭自己这一处
        e.stopPropagation();
        onOpen();
      }
    : undefined;

  if (style === "bracket") {
    // 固定一个 `[…]`：不按字数撑宽，也不显提示——长度本身就是答案的线索
    return (
      <span
        title={title}
        data-tiku-blank
        onClick={open}
        className={clsx("mx-[0.12em] rounded-sm bg-black/[0.05] px-[0.3em] text-ink-soft", hot)}
      >
        […]
      </span>
    );
  }

  // 0.95em/字：汉字约 1em，混排英文窄一些，取中间的近似值
  const em = Math.min(20, Math.max(1.4, width * 0.95));
  return (
    <span className="mx-[0.1em] inline-flex items-end gap-[0.15em] align-baseline">
      <span
        title={title}
        aria-label={hint || "填空"}
        data-tiku-blank
        onClick={open}
        className={clsx("tiku-blank", hot)}
        style={{ width: `${em}em` }}
      />
      {hint && <sup className="text-[0.6em] leading-none text-ink-faint">{hint}</sup>}
    </span>
  );
}

/**
 * 图片 + 贴纸式挖空。
 *
 * `oiMask` 为真时（复习界面）遮罩盖住图：没揭开的画成一块实心色块，
 * 揭开的那一组露出图并显示答案。查看/编辑界面不传它，只画虚线框标出「这里会被遮」，
 * 因为那两处要看的是原图。
 */
function MediaImage({
  asset,
  alt,
  width,
  regions,
  oiMask,
  openGids,
  activeGid,
  onToggleRegion,
}: {
  asset: string;
  alt: string;
  /** 显示宽度：容器宽度的百分比（5~100），省略 = 原尺寸 */
  width?: number;
  regions?: OiRegion[];
  oiMask?: boolean;
  /** 已经揭开的组号（含整面翻开时的当前组） */
  openGids?: Set<number>;
  /** 当前复习组：只有属于它的遮罩才允许单点开合 */
  activeGid?: number;
  onToggleRegion?: (gid: number) => void;
}) {
  const url = useMediaUrl(asset);
  if (!url) {
    return (
      <span className="my-2 inline-flex h-16 min-w-24 animate-pulse items-center justify-center rounded-md border border-dashed border-line bg-black/[0.02] px-3 text-[11.5px] text-ink-faint">
        {alt || "图片"}（读取中）
      </span>
    );
  }
  return (
    <span
      className="relative my-2 inline-block max-w-full align-top"
      style={width ? { width: `${width}%` } : undefined}
    >
      <img
        src={url}
        alt={alt}
        className="block max-h-[60vh] max-w-full rounded-md border border-line bg-white object-contain"
        style={width ? { width: "100%", height: "auto" } : undefined}
      />
      {regions?.map((r, i) => {
        const open = !!openGids?.has(r.gid);
        const covered = !!oiMask && !open;
        // 只有当前组能被单点开合：其他组的答案不该提前露出来。
        // 已揭开的同样可点——再点一下收回遮罩。
        const clickable = !!onToggleRegion && r.gid === activeGid;
        const answer = r.answer ?? "";
        // 字号分档：短答案照常用满，长答案降一档；再由框的宽高兜一道底，
        // 保证字永远落在框内（cqw/cqh 相对这块遮罩，见 index.css 的 .tiku-oi-cell）
        const len = [...answer].length;
        const base = len <= 4 ? 14 : len <= 9 ? 12.5 : len <= 18 ? 11 : 10;
        return (
          <span
            key={i}
            data-tiku-oi-region
            data-oi-gid={r.gid}
            data-oi-open={open ? "1" : "0"}
            data-oi-clickable={clickable ? "1" : "0"}
            title={
              clickable
                ? open
                  ? "点一下收起"
                  : "点一下只揭开这一块（空格看全部）"
                : "这一块不在本次复习组里（空格看全部）"
            }
            onClick={
              clickable
                ? (e) => {
                    // 不冒泡：这一下只作用于这块遮罩
                    e.stopPropagation();
                    onToggleRegion(r.gid);
                  }
                : undefined
            }
            style={{
              left: `${r.x / 10}%`,
              top: `${r.y / 10}%`,
              width: `${r.w / 10}%`,
              height: `${r.h / 10}%`,
            }}
            className={clsx(
              "tiku-oi-cell absolute flex items-center justify-center overflow-hidden rounded-[3px] px-1 text-center",
              covered
                ? "tiku-oi-cover"
                : open
                  ? "border border-accent/50 bg-white/90 text-accent"
                  : "border border-dashed border-accent/60 bg-accent-soft/45 text-accent",
              clickable && "cursor-pointer transition hover:bg-accent-soft hover:ring-1 hover:ring-accent/40",
            )}
          >
            {(open || !oiMask) && (
              <span
                className="tiku-oi-answer"
                // 上限按字数分档，再被框的宽高压下来；max(9px) 是「再小就看不见」的兜底
                style={{ fontSize: `max(9px, min(${base}px, 26cqw, 40cqh))` }}
              >
                {answer}
              </span>
            )}
          </span>
        );
      })}
    </span>
  );
}

/** 加粗 / 斜体 / 下划线 / 删除线 / 上标 / 下标 / 字体颜色：按 mark 顺序套成嵌套标签 */
function Marked({ text, marks, color }: { text: string; marks?: MarkName[]; color?: string }) {
  if (!text) return null;
  let node: ReactNode = text;
  // 字体色贴着文字套，外面再套粗斜体等标签，颜色不被别人的样式冲掉
  if (color) node = <span style={{ color }}>{node}</span>;
  for (const m of marks ?? []) {
    if (m === "bold") node = <strong>{node}</strong>;
    else if (m === "italic") node = <em>{node}</em>;
    else if (m === "underline") node = <u>{node}</u>;
    else if (m === "strike") node = <s>{node}</s>;
    else if (m === "sup") node = <sup>{node}</sup>;
    else if (m === "sub") node = <sub>{node}</sub>;
  }
  return <>{node}</>;
}

/** 建卡预览 / 查看界面里的填空：用朱砂色标出来「这里要被挖空」，内部还能带公式与样式 */
function ClozeSpan({
  gid,
  hint,
  text,
  reveal,
  onCollapse,
}: {
  gid: number;
  hint: string;
  text: string;
  /** 复习背面刚揭开的那一层：淡入一下，让人看清「刚才遮的就是这块」 */
  reveal?: boolean;
  /** 复习正面单独揭开的：再点一下收回遮罩 */
  onCollapse?: () => void;
}) {
  const inner = useMemo(() => parseContent(text), [text]);
  return (
    <span
      title={hint ? `提示：${hint}` : onCollapse ? "点一下收起" : "填空"}
      data-tiku-cloze
      data-tiku-cloze-clickable={onCollapse ? "1" : undefined}
      data-cloze-gid={gid}
      onClick={
        onCollapse
          ? (e) => {
              // 不冒泡：这一下只收起自己这一处
              e.stopPropagation();
              onCollapse();
            }
          : undefined
      }
      className={clsx(
        "rounded-sm bg-accent-soft px-0.5 text-accent decoration-accent/40 underline decoration-dotted underline-offset-[3px]",
        reveal && "tiku-cloze-in",
        onCollapse && "cursor-pointer transition hover:bg-accent/15",
      )}
    >
      {inner.length === 0
        ? "…"
        : inner.map((s, i) => {
            if (s.type === "text") return <Marked key={i} text={s.text} marks={s.marks} color={s.color} />;
            // 填空里塞独立公式没什么意义，一律按行内排
            if (s.type === "math") return <Formula key={i} latex={s.latex} display={false} />;
            return <span key={i}>{s.type === "cloze" ? s.text : ""}</span>;
          })}
    </span>
  );
}

/**
 * 正面「点一处揭一处」的状态。
 *
 * `units` 与正文里 blank 的先后一一对应（后端按同一遍遍历产出）。
 * 「揭开了哪些」按**这一处在下标里的位置**记，不按组号——同一道题里挖了三处，
 * 想先看第三处再看第一处是正常需求，按组号记会一揭全揭。
 * 再点一次已揭开的就收回，`onToggle` 两头都走它。
 * 图片遮罩每块本身就是独立的一组（一个 gid 一块），那边仍按 gid 记，见 Props。
 */
export interface BlankPlay {
  units: BlankUnit[];
  /** 已揭开的 blank 在 `units` 里的下标 */
  opened: Set<number>;
  onToggle: (index: number) => void;
}

interface Props {
  source: string | null | undefined;
  className?: string;
  /** 空内容的提示文字，不传就不显示 */
  placeholder?: string;
  /** 复习正面：填空标成「可点」，只有当前复习组的那几处真能点 */
  interactive?: boolean;
  /** 复习背面：填空是刚揭开的，给一个淡入 */
  reveal?: boolean;
  /** 复习正面：允许只揭开某几处，再点一下收回 */
  play?: BlankPlay;
  /** 复习界面：图片上的遮罩盖住图（查看/编辑界面不传，只画虚线框） */
  oiMask?: boolean;
  /** 图片遮罩里已经揭开的组号 */
  openGids?: Set<number>;
  /** 当前复习组：属于它的遮罩才能被单点开合 */
  activeGid?: number;
  onToggleRegion?: (gid: number) => void;
}

/** 段落里的片段 → 元素。填空与遮挡块各有自己的组件，其余是直接渲染。 */
function renderSegments(
  segments: Segment[],
  opts?: {
    interactive?: boolean;
    reveal?: boolean;
    play?: BlankPlay;
    oiMask?: boolean;
    openGids?: Set<number>;
    activeGid?: number;
    onToggleRegion?: (gid: number) => void;
  },
): ReactNode[] {
  /** 正文里第几处 blank，用来查它在 units 里的答案 */
  let bi = 0;
  return segments.map((s, i) => {
    if (s.type === "text") return <Marked key={i} text={s.text} marks={s.marks} color={s.color} />;
    if (s.type === "math") return <Formula key={i} latex={s.latex} display={s.display} />;
    if (s.type === "code") return <CodeBlock key={i} lang={s.lang} text={s.text} />;
    if (s.type === "blank") {
      const at = bi++;
      const unit = opts?.play?.units[at];
      // 已单独揭开的这一处：直接按答案渲染成朱砂的填空（和翻面后的样式一致），
      // 再点一下就收回遮罩
      if (unit && opts?.play?.opened.has(at)) {
        return (
          <ClozeSpan
            key={i}
            gid={unit.gid}
            hint={unit.hint}
            text={unit.answer}
            reveal
            onCollapse={() => opts.play!.onToggle(at)}
          />
        );
      }
      return (
        <Blank
          key={i}
          width={s.width}
          hint={s.hint}
          interactive={opts?.interactive}
          onOpen={
            unit?.current && opts?.play ? () => opts.play!.onToggle(at) : undefined
          }
        />
      );
    }
    if (s.type === "cloze")
      return (
        <ClozeSpan key={i} gid={s.gid} hint={s.hint} text={s.text} reveal={opts?.reveal} />
      );
    return (
      <MediaImage
        key={i}
        asset={s.asset}
        alt={s.alt}
        width={s.width}
        regions={s.regions}
        oiMask={opts?.oiMask}
        openGids={opts?.openGids}
        activeGid={opts?.activeGid}
        onToggleRegion={opts?.onToggleRegion}
      />
    );
  });
}

export function ContentView({
  source,
  className,
  placeholder,
  interactive,
  reveal,
  play,
  oiMask,
  openGids,
  activeGid,
  onToggleRegion,
}: Props) {
  const segments = useMemo(() => (source ? parseContent(source) : []), [source]);

  if (segments.length === 0) {
    return placeholder ? <span className="text-ink-faint">{placeholder}</span> : null;
  }

  return (
    <div className={clsx("tiku-content whitespace-pre-wrap break-words", className)}>
      {renderSegments(segments, {
        interactive,
        reveal,
        play,
        oiMask,
        openGids,
        activeGid,
        onToggleRegion,
      })}
    </div>
  );
}
