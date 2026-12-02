/**
 * 代码专区的只读渲染：复习、查看、建卡预览都走这里。
 *
 * 和编辑器里的代码块（FieldEditor 的 node view）长得一样，但这边是纯展示：
 * 左边标语言，右边两个小动作——配色开关、复制。
 * 着色只做词法级（见 `lib/highlight`），纯文本节点渲染，不拼 innerHTML。
 */

import { Check, Copy } from "lucide-react";
import { useMemo, useState } from "react";
import { highlight, langLabel, resolveLang } from "../lib/highlight";
import { setCodeColor, useCodeColor } from "../lib/prefs";

interface Props {
  lang: string;
  text: string;
}

/** 优先用剪贴板 API；WebView 里偶尔不可用，退回 select + execCommand */
async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.left = "-9999px";
      document.body.append(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }
}

export function CodeBlock({ lang, text }: Props) {
  const color = useCodeColor();
  const [copied, setCopied] = useState(false);

  const id = useMemo(() => resolveLang(lang, text), [lang, text]);
  const tokens = useMemo(() => (color === "on" ? highlight(text, id) : null), [color, text, id]);

  return (
    <div className="tiku-code">
      <div className="tiku-code-bar">
        <span className="tiku-code-lang-label">{langLabel(id)}</span>
        <div className="tiku-code-actions">
          <button
            type="button"
            title={
              color === "on"
                ? "代码配色：彩色（教材风格的关键字 / 字符串 / 注释着色），点一下变单色"
                : "代码配色：单色（只留正文字色），点一下恢复彩色"
            }
            className={color === "on" ? "is-on" : undefined}
            onClick={() => setCodeColor(color === "on" ? "off" : "on")}
          >
            {color === "on" ? "彩色" : "单色"}
          </button>
          <button
            type="button"
            title="复制这段代码"
            onClick={() => {
              void copyText(text).then((ok) => {
                if (!ok) return;
                setCopied(true);
                window.setTimeout(() => setCopied(false), 1400);
              });
            }}
          >
            {copied ? <Check size={11} strokeWidth={2} /> : <Copy size={11} strokeWidth={1.8} />}
            <span>{copied ? "已复制" : "复制"}</span>
          </button>
        </div>
      </div>
      <pre className="tiku-code-body">
        <code>
          {tokens
            ? tokens.map((t, i) =>
                t.kind === "plain" ? (
                  t.text
                ) : (
                  <span key={i} className={`tok-${t.kind}`}>
                    {t.text}
                  </span>
                ),
              )
            : text}
        </code>
      </pre>
    </div>
  );
}
