import { describe, expect, it } from "vitest";
import { assetIds, parseContent, plainText } from "./content";

describe("parseContent", () => {
  it("把行内公式从中文里切出来", () => {
    const segs = parseContent("两期比重差 $= \\dfrac{a-b}{1+a}$ 就是它");
    expect(segs).toEqual([
      { type: "text", text: "两期比重差 " },
      { type: "math", latex: "= \\dfrac{a-b}{1+a}", display: false },
      { type: "text", text: " 就是它" },
    ]);
  });

  it("独立公式可以跨行", () => {
    const segs = parseContent("前\n$$\n\\frac{A}{B}\n$$\n后");
    const math = segs.find((s) => s.type === "math");
    expect(math).toMatchObject({ display: true, latex: "\\frac{A}{B}" });
  });

  it("图片引用解析成 asset 节点", () => {
    const segs = parseContent("![提交历史](asset:8f14e45f-ceea-4670-8b5d-1a2b3c4d5e6f.png)说明");
    expect(segs[0]).toEqual({
      type: "image",
      alt: "提交历史",
      asset: "8f14e45f-ceea-4670-8b5d-1a2b3c4d5e6f.png",
    });
    expect(segs[1]).toEqual({ type: "text", text: "说明" });
  });

  it("\\$ 是字面量，不做公式定界符", () => {
    const segs = parseContent("花了 \\$5 买的");
    expect(segs).toEqual([{ type: "text", text: "花了 $5 买的" }]);
  });

  it("没闭合的 $ 原样保留", () => {
    const segs = parseContent("价格 $5 元，还是 $6 元");
    expect(segs.every((s) => s.type === "text")).toBe(true);
    expect(plainText("价格 $5 元，还是 $6 元")).toBe("价格 $5 元，还是 $6 元");
  });

  it("行内公式不跨行", () => {
    const segs = parseContent("$a\nb$");
    expect(segs.every((s) => s.type === "text")).toBe(true);
  });

  it("空公式定界符不吞正文", () => {
    const segs = parseContent("$$");
    expect(segs).toEqual([{ type: "text", text: "$$" }]);
  });

  it("相邻文本合并成一个片段", () => {
    const segs = parseContent("ab\\$cd");
    expect(segs).toEqual([{ type: "text", text: "ab$cd" }]);
  });

  it("不是 asset 的图片语法按普通文本处理", () => {
    const segs = parseContent("![外链](https://example.com/a.png)");
    expect(segs.every((s) => s.type === "text")).toBe(true);
    expect(plainText("![外链](https://example.com/a.png)")).toContain("https://");
  });

  it("遮挡块带字数，可带提示", () => {
    const segs = parseContent("比重差 {{blank:2}} 与 {{blank:3|符号}} 结束");
    expect(segs).toEqual([
      { type: "text", text: "比重差 " },
      { type: "blank", width: 2, hint: "" },
      { type: "text", text: " 与 " },
      { type: "blank", width: 3, hint: "符号" },
      { type: "text", text: " 结束" },
    ]);
  });

  it("遮挡块不会被当成填空组", () => {
    const segs = parseContent("{{blank:1}}");
    expect(segs).toHaveLength(1);
    expect(segs[0].type).toBe("blank");
  });

  it("样式标签切出带 marks 的文字段，可嵌套", () => {
    const segs = parseContent("前<b>粗<i>又斜</i></b>后");
    expect(segs.map((s) => (s.type === "text" ? [s.text, s.marks] : s.type))).toEqual([
      ["前", undefined],
      ["粗", ["bold"]],
      ["又斜", ["bold", "italic"]],
      ["后", undefined],
    ]);
  });

  it("认 <strong> / <em>，也认未闭合的孤立标签", () => {
    const segs = parseContent("<strong>甲</strong><em>乙");
    expect(segs).toEqual([
      { type: "text", text: "甲", marks: ["bold"] },
      { type: "text", text: "乙", marks: ["italic"] },
    ]);
  });

  it("不是样式的尖括号留在正文里", () => {
    const segs = parseContent("a<b 与 c>d");
    expect(plainText("a<b 与 c>d")).toBe("a<b 与 c>d");
    expect(segs).toHaveLength(1);
  });
});

describe("代码围栏", () => {
  it("切出 lang 与正文，正文里的 $ 与 <b> 不解析", () => {
    const src = "看这段：\n```cpp\nint a = $i < b;\nprintf(\"<b>\");\n```\n结束";
    const segs = parseContent(src);
    expect(segs.map((s) => s.type)).toEqual(["text", "code", "text"]);
    expect(segs[1]).toEqual({
      type: "code",
      lang: "cpp",
      text: 'int a = $i < b;\nprintf("<b>");',
    });
    // 围栏两侧的换行是块分隔，不该在正文里留下空行
    expect(segs[0]).toEqual({ type: "text", text: "看这段：" });
    expect(segs[2]).toEqual({ type: "text", text: "结束" });
  });

  it("语言可省略，空行留在代码里", () => {
    const segs = parseContent("```\na\n\nb\n```");
    expect(segs).toHaveLength(1);
    expect(segs[0]).toMatchObject({ type: "code", lang: "", text: "a\n\nb" });
  });

  it("没闭合的围栏按普通文字处理，不吞后面的内容", () => {
    const segs = parseContent("```\nint a = 1;");
    expect(segs.every((s) => s.type === "text")).toBe(true);
    expect(plainText("```\nint a = 1;")).toContain("int a = 1;");
  });

  it("正文中间的反引号不是围栏", () => {
    const segs = parseContent("用 ``` 包代码");
    expect(segs.every((s) => s.type === "text")).toBe(true);
  });
});

describe("plainText", () => {
  it("公式留 LaTeX，图片留 alt", () => {
    const src = "看图 ![趋势](asset:8f14e45f-ceea-4670-8b5d-1a2b3c4d5e6f.png)，增长率 $g$";
    const text = plainText(src);
    expect(text).toContain("［图：趋势］");
    expect(text).toContain("g");
    expect(text).not.toContain("asset:");
  });

  it("样式标签不进入纯文本", () => {
    expect(plainText("这是<b>重点</b>")).toBe("这是重点");
  });
});

describe("assetIds", () => {
  it("把引用的图片 id 都取出来", () => {
    const a = "8f14e45f-ceea-4670-8b5d-1a2b3c4d5e6f.png";
    const b = "11111111-2222-3333-4444-555555555555.jpg";
    const ids = assetIds(`![一](asset:${a})\n![二](asset:${b})`);
    expect(ids).toEqual([a, b]);
  });
});

describe("图片上的贴纸式挖空", () => {
  const A = "8f14e45f-ceea-4670-8b5d-1a2b3c4d5e6f.png";

  it("紧跟图片的 {{oi:…}} 变成 region，不再当正文", () => {
    const segs = parseContent(`![图](asset:${A}){{oi:1,100,200,300,400,%E5%B0%8F}}`);
    expect(segs).toHaveLength(1);
    const img = segs[0];
    expect(img.type).toBe("image");
    if (img.type !== "image") return;
    expect(img.regions).toEqual([
      { gid: 1, x: 100, y: 200, w: 300, h: 400, answer: "小" },
    ]);
  });

  it("多块遮罩用分号分隔，答案里的逗号被 uri 编码后不会切错", () => {
    const segs = parseContent(
      `![图](asset:${A}){{oi:1,0,0,100,100,%E5%B0%8F%2C%E5%A4%A7;2,500,500,200,200,}}`,
    );
    const img = segs[0];
    if (img.type !== "image") throw new Error("应该是图片段");
    expect(img.regions?.map((r) => [r.gid, r.x, r.answer])).toEqual([
      [1, 0, "小,大"],
      [2, 500, ""],
    ]);
  });

  it("没有 oi 的图片照旧是普通图片", () => {
    const segs = parseContent(`![图](asset:${A}) 后面还有字`);
    expect(segs[0].type).toBe("image");
    if (segs[0].type !== "image") return;
    expect(segs[0].regions).toBeUndefined();
    expect(segs[1]).toMatchObject({ type: "text", text: " 后面还有字" });
  });

  it("纯文本预览只留图片描述，不吐坐标串", () => {
    const text = plainText(`![图](asset:${A}){{oi:1,100,200,300,400,%E5%B0%8F}}`);
    expect(text).toBe("［图：图］");
  });

  it("?w= 宽度参数：合法值带出，越界钳制，缺省不带", () => {
    const ok = parseContent(`![图](asset:${A}?w=60)`);
    expect(ok[0]).toMatchObject({ type: "image", width: 60 });
    // 越界钳到 100
    const big = parseContent(`![图](asset:${A}?w=250)`);
    expect(big[0]).toMatchObject({ type: "image", width: 100 });
    // 没有宽度参数时 undefined，后面的正文照常解析
    const none = parseContent(`![图](asset:${A}) 正文`);
    expect(none[0]).toMatchObject({ type: "image", width: undefined });
    expect(none[1]).toMatchObject({ type: "text", text: " 正文" });
    // 宽度与遮罩可以同时存在
    const both = parseContent(`![图](asset:${A}?w=50){{oi:1,0,0,500,500,}}`);
    expect(both[0]).toMatchObject({ type: "image", width: 50 });
  });
});
