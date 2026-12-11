//! 卡片字段值的读取规则。
//!
//! `card.fields` 的每个值有两种形态：
//!   * ProseMirror doc（P0-B-4a 之后编辑器保存的）
//!   * 纯字符串（更早的数据，以及导入来的）
//!
//! 下游（模板渲染、列表预览、全文索引）只认文本，所以统一在这里转成
//! 「标记字符串」：`$x$` 行内公式、`$$x$$` 独立公式、`![alt](asset:id)` 图片、
//! `{{c1::文字}}` 填空。规则与前端 `src/editor/serialize.ts` 一一对应，
//! 改一边必须改另一边，两个方向各有单元测试盯着。

use serde_json::Value;

fn kind(node: &Value) -> &str {
    node.get("type").and_then(|v| v.as_str()).unwrap_or("")
}

fn attr_str<'a>(node: &'a Value, key: &str) -> &'a str {
    node.get("attrs")
        .and_then(|a| a.get(key))
        .and_then(|v| v.as_str())
        .unwrap_or("")
}

fn attr_gid(node: &Value) -> i64 {
    node.get("attrs")
        .and_then(|a| a.get("gid"))
        .and_then(|v| v.as_i64())
        .unwrap_or(1)
}

fn children(node: &Value) -> &[Value] {
    node.get("content")
        .and_then(|c| c.as_array())
        .map(|a| a.as_slice())
        .unwrap_or(&[])
}

/// 正文里的 `$` 要转义，否则渲染端会当成公式定界符
fn escape_text(text: &str) -> String {
    text.replace('$', "\\$")
}

/// 文字样式 mark → 标签名。规范顺序 bold / italic / underline / strike / sup / sub / color，往返才稳定
/// 字体色带值，写成 `color=#rrggbb`，其他样式仍是裸标签名。
fn mark_tag(name: &str, mark: &Value) -> Option<String> {
    match name {
        "bold" => Some("b".to_string()),
        "italic" => Some("i".to_string()),
        "underline" => Some("u".to_string()),
        "strike" => Some("s".to_string()),
        "sup" => Some("sup".to_string()),
        "sub" => Some("sub".to_string()),
        "color" => {
            let raw = mark
                .get("attrs")
                .and_then(|a| a.get("color"))
                .and_then(|c| c.as_str())
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase();
            let valid = raw.len() == 7
                && raw.starts_with('#')
                && raw[1..].chars().all(|c| c.is_ascii_hexdigit());
            valid.then(|| format!("color={raw}"))
        }
        _ => None,
    }
}

fn mark_rank(tag: &str) -> usize {
    if tag.starts_with("color=#") {
        return 6;
    }
    match tag {
        "b" => 0,
        "i" => 1,
        "u" => 2,
        "s" => 3,
        "sup" => 4,
        "sub" => 5,
        _ => 6,
    }
}

/// 取文本节点的样式标签，按规范顺序排好（PM 已经排过，这里只兜底）
fn marks_of(node: &Value) -> Vec<String> {
    let mut out: Vec<String> = node
        .get("marks")
        .and_then(|m| m.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|m| {
                    let name = m.get("type").and_then(|t| t.as_str())?;
                    mark_tag(name, m)
                })
                .collect()
        })
        .unwrap_or_default();
    out.sort_by_key(|t| mark_rank(t));
    out.dedup();
    out
}

/// 被遮住的字有多少个（不含空白）。
///
/// 只用于给遮挡块一个与内容大致相符的宽度：界面可以选择「方括号占位」或
/// 「留出空白」，后者靠这个数把空白撑到差不多长。公式按 1 个字符算，
/// 因为它的视觉宽度跟 LaTeX 源码长度没关系。
fn masked_len(node: &Value) -> usize {
    let mut n = 0;
    for child in children(node) {
        match kind(child) {
            "text" => {
                n += child
                    .get("text")
                    .and_then(|t| t.as_str())
                    .unwrap_or("")
                    .chars()
                    .filter(|c| !c.is_whitespace())
                    .count()
            }
            "math_inline" | "math_block" | "image" => n += 1,
            _ => n += masked_len(child),
        }
    }
    n.max(1)
}

/// `gid` 取这个值表示「所有填空组都算当前组」。
///
/// 只给导出用：导出要的是源形态 `{{c1::答案}}`，不是复习界面里的遮罩
/// `{{blank:3}}`——后者会让导出文件丢掉答案。
pub const ALL_GID: i64 = i64::MIN;

/// 字段值 → 标记字符串。
///
/// `gid` 是当前复习单元所属的填空组；`reveal` 为真时只显示这一组，
/// 其余组仍按遮挡处理（Anki 的背面就是这么显示的）。
///
/// 遮挡处输出 `{{blank:N}}`（N 是被遮的字数，可带 `|提示`），而不是直接写
/// `[…]`：显示成方括号还是空白由界面决定，后端只提供「遮了多少」。`{{c1::…}}`
/// 是「这里有个填空」，`{{blank:…}}` 是「这里被遮住了」，两者不能混。
pub fn to_marker(v: &Value, gid: i64, reveal: bool) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Object(_) => children(v)
            .iter()
            .map(|b| block_marker(b, gid, reveal, false))
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

/// 与 `to_marker` 相同，但把「当前组被揭开的那些填空」重新包成 `{{cN::…}}`。
///
/// 只给复习背面用：界面据此把刚露出来的答案标成朱砂色（和 Anki 的
/// Enhanced Cloze 一个思路），其余场合一律走 `to_marker`，导出/索引拿到的
/// 仍然是纯文本，不会混进 marker。
pub fn to_marker_marked(v: &Value, gid: i64, reveal: bool) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Object(_) => children(v)
            .iter()
            .map(|b| block_marker(b, gid, reveal, true))
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

/// 字段值 → 源形态标记：所有填空组都输出 `{{cN::答案::提示}}`。
///
/// 导出（CSV / JSON 的富文本口径）用它。`to_marker` 会把非当前组的填空遮成
/// `{{blank:N}}`，那是给复习界面看的；拿它导出等于把答案写成了一片占位符，
/// 导出的文件既不能回灌也读不懂。
pub fn to_marker_source(v: &Value) -> String {
    to_marker_marked(v, ALL_GID, true)
}

/// 正面里的一处填空。§见 `blank_units`
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct BlankUnit {
    /// 所属填空组（界面用来标「第几组」）
    pub gid: i64,
    /// 被遮了几个字：界面按它撑开留白的宽度
    pub width: i64,
    pub hint: String,
    /// 属于当前复习组——只有这些能在正面被「点一处揭一处」
    pub current: bool,
    /// 揭开的答案（marker 文本）；非当前组时为空
    pub answer: String,
}

/// 按出现顺序列出正文里每一处填空，`{{blank:…}}` 的先后与这里的下标一一对应。
///
/// 复习界面靠它做「点一处揭一处」：正面 marker 只报「遮了几个字」，答案不在里面。
/// 这里把答案一起带上，但只给当前组的——其他组即使揭开也答不上。
pub fn blank_units(v: &Value, gid: i64) -> Vec<BlankUnit> {
    let mut out = Vec::new();
    collect_units(v, gid, &mut out);
    out
}

fn collect_units(node: &Value, gid: i64, out: &mut Vec<BlankUnit>) {
    for child in children(node) {
        match kind(child) {
            "cloze" => {
                let node_gid = attr_gid(child);
                let current = node_gid == gid;
                out.push(BlankUnit {
                    gid: node_gid,
                    width: masked_len(child) as i64,
                    hint: attr_str(child, "hint").to_string(),
                    current,
                    answer: if current {
                        inline_marker(child, gid, true, false)
                    } else {
                        String::new()
                    },
                });
            }
            // 代码块里的 {{c1::}} 是字面量，不参与填空
            "code_block" => {}
            _ => collect_units(child, gid, out),
        }
    }
}

/// 从整张卡的字段里挑出「模板会渲染的那个字段」的填空。
///
/// 内置模板只用一个字段（填空卡是「内容」），所以按常见字段名的顺序找第一个
/// 含填空的就够；一个都没有时再兜底扫全部字段。
pub fn blank_units_for_fields(fields: &Value, gid: i64) -> Vec<BlankUnit> {
    for key in ["内容", "Text", "正面", "答案", "问题", "题干", "背面"] {
        if let Some(v) = fields.get(key) {
            let u = blank_units(v, gid);
            if !u.is_empty() {
                return u;
            }
        }
    }
    if let Some(map) = fields.as_object() {
        let mut out = Vec::new();
        for (_k, v) in map {
            out.extend(blank_units(v, gid));
        }
        return out;
    }
    Vec::new()
}

fn block_marker(node: &Value, gid: i64, reveal: bool, mark: bool) -> String {
    match kind(node) {
        "math_block" => format!("$${}$$", attr_str(node, "latex")),
        // 代码块还原成围栏：三个反引号加语言、换行、原文、换行、三个反引号。
        // 正文不转义、不认公式也不套样式标签——代码里的 $i 就是 $i。
        "code_block" => {
            let lang = attr_str(node, "lang");
            format!("```{lang}\n{}\n```", raw_text(node))
        }
        _ => inline_marker(node, gid, reveal, mark),
    }
}

/// 原样取文本：代码块里只有文字节点，样式与转义都不参与
fn raw_text(node: &Value) -> String {
    let mut out = String::new();
    for child in children(node) {
        match kind(child) {
            "text" => out.push_str(child.get("text").and_then(|t| t.as_str()).unwrap_or("")),
            _ => out.push_str(&raw_text(child)),
        }
    }
    out
}

fn inline_marker(parent: &Value, gid: i64, reveal: bool, mark: bool) -> String {
    let mut out = String::new();
    // 已经打开、还没闭合的样式标签；公式/图片/填空是原子节点，不打断它们
    // 字体色标签带值：color=#rrggbb，闭合时只写标签名
    let mut open: Vec<String> = Vec::new();

    for node in children(parent) {
        match kind(node) {
            "text" => {
                // 相邻文字节点的样式可能不同：先补差异，再写字
                let want = marks_of(node);
                let mut i = open.len();
                while i > 0 {
                    i -= 1;
                    if !want.contains(&open[i]) {
                        let name = open[i].split('=').next().unwrap_or(&open[i]);
                        out.push_str(&format!("</{name}>"));
                        open.remove(i);
                    }
                }
                for tag in want {
                    if !open.contains(&tag) {
                        out.push_str(&format!("<{tag}>"));
                        open.push(tag);
                    }
                }
                out.push_str(&escape_text(
                    node.get("text").and_then(|t| t.as_str()).unwrap_or(""),
                ));
            }
            "math_inline" => out.push_str(&format!("${}$", attr_str(node, "latex"))),
            "math_block" => out.push_str(&format!("$${}$$", attr_str(node, "latex"))),
            "image" => {
                // 宽度参数与前端 `serialize.ts` 一致：attrs.width 是 5~100 的百分比才写 `?w=`
                if let Some(w) = attr_width(node) {
                    out.push_str(&format!(
                        "![{}](asset:{}?w={})",
                        attr_str(node, "alt"),
                        attr_str(node, "asset"),
                        w
                    ));
                } else {
                    out.push_str(&format!(
                        "![{}](asset:{})",
                        attr_str(node, "alt"),
                        attr_str(node, "asset")
                    ));
                }
                // 贴纸式挖空：遮罩清单紧跟在图片后面，坐标是千分比，答案做 uri 编码
                let regions = attr_regions(node);
                if !regions.is_empty() {
                    out.push_str(&regions_marker(&regions));
                }
            }
            "cloze" => {
                let node_gid = attr_gid(node);
                if reveal && (gid == ALL_GID || node_gid == gid) {
                    let inner = inline_marker(node, gid, reveal, mark);
                    // 正文里出现 `::` 时会破坏 marker 的「文字::提示」切分，这种只给纯文本
                    if mark && !inner.contains("::") {
                        let hint = attr_str(node, "hint");
                        if hint.is_empty() {
                            out.push_str(&format!("{{{{c{node_gid}::{inner}}}}}"));
                        } else {
                            out.push_str(&format!("{{{{c{node_gid}::{inner}::{hint}}}}}"));
                        }
                    } else {
                        out.push_str(&inner);
                    }
                } else {
                    let hint = attr_str(node, "hint");
                    let width = masked_len(node);
                    if hint.is_empty() {
                        out.push_str(&format!("{{{{blank:{width}}}}}"));
                    } else {
                        out.push_str(&format!("{{{{blank:{width}|{hint}}}}}"));
                    }
                }
            }
            _ => out.push_str(&inline_marker(node, gid, reveal, mark)),
        }
    }
    // 逆序收尾，标签必须按打开的反序闭合
    for tag in open.iter().rev() {
        let name = tag.split('=').next().unwrap_or(tag);
        out.push_str(&format!("</{name}>"));
    }
    out
}

/// 图片上的遮罩块：`attrs.regions` 形如 `[{gid,x,y,w,h,answer}]`，坐标是千分比。
fn attr_regions(node: &Value) -> Vec<Value> {
    node.get("attrs")
        .and_then(|a| a.get("regions"))
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default()
}

/// 图片显示宽度：`attrs.width` 取 5~100 的整数百分比，缺省/越界一律返回 None（原尺寸）。
/// 与前端 `content.ts` 解析 `?w=` 的钳制范围必须一致。
fn attr_width(node: &Value) -> Option<i64> {
    let raw = node.get("attrs")?.get("width")?;
    let w = raw
        .as_i64()
        .or_else(|| raw.as_f64().map(|f| f.round() as i64))?;
    if (5..=100).contains(&w) {
        Some(w)
    } else {
        None
    }
}

/// 遮罩清单 → `{{oi:gid,x,y,w,h,答案;…}}`。与前端 `serialize.ts` 的写法必须一致。
fn regions_marker(regions: &[Value]) -> String {
    let mut body = String::new();
    for (i, r) in regions.iter().enumerate() {
        if i > 0 {
            body.push(';');
        }
        let num = |k: &str| {
            let raw = r
                .get(k)
                .and_then(|v| v.as_i64())
                .or_else(|| r.get(k).and_then(|v| v.as_f64()).map(|f| f.round() as i64))
                .unwrap_or(0);
            raw.clamp(0, 1000)
        };
        let gid = r.get("gid").and_then(|v| v.as_i64()).unwrap_or(1).max(1);
        let answer = r.get("answer").and_then(|v| v.as_str()).unwrap_or("");
        body.push_str(&format!(
            "{gid},{},{},{},{},{}",
            num("x"),
            num("y"),
            num("w"),
            num("h"),
            pct_encode(answer)
        ));
    }
    format!("{{{{oi:{body}}}}}")
}

/// 只留 RFC 3986 的 unreserved 字符，其余按 UTF-8 字节转义。
/// 前端用 `decodeURIComponent` 解回来——答案里的逗号、分号、右花括号都不会破坏结构。
fn pct_encode(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

fn plain_inline(parent: &Value) -> String {    let mut out = String::new();
    for node in children(parent) {
        match kind(node) {
            "text" => out.push_str(node.get("text").and_then(|t| t.as_str()).unwrap_or("")),
            "math_inline" | "math_block" => {
                out.push(' ');
                out.push_str(attr_str(node, "latex"));
                out.push(' ');
            }
            "image" => {
                let alt = attr_str(node, "alt");
                if alt.is_empty() {
                    out.push_str("［图］");
                } else {
                    out.push_str(&format!("［图：{}］", alt));
                }
            }
            "cloze" => out.push_str(&plain_inline(node)),
            _ => out.push_str(&plain_inline(node)),
        }
    }
    out
}

/// 字段值 → 纯文本：列表预览、索引都用它，公式留 LaTeX、图片留 alt。
pub fn to_plain(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Object(_) => children(v)
            .iter()
            .map(|b| match kind(b) {
                "math_block" => format!(" {} ", attr_str(b, "latex")),
                _ => plain_inline(b),
            })
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

/// doc 里出现的填空组编号，升序去重。非 cloze 卡返回空数组。
///
/// 图片上的遮罩块也算一组：一张只有图片挖空的卡同样要出复习单元，
/// 所以这里把 `image.attrs.regions` 的 gid 一并收进来。
pub fn cloze_gids(v: &Value) -> Vec<i64> {
    fn walk(node: &Value, out: &mut Vec<i64>) {
        let mut push = |gid: i64| {
            if gid > 0 && !out.contains(&gid) {
                out.push(gid);
            }
        };
        if kind(node) == "cloze" {
            push(attr_gid(node));
        }
        if kind(node) == "image" {
            for r in attr_regions(node) {
                push(r.get("gid").and_then(|v| v.as_i64()).unwrap_or(0));
            }
        }
        for child in children(node) {
            walk(child, out);
        }
    }
    let mut out = Vec::new();
    walk(v, &mut out);
    out.sort_unstable();
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn doc(blocks: Vec<Value>) -> Value {
        json!({ "type": "doc", "content": blocks })
    }

    fn para(nodes: Vec<Value>) -> Value {
        json!({ "type": "paragraph", "content": nodes })
    }

    fn text(t: &str) -> Value {
        json!({ "type": "text", "text": t })
    }

    #[test]
    fn doc_to_marker_covers_all_nodes() {
        let d = doc(vec![para(vec![
            text("比重 "),
            json!({ "type": "math_inline", "attrs": { "latex": "\\dfrac{A}{B}" } }),
            text(" 见 "),
            json!({ "type": "image", "attrs": { "asset": "a1.png", "alt": "图一" } }),
        ])]);
        assert_eq!(
            to_marker(&d, -1, true),
            "比重 $\\dfrac{A}{B}$ 见 ![图一](asset:a1.png)"
        );
    }

    #[test]
    fn legacy_string_passes_through() {
        let v = json!("原文 $x$ 不动");
        assert_eq!(to_marker(&v, -1, true), "原文 $x$ 不动");
        assert_eq!(to_plain(&v), "原文 $x$ 不动");
    }

    #[test]
    fn cloze_masks_other_groups_and_reveals_target() {
        let d = doc(vec![para(vec![
            text("比重差 "),
            json!({ "type": "cloze", "attrs": { "gid": 1 }, "content": [text("小于")] }),
            text(" 与 "),
            json!({ "type": "cloze", "attrs": { "gid": 2, "hint": "符号" }, "content": [text("绝对值")] }),
        ])]);
        // 正面：全遮（只报被遮了几个字，显示成方括号还是空白由界面定）
        assert_eq!(to_marker(&d, 1, false), "比重差 {{blank:2}} 与 {{blank:3|符号}}");
        // 背面：只露当前组
        assert_eq!(to_marker(&d, 1, true), "比重差 小于 与 {{blank:3|符号}}");
        assert_eq!(to_marker(&d, 2, true), "比重差 {{blank:2}} 与 绝对值");
        assert_eq!(cloze_gids(&d), vec![1, 2]);
        // 纯文本永远是全文，用于列表与索引
        assert_eq!(to_plain(&d), "比重差 小于 与 绝对值");
    }

    #[test]
    fn marked_variant_keeps_shell_around_revealed_group() {
        let d = doc(vec![para(vec![
            text("比重差 "),
            json!({ "type": "cloze", "attrs": { "gid": 1 }, "content": [text("小于")] }),
            text(" 与 "),
            json!({ "type": "cloze", "attrs": { "gid": 2, "hint": "符号" }, "content": [text("绝对值")] }),
        ])]);
        // 复习背面：当前组留着 {{c1::}} 外壳，前端才能把它标成「刚揭开的答案」
        assert_eq!(
            to_marker_marked(&d, 1, true),
            "比重差 {{c1::小于}} 与 {{blank:3|符号}}"
        );
        // 其他组照旧遮着
        assert_eq!(
            to_marker_marked(&d, 2, true),
            "比重差 {{blank:2}} 与 {{c2::绝对值::符号}}"
        );
        // 正面（reveal=false）两组都遮，外壳逻辑不该冒出来
        assert_eq!(
            to_marker_marked(&d, 1, false),
            "比重差 {{blank:2}} 与 {{blank:3|符号}}"
        );
    }

    #[test]
    fn image_width_becomes_w_param() {
        // attrs.width 在 5~100 之间：输出 `?w=`，与前端 `?w=` 解析范围一致
        let d = doc(vec![para(vec![json!({
            "type": "image",
            "attrs": { "asset": "a.png", "alt": "图", "width": 60 }
        })])]);
        assert_eq!(to_marker(&d, -1, true), "![图](asset:a.png?w=60)");
        // 越界或缺省一律按原尺寸输出，不写参数
        let big = doc(vec![para(vec![json!({
            "type": "image",
            "attrs": { "asset": "a.png", "alt": "图", "width": 300 }
        })])]);
        assert_eq!(to_marker(&big, -1, true), "![图](asset:a.png)");
        // 遮罩与宽度可以同时存在
        let both = doc(vec![para(vec![json!({
            "type": "image",
            "attrs": {
                "asset": "a.png", "alt": "图", "width": 50,
                "regions": [{ "gid": 1, "x": 0, "y": 0, "w": 500, "h": 500, "answer": "" }]
            }
        })])]);
        assert_eq!(
            to_marker(&both, -1, true),
            "![图](asset:a.png?w=50){{oi:1,0,0,500,500,}}"
        );
    }

    #[test]
    fn image_regions_become_oi_marker() {
        let d = doc(vec![para(vec![json!({
            "type": "image",
            "attrs": {
                "asset": "a.png",
                "alt": "图",
                "regions": [
                    { "gid": 1, "x": 100, "y": 200, "w": 300, "h": 400, "answer": "小,大" }
                ]
            }
        })])]);
        // 坐标紧跟在图片后面，答案做 uri 编码（逗号不会把字段切开）
        assert_eq!(
            to_marker(&d, -1, true),
            "![图](asset:a.png){{oi:1,100,200,300,400,%E5%B0%8F%2C%E5%A4%A7}}"
        );
        // 图片上的遮罩也是一组填空：只有图片挖空的卡照样要出复习单元
        assert_eq!(cloze_gids(&d), vec![1]);
        // 但纯文本里只该有图，不该有坐标
        assert_eq!(to_plain(&d), "［图：图］");
    }

    #[test]
    fn blank_units_marks_only_current_group() {
        let d = doc(vec![para(vec![
            text("比重差 "),
            json!({ "type": "cloze", "attrs": { "gid": 1 }, "content": [text("小于")] }),
            text(" 与 "),
            json!({ "type": "cloze", "attrs": { "gid": 2, "hint": "符号" }, "content": [text("绝对值")] }),
        ])]);
        let units = blank_units(&d, 1);
        assert_eq!(units.len(), 2);
        assert_eq!(units[0].width, 2);
        assert!(units[0].current);
        assert_eq!(units[0].answer, "小于");
        assert!(!units[1].current);
        assert_eq!(units[1].hint, "符号");
        // 答案只给当前组，别的组即使点开也答不上
        assert_eq!(units[1].answer, "");
    }

    #[test]
    fn masked_len_counts_chars_not_bytes() {
        let cloze = json!({
            "type": "cloze",
            "attrs": { "gid": 1 },
            "content": [
                text("比重差"),
                json!({ "type": "math_inline", "attrs": { "latex": "\\dfrac{A}{B}" } }),
                text(" 与 ")
            ]
        });
        let d = doc(vec![para(vec![cloze])]);
        // 4 个汉字 + 1 个公式，空白不计；若按字节算这里会是 13
        assert_eq!(to_marker(&d, -1, true), "{{blank:5}}");
    }

    #[test]
    fn cloze_gids_ignores_non_positive() {
        let d = doc(vec![para(vec![
            json!({ "type": "cloze", "attrs": { "gid": 0 }, "content": [text("a")] }),
            json!({ "type": "cloze", "attrs": { "gid": 3 }, "content": [text("b")] }),
        ])]);
        assert_eq!(cloze_gids(&d), vec![3]);
    }

    #[test]
    fn math_block_is_its_own_line() {
        let d = doc(vec![
            para(vec![text("说明")]),
            json!({ "type": "math_block", "attrs": { "latex": "a+b" } }),
            para(vec![text("结论")]),
        ]);
        assert_eq!(to_marker(&d, -1, true), "说明\n$$a+b$$\n结论");
    }

    #[test]
    fn code_block_becomes_fence() {
        let d = doc(vec![
            para(vec![text("看这段：")]),
            json!({
                "type": "code_block",
                "attrs": { "lang": "cpp" },
                "content": [text("#include <cstdio>\nint main() {\n    return 0;\n}")]
            }),
        ]);
        assert_eq!(
            to_marker(&d, -1, true),
            "看这段：\n```cpp\n#include <cstdio>\nint main() {\n    return 0;\n}\n```"
        );
        // 代码里的 $ 不转义、<b> 不当标签：索引与预览要的是原样
        let d = doc(vec![json!({
            "type": "code_block",
            "attrs": { "lang": "" },
            "content": [text("a = $i < b")]
        })]);
        assert_eq!(to_marker(&d, -1, true), "```\na = $i < b\n```");
        assert_eq!(to_plain(&d), "a = $i < b");
    }

    #[test]
    fn text_marks_become_tags() {
        let d = doc(vec![para(vec![
            text("普通 "),
            json!({ "type": "text", "text": "加粗", "marks": [{ "type": "bold" }] }),
            text(" "),
            json!({ "type": "text", "text": "又粗又斜", "marks": [{ "type": "bold" }, { "type": "italic" }] }),
            json!({ "type": "math_inline", "attrs": { "latex": "a" } }),
        ])]);
        // 公式是原子节点，不打断已经打开的样式标签
        assert_eq!(
            to_marker(&d, -1, true),
            "普通 <b>加粗</b> <b><i>又粗又斜$a$</i></b>"
        );
        // 纯文本不带标签，索引里搜「加粗」还能命中
        assert_eq!(to_plain(&d), "普通 加粗 又粗又斜 a ");
    }

    #[test]
    fn text_color_becomes_tagged_marker() {
        let d = doc(vec![para(vec![
            text("普通 "),
            json!({
                "type": "text",
                "text": "朱砂",
                "marks": [{ "type": "color", "attrs": { "color": "#B8452F" } }]
            }),
            json!({
                "type": "text",
                "text": "靛蓝",
                "marks": [{ "type": "color", "attrs": { "color": "#2f5a8f" } }, { "type": "bold" }]
            }),
            // 非法色值当没有颜色，别把任意 CSS 写进标记串
            json!({
                "type": "text",
                "text": "坏色",
                "marks": [{ "type": "color", "attrs": { "color": "expression(...)" } }]
            }),
        ])]);
        assert_eq!(
            to_marker(&d, -1, true),
            "普通 <color=#b8452f>朱砂</color><b><color=#2f5a8f>靛蓝</color></b>坏色"
        );
        assert_eq!(to_plain(&d), "普通 朱砂靛蓝坏色");
    }

    #[test]
    fn dollar_in_text_is_escaped() {
        let d = doc(vec![para(vec![text("价格 $5 元")])]);
        assert_eq!(to_marker(&d, -1, true), "价格 \\$5 元");
    }

    #[test]
    fn new_marks_become_tags() {
        let d = doc(vec![para(vec![
            json!({ "type": "text", "text": "下标", "marks": [{ "type": "sub" }] }),
            json!({ "type": "text", "text": "删除", "marks": [{ "type": "strike" }] }),
            json!({ "type": "text", "text": "上标", "marks": [{ "type": "sup" }] }),
        ])]);
        assert_eq!(
            to_marker(&d, -1, true),
            "<sub>下标</sub><s>删除</s><sup>上标</sup>"
        );
    }
}
