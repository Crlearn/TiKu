//! 模板求值：把 `notetype.templates` 里的 front / back 模板变成可渲染的文本。
//!
//! 这里是**唯一**的模板求值入口。复习队列、巩固屏、导出预览都走它；
//! P1-8 把 note / card 拆开之后，多模板出多卡也只是换 `ord` 参数，不再另写一套。
//!
//! ## 输出为什么是 marker 文本
//!
//! 不是 HTML，也不是 doc 节点：
//!
//! - 不是 HTML——本程序从不把 HTML 当内容存或渲染，前端只认 doc；
//! - 不是 doc——模板是在**字符级**拼接多个字段（`{{问题}}：{{答案}}`），
//!   doc 级拼接要先把两个 fragment 合并再重新分块，代价高且容易把块属性弄丢。
//!   marker 是 `lib/content.ts::parseContent` 的直接输入，正文、复习界面、
//!   导出三条链路拿到的解析结果与编辑器存的一模一样。
//!
//! 所以「模板 → marker → doc」是既有的单向链路，本模块只负责第一段。
//!
//! ## 支持的语法
//!
//! | 写法 | 含义 |
//! | --- | --- |
//! | `{{字段}}` | 渲染字段全文 |
//! | `{{cloze:字段}}` | 按当前复习单元遮 / 揭填空 |
//! | `{{text:字段}}` | 去掉格式只留文字（`type:` / `hint:` 也走这条） |
//! | `{{#字段}}…{{/字段}}` | 字段非空才显示，可嵌套 |
//! | `{{^字段}}…{{/字段}}` | 字段为空才显示 |
//! | `{{#c1}}…{{/c1}}` | 存在第 1 组填空才显示（没有同名字段时才这么解释） |
//! | `{{FrontSide}}` | 正面已经渲染好的内容（背面模板用） |
//! | `{{!…}}` | 注释，丢弃 |
//!
//! 未闭合 / 多余的块、不认识的过滤器都**不报错**：模板是用户可编辑的数据，
//! 解析失败把整张卡变成空白比容忍错误更糟。无法处理的部分原样保留，
//! 并把原因收进 `issues` / `warnings` 供诊断。

use serde_json::Value;

/// 字段引用上的过滤器。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Filter {
    /// `{{字段}}`：原样（填空节点全部揭开）
    Plain,
    /// `{{cloze:字段}}`：按当前复习单元遮 / 揭
    Cloze,
    /// `{{text:字段}}`：去掉格式，只留文字
    Text,
}

#[derive(Debug, Clone)]
enum Node {
    Text(String),
    Field { name: String, filter: Filter },
    FrontSide,
    Cond {
        name: String,
        negated: bool,
        body: Vec<Node>,
    },
}

/// 解析好的模板。可以缓存复用——`parse` 是纯函数，与字段内容无关。
#[derive(Debug, Clone, Default)]
pub struct Template {
    nodes: Vec<Node>,
    /// 解析期发现的问题（未闭合的块、多余的结束标记…）。正常模板为空。
    issues: Vec<String>,
}

struct Frame {
    /// 条件块名；根帧是 `None`
    name: Option<String>,
    negated: bool,
    body: Vec<Node>,
}

/// 求值上下文。
pub struct Ctx<'a> {
    pub fields: &'a Value,
    /// 当前复习单元的填空组；非 cloze 卡是 -1
    pub gid: i64,
    /// 正面 `false`（当前组也遮），背面 `true`（只露当前组）
    pub reveal: bool,
    /// 背面把揭开的填空重新包成 `{{cN::…}}`，界面据此标朱砂色
    pub mark: bool,
    /// `{{FrontSide}}` 要替换成的文本
    pub front_side: &'a str,
}

impl<'a> Ctx<'a> {
    pub fn front(fields: &'a Value, gid: i64) -> Self {
        Self {
            fields,
            gid,
            reveal: false,
            mark: false,
            front_side: "",
        }
    }

    pub fn back(fields: &'a Value, gid: i64, front_side: &'a str) -> Self {
        Self {
            fields,
            gid,
            reveal: true,
            mark: true,
            front_side,
        }
    }
}

/// 一张卡的模板渲染结果。
pub struct Sides {
    pub front: String,
    pub back: String,
    /// 模板里第一处 `{{cloze:字段}}` 引用的字段名。
    ///
    /// 填空单元必须按同一个字段算：以前用「常见字段名猜一个」，
    /// 猜到的字段和模板实际渲染的字段不一致时，「点一处揭一处」的位置
    /// 就会跟正文里的 `{{blank:…}}` 错位。
    pub cloze_field: Option<String>,
    pub warnings: Vec<String>,
}

impl Template {
    pub fn parse(src: &str) -> Self {
        let mut frames: Vec<Frame> = vec![Frame {
            name: None,
            negated: false,
            body: Vec::new(),
        }];
        let mut issues: Vec<String> = Vec::new();
        let mut buf = String::new();
        let mut rest = src;

        while let Some(at) = rest.find("{{") {
            buf.push_str(&rest[..at]);
            let after = &rest[at + 2..];
            let Some(close) = after.find("}}") else {
                // 没有配对的 `}}`：剩下的当字面文本，别把 `{{` 吞进解析器
                buf.push_str(&rest[at..]);
                rest = "";
                break;
            };
            let inner = after[..close].trim();
            rest = &after[close + 2..];

            if inner.starts_with('!') {
                // Anki 的注释
                flush(&mut frames, &mut buf);
                continue;
            }

            if let Some(name) = inner.strip_prefix('/') {
                flush(&mut frames, &mut buf);
                close_block(&mut frames, name.trim(), &mut issues);
                continue;
            }

            if let Some(name) = inner.strip_prefix('#').or_else(|| inner.strip_prefix('^')) {
                flush(&mut frames, &mut buf);
                frames.push(Frame {
                    name: Some(name.trim().to_string()),
                    negated: inner.starts_with('^'),
                    body: Vec::new(),
                });
                continue;
            }

            if inner.eq_ignore_ascii_case("FrontSide") {
                flush(&mut frames, &mut buf);
                frames.last_mut().unwrap().body.push(Node::FrontSide);
                continue;
            }

            let (filter, name) = split_filter(inner, &mut issues);
            if name.is_empty() {
                issues.push(format!("占位符 `{}` 里没有字段名，已忽略", braced(inner)));
                continue;
            }
            flush(&mut frames, &mut buf);
            frames.last_mut().unwrap().body.push(Node::Field {
                name: name.to_string(),
                filter,
            });
        }

        buf.push_str(rest);
        flush(&mut frames, &mut buf);

        // 收尾：没闭合的块一路自动闭合到模板末尾
        while frames.len() > 1 {
            let f = frames.pop().unwrap();
            let name = f.name.clone().unwrap_or_default();
            let head = format!("{}{name}", open_marker(f.negated));
            issues.push(format!(
                "条件块 `{}` 没有结束标记，已在模板末尾自动闭合",
                braced(&head)
            ));
            frames.last_mut().unwrap().body.push(Node::Cond {
                name,
                negated: f.negated,
                body: f.body,
            });
        }

        let root = frames.pop().unwrap();
        Template {
            nodes: root.body,
            issues,
        }
    }

    pub fn issues(&self) -> &[String] {
        &self.issues
    }

    /// 只要结果、不要诊断。生产路径用 `render_card_sides`，这里给测试用。
    #[cfg(test)]
    pub fn render(&self, ctx: &Ctx) -> String {
        self.render_reported(ctx).0
    }

    /// 求值一次，顺带收集诊断（缺失字段、模板写法问题…）。
    ///
    /// 热路径上也走这个：`warn` 是个空 `Vec`，没有提醒时不会分配。
    pub fn render_reported(&self, ctx: &Ctx) -> (String, Vec<String>) {
        let mut out = String::new();
        let mut warn = Vec::new();
        eval(&self.nodes, ctx, &mut out, &mut warn);
        (out, warn)
    }

    /// 模板里第一个被 `{{cloze:…}}` 引用的字段。
    fn first_cloze_field(&self) -> Option<String> {
        fn walk(nodes: &[Node], hit: &mut Option<String>) {
            for n in nodes {
                match n {
                    Node::Field {
                        name,
                        filter: Filter::Cloze,
                    } => {
                        if hit.is_none() {
                            *hit = Some(name.clone());
                        }
                    }
                    Node::Cond { body, .. } => walk(body, hit),
                    _ => {}
                }
            }
        }
        let mut hit = None;
        walk(&self.nodes, &mut hit);
        hit
    }
}

/// 把一段文字包成 `{{…}}`，只用于写诊断信息。
///
/// 不用 `format!("{{{{{s}}}}}")` 是因为花括号数一遍就容易错，拼接没有歧义。
fn braced(s: &str) -> String {
    ["{{", s, "}}"].concat()
}

fn open_marker(negated: bool) -> &'static str {
    if negated {
        "{{^"
    } else {
        "{{#"
    }
}

/// 把待定的文字收进当前帧。
fn flush(frames: &mut Vec<Frame>, buf: &mut String) {
    if buf.is_empty() {
        return;
    }
    let text = std::mem::take(buf);
    frames.last_mut().unwrap().body.push(Node::Text(text));
}

fn close_block(frames: &mut Vec<Frame>, name: &str, issues: &mut Vec<String>) {
    let Some(pos) = frames
        .iter()
        .rposition(|f| f.name.as_deref() == Some(name))
    else {
        issues.push(format!("多余的结束标记 `{}`，已忽略", braced(&format!("/{name}"))));
        return;
    };
    // 中间隔着的块没闭合：从内往外逐个收掉，别让一个笔误吃掉整段内容
    while frames.len() > pos + 1 {
        let f = frames.pop().unwrap();
        let n = f.name.clone().unwrap_or_default();
        let head = format!("{}{n}", open_marker(f.negated));
        issues.push(format!(
            "条件块 `{}` 没有结束标记，已在 `{}` 前自动闭合",
            braced(&head),
            braced(&format!("/{name}"))
        ));
        frames.last_mut().unwrap().body.push(Node::Cond {
            name: n,
            negated: f.negated,
            body: f.body,
        });
    }
    let f = frames.pop().unwrap();
    let n = f.name.clone().unwrap_or_default();
    frames.last_mut().unwrap().body.push(Node::Cond {
        name: n,
        negated: f.negated,
        body: f.body,
    });
}

/// `cloze:字段` / `text:字段` →（过滤器, 字段名）。
///
/// 只把**纯 ASCII 字母**的冒号前缀当过滤器：字段名里出现冒号是用户的自由，
/// 不能因为冒号后面有字就当过滤器吃掉。
fn split_filter<'a>(inner: &'a str, issues: &mut Vec<String>) -> (Filter, &'a str) {
    let Some((head, tail)) = inner.split_once(':') else {
        return (Filter::Plain, inner);
    };
    let is_filter = !head.is_empty() && head.bytes().all(|b| b.is_ascii_alphabetic());
    if !is_filter {
        return (Filter::Plain, inner);
    }
    match head.to_ascii_lowercase().as_str() {
        "cloze" => (Filter::Cloze, tail.trim()),
        "text" => (Filter::Text, tail.trim()),
        // Anki 的 `{{type:…}}` 是默写输入框、`{{hint:…}}` 是可折叠提示，
        // 本程序没有对应控件；降级成普通字段至少内容不丢
        "type" | "hint" => (Filter::Plain, tail.trim()),
        other => {
            issues.push(format!(
                "不认识的过滤器 `{other}:`，已按普通字段处理（`{}`）",
                braced(inner)
            ));
            (Filter::Plain, tail.trim())
        }
    }
}

fn lookup<'v>(fields: &'v Value, name: &str) -> Option<&'v Value> {
    let obj = fields.as_object()?;
    if let Some(v) = obj.get(name) {
        return Some(v);
    }
    // Anki 的模板对字段名大小写不敏感；中文字段名不受影响，
    // v6 之前的英文旧键（Question / Answer）靠这个兜底
    obj.iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(name))
        .map(|(_, v)| v)
}

/// `c12` → 12
fn cloze_ordinal(name: &str) -> Option<i64> {
    let digits = name.strip_prefix('c')?;
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    digits.parse().ok()
}

fn eval(nodes: &[Node], ctx: &Ctx, out: &mut String, warn: &mut Vec<String>) {
    for node in nodes {
        match node {
            Node::Text(s) => out.push_str(s),
            Node::FrontSide => out.push_str(ctx.front_side),
            Node::Field { name, filter } => match lookup(ctx.fields, name) {
                Some(v) => match filter {
                    Filter::Cloze => {
                        if ctx.mark {
                            out.push_str(&crate::content::to_marker_marked(v, ctx.gid, ctx.reveal));
                        } else {
                            out.push_str(&crate::content::to_marker(v, ctx.gid, ctx.reveal));
                        }
                    }
                    Filter::Text => out.push_str(&crate::content::to_plain(v)),
                    Filter::Plain => {
                        // 含填空的字段用 `{{字段}}` 引用时，`to_marker` 的 gid 是 -1，
                        // 没有任何一组算「当前组」，于是正反面都是 `{{blank:N}}`——
                        // 答案永远不会露出来。这是模板写法问题（应写 `{{cloze:字段}}`），
                        // 内容照常出，只把原因记下来。
                        if !crate::content::cloze_gids(v).is_empty() {
                            warn.push(format!(
                                "模板用 `{}` 引用了含填空的字段，填空不会被揭开（背面也看不到答案）；\
                                 应改成 `{}`",
                                braced(name),
                                braced(&format!("cloze:{name}"))
                            ));
                        }
                        out.push_str(&crate::content::to_marker(v, -1, true));
                    }
                },
                None => warn.push(format!(
                    "模板引用了不存在的字段「{name}」，按空字符串处理"
                )),
            },
            Node::Cond {
                name,
                negated,
                body,
            } => {
                if condition(name, ctx, warn) != *negated {
                    eval(body, ctx, out, warn);
                }
            }
        }
    }
}

fn condition(name: &str, ctx: &Ctx, warn: &mut Vec<String>) -> bool {
    // `{{#cloze:字段}}`：这个字段里有当前复习组的填空
    if let Some(field) = name.strip_prefix("cloze:").map(str::trim) {
        return match lookup(ctx.fields, field) {
            Some(v) => {
                let gids = crate::content::cloze_gids(v);
                if ctx.gid > 0 {
                    gids.contains(&ctx.gid)
                } else {
                    !gids.is_empty()
                }
            }
            None => {
                warn.push(format!("模板引用了不存在的字段「{field}」，条件按不成立处理"));
                false
            }
        };
    }

    // `{{#c1}}`：Anki 的「存在第 1 组填空」。只有真的没有同名字段时才这么解释，
    // 免得用户有个字段就叫 c1 的时候被抢走
    if let Some(gid) = cloze_ordinal(name) {
        if lookup(ctx.fields, name).is_none() {
            return ctx.fields.as_object().is_some_and(|m| {
                m.values()
                    .any(|v| crate::content::cloze_gids(v).contains(&gid))
            });
        }
    }

    match lookup(ctx.fields, name) {
        // 用渲染后的文本判空：只放了一张图的字段，纯文字是空的，但内容不是空的
        Some(v) => !crate::content::to_marker(v, -1, true).trim().is_empty(),
        None => {
            warn.push(format!(
                "模板的条件 `{{{{#{name}}}}}` 引用了不存在的字段，按不成立处理"
            ));
            false
        }
    }
}

/// 模板数组里的第 `ord` 个，越界退回第 0 个。
///
/// 越界不报错是因为数据可能来自外部（`.apkg`、手改的库），
/// 退回第一个模板至少能出卡；真正的 ord 校验放在 P1-8 的生成逻辑里。
pub fn pick(templates: &Value, ord: i64) -> (&str, &str) {
    let arr = templates.as_array();
    let t = arr
        .and_then(|a| a.get(ord.max(0) as usize))
        .or_else(|| arr.and_then(|a| a.get(0)));
    let Some(t) = t else {
        return ("", "");
    };
    let front = t.get("front").and_then(|v| v.as_str()).unwrap_or("");
    let back = t.get("back").and_then(|v| v.as_str()).unwrap_or("");
    (front, back)
}

/// 模板没写占位符时的兜底字段（按常用顺序）。
///
/// 老库里有 `front` 是空串的题型，直接渲染会得到一张白卡；
/// 英文名是 migration v6 之前的旧键，留着兼容。
const FALLBACK_FIELDS: [&str; 8] = [
    "问题", "正面", "题干", "内容", "Question", "Front", "Stem", "Text",
];

/// 渲染一张卡的正反面。
///
/// `ord` 决定用第几个模板——P1-7 阶段调用方固定传 0，
/// P1-8 之后改成从 `review` 行里带出来即可。
pub fn render_card_sides(fields: &Value, templates: &Value, ord: i64, gid: i64) -> Sides {
    let (front_src, back_src) = pick(templates, ord);
    let mut warnings = Vec::new();

    let front_tpl = Template::parse(front_src);
    warnings.extend(front_tpl.issues().iter().cloned());
    let back_tpl = Template::parse(back_src);
    warnings.extend(back_tpl.issues().iter().cloned());

    let front = if front_src.trim().is_empty() {
        match FALLBACK_FIELDS.iter().find_map(|k| lookup(fields, k)) {
            Some(v) => crate::content::to_marker(v, gid, gid > 0),
            None => String::new(),
        }
    } else {
        let (text, w) = front_tpl.render_reported(&Ctx::front(fields, gid));
        warnings.extend(w);
        text
    };

    let back = if back_src.trim().is_empty() {
        String::new()
    } else {
        // 复习界面本身就把正面显示在背面之上（同一张卡里上下两段），
        // 所以这里**不给** FrontSide 展开内容——按 Anki 语义展开一次，
        // 用户会看到题干重复两遍。需要 Anki 原样（导出预览、模板校验）
        // 的地方自己传 `Ctx::back(fields, gid, &front)`。
        let (text, w) = back_tpl.render_reported(&Ctx::back(fields, gid, ""));
        warnings.extend(w);
        text
    };


    Sides {
        cloze_field: front_tpl
            .first_cloze_field()
            .or_else(|| back_tpl.first_cloze_field()),
        front,
        back,
        warnings,
    }
}

/// 单独渲染一段模板（不含 FrontSide）。只在测试里用——生产路径一律走
/// `render_card_sides`，免得有人绕过 FrontSide / 空模板兜底另开一条岔路。
#[cfg(test)]
pub fn render_template(tpl: &str, fields: &Value, gid: i64, reveal: bool) -> String {
    let mut ctx = Ctx::front(fields, gid);
    ctx.reveal = reveal;
    Template::parse(tpl).render(&ctx)
}

/// 与 `render_template` 相同，但把揭开的填空重新包成 `{{cN::…}}`（背面用）。
#[cfg(test)]
pub fn render_template_marked(tpl: &str, fields: &Value, gid: i64, reveal: bool) -> String {
    let mut ctx = Ctx::back(fields, gid, "");
    ctx.reveal = reveal;
    Template::parse(tpl).render(&ctx)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn doc_with_cloze(gid: i64, text: &str) -> Value {
        json!({
            "type": "doc",
            "content": [{
                "type": "paragraph",
                "content": [{
                    "type": "cloze",
                    "attrs": { "gid": gid },
                    "content": [{ "type": "text", "text": text }]
                }]
            }]
        })
    }

    #[test]
    fn renders_fields_and_literal_text() {
        let f = json!({ "问题": "增长率的公式？", "答案": "现期/基期-1" });
        assert_eq!(render_template("{{问题}}", &f, -1, true), "增长率的公式？");
        assert_eq!(
            render_template("问题：{{问题}}\n答案：{{答案}}", &f, -1, true),
            "问题：增长率的公式？\n答案：现期/基期-1"
        );
        assert_eq!(render_template("无占位符", &f, -1, true), "无占位符");
    }

    #[test]
    fn missing_field_is_empty_and_reported() {
        let f = json!({ "问题": "问" });
        let t = Template::parse("{{没有这个字段}}|{{问题}}");
        let ctx = Ctx::front(&f, -1);
        let (text, warn) = t.render_reported(&ctx);
        assert_eq!(text, "|问", "缺失字段渲染成空串，与 Anki 一致");
        assert_eq!(warn.len(), 1);
        assert!(warn[0].contains("没有这个字段"));
    }

    #[test]
    fn cloze_front_masks_back_reveals() {
        let f = json!({ "内容": doc_with_cloze(1, "小于") });
        assert_eq!(
            render_template("{{cloze:内容}}", &f, 1, false),
            "{{blank:2}}"
        );
        assert_eq!(render_template("{{cloze:内容}}", &f, 1, true), "小于");
    }

    #[test]
    fn marked_cloze_keeps_wrapper_for_back() {
        let f = json!({ "内容": doc_with_cloze(1, "小于") });
        assert_eq!(
            render_template_marked("{{cloze:内容}}", &f, 1, true),
            "{{c1::小于}}",
            "背面要保留包壳，界面据此标朱砂色"
        );
    }

    #[test]
    fn plain_filter_on_cloze_field_warns_answer_never_shows() {
        let f = json!({ "内容": doc_with_cloze(1, "小于") });
        let t = Template::parse("{{内容}}");
        let (text, warn) = t.render_reported(&Ctx::back(&f, 1, ""));
        assert_eq!(
            text, "{{blank:2}}",
            "没有 cloze 过滤器就不认当前组，背面也只是遮罩"
        );
        assert!(
            warn.iter().any(|w| w.contains("cloze:内容")),
            "应提示改写成 cloze 过滤器：{warn:?}"
        );
    }

    #[test]
    fn conditional_block_follows_field_emptiness() {
        let t = Template::parse("题干{{#解析}}\n解析：{{解析}}{{/解析}}");
        let full = json!({ "题干": "问", "解析": "因为…" });
        let bare = json!({ "题干": "问", "解析": "" });
        assert_eq!(
            t.render(&Ctx::front(&full, -1)),
            "题干\n解析：因为…"
        );
        assert_eq!(t.render(&Ctx::front(&bare, -1)), "题干");
    }

    #[test]
    fn negated_block_shows_when_field_empty() {
        let t = Template::parse("{{^解析}}（暂无解析）{{/解析}}");
        assert_eq!(
            t.render(&Ctx::front(&json!({ "解析": "" }), -1)),
            "（暂无解析）"
        );
        assert_eq!(
            t.render(&Ctx::front(&json!({ "解析": "有" }), -1)),
            ""
        );
    }

    #[test]
    fn nested_conditions_work() {
        let t = Template::parse("{{#A}}[{{#B}}B有{{/B}}{{^B}}B无{{/B}}]{{/A}}");
        assert_eq!(
            t.render(&Ctx::front(&json!({ "A": "1", "B": "2" }), -1)),
            "[B有]"
        );
        assert_eq!(
            t.render(&Ctx::front(&json!({ "A": "1", "B": "" }), -1)),
            "[B无]"
        );
        assert_eq!(
            t.render(&Ctx::front(&json!({ "A": "", "B": "2" }), -1)),
            ""
        );
    }

    #[test]
    fn image_only_field_counts_as_non_empty() {
        let f = json!({
            "图": {
                "type": "doc",
                "content": [{
                    "type": "paragraph",
                    "content": [{ "type": "image", "attrs": { "asset": "a.png" } }]
                }]
            }
        });
        let t = Template::parse("{{#图}}有图{{/图}}");
        assert_eq!(t.render(&Ctx::front(&f, -1)), "有图");
    }

    #[test]
    fn cloze_ordinal_condition() {
        let f = json!({
            "内容": {
                "type": "doc",
                "content": [{
                    "type": "paragraph",
                    "content": [
                        { "type": "cloze", "attrs": { "gid": 1 },
                          "content": [{ "type": "text", "text": "甲" }] },
                        { "type": "cloze", "attrs": { "gid": 2 },
                          "content": [{ "type": "text", "text": "乙" }] }
                    ]
                }]
            }
        });
        assert_eq!(
            Template::parse("{{#c2}}有第二组{{/c2}}").render(&Ctx::front(&f, 2)),
            "有第二组"
        );
        assert_eq!(
            Template::parse("{{#c3}}有第三组{{/c3}}").render(&Ctx::front(&f, 2)),
            ""
        );
    }

    #[test]
    fn front_side_is_substituted_when_caller_supplies_it() {
        let f = json!({ "问题": "问", "答案": "答" });
        let t = Template::parse("{{FrontSide}}\n\n{{答案}}");
        assert_eq!(
            t.render(&Ctx::back(&f, -1, "问")),
            "问\n\n答",
            "调用方给了正面内容就按 Anki 语义展开"
        );
    }

    #[test]
    fn card_sides_do_not_repeat_front_side() {
        let f = json!({ "问题": "问", "答案": "答" });
        let sides = render_card_sides(
            &f,
            &json!([{ "name": "Card 1", "front": "{{问题}}", "back": "{{FrontSide}}\n\n{{答案}}" }]),
            0,
            -1,
        );
        assert_eq!(sides.front, "问");
        assert_eq!(
            sides.back.trim(),
            "答",
            "复习界面已经把正面显示在上面，背面不能再重复一次"
        );
    }

    #[test]
    fn field_lookup_ignores_ascii_case() {
        let f = json!({ "Question": "q", "Answer": "a" });
        assert_eq!(
            render_template("{{question}}/{{ANSWER}}", &f, -1, true),
            "q/a"
        );
    }

    #[test]
    fn text_filter_drops_formatting() {
        let f = json!({
            "解析": {
                "type": "doc",
                "content": [{
                    "type": "paragraph",
                    "content": [{ "type": "text", "text": "粗体", "marks": [{ "type": "bold" }] }]
                }]
            }
        });
        assert_eq!(render_template("{{text:解析}}", &f, -1, true), "粗体");
    }

    #[test]
    fn unknown_filter_degrades_to_plain_field() {
        let f = json!({ "问题": "问" });
        let t = Template::parse("{{type:问题}}");
        assert_eq!(t.render(&Ctx::front(&f, -1)), "问");
        assert!(
            t.issues().is_empty(),
            "type:/hint: 是已知降级，不算解析问题"
        );

        let t = Template::parse("{{weird:问题}}");
        assert_eq!(t.render(&Ctx::front(&f, -1)), "问");
        assert!(t.issues().iter().any(|i| i.contains("weird")));
    }

    #[test]
    fn unclosed_and_stray_blocks_do_not_panic() {
        let f = json!({ "A": "1", "问题": "问" });
        // 未闭合：内容照常出
        let t = Template::parse("{{#A}}内容");
        assert_eq!(t.render(&Ctx::front(&f, -1)), "内容");
        assert_eq!(t.issues().len(), 1);

        // 多余结束标记：忽略，不留字面量
        let t = Template::parse("前{{/A}}后");
        assert_eq!(t.render(&Ctx::front(&f, -1)), "前后");
        assert_eq!(t.issues().len(), 1);

        // 只有 `{{` 没有 `}}`：原样保留
        let t = Template::parse("价格 {{ 待定");
        assert_eq!(t.render(&Ctx::front(&f, -1)), "价格 {{ 待定");
    }

    #[test]
    fn comment_is_dropped() {
        let f = json!({ "问题": "问" });
        assert_eq!(
            render_template("{{! 这行是备注 }}{{问题}}", &f, -1, true),
            "问"
        );
    }

    #[test]
    fn ord_selects_template_and_falls_back() {
        let f = json!({ "问题": "问", "答案": "答" });
        let templates = json!([
            { "name": "正向", "front": "{{问题}}", "back": "{{答案}}" },
            { "name": "反向", "front": "{{答案}}", "back": "{{问题}}" }
        ]);
        assert_eq!(render_card_sides(&f, &templates, 0, -1).front, "问");
        assert_eq!(render_card_sides(&f, &templates, 1, -1).front, "答");
        assert_eq!(
            render_card_sides(&f, &templates, 9, -1).front,
            "问",
            "ord 越界退回第一个模板，别出白卡"
        );
        assert_eq!(templates.as_array().map(|a| a.len()), Some(2));
    }

    #[test]
    fn sides_report_cloze_field_for_blank_units() {
        let f = json!({
            "内容": doc_with_cloze(1, "甲"),
            "答案": doc_with_cloze(2, "乙")
        });
        let sides = render_card_sides(
            &f,
            &json!([{ "name": "C", "front": "{{cloze:答案}}", "back": "{{cloze:答案}}" }]),
            0,
            2,
        );
        assert_eq!(
            sides.cloze_field.as_deref(),
            Some("答案"),
            "填空单元要跟着模板实际引用的字段走"
        );
    }

    #[test]
    fn empty_template_falls_back_to_common_field() {
        let f = json!({ "内容": "正文" });
        let sides = render_card_sides(&f, &json!([{ "name": "C", "front": "", "back": "" }]), 0, -1);
        assert_eq!(sides.front, "正文", "老库的空模板不该出白卡");
        assert_eq!(sides.back, "");
    }
}
