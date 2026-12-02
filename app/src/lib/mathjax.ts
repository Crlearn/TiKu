/**
 * LaTeX → SVG（MathJax 3，SVG 输出 + fontCache: none）。
 *
 * 为什么在前端渲染而不是调后端：复习界面要的是「立刻显示」，走 IPC 转 PNG 多一次
 * 往返、多一次位图缩放；SVG 内联在 WebView 里天然清晰。后端 resvg 那条链路只服务导出。
 *
 * fontCache: "none" 让 MathJax 把字形展开成 <path>，每个公式自带全部图形，
 * 不是用 <use> 引用共享符号表——这样同一段 SVG 丢到任何地方（导出、剪贴板）都能画。
 * 实测纯数学公式 0 个 <text> 节点，零字体依赖，详见 docs/RENDER.md。
 *
 * 引擎是懒加载的：mathjax-full（AllPackages + SVG 字体表）约 1.5 MB，
 * 用动态 import 拆成独立 chunk，首屏不下载不解析；第一次渲染公式（或 App 启动时
 * 调 `preloadMathJax` 预热）才拉取。加载完成前的公式先显示 LaTeX 原文，随后换 SVG。
 */

interface Engine {
  convert: (latex: string, opts: { display: boolean }) => unknown;
  outerHTML: (node: unknown) => string;
}

let enginePromise: Promise<Engine> | null = null;

/** HTML handler 只需注册一次（MathJax 全局表）；重复注册只是叠加无害的 handler */
let handlerRegistered = false;

function buildEngine(
  deps: [
    typeof import("mathjax-full/js/adaptors/browserAdaptor.js"),
    typeof import("mathjax-full/js/handlers/html.js"),
    typeof import("mathjax-full/js/input/tex.js"),
    typeof import("mathjax-full/js/input/tex/AllPackages.js"),
    typeof import("mathjax-full/js/mathjax.js"),
    typeof import("mathjax-full/js/output/svg.js"),
  ],
): Engine {
  const [{ browserAdaptor }, { RegisterHTMLHandler }, { TeX }, { AllPackages }, { mathjax }, { SVG }] =
    deps;
  if (!handlerRegistered) {
    RegisterHTMLHandler(browserAdaptor());
    handlerRegistered = true;
  }
  const adaptor = browserAdaptor();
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
  return {
    convert: (latex, opts) => doc.convert(latex, opts),
    outerHTML: (node) => adaptor.outerHTML(node as never),
  };
}

function loadEngine(): Promise<Engine> {
  if (!enginePromise) {
    enginePromise = Promise.all([
      import("mathjax-full/js/adaptors/browserAdaptor.js"),
      import("mathjax-full/js/handlers/html.js"),
      import("mathjax-full/js/input/tex.js"),
      import("mathjax-full/js/input/tex/AllPackages.js"),
      import("mathjax-full/js/mathjax.js"),
      import("mathjax-full/js/output/svg.js"),
    ]).then((deps) => buildEngine(deps));
  }
  return enginePromise;
}

/** App 启动时预热：chunk 在后台下载，首屏不阻塞，公式不用等太久。 */
export function preloadMathJax(): void {
  void loadEngine().catch(() => {
    // 预热失败不打扰用户：下次真正渲染公式时会重试（enginePromise 复位）
    enginePromise = null;
  });
}

/** 公式渲染结果的会话级缓存：列表翻来翻去不重复排版。 */
const cache = new Map<string, string>();
const MAX_CACHE = 400;

function texToSvgWith(eng: Engine, latex: string, display: boolean): string {
  const key = `${display ? "D" : "I"}${latex}`;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;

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

/** 异步渲染：引擎就绪后返回 SVG；语法错误不抛给组件，降级文案放 error。 */
export async function texToSvgSafe(
  latex: string,
  display: boolean,
): Promise<{ svg: string | null; error: string | null }> {
  try {
    const eng = await loadEngine();
    return { svg: texToSvgWith(eng, latex, display), error: null };
  } catch (e) {
    const msg =
      e && typeof e === "object" && "message" in e
        ? String((e as { message: unknown }).message)
        : String(e);
    return { svg: null, error: msg };
  }
}

// ---------------- LaTeX → MathML（复制公式到 Word 用） ----------------

/**
 * Word 粘贴 MathML 会自动转成它的原生公式（OMML），这条路是 Office 官方支持的。
 * MathJax 没把 MathML 输出 jax 打进 mathjax-full 的 output 目录，但 TeX 输入的
 * 内部树本来就是 MmlNode——用 `SerializedMmlVisitor` 序列化即是标准 MathML 串。
 * 依旧懒加载（独立 chunk），复制前由编辑器按文档里的公式预热进缓存，
 * 复制事件必须同步 setData，不能现算，所以查不到缓存就降级成纯 LaTeX 文本。
 */

interface MmlEngine {
  convert: (latex: string) => string;
}

let mmlPromise: Promise<MmlEngine> | null = null;
const mmlCache = new Map<string, string>();

function loadMmlEngine(): Promise<MmlEngine> {
  if (!mmlPromise) {
    mmlPromise = Promise.all([
      import("mathjax-full/js/adaptors/browserAdaptor.js"),
      import("mathjax-full/js/handlers/html.js"),
      import("mathjax-full/js/input/tex.js"),
      import("mathjax-full/js/input/tex/AllPackages.js"),
      import("mathjax-full/js/mathjax.js"),
      import("mathjax-full/js/core/MmlTree/SerializedMmlVisitor.js"),
    ]).then(
      ([
        { browserAdaptor },
        { RegisterHTMLHandler },
        { TeX },
        { AllPackages },
        { mathjax },
        { SerializedMmlVisitor },
      ]) => {
        if (!handlerRegistered) {
          RegisterHTMLHandler(browserAdaptor());
          handlerRegistered = true;
        }
        const tex = new TeX({
          packages: AllPackages,
          formatError: (_jax: unknown, err: unknown) => {
            throw err;
          },
        });
        // 不给真正的 OutputJax（包里没有 MathML 输出）：占位一个空 typeset，
        // convert 就只编译到内部 MmlNode 树并返回 mitem.root
        const doc = mathjax.document("", {
          InputJax: tex,
          OutputJax: { options: {}, typeset: () => {} } as never,
        });
        const visitor = new SerializedMmlVisitor();
        return {
          convert: (latex: string) => {
            const node = doc.convert(latex, {}) as { root?: unknown } | unknown;
            const root = (node as { root?: unknown }).root ?? node;
            const mml = String(visitor.visitTree(root as never));
            // Word 端按命名空间识别 <math>，没有 xmlns 就补上
            return mml.includes("xmlns=")
              ? mml
              : mml.replace("<math", '<math xmlns="http://www.w3.org/1998/Math/MathML"');
          },
        };
      },
    );
  }
  return mmlPromise;
}

/** 预热单条公式的 MathML（编辑器文档里出现过的公式都该喂进来）。失败静默，复制时降级。 */
export async function prefetchTexMml(latex: string): Promise<void> {
  const key = latex.trim();
  if (!key || mmlCache.has(key)) return;
  try {
    const eng = await loadMmlEngine();
    mmlCache.set(key, eng.convert(key));
  } catch {
    // 转不出的 LaTeX：复制时查不到缓存，走纯文本降级
  }
}

/** 同步查询预热结果；null 表示没预热到，调用方应降级为纯 LaTeX 文本。 */
export function texToMmlCached(latex: string): string | null {
  return mmlCache.get(latex.trim()) ?? null;
}
