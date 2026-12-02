import { describe, expect, it } from "vitest";
import {
  latexTextToMath,
  linearToLatex,
  looksLikeLatexMath,
  looksLikeLinearMath,
  ommlToLatex,
  stripWordConditionals,
  type OmmlNode,
} from "./omml";

/** 造 OMML 树的简写：tag + 文本或子节点 */
function t(text: string): OmmlNode {
  return { tag: "t", attrs: {}, children: [], text };
}
function r(text: string): OmmlNode {
  return { tag: "r", attrs: {}, children: [t(text)], text };
}
function el(tag: string, children: OmmlNode[], attrs: Record<string, string> = {}): OmmlNode {
  const text = children.map((c) => c.text).join("");
  return { tag, attrs, children, text };
}

describe("ommlToLatex", () => {
  it("截图里的公式：基期 = 现期 − 增长量 = 现期/(1+增长率) = 增长量/增长率", () => {
    const tree = el("omath", [
      r("基期 = 现期 − 增长量 = "),
      el("f", [
        el("num", [r("现期")]),
        el("den", [r("1 + 增长率")]),
      ]),
      r(" = "),
      el("f", [
        el("num", [r("增长量")]),
        el("den", [r("增长率")]),
      ]),
    ]);
    const { latex, degraded } = ommlToLatex(tree);
    expect(degraded).toBe(0);
    expect(latex).toBe(
      "\\text{基期} = \\text{现期} - \\text{增长量} = " +
        "\\frac{\\text{现期}}{1 + \\text{增长率}} = " +
        "\\frac{\\text{增长量}}{\\text{增长率}}",
    );
  });

  it("上下标：x 的下标 1 上标 2", () => {
    const tree = el("omath", [
      el("sSubSup", [
        el("e", [r("x")]),
        el("sub", [r("1")]),
        el("sup", [r("2")]),
      ]),
    ]);
    expect(ommlToLatex(tree).latex).toBe("x_{1}^{2}");
  });

  it("根号：隐藏次数 → \\sqrt{}，带次数 → \\sqrt[]{}", () => {
    const hidden = el("rad", [
      el("degpr", [el("deghide", [], { "m:val": "on" })]),
      el("e", [r("9")]),
    ]);
    expect(ommlToLatex(hidden).latex).toBe("\\sqrt{9}");

    const shown = el("rad", [
      el("degpr", []),
      el("deg", [r("3")]),
      el("e", [r("8")]),
    ]);
    expect(ommlToLatex(shown).latex).toBe("\\sqrt[3]{8}");
  });

  it("定界符：默认圆括号，自定义方括号", () => {
    const parens = el("omath", [
      el("d", [el("dpr", []), el("e", [r("x + y")])]),
    ]);
    expect(ommlToLatex(parens).latex).toBe("(x + y)");

    const brackets = el("omath", [
      el("d", [
        el("dpr", [el("begchr", [], { "m:val": "[" }), el("endchr", [], { "m:val": "]" })]),
        el("e", [r("x")]),
      ]),
    ]);
    expect(ommlToLatex(brackets).latex).toBe("[x]");
  });

  it("求和带上下限", () => {
    const tree = el("omath", [
      el("nary", [
        el("narypr", [el("chr", [], { "m:val": "∑" })]),
        el("sub", [r("i = 1")]),
        el("sup", [r("n")]),
        el("e", [r("a")]),
      ]),
    ]);
    expect(ommlToLatex(tree).latex).toBe("\\sum_{i = 1}^{n} a");
  });

  it("常用 Unicode 运算符映射并转义特殊字符", () => {
    const tree = el("omath", [r("2 × 3 ÷ 4 ≥ 50%")]);
    expect(ommlToLatex(tree).latex).toBe("2 \\times 3 \\div 4 \\ge 50\\%");
  });

  it("矩阵容器转成 matrix 环境", () => {
    const tree = el("omath", [
      r("A = "),
      el("m", [el("mr", [el("e", [r("1 & 2")])])]),
    ]);
    const { latex, degraded } = ommlToLatex(tree);
    expect(degraded).toBe(0);
    expect(latex).toBe("A = \\begin{matrix}1 \\& 2\\end{matrix}");
  });
});

describe("stripWordConditionals", () => {
  it("剥掉隐藏型条件注释壳，OMML 露出来（Word 剪贴板真实形状）", () => {
    const wordHtml = [
      '<html xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">',
      "<body>",
      "<p class=MsoNormal>",
      "<!--[if gte msEquation 12]><m:oMathPara><m:oMath><m:r><m:t>基期</m:t></m:r>",
      '<m:f><m:num><m:r><m:t>现期</m:t></m:r></m:num><m:den><m:r><m:t>1+增长率</m:t></m:r></m:den></m:f>',
      "</m:oMath></m:oMathPara><![endif]-->",
      "<![if !msEquation]><img width=100 src='x.wmf'><![endif]>",
      "</p>",
      "</body>",
      "</html>",
    ].join("");
    const out = stripWordConditionals(wordHtml);
    expect(out).not.toContain("<!--[if");
    expect(out).not.toContain("<![endif]");
    expect(out).toContain("<m:oMathPara>");
    expect(out).toContain("<img");
  });

  it("没有条件注释的 HTML 原样返回", () => {
    const plain = "<p><m:oMath><m:t>x</m:t></m:oMath></p>";
    expect(stripWordConditionals(plain)).toBe(plain);
  });
});

describe("linearToLatex（WPS/老 Word 降级线性串，用真实剪贴板样本）", () => {
  it("WPS 剪贴板抓到的真实串：堆叠分式还原", () => {
    // 来源：本机 WPS（Word 兼容模式）复制公式后的 text/plain，含占位符尾巴
    const real =
      "基期=现期-增长量=现期/(1+增长率)=增长量/增长率在此处键入公式。";
    expect(linearToLatex(real)).toBe(
      "\\text{基期} = \\text{现期} - \\text{增长量} = " +
        "\\frac{\\text{现期}}{1 + \\text{增长率}} = " +
        "\\frac{\\text{增长量}}{\\text{增长率}}",
    );
  });

  it("上下标与括号吸收", () => {
    expect(linearToLatex("x^2+y_(n+1)")).toBe("x^{2} + y_{n + 1}");
    expect(linearToLatex("a/(b+c)/d")).toBe("\\frac{\\frac{a}{b + c}}{d}");
  });

  it("结构符后带空格也能吃上括号组（曾经 / 后空格吞斜杠的 bug）", () => {
    expect(linearToLatex("a / (b + c)")).toBe("\\frac{a}{b + c}");
    expect(linearToLatex("基期=现期-增长量=现期 / (1 + 增长率)=增长量 / 增长率")).toBe(
      "\\text{基期} = \\text{现期} - \\text{增长量} = " +
        "\\frac{\\text{现期}}{1 + \\text{增长率}} = " +
        "\\frac{\\text{增长量}}{\\text{增长率}}",
    );
    expect(linearToLatex("x ^ 2")).toBe("x^{2}");
  });

  it("被分式消费的括号吸收，独立括号按字面保留", () => {
    // (…)/… 括号被分式吸收——正是期望的堆叠分式效果
    expect(linearToLatex("增长率=(现期-基期)/基期")).toBe(
      "\\text{增长率} = \\frac{\\text{现期} - \\text{基期}}{\\text{基期}}",
    );
    // 括号后面不是结构符，按字面保留（判据：纯 ASCII 无结构符不转换，防误伤普通文本）
    expect(linearToLatex("(现期+基期)+c")).toBe("(\\text{现期} + \\text{基期}) + c");
  });

  it("判据：结构符或 CJK+运算符才认，普通句子与已有 LaTeX 不动", () => {
    expect(looksLikeLinearMath("基期=现期-增长量=现期/(1+增长率)")).toBe(true);
    expect(looksLikeLinearMath("增长率为 20%，去年为 10%")).toBe(false);
    expect(looksLikeLinearMath("\\frac{a}{b}")).toBe(false);
    expect(linearToLatex("增长率为 20%，去年为 10%")).toBeNull();
  });

  it("WPS 堆叠公式的压扁文本（无结构标记）：解析只能产出无分式的拼接——粘贴层据此降级不硬转", () => {
    // 来源：本机 WPS 复制「专业格式」公式，text/plain 压扁 + HTML 只有 ksohtml 截图
    expect(linearToLatex("基期=现期−增长量=现期1+增长率=增长量增长率")).toBe(
      "\\text{基期} = \\text{现期} - \\text{增长量} = " +
        "\\text{现期}1 + \\text{增长率} = \\text{增长量增长率}",
    );
  });
});

describe("WPS「转换为LaTeX代码」纯文本", () => {
  const latex =
    "\\text{基期}=\\text{现期}-\\text{增长量}=" +
    "\\frac{\\text{现期}}{1+\\text{增长率}}=" +
    "\\frac{\\text{增长量}}{\\text{增长率}}";

  it("识别裸 LaTeX，但不把 Windows 路径当公式", () => {
    expect(looksLikeLatexMath(latex)).toBe(true);
    expect(looksLikeLatexMath("C:\\Users\\user\\Documents")).toBe(false);
    expect(looksLikeLatexMath("增长率为 20%，去年为 10%")).toBe(false);
  });

  it("支持 $…$ / $$…$$ / \\(…\\) / \\[…\\] 定界符并判断行内/独立", () => {
    expect(latexTextToMath("$$" + latex + "$$")).toEqual({ latex, display: true });
    expect(latexTextToMath("\\[" + latex + "\\]")).toEqual({ latex, display: true });
    expect(latexTextToMath("\\(" + latex + "\\)")).toEqual({ latex, display: false });
    expect(latexTextToMath("$" + latex + "$")).toEqual({ latex, display: false });
  });

  it("普通文本返回 null，不当公式", () => {
    expect(latexTextToMath("基期是现期减去增长量")).toBeNull();
    expect(latexTextToMath("C:\\Users\\user\\Desktop")).toBeNull();
  });
});
