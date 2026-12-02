const fs = require("fs");
const path = require("path");
const { mathjax } = require("mathjax-full/js/mathjax.js");
const { TeX } = require("mathjax-full/js/input/tex.js");
const { SVG } = require("mathjax-full/js/output/svg.js");
const { liteAdaptor } = require("mathjax-full/js/adaptors/liteAdaptor.js");
const { RegisterHTMLHandler } = require("mathjax-full/js/handlers/html.js");
const { AllPackages } = require("mathjax-full/js/input/tex/AllPackages.js");
const { Resvg } = require("@resvg/resvg-js");

const adaptor = liteAdaptor();
RegisterHTMLHandler(adaptor);

const texInput = new TeX({ packages: AllPackages });
const svgOutput = new SVG({ fontCache: "none" });
const doc = mathjax.document("", { InputJax: texInput, OutputJax: svgOutput });

const outDir = path.join(__dirname, "..", "_verify");
fs.mkdirSync(outDir, { recursive: true });

const cases = [
  { name: "math", tex: "x = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}" },
  { name: "cjk", tex: "\\text{增长率} = \\frac{\\text{本期} - \\text{基期}}{\\text{基期}} \\times 100\\%" },
];

let failed = 0;

for (const c of cases) {
  const node = doc.convert(c.tex, { display: true, em: 16, ex: 8, containerWidth: 1200 });
  const html = adaptor.innerHTML(node);
  const m = html.match(/<svg[\s\S]*?<\/svg>/);
  if (!m) {
    console.log(`${c.name}: NO SVG OUTPUT`);
    failed++;
    continue;
  }
  let svg = m[0].replace(/currentColor/g, "#000000");
  if (!/xmlns=/.test(svg)) {
    svg = svg.replace("<svg", '<svg xmlns="http://www.w3.org/2000/svg"');
  }

  fs.writeFileSync(path.join(outDir, `${c.name}.svg`), svg);

  const paths = (svg.match(/<path/g) || []).length;
  const texts = (svg.match(/<text/g) || []).length;
  const uses = (svg.match(/<use/g) || []).length;

  const png = new Resvg(svg, {
    background: "white",
    fitTo: { mode: "zoom", value: 2 },
  })
    .render()
    .asPng();
  fs.writeFileSync(path.join(outDir, `${c.name}.png`), png);

  const fontFree = texts === 0;
  console.log(
    `${c.name.padEnd(4)}  path=${String(paths).padStart(3)}  text=${String(texts).padStart(2)}  use=${String(uses).padStart(3)}  ` +
      `svg=${svg.length}B  png=${png.length}B  ${fontFree ? "无字体依赖 OK" : "含 <text>，依赖系统字体"}`
  );
}

process.exit(failed ? 1 : 0);
