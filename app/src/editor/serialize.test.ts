import { describe, expect, it } from "vitest";
import { schema } from "./schema";
import {
  clozeGids,
  clozeWarnings,
  docToMarker,
  docToPlain,
  markerToDoc,
  nextClozeGid,
  normalizeTypedMath,
  remapClozeGids,
  valueToDoc,
  valueToPlain,
  valueToPreviewSegments,
} from "./serialize";

describe("markerToDoc / docToMarker", () => {
  it("空串得到一个空段落", () => {
    const doc = markerToDoc("");
    expect(doc.childCount).toBe(1);
    expect(doc.firstChild?.type.name).toBe("paragraph");
    expect(docToMarker(doc)).toBe("");
  });

  it("纯文本原样往返", () => {
    const src = "基期比重等于部分量除以整体量";
    expect(docToMarker(markerToDoc(src))).toBe(src);
  });

  it("换行变段落，往返不丢", () => {
    const src = "第一行\n第二行\n\n第四行";
    const doc = markerToDoc(src);
    // 空行本身也是一个空段落，拼回去才是原样的双换行
    expect(doc.childCount).toBe(4);
    expect(docToMarker(doc)).toBe(src);
  });

  it("行内公式往返", () => {
    const src = "增长率 $a$ 与整体增长率 $b$ 的关系";
    const doc = markerToDoc(src);
    const names: string[] = [];
    doc.descendants((n) => {
      names.push(n.type.name);
      return true;
    });
    expect(names).toContain("math_inline");
    expect(docToMarker(doc)).toBe(src);
  });

  it("独立公式独占一块", () => {
    const src = "说明：\n$$\\dfrac{A}{B}$$\n结论";
    const doc = markerToDoc(src);
    expect(doc.childCount).toBe(3);
    expect(doc.child(1).type.name).toBe("math_block");
    expect(docToMarker(doc)).toBe(src);
  });

  it("图片往返，alt 保留", () => {
    const src = "![提交历史](asset:6f1c9a2e-1f2b-4a3c-9d4e-2b7c8f9a0d1e.png)";
    const doc = markerToDoc(src);
    expect(doc.firstChild?.firstChild?.type.name).toBe("image");
    expect(docToMarker(doc)).toBe(src);
  });

  it("图片宽度往返，?w= 进 attrs，越界值被钳制", () => {
    const src = "![图](asset:6f1c9a2e-1f2b-4a3c-9d4e-2b7c8f9a0d1e.png?w=60)";
    const doc = markerToDoc(src);
    const img = doc.firstChild?.firstChild;
    expect(img?.attrs.width).toBe(60);
    expect(docToMarker(doc)).toBe(src);
    // 越界值钳到 5~100，序列化后落回规范形态
    const wide = markerToDoc("![图](asset:6f1c9a2e-1f2b-4a3c-9d4e-2b7c8f9a0d1e.png?w=250)");
    const node = wide.firstChild?.firstChild;
    expect(node?.attrs.width).toBe(100);
    expect(docToMarker(wide)).toBe("![图](asset:6f1c9a2e-1f2b-4a3c-9d4e-2b7c8f9a0d1e.png?w=100)");
    // 无宽度的图序列化不带参数
    const plain = markerToDoc("![图](asset:6f1c9a2e-1f2b-4a3c-9d4e-2b7c8f9a0d1e.png)");
    expect(plain.firstChild?.firstChild?.attrs.width).toBeNull();
  });

  it("填空往返，带提示", () => {
    const src = "比重差 {{c1::小于}} 增长率的差 {{c2::绝对值::注意符号}}";
    const doc = markerToDoc(src);
    expect(clozeGids(doc)).toEqual([1, 2]);
    expect(docToMarker(doc)).toBe(src);
  });

  it("加粗 / 斜体 / 下划线往返，嵌套不乱", () => {
    const src = "正常<b>加粗</b><i>斜</i><b><i>又粗又斜</i></b><u>下划线</u>";
    const doc = markerToDoc(src);
    const marks: string[][] = [];
    doc.descendants((n) => {
      if (n.isText) marks.push(n.marks.map((m) => m.type.name));
      return true;
    });
    expect(marks).toEqual([[], ["bold"], ["italic"], ["bold", "italic"], ["underline"]]);
    // 序列化按「已经打开的标签不重复开关」输出，斜体段会把后面的粗斜段一起包住；
    // 语义一样，再读写一次就稳定在这种规范形式
    const canonical = "正常<b>加粗</b><i>斜<b>又粗又斜</b></i><u>下划线</u>";
    expect(docToMarker(doc)).toBe(canonical);
    expect(docToMarker(markerToDoc(canonical))).toBe(canonical);
  });

  it("样式跨公式时标签不断开，整段包住", () => {
    const doc = schema.node("doc", null, [
      schema.node("paragraph", null, [
        schema.text("粗", [schema.marks.bold.create()]),
        schema.node("math_inline", { latex: "a" }),
        schema.text("粗", [schema.marks.bold.create()]),
      ]),
    ]);
    expect(docToMarker(doc)).toBe("<b>粗$a$粗</b>");
    // 反过来也能读回来：公式两侧仍是加粗文字
    expect(docToMarker(markerToDoc("<b>粗$a$粗</b>"))).toBe("<b>粗$a$粗</b>");
  });

  it("字体颜色带值往返，相邻异色各自闭合", () => {
    const src = "普通<color=#b8452f>朱砂</color><b><color=#2f5a8f>靛蓝</color></b>";
    const doc = markerToDoc(src);
    const colors: (string | null)[] = [];
    doc.descendants((n) => {
      if (n.isText) {
        const m = n.marks.find((x) => x.type.name === "color");
        colors.push(m ? String(m.attrs.color) : null);
      }
      return true;
    });
    expect(colors).toEqual([null, "#b8452f", "#2f5a8f"]);
    expect(docToMarker(doc)).toBe(src);
    expect(docToMarker(markerToDoc(src))).toBe(src);
    // 大小写归一；非法色值当成普通文字，不进 mark
    expect(docToMarker(markerToDoc("<color=#ABCDEF>大写</color>"))).toBe("<color=#abcdef>大写</color>");
    // 非六位色值的开标签不认，只把闭合标签吃掉，文字照常保留
    expect(docToMarker(markerToDoc("<color=red>无色</color>"))).toBe("<color=red>无色");
  });

  it("删除线 / 上标 / 下标往返", () => {
    const src = "<s>删</s><sup>2</sup><sub>1</sub>";
    const doc = markerToDoc(src);
    const marks: string[][] = [];
    doc.descendants((n) => {
      if (n.isText) marks.push(n.marks.map((m) => m.type.name));
      return true;
    });
    expect(marks).toEqual([["strike"], ["sup"], ["sub"]]);
    expect(docToMarker(doc)).toBe(src);
  });

  it("填空里可以套公式", () => {
    const src = "{{c1::$\\dfrac{A}{B}$}}";
    const doc = markerToDoc(src);
    const cloze = doc.firstChild?.firstChild;
    expect(cloze?.type.name).toBe("cloze");
    expect(cloze?.firstChild?.type.name).toBe("math_inline");
    expect(docToMarker(doc)).toBe(src);
  });

  it("正文里的美元符转义后往返", () => {
    const src = "价格 \\$5 元";
    const doc = markerToDoc(src);
    expect(doc.textContent).toBe("价格 $5 元");
    expect(docToMarker(doc)).toBe(src);
  });

  it("单独一个独立公式也能成 doc", () => {
    const doc = markerToDoc("$$a+b$$");
    expect(doc.childCount).toBe(1);
    expect(doc.firstChild?.type.name).toBe("math_block");
    expect(docToMarker(doc)).toBe("$$a+b$$");
  });

  it("代码块往返：语言、缩进、空行都保住", () => {
    const src = "看这段：\n```cpp\n#include <cstdio>\n\nint main() {\n    return 0;\n}\n```\n结束";
    const doc = markerToDoc(src);
    expect(doc.childCount).toBe(3);
    expect(doc.child(1).type.name).toBe("code_block");
    expect(doc.child(1).attrs.lang).toBe("cpp");
    expect(doc.child(1).textContent).toBe("#include <cstdio>\n\nint main() {\n    return 0;\n}");
    expect(docToMarker(doc)).toBe(src);
    // 再读一次仍然稳定
    expect(docToMarker(markerToDoc(docToMarker(doc)))).toBe(src);
  });

  it("代码里的 $ 与 <b> 不被当成语法", () => {
    const src = "```\nint a = $i < b; // <b>不是标签</b>\n```";
    const doc = markerToDoc(src);
    const block = doc.firstChild;
    expect(block?.type.name).toBe("code_block");
    expect(block?.childCount).toBe(1);
    expect(block?.textContent).toBe("int a = $i < b; // <b>不是标签</b>");
    // 文本里的 $ 不做转义（代码块不参与标记语法）
    expect(docToMarker(doc)).toBe(src);
  });

  it("空代码块只留围栏", () => {
    const doc = markerToDoc("```\n\n```");
    expect(doc.firstChild?.type.name).toBe("code_block");
    expect(docToMarker(doc)).toBe("```\n\n```");
  });

  it("代码块不参与 $…$ 的提升", () => {
    const doc = schema.node("doc", null, [
      schema.node("code_block", { lang: "" }, [schema.text("a = $x^2$")]),
    ]);
    const out = normalizeTypedMath(doc);
    expect(out.firstChild?.firstChild?.type.name).toBe("text");
    expect(out.firstChild?.textContent).toBe("a = $x^2$");
  });
});

describe("纯文本抽取", () => {
  it("公式留 LaTeX，图片留 alt", () => {
    const plain = docToPlain(markerToDoc("比重 $\\dfrac{A}{B}$ ![图](asset:1.png)"));
    expect(plain).toContain("\\dfrac{A}{B}");
    expect(plain).toContain("［图：图］");
  });

  it("旧字符串与 doc 得到同样的纯文本", () => {
    const src = "{{c1::遮挡}} 与 $x$";
    const asString = valueToPlain(src);
    const asDoc = valueToPlain(markerToDoc(src).toJSON());
    expect(asDoc).toBe(asString);
  });

  it("直接传 PMNode 不当作空文档", () => {
    // 一带多附题在内存里存的就是 PMNode；以前会走进「type 不是 doc」的分支，显示成空白
    const doc = markerToDoc("尾数法：先看末位");
    expect(valueToDoc(doc)).toBe(doc);
    expect(valueToPlain(doc)).toBe("尾数法：先看末位");
  });

  it("未知值不炸", () => {
    expect(valueToPlain(null)).toBe("");
    expect(valueToPlain(42)).toBe("");
    expect(valueToDoc({ type: "doc", broken: true }).type.name).toBe("doc");
  });

});

describe("cloze 组", () => {
  it("新编号接在最大组之后", () => {
    expect(nextClozeGid(markerToDoc("没有填空"))).toBe(1);
    expect(nextClozeGid(markerToDoc("{{c2::a}} {{c5::b}}"))).toBe(6);
  });

  it("同组多处遮挡会提示但不拦", () => {
    const doc = markerToDoc("{{c1::a}} 与 {{c1::b}}");
    expect(clozeGids(doc)).toEqual([1]);
    expect(clozeWarnings(doc).some((w) => w.includes("2 处遮挡"))).toBe(true);
  });

  it("提示不一致会被点出来", () => {
    const doc = markerToDoc("{{c1::a::上}} {{c1::b::下}}");
    expect(clozeWarnings(doc).some((w) => w.includes("提示不一致"))).toBe(true);
  });

  it("跨卡粘贴重排 gid：同组仍同号，图片遮罩跟着换", () => {
    const pasted = markerToDoc(
      `{{c2::甲::提示}}{{c2::乙}}{{c5::丙}}![图](asset:a1.png){{oi:5,100,200,300,400,答}}`,
    );
    const { doc, nextGid } = remapClozeGids(pasted, 3);
    expect(clozeGids(doc)).toEqual([3, 4]);
    expect(nextGid).toBe(5);
    const marker = docToMarker(doc);
    expect(marker).toContain("{{c3::甲::提示}}");
    expect(marker).toContain("{{c3::乙}}");
    expect(marker).toContain("{{c4::丙}}");
    expect(marker).toContain("{{oi:4,100,200,300,400,%E7%AD%94}}");
  });

  it("没有填空的粘贴原样返回", () => {
    const doc = markerToDoc("普通文字 $x$");
    const out = remapClozeGids(doc, 7);
    expect(out.doc).toBe(doc);
    expect(out.nextGid).toBe(7);
  });
});

describe("列表预览分段", () => {
  it("公式单独成段，交给组件渲染", () => {
    const segs = valueToPreviewSegments("公式测试 $x^2$ 结束");
    expect(segs.some((s) => s.kind === "math")).toBe(true);
    const math = segs.find((s) => s.kind === "math");
    expect(math).toMatchObject({ latex: "x^2" });
    const text = segs
      .filter((s) => s.kind === "text")
      .map((s) => ("text" in s ? s.text : ""))
      .join("");
    expect(text).toContain("公式测试");
    expect(text).not.toContain("$");
  });

  it("图片带资产 id，交给组件出缩略图", () => {
    const segs = valueToPreviewSegments("![提交历史](asset:8f14e45f-ceea-4670-8b5d-1a2b3c4d5e6f.png)");
    expect(segs[0]).toMatchObject({
      kind: "image",
      alt: "提交历史",
      asset: "8f14e45f-ceea-4670-8b5d-1a2b3c4d5e6f.png",
    });
  });

  it("填空在列表里按普通文字出现，不带标记", () => {
    const segs = valueToPreviewSegments("现期比重 {{c1::乘以::提}} $\\dfrac{a-b}{1+a}$");
    const text = segs
      .filter((s) => s.kind === "text")
      .map((s) => ("text" in s ? s.text : ""))
      .join("");
    expect(text).toContain("乘以");
    expect(segs.every((s) => s.kind === "text" || s.kind === "math" || s.kind === "image")).toBe(
      true,
    );
    expect(segs.some((s) => s.kind === "math")).toBe(true);
  });

  it("超长内容截断并加省略号", () => {
    const segs = valueToPreviewSegments("字".repeat(200), 20);
    const text = segs.map((s) => ("text" in s ? s.text : "")).join("");
    expect(text.endsWith("…")).toBe(true);
    expect(text.length).toBeLessThanOrEqual(21);
  });

  it("预览保留换行与行首缩进", () => {
    const segs = valueToPreviewSegments("第一行\n    缩进");
    const text = segs.map((s) => ("text" in s ? s.text : "")).join("");
    expect(text).toBe("第一行\n    缩进");
  });
});

describe("打字时残留的 $…$", () => {
  it("文本节点里的 $x^2$ 会被提升成公式", () => {
    const doc = schema.node("doc", null, [
      schema.node("paragraph", null, [schema.text("公式测试 $x^2$ 结束")]),
    ]);
    const out = normalizeTypedMath(doc);
    const kinds: string[] = [];
    out.firstChild?.forEach((n) => kinds.push(n.type.name));
    expect(kinds).toEqual(["text", "math_inline", "text"]);
    expect(docToMarker(out)).toBe("公式测试 $x^2$ 结束");
  });

  it("钱数不会被误当成公式", () => {
    const doc = schema.node("doc", null, [
      schema.node("paragraph", null, [schema.text("价格 $5 元，还是 $6 元")]),
    ]);
    const out = normalizeTypedMath(doc);
    expect(out.firstChild?.childCount).toBe(1);
    expect(out.textContent).toBe("价格 $5 元，还是 $6 元");
  });

  it("整段 $$…$$ 升级成块级公式", () => {
    const doc = schema.node("doc", null, [
      schema.node("paragraph", null, [schema.text("$$\\dfrac{A}{B}$$")]),
    ]);
    const out = normalizeTypedMath(doc);
    expect(out.firstChild?.type.name).toBe("math_block");
    expect(docToMarker(out)).toBe("$$\\dfrac{A}{B}$$");
  });

  it("已经规范的 doc 原样返回", () => {
    const doc = markerToDoc("比重 $\\dfrac{A}{B}$ 结束");
    expect(normalizeTypedMath(doc)).toBe(doc);
  });
});

describe("图片遮罩的往返", () => {
  const A = "8f14e45f-ceea-4670-8b5d-1a2b3c4d5e6f.png";

  it("doc → marker 把遮罩写成 {{oi:…}}", () => {
    const doc = schema.node("doc", null, [
      schema.node("paragraph", null, [
        schema.node("image", {
          asset: A,
          alt: "图",
          regions: [{ gid: 2, x: 100, y: 200, w: 300, h: 400, answer: "小,大" }],
        }),
      ]),
    ]);
    expect(docToMarker(doc)).toBe(
      `![图](asset:${A}){{oi:2,100,200,300,400,%E5%B0%8F%2C%E5%A4%A7}}`,
    );
  });

  it("marker → doc 再回 marker 不变", () => {
    const src = `![图](asset:${A}){{oi:1,50,60,70,80,%E7%AD%94%E6%A1%88}}`;
    const back = docToMarker(markerToDoc(src));
    expect(back).toBe(src);
  });

  it("没有遮罩的图片不产生 oi 串", () => {
    const doc = markerToDoc(`![图](asset:${A})`);
    expect(docToMarker(doc)).toBe(`![图](asset:${A})`);
  });
});
