import { describe, expect, it } from "vitest";
import { detectIndentUnit, detectLang, highlight, resolveLang } from "./highlight";

/** token 拼起来必须等于原文——渲染端是照 token 输出的，掉字就是掉内容 */
function joined(code: string, lang: string): string {
  return highlight(code, lang)
    .map((t) => t.text)
    .join("");
}

function kinds(code: string, lang: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const t of highlight(code, lang)) {
    if (t.kind === "plain") continue;
    (out[t.kind] ??= []).push(t.text);
  }
  return out;
}

describe("highlight", () => {
  it("拼回去和原文一致（含中文、换行、制表符）", () => {
    const code = '#include <stdio.h>\n\nint main() {\n\tprintf("你好\\n");\n\treturn 0;\n}\n';
    expect(joined(code, "c")).toBe(code);
    expect(joined(code, "python")).toBe(code);
    expect(joined(code, "")).toBe(code);
  });

  it("C：预处理、类型、关键字、字符串、注释各就各位", () => {
    const k = kinds('#include <stdio.h>\nint main() { /* 入口 */ return "hi"; }', "c");
    expect(k.pp).toEqual(["#include <stdio.h>"]);
    expect(k.kw).toEqual(expect.arrayContaining(["int", "return"]));
    expect(k.str).toEqual(['"hi"']);
    expect(k.com).toEqual(["/* 入口 */"]);
    expect(k.fn).toEqual(expect.arrayContaining(["main"]));
  });

  it("Python：def / 冒号 / # 注释", () => {
    const k = kinds('def add(a, b):\n    # 求和\n    return a + b', "python");
    expect(k.kw).toEqual(expect.arrayContaining(["def", "return"]));
    expect(k.com).toEqual(["# 求和"]);
    expect(k.fn).toEqual(expect.arrayContaining(["add"]));
  });

  it("Java：类名算类型，System.out.println 里的 println 算函数", () => {
    const k = kinds("public class Main { void run() { System.out.println(x); } }", "java");
    expect(k.kw).toEqual(expect.arrayContaining(["public", "class", "void"]));
    expect(k.type).toEqual(expect.arrayContaining(["System"]));
    expect(k.fn).toEqual(expect.arrayContaining(["println", "run"]));
  });

  it("SQL：关键字大小写不敏感", () => {
    const k = kinds("SELECT id FROM t WHERE id = 1", "sql");
    expect(k.kw).toEqual(expect.arrayContaining(["SELECT", "FROM", "WHERE"]));
  });

  it("数字与十六进制", () => {
    const k = kinds("int x = 0x1F + 3.5e-2 + 7u;", "c");
    expect(k.num).toEqual(["0x1F", "3.5e-2", "7u"]);
  });

  it("未闭合的字符串读到行尾，不吞下一行", () => {
    const code = 'x = "abc\ny = 1';
    const toks = highlight(code, "python");
    expect(toks.map((t) => t.text).join("")).toBe(code);
    expect(toks.some((t) => t.kind === "str" && t.text === '"abc')).toBe(true);
  });

  it("纯文本 / 未知语言不着色", () => {
    expect(highlight("int a = 1", "text").every((t) => t.kind === "plain")).toBe(true);
    expect(highlight("int a = 1", "cobol").every((t) => t.kind === "plain")).toBe(true);
  });
});

describe("语言识别", () => {
  it("从常见特征猜出来", () => {
    expect(detectLang("#include <iostream>\nstd::cout << 1;")).toBe("cpp");
    expect(detectLang("#include <stdio.h>\nint main(){}")).toBe("c");
    expect(detectLang("public class A { public static void main(String[] args) {} }")).toBe("java");
    expect(detectLang("def f(x):\n    return x")).toBe("python");
    expect(detectLang("const f = (x) => x + 1;")).toBe("js");
    expect(detectLang("let x: number = 1;")).toBe("ts");
    expect(detectLang("package main\nfunc main() {}")).toBe("go");
    expect(detectLang("fn main() {\n    let mut x = 1;\n}")).toBe("rust");
    expect(detectLang("SELECT * FROM users")).toBe("sql");
  });

  it("猜不出来就按纯文本，不硬套关键字", () => {
    expect(detectLang("张三 李四 王五")).toBe("text");
  });

  it("显式指定的语言优先于识别", () => {
    expect(resolveLang("c", "def f(): pass")).toBe("c");
    expect(resolveLang("", "def f(): pass")).toBe("python");
    expect(resolveLang("text", "int a = 1;")).toBe("text");
  });
});

describe("缩进单位", () => {
  it("跟随已有缩进", () => {
    expect(detectIndentUnit("if (a) {\n  return 1;\n}")).toBe(2);
    expect(detectIndentUnit("if (a) {\n    return 1;\n}")).toBe(4);
  });

  it("空代码块按 4 空格（教材的默认）", () => {
    expect(detectIndentUnit("")).toBe(4);
    expect(detectIndentUnit("int main() {}")).toBe(4);
  });
});
