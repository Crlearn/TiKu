/**
 * LaTeX → SVG（MathJax 3，SVG 输出 + fontCache: none）。
 *
 * 为什么在前端渲染而不是调后端：复习界面要的是「立刻显示」，走 IPC 转 PNG 多一次
 * 往返、多一次位图缩放；SVG 内联在 WebView 里天然清晰。后端 resvg 那条链路只服务导出。
 *
 * fontCache: "none" 让 MathJax 把字形展开成 <path>，每个公式自带全部图形，
 * 不是用 <use> 引用共享符号表——这样同一段 SVG 丢到任何地方（导出、剪贴板）都能画。
 * 实测纯数学公式 0 个 <text> 节点，零字体依赖，详见 docs/RENDER.md。
 */

import { browserAdaptor } from "mathjax-full/js/adaptors/browserAdaptor.js";
import { RegisterHTMLHandler } from "mathjax-full/js/handlers/html.js";
import { TeX } from "mathjax-full/js/input/tex.js";
import { AllPackages } from "mathjax-full/js/input/tex/AllPackages.js";
import { mathjax } from "mathjax-full/js/mathjax.js";
import { SVG } from "mathjax-full/js/output/svg.js";

interface Engine {
  convert: (latex: string, opts: { display: boolean }) => unknown;
  outerHTML: (node: unknown) => string;
}

let engine: Engine | null = null;

function instance(): Engine {
  if (engine) return engine;
  const adaptor = browserAdaptor();
  RegisterHTMLHandler(adaptor);
  const tex = new TeX({
    packages: AllPackages,
    // 默认行为是把错误画成红色行内文字，混在正文里很难看；这里让它抛出来，
    // 由调用方决定兜底样式（见 texToSvg）。
    formatError: (_jax: unknown, err: unknown) => {
      throw err;
    },
  });
  const svg = new SVG({ fontCache: "none" });
  const doc = mathjax.document(document, { InputJax: tex, OutputJax: svg });
  engine = {
    convert: (latex, opts) => doc.convert(latex, opts),
    outerHTML: (node) => adaptor.outerHTML(node as never),
  };
  return engine;
}

/** 公式渲染结果的会话级缓存：列表翻来翻去不重复排版。 */
const cache = new Map<string, string>();
const MAX_CACHE = 400;

export function texToSvg(latex: string, display: boolean): string {
  const key = `${display ? "D" : "I"}${latex}`;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;

  const eng = instance();
  const raw = eng.outerHTML(eng.convert(latex, { display }));
  // MathJax 返回的是 <mjx-container><svg>…</svg></mjx-container>。只用里面的 svg：
  // mjx-container 的 display/对齐依赖 MathJax 自己注入的样式表，我们不引那张表，
  // 裸 svg 靠 width/height（ex）和 vertical-align 就能正确内联。
  const m = /<svg[\s\S]*<\/svg>/.exec(raw);
  let svg = m ? m[0] : raw;
  // 浏览器内联解析不需要 xmlns，但导出/剪贴板拿到的字符串需要，统一补上
  if (!svg.includes("xmlns=")) {
    svg = svg.replace("<svg", '<svg xmlns="http://www.w3.org/2000/svg"');
  }
  if (cache.size >= MAX_CACHE) cache.clear();
  cache.set(key, svg);
  return svg;
}

/** 容错版：语法错误不抛给组件，返回错误文案由界面降级显示。 */
export function texToSvgSafe(
  latex: string,
  display: boolean,
): { svg: string | null; error: string | null } {
  try {
    return { svg: texToSvg(latex, display), error: null };
  } catch (e) {
    const msg =
      e && typeof e === "object" && "message" in e
        ? String((e as { message: unknown }).message)
        : String(e);
    return { svg: null, error: msg };
  }
}
