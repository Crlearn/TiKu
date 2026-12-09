import { describe, expect, it } from "vitest";
import { hideClozeAnswers, newQuestion, readQuestions, withQuestions, type KnowledgeQuestion } from "./knowledge";

describe("一带多附题", () => {
  it("坏数据不炸，合法题型按原样读回", () => {
    const q = newQuestion("CHOICE");
    const bad = [{ id: "x", kind: "BAD" }, null] as unknown as KnowledgeQuestion[];
    const cfg = withQuestions({ letters: false }, [q, ...bad]);
    const got = readQuestions(cfg);
    expect(got).toHaveLength(1);
    expect(got[0].kind).toBe("CHOICE");
    expect(cfg.letters).toBe(false);
  });

  it("复习正面把填空答案遮起来，提示不进空白宽度", () => {
    expect(hideClozeAnswers("甲 {{c1::乙丙::提示}} 丁")).toBe("甲 {{blank:2}} 丁");
    expect(hideClozeAnswers("$$\frac{a}{b}$$")).toBe("$$\frac{a}{b}$$");
  });
});
