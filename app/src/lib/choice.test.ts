import { describe, expect, it } from "vitest";
import { markerToDoc } from "../editor/serialize";
import { analysisOf, parseChoice, readConfig, shuffleOptions, splitOptions } from "./choice";

describe("splitOptions：一行一个选项", () => {
  it("没写字母时按位置补 A/B/C", () => {
    const opts = splitOptions("甲方案\n乙方案\n丙方案");
    expect(opts.map((o) => o.letter)).toEqual(["A", "B", "C"]);
    expect(opts.map((o) => o.text)).toEqual(["甲方案", "乙方案", "丙方案"]);
  });

  it("自带字母前缀会剥掉", () => {
    const opts = splitOptions("A. 甲\nB、乙\nC) 丙\n（D）丁");
    expect(opts.map((o) => o.text)).toEqual(["甲", "乙", "丙", "丁"]);
  });

  it("前缀字母与位置对不上时原样保留，不把 C 项重排成 A", () => {
    const opts = splitOptions("C. 甲\nB. 乙");
    expect(opts[0].text).toBe("C. 甲");
    // 第二行前缀正好是 B，与位置一致，正常剥掉
    expect(opts[1].text).toBe("乙");
  });

  it("空行忽略", () => {
    expect(splitOptions("甲\n\n  \n乙").map((o) => o.text)).toEqual(["甲", "乙"]);
  });

  it("公式与钱数原样留在选项里", () => {
    const opts = splitOptions("$\\dfrac{1}{2}$\n价格 $5");
    expect(opts[0].text).toBe("$\\dfrac{1}{2}$");
    expect(opts[1].text).toBe("价格 $5");
  });

  it("超过 26 个用数字", () => {
    const raw = Array.from({ length: 27 }, (_, i) => `第${i}`).join("\n");
    expect(splitOptions(raw)[26].letter).toBe("27");
  });

  it("横排写在一行里的 A/B/C/D 也能拆开", () => {
    const opts = splitOptions("A. 26875   B. 26996   C. 26843   D. 26834");
    expect(opts.map((o) => o.letter)).toEqual(["A", "B", "C", "D"]);
    expect(opts.map((o) => o.text)).toEqual(["26875", "26996", "26843", "26834"]);
  });

  it("全角分隔与全角空格同样能拆", () => {
    const opts = splitOptions("A．甲　B．乙　C．丙");
    expect(opts.map((o) => o.letter)).toEqual(["A", "B", "C"]);
    expect(opts.map((o) => o.text)).toEqual(["甲", "乙", "丙"]);
  });

  it("横竖混排：每行里有几个就拆几个", () => {
    const opts = splitOptions("A. 甲 B. 乙\nC. 丙 D. 丁");
    expect(opts.map((o) => o.letter)).toEqual(["A", "B", "C", "D"]);
    expect(opts.map((o) => o.text)).toEqual(["甲", "乙", "丙", "丁"]);
  });

  it("只有一个字母标记时不拆，避免正文被误伤", () => {
    const opts = splitOptions("甲乙 A. 丙");
    expect(opts).toHaveLength(1);
    expect(opts[0].text).toBe("甲乙 A. 丙");
  });
});

describe("parseChoice：答案", () => {
  const fields = (answer: string) => ({
    题干: "下列哪个是对的",
    选项: "甲\n乙\n丙\n丁",
    答案: answer,
  });

  it("单个字母 → 标绿对应选项", () => {
    const d = parseChoice(fields("C"));
    expect([...d.correct]).toEqual(["C"]);
    expect(d.answerText).toBe("C");
  });

  it("多个字母：连写 / 分隔 / 顿号都认", () => {
    for (const a of ["AC", "A C", "A、C", "A,C"]) {
      const d = parseChoice(fields(a));
      expect([...d.correct].sort()).toEqual(["A", "C"]);
    }
  });

  it("字母挑不出选项时当文字答案", () => {
    const d = parseChoice(fields("Z"));
    expect(d.correct.size).toBe(0);
    expect(d.answerText).toBe("Z");
  });

  it("普通文字答案不标绿", () => {
    const d = parseChoice({ 选项: "甲\n乙", 答案: "都对" });
    expect(d.correct.size).toBe(0);
    expect(d.answerText).toBe("都对");
  });

  it("答案前缀被剥掉", () => {
    expect(parseChoice(fields("答案：B")).answerText).toBe("B");
    expect(parseChoice(fields("正确答案:C")).answerText).toBe("C");
  });

  it("像单词的字母串不误判（BAD 不是 B/A/D）", () => {
    const d = parseChoice({ 选项: "甲\n乙\n丙\n丁", 答案: "BAD" });
    expect(d.correct.size).toBe(0);
    expect(d.answerText).toBe("BAD");
  });

  it("横排选项也能按字母标出正确项", () => {
    const d = parseChoice({ 选项: "A. 甲 B. 乙 C. 丙", 答案: "B" });
    expect(d.options.map((o) => o.text)).toEqual(["甲", "乙", "丙"]);
    expect([...d.correct]).toEqual(["B"]);
  });
});

describe("parseChoice：空字段", () => {
  it("选项为空就没有选项，答案框也不出现", () => {
    const d = parseChoice({ 题干: "只有题干，选项写在题干里" });
    expect(d.options).toEqual([]);
    expect(d.answerText).toBe("");
  });

  it("题干也空时全空", () => {
    expect(parseChoice({})).toEqual({ options: [], answerText: "", correct: new Set() });
  });

  it("null / undefined 字段不炸", () => {
    expect(parseChoice(null).options).toEqual([]);
    expect(parseChoice(undefined).answerText).toBe("");
  });
});

describe("doc 形态的字段值", () => {
  it("doc JSON 也能拆选项（与旧字符串结果一致）", () => {
    const doc = {
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "甲" }] },
        { type: "paragraph", content: [{ type: "text", text: "乙" }] },
      ],
    };
    const d = parseChoice({ 选项: doc, 答案: "B" });
    expect(d.options.map((o) => o.text)).toEqual(["甲", "乙"]);
    expect([...d.correct]).toEqual(["B"]);
  });

  it("内存里的 PMNode 也能拆选项", () => {
    // 附题在编辑器里刚改过、还没落库时，字段值就是 PMNode
    const d = parseChoice({ 选项: markerToDoc("甲\n乙"), 答案: "B" });
    expect(d.options.map((o) => o.text)).toEqual(["甲", "乙"]);
    expect([...d.correct]).toEqual(["B"]);
  });
});

describe("analysisOf / readConfig", () => {
  it("解析取纯文本，空则空串", () => {
    expect(analysisOf({ 解析: "因为所以" })).toBe("因为所以");
    expect(analysisOf({})).toBe("");
  });

  it("配置默认：字母开、解析单独成框、不乱序", () => {
    expect(readConfig(undefined)).toEqual({ letters: true, analysisInline: false, shuffle: false });
    expect(readConfig({})).toEqual({ letters: true, analysisInline: false, shuffle: false });
  });

  it("配置能关掉字母、打开乱序", () => {
    expect(readConfig({ letters: false }).letters).toBe(false);
    expect(readConfig({ analysisInline: true }).analysisInline).toBe(true);
    expect(readConfig({ shuffle: true }).shuffle).toBe(true);
  });
});

describe("shuffleOptions", () => {
  it("只改顺序，字母和文字仍然绑在一起", () => {
    const opts = splitOptions("A. 甲\nB. 乙\nC. 丙\nD. 丁");
    for (let round = 0; round < 20; round += 1) {
      const shuffled = shuffleOptions(opts);
      expect(shuffled).toHaveLength(opts.length);
      expect(shuffled.map((o) => `${o.letter}:${o.text}`).sort()).toEqual(
        opts.map((o) => `${o.letter}:${o.text}`).sort(),
      );
    }
  });
});
