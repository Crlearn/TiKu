//! Anki 字段 HTML → 本程序的 ProseMirror doc。
//!
//! Anki 的字段是一段随手写的 HTML（`<div>` 分行、`&nbsp;` 缩进、表格排版、
//! `<img>`、`{{c1::…}}` 填空、`\(…\)` 公式）。本程序的正文 schema 很小
//! （见 `src/editor/schema.ts`）：只有段落、独立公式、代码块；行内只有文字、
//! 行内公式、图片、填空；样式只有加粗 / 斜体 / 下划线。
//!
//! 所以这里做的事情不是「保留 HTML」，而是**降维**：
//!
//! ```text
//! <div>/<p>/<br>      → 段落边界（schema 没有软换行，换行即分段）
//! b/strong/i/em/u     → 样式 mark；span/font 的 style 也认这三种
//! <img src>           → image 节点，src 换成 asset:<id>（由调用方落盘）
//! \(…\) \[…\] [$]…[/$]→ 行内 / 独立公式
//! {{c1::文::提示}}     → cloze 节点（gid + hint），可跨标签
//! <pre>               → code_block（内容只取纯文字）
//! 表格 / 列表           → 单元格单独成段、列表项前缀「· 」
//! 其余标签             → 拆掉，保留里面的文字
//! ```
//!
//! 上下标、字号、颜色、超链接、音频视频都不在 schema 里，一律拍平；
//! 拍平这件事在导入报告里会说清楚，不静默吞掉。

use serde_json::{json, Value};

/// 转换结果。`missing_images` 是字段里引用了、但包里找不到的图片文件名。
pub struct Converted {
    pub doc: Value,
    pub missing_images: Vec<String>,
}

/// 图片名 → 本地 `asset:<id>` 里的 id。返回 `None` 表示这张图不在包里。
pub type Resolve<'a> = &'a mut dyn FnMut(&str) -> Option<String>;

/// `cloze = true` 时解析 `{{c1::…}}`；普通笔记里这是字面量，不能动。
pub fn to_doc(html: &str, cloze: bool, resolve: Resolve<'_>) -> Converted {
    let tree = parse(html);
    let mut conv = Conv {
        blocks: Vec::new(),
        inline: Vec::new(),
        capture: None,
        cloze,
        resolve,
        missing: Vec::new(),
    };
    conv.walk(&tree, &mut Vec::new(), false);
    conv.flush_block();
    let blocks = if conv.blocks.is_empty() {
        vec![json!({ "type": "paragraph" })]
    } else {
        conv.blocks
    };
    Converted {
        doc: json!({ "type": "doc", "content": blocks }),
        missing_images: conv.missing,
    }
}

// ------------------------------------------------------------
// 解析：HTML → 元素树
// ------------------------------------------------------------

struct El {
    name: String,
    attrs: Vec<(String, String)>,
    children: Vec<El>,
}

impl El {
    fn text(s: String) -> Self {
        El {
            name: "#text".into(),
            attrs: Vec::new(),
            children: Vec::new(),
        }
        .with_text(s)
    }

    fn with_text(mut self, s: String) -> Self {
        self.attrs.push(("#value".into(), s));
        self
    }

    fn value(&self) -> &str {
        self.attrs
            .iter()
            .find(|(k, _)| k == "#value")
            .map(|(_, v)| v.as_str())
            .unwrap_or("")
    }

    fn attr(&self, key: &str) -> Option<&str> {
        self.attrs
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(key))
            .map(|(_, v)| v.as_str())
    }

    fn is_text(&self) -> bool {
        self.name == "#text"
    }
}

/// 空元素：不需要闭合，也不会产生子树。
fn is_void(name: &str) -> bool {
    matches!(
        name,
        "br" | "img" | "hr" | "meta" | "link" | "input" | "source" | "area" | "col" | "embed"
            | "param" | "track" | "wbr"
    )
}

fn parse(html: &str) -> El {
    // 栈里只放元素；底下的 `#root` 永远不弹出来
    let mut stack: Vec<El> = vec![El {
        name: "#root".into(),
        attrs: Vec::new(),
        children: Vec::new(),
    }];

    let bytes = html.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] != b'<' {
            let end = html[i..].find('<').map(|p| i + p).unwrap_or(html.len());
            let chunk = &html[i..end];
            // 排版用的换行不该变成空格以外的内容，交给 collapse 统一处理
            if !chunk.is_empty() {
                stack
                    .last_mut()
                    .unwrap()
                    .children
                    .push(El::text(decode(chunk)));
            }
            i = end;
            continue;
        }

        // 注释、DOCTYPE、CDATA 一律跳过
        if html[i..].starts_with("<!--") {
            i = html[i + 4..]
                .find("-->")
                .map(|p| i + 4 + p + 3)
                .unwrap_or(html.len());
            continue;
        }
        if html[i..].starts_with("<!") || html[i..].starts_with("<?") {
            i = html[i..].find('>').map(|p| i + p + 1).unwrap_or(html.len());
            continue;
        }

        let Some(gt) = find_tag_end(html, i) else {
            // 没有闭合的 `<`：当普通文字，别把后面全吞了
            stack.last_mut().unwrap().children.push(El::text("<".into()));
            i += 1;
            continue;
        };
        let inner = html[i + 1..gt].trim().to_string();
        i = gt + 1;

        if let Some(rest) = inner.strip_prefix('/') {
            let name = rest.trim().to_ascii_lowercase();
            // 容错：往上找到同名开标签，中间没闭合的一起收掉
            if let Some(pos) = stack
                .iter()
                .rposition(|e| e.name.eq_ignore_ascii_case(&name))
            {
                if pos > 0 {
                    while stack.len() > pos {
                        let done = stack.pop().unwrap();
                        stack.last_mut().unwrap().children.push(done);
                    }
                }
            }
            continue;
        }

        let (name, attrs, self_close) = parse_open_tag(&inner);
        if name.is_empty() {
            continue;
        }

        // script / style：整段丢弃，别让 CSS 变成正文
        if !self_close && (name == "script" || name == "style") {
            let close = format!("</{name}");
            let lower = html[i..].to_ascii_lowercase();
            i = lower
                .find(&close)
                .and_then(|p| html[i + p..].find('>').map(|q| i + p + q + 1))
                .unwrap_or(html.len());
            continue;
        }

        let el = El {
            name: name.clone(),
            attrs,
            children: Vec::new(),
        };
        if self_close || is_void(&name) {
            stack.last_mut().unwrap().children.push(el);
        } else {
            stack.push(el);
        }
    }

    // 收尾：没闭合的标签按打开顺序的逆序收掉
    while stack.len() > 1 {
        let done = stack.pop().unwrap();
        stack.last_mut().unwrap().children.push(done);
    }
    stack.pop().unwrap()
}

/// `>` 可能出现在引号里（`style="a>b"`），不能直接 `find('>')`。
fn find_tag_end(html: &str, start: usize) -> Option<usize> {
    let mut quote: Option<u8> = None;
    for (off, b) in html.as_bytes()[start + 1..].iter().enumerate() {
        match (quote, b) {
            (None, b'"') | (None, b'\'') => quote = Some(*b),
            (Some(q), b) if *b == q => quote = None,
            (None, b'>') => return Some(start + 1 + off),
            _ => {}
        }
    }
    None
}

fn parse_open_tag(inner: &str) -> (String, Vec<(String, String)>, bool) {
    let mut s = inner.trim();
    let self_close = s.ends_with('/');
    if self_close {
        s = s[..s.len() - 1].trim_end();
    }
    let name_end = s
        .find(|c: char| c.is_whitespace())
        .unwrap_or(s.len());
    let name = s[..name_end].to_ascii_lowercase();
    let mut attrs = Vec::new();
    let mut rest = s[name_end..].trim_start();
    while !rest.is_empty() {
        let eq = rest.find('=').unwrap_or(rest.len());
        let key = rest[..eq].trim().to_ascii_lowercase();
        let mut tail = rest[eq..].strip_prefix('=').unwrap_or("").trim_start();
        let (val, next) = if let Some(q) = tail.chars().next().filter(|c| *c == '"' || *c == '\'') {
            let body = &tail[q.len_utf8()..];
            match body.find(q) {
                Some(p) => (decode(&body[..p]), &body[p + q.len_utf8()..]),
                None => (decode(body), ""),
            }
        } else {
            let end = tail
                .find(|c: char| c.is_whitespace())
                .unwrap_or(tail.len());
            (decode(&tail[..end]), &tail[end..])
        };
        if !key.is_empty() {
            attrs.push((key, val));
        }
        tail = next.trim_start();
        rest = tail;
    }
    (name, attrs, self_close)
}

// ------------------------------------------------------------
// 实体与空白
// ------------------------------------------------------------

fn decode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        let after = &rest[amp + 1..];
        let Some(semi) = after.find(';').filter(|p| *p <= 10) else {
            out.push('&');
            rest = after;
            continue;
        };
        let name = &after[..semi];
        let ch = match name {
            "amp" => Some('&'),
            "lt" => Some('<'),
            "gt" => Some('>'),
            "quot" => Some('"'),
            "apos" | "#39" => Some('\''),
            "nbsp" | "#160" => Some(' '),
            "hellip" => Some('…'),
            "mdash" => Some('—'),
            "ndash" => Some('–'),
            "middot" => Some('·'),
            "times" => Some('×'),
            "divide" => Some('÷'),
            "deg" => Some('°'),
            "plusmn" => Some('±'),
            "rarr" => Some('→'),
            "larr" => Some('←'),
            _ => {
                if let Some(hex) = name.strip_prefix("#x").or_else(|| name.strip_prefix("#X")) {
                    u32::from_str_radix(hex, 16).ok().and_then(char::from_u32)
                } else if let Some(dec) = name.strip_prefix('#') {
                    dec.parse::<u32>().ok().and_then(char::from_u32)
                } else {
                    None
                }
            }
        };
        match ch {
            Some(c) => out.push(c),
            None => {
                // 不认识的实体原样留着（可能是正文里的 `&` 后跟着分号）
                out.push('&');
                out.push_str(name);
                out.push(';');
            }
        }
        rest = &after[semi + 1..];
    }
    out.push_str(rest);
    out
}

/// HTML 里连续空白等于一个空格；首尾的空格留给段落边界处理。
fn collapse(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut prev_space = false;
    for c in s.chars() {
        if c.is_whitespace() {
            if !prev_space {
                out.push(' ');
            }
            prev_space = true;
        } else {
            out.push(c);
            prev_space = false;
        }
    }
    out
}

// ------------------------------------------------------------
// 转换
// ------------------------------------------------------------

struct Capture {
    gid: i64,
    hint: String,
    nodes: Vec<Value>,
    in_hint: bool,
}

struct Conv<'a> {
    blocks: Vec<Value>,
    inline: Vec<Value>,
    capture: Option<Capture>,
    cloze: bool,
    resolve: Resolve<'a>,
    missing: Vec<String>,
}

const BOLD: &str = "bold";
const ITALIC: &str = "italic";
const UNDERLINE: &str = "underline";

impl<'a> Conv<'a> {
    fn walk(&mut self, el: &El, marks: &mut Vec<&'static str>, in_pre: bool) {
        if el.is_text() {
            let raw = el.value();
            if in_pre {
                self.push_raw_text(raw, marks);
            } else {
                self.push_text(&collapse(raw), marks);
            }
            return;
        }

        match el.name.as_str() {
            "br" => self.block_break(),
            "hr" => self.block_break(),
            "img" => self.image(el),
            "pre" => {
                let raw = collect_raw_text(el);
                let text = raw.trim_matches('\n').to_string();
                if !text.trim().is_empty() {
                    self.flush_block();
                    self.blocks.push(json!({
                        "type": "code_block",
                        "attrs": { "lang": lang_of(el) },
                        "content": [{ "type": "text", "text": text }]
                    }));
                }
            }
            "script" | "style" | "head" | "meta" | "link" => {}
            "b" | "strong" => self.with_mark(BOLD, marks, el, in_pre),
            "i" | "em" => self.with_mark(ITALIC, marks, el, in_pre),
            "u" | "ins" => self.with_mark(UNDERLINE, marks, el, in_pre),
            "span" | "font" | "small" | "big" | "a" | "label" | "sup" | "sub" | "mark"
            | "abbr" | "cite" | "q" => {
                // sup/sub 没有对应节点，拍平但保留文字；style 里的粗斜下划线认下来
                let mut add: Vec<&'static str> = Vec::new();
                let style = el.attr("style").unwrap_or("").to_ascii_lowercase();
                if style.contains("font-weight:bold") || style.contains("font-weight: bold")
                    || style.contains("font-weight:700")
                    || style.contains("font-weight: 700")
                {
                    add.push(BOLD);
                }
                if style.contains("font-style:italic") || style.contains("font-style: italic") {
                    add.push(ITALIC);
                }
                if style.contains("text-decoration:underline")
                    || style.contains("text-decoration: underline")
                {
                    add.push(UNDERLINE);
                }
                let before = marks.len();
                for m in add {
                    if !marks.contains(&m) {
                        marks.push(m);
                    }
                }
                self.walk_children(el, marks, in_pre);
                marks.truncate(before);
            }
            // 块级容器：进入前先把当前段落收掉，出去后再收一次
            "div" | "p" | "li" | "tr" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6"
            | "blockquote" | "section" | "article" | "center" | "dd" | "dt" | "header"
            | "footer" | "table" | "thead" | "tbody" | "tfoot" | "ul" | "ol" | "dl"
            | "figure" | "figcaption" | "form" | "fieldset" | "details" | "summary" => {
                self.block_break();
                if el.name == "li" {
                    self.push_text("· ", marks);
                }
                self.walk_children(el, marks, in_pre);
                self.block_break();
            }
            "td" | "th" => {
                self.block_break();
                self.walk_children(el, marks, in_pre);
                self.block_break();
            }
            _ => self.walk_children(el, marks, in_pre),
        }
    }

    fn with_mark(&mut self, mark: &'static str, marks: &mut Vec<&'static str>, el: &El, in_pre: bool) {
        let added = !marks.contains(&mark);
        if added {
            marks.push(mark);
        }
        self.walk_children(el, marks, in_pre);
        if added {
            marks.pop();
        }
    }

    fn walk_children(&mut self, el: &El, marks: &mut Vec<&'static str>, in_pre: bool) {
        for child in &el.children {
            self.walk(child, marks, in_pre);
        }
    }

    fn image(&mut self, el: &El) {
        let Some(src) = el.attr("src") else {
            return;
        };
        let alt = el.attr("alt").unwrap_or("").to_string();
        let name = file_name_of(src);
        if name.is_empty() || src.to_ascii_lowercase().starts_with("data:") {
            return;
        }
        match (self.resolve)(&name) {
            Some(id) => {
                self.push_inline(json!({
                    "type": "image",
                    "attrs": { "asset": id, "alt": alt }
                }));
            }
            None => {
                if !self.missing.contains(&name) {
                    self.missing.push(name.clone());
                }
                // 留个显眼占位，别让人以为原文里没这张图
                self.push_plain(&format!("［缺图：{name}］"));
            }
        }
    }

    // ---------- 行内拼装 ----------

    /// 处理一段（已折叠空白的）文字：先切填空，再切公式。
    fn push_text(&mut self, s: &str, marks: &[&'static str]) {
        if s.is_empty() {
            return;
        }
        if !self.cloze {
            self.emit_math(s, marks);
            return;
        }
        let mut rest = s;
        while !rest.is_empty() {
            if self.capture.is_some() {
                if let Some(pos) = rest.find("}}") {
                    self.capture_text(&rest[..pos], marks);
                    self.close_capture();
                    rest = &rest[pos + 2..];
                } else {
                    self.capture_text(rest, marks);
                    rest = "";
                }
                continue;
            }
            match find_cloze_open(rest) {
                Some((pos, gid, after)) => {
                    if pos > 0 {
                        self.emit_math(&rest[..pos], marks);
                    }
                    self.capture = Some(Capture {
                        gid,
                        hint: String::new(),
                        nodes: Vec::new(),
                        in_hint: false,
                    });
                    rest = after;
                }
                None => {
                    self.emit_math(rest, marks);
                    rest = "";
                }
            }
        }
    }

    /// 文字放进当前容器：正在捕捉填空就进填空，否则进段落。
    fn capture_text(&mut self, s: &str, marks: &[&'static str]) {
        if s.is_empty() {
            return;
        }
        let Some(cap) = self.capture.as_mut() else {
            self.emit_math(s, marks);
            return;
        };
        if cap.in_hint {
            cap.hint.push_str(s);
            return;
        }
        match s.find("::") {
            Some(pos) => {
                let (body, hint) = s.split_at(pos);
                if !body.is_empty() {
                    cap.nodes.push(text_node(body, marks));
                }
                cap.hint.push_str(&hint[2..]);
                cap.in_hint = true;
            }
            None => cap.nodes.push(text_node(s, marks)),
        }
    }

    fn close_capture(&mut self) {
        let Some(cap) = self.capture.take() else {
            return;
        };
        let hint = cap.hint.trim().to_string();
        let inner = trim_edges(cap.nodes);
        if inner.is_empty() {
            return;
        }
        self.inline.push(json!({
            "type": "cloze",
            "attrs": { "gid": cap.gid.max(1), "hint": hint },
            "content": inner
        }));
    }

    /// 切公式：`\(…\)`、`\(…)`、`\[…\]`、`[$]…[/$]`。
    fn emit_math(&mut self, s: &str, marks: &[&'static str]) {
        let mut rest = s;
        while !rest.is_empty() {
            let Some((pos, open, close, display)) = find_math(rest) else {
                self.push_plain_marks(rest, marks);
                rest = "";
                continue;
            };
            if pos > 0 {
                self.push_plain_marks(&rest[..pos], marks);
            }
            let after = &rest[pos + open.len()..];
            match after.find(close) {
                Some(end) => {
                    let latex = after[..end].trim().to_string();
                    if latex.is_empty() {
                        self.push_plain_marks(open, marks);
                    } else if display {
                        self.flush_block();
                        self.blocks.push(json!({
                            "type": "math_block",
                            "attrs": { "latex": latex }
                        }));
                    } else {
                        self.push_node(json!({
                            "type": "math_inline",
                            "attrs": { "latex": latex }
                        }));
                    }
                    rest = &after[end + close.len()..];
                }
                None => {
                    // 只有开没有闭：当普通文字，不要吞掉剩余内容
                    self.push_plain_marks(&rest[pos..], marks);
                    rest = "";
                }
            }
        }
    }

    fn push_plain(&mut self, s: &str) {
        self.push_plain_marks(s, &[]);
    }

    fn push_plain_marks(&mut self, s: &str, marks: &[&'static str]) {
        if s.is_empty() {
            return;
        }
        self.push_node(text_node(s, marks));
    }

    fn push_raw_text(&mut self, s: &str, marks: &[&'static str]) {
        // <pre> 里由 collect_raw_text 整块取，这里只兜底
        if !s.is_empty() {
            self.push_node(text_node(s, marks));
        }
    }

    fn push_node(&mut self, node: Value) {
        if let Some(cap) = self.capture.as_mut() {
            cap.nodes.push(node);
            return;
        }
        // 段落开头的空格没有意义
        if self.inline.is_empty() {
            if let Some(t) = node.get("text").and_then(|v| v.as_str()) {
                let trimmed = t.trim_start();
                if trimmed.is_empty() {
                    return;
                }
                if trimmed.len() != t.len() {
                    self.inline.push(text_node_of(&node, trimmed));
                    return;
                }
            }
        }
        self.inline.push(node);
    }

    fn push_inline(&mut self, node: Value) {
        self.push_node(node);
    }

    fn block_break(&mut self) {
        if self.capture.is_some() {
            self.close_capture();
        }
        self.flush_block();
    }

    fn flush_block(&mut self) {
        if self.inline.is_empty() {
            return;
        }
        let content = trim_edges(std::mem::take(&mut self.inline));
        if content.is_empty() {
            return;
        }
        self.blocks.push(json!({ "type": "paragraph", "content": content }));
    }
}

fn text_node(s: &str, marks: &[&'static str]) -> Value {
    if marks.is_empty() {
        json!({ "type": "text", "text": s })
    } else {
        let marks: Vec<Value> = marks.iter().map(|m| json!({ "type": m })).collect();
        json!({ "type": "text", "text": s, "marks": marks })
    }
}

/// 改文字但保留原来的 marks（段落开头去空格用）。
fn text_node_of(original: &Value, text: &str) -> Value {
    let mut node = original.clone();
    if let Some(obj) = node.as_object_mut() {
        obj.insert("text".into(), json!(text));
    }
    node
}

/// 去掉段落首尾的空白文字节点，别在界面上留出莫名的空行。
fn trim_edges(mut nodes: Vec<Value>) -> Vec<Value> {
    let head = nodes
        .first()
        .and_then(|n| n.get("text").and_then(|v| v.as_str()))
        .map(|t| t.trim_start().to_string());
    if let Some(t) = head {
        if t.is_empty() {
            nodes.remove(0);
        } else {
            let fixed = text_node_of(&nodes[0], &t);
            nodes[0] = fixed;
        }
    }
    let tail = nodes
        .last()
        .and_then(|n| n.get("text").and_then(|v| v.as_str()))
        .map(|t| t.trim_end().to_string());
    if let Some(t) = tail {
        if t.is_empty() {
            nodes.pop();
        } else {
            let last = nodes.len() - 1;
            let fixed = text_node_of(&nodes[last], &t);
            nodes[last] = fixed;
        }
    }
    nodes
}

/// 找 `{{c<数字>::`，返回（位置、组号、内容起点）。
fn find_cloze_open(s: &str) -> Option<(usize, i64, &str)> {
    let mut from = 0;
    while let Some(at) = s[from..].find("{{c") {
        let pos = from + at;
        let after = &s[pos + 3..];
        let digits: String = after.chars().take_while(|c| c.is_ascii_digit()).collect();
        if !digits.is_empty() {
            let rest = &after[digits.len()..];
            if let Some(body) = rest.strip_prefix("::") {
                if let Ok(gid) = digits.parse::<i64>() {
                    return Some((pos, gid, body));
                }
            }
        }
        from = pos + 3;
    }
    None
}

/// 找最近的公式起点，返回（位置、开符、闭符、是否独立公式）。
fn find_math(s: &str) -> Option<(usize, &'static str, &'static str, bool)> {
    let mut best: Option<(usize, &'static str, &'static str, bool)> = None;
    for (open, close, display) in [
        ("\\[", "\\]", true),
        ("\\(", "\\)", false),
        ("[$]", "[/$]", false),
    ] {
        if let Some(pos) = s.find(open) {
            if best.map_or(true, |(p, _, _, _)| pos < p) {
                best = Some((pos, open, close, display));
            }
        }
    }
    best
}

fn collect_raw_text(el: &El) -> String {
    let mut out = String::new();
    fn walk(el: &El, out: &mut String) {
        if el.is_text() {
            out.push_str(el.value());
            return;
        }
        if el.name == "br" {
            out.push('\n');
            return;
        }
        for child in &el.children {
            walk(child, out);
        }
    }
    walk(el, &mut out);
    out
}

fn lang_of(el: &El) -> String {
    let class = el.attr("class").unwrap_or("");
    class
        .split_whitespace()
        .find_map(|c| c.strip_prefix("language-").or_else(|| c.strip_prefix("lang-")))
        .unwrap_or("")
        .to_string()
}

/// `src` 里可能带 `./`、`%20`、完整 URL。只取最后一段文件名。
fn file_name_of(src: &str) -> String {
    let s = src.trim();
    let s = s.strip_prefix("file://").unwrap_or(s);
    let last = s.rsplit(['/', '\\']).next().unwrap_or(s);
    let last = last.split(['?', '#']).next().unwrap_or(last);
    percent_decode(last)
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = &s[i + 1..i + 3];
            if let Ok(b) = u8::from_str_radix(hex, 16) {
                out.push(b);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plain(name: &str) -> Option<String> {
        Some(format!("{name}.id"))
    }

    fn convert(html: &str) -> Converted {
        to_doc(html, false, &mut plain)
    }

    fn texts(doc: &Value) -> Vec<String> {
        doc["content"]
            .as_array()
            .unwrap()
            .iter()
            .map(|b| {
                b["content"]
                    .as_array()
                    .map(|a| {
                        a.iter()
                            .map(|n| {
                                n.get("text")
                                    .and_then(|t| t.as_str())
                                    .unwrap_or(if n["type"] == "image" { "［图］" } else { "" })
                                    .to_string()
                            })
                            .collect::<String>()
                    })
                    .unwrap_or_default()
            })
            .collect()
    }

    #[test]
    fn div_and_br_become_paragraphs() {
        let c = convert("<div>第一行</div><div>第二行<br>第三行</div>");
        assert_eq!(texts(&c.doc), vec!["第一行", "第二行", "第三行"]);
        assert!(c.missing_images.is_empty());
    }

    #[test]
    fn marks_are_mapped() {
        let c = convert("<b>粗</b><i>斜</i><u>线</u><span style=\"font-weight:bold\">粗2</span>");
        let nodes = c.doc["content"][0]["content"].as_array().unwrap();
        assert_eq!(nodes.len(), 4);
        assert_eq!(nodes[0]["marks"][0]["type"], "bold");
        assert_eq!(nodes[1]["marks"][0]["type"], "italic");
        assert_eq!(nodes[2]["marks"][0]["type"], "underline");
        assert_eq!(nodes[3]["marks"][0]["type"], "bold");
    }

    #[test]
    fn cloze_is_parsed_with_hint_across_tags() {
        let c = to_doc(
            "比重差 {{c1::<b>小于</b>::符号}} 绝对值",
            true,
            &mut plain,
        );
        let nodes = c.doc["content"][0]["content"].as_array().unwrap();
        let cloze = nodes.iter().find(|n| n["type"] == "cloze").unwrap();
        assert_eq!(cloze["attrs"]["gid"], 1);
        assert_eq!(cloze["attrs"]["hint"], "符号");
        assert_eq!(cloze["content"][0]["type"], "text");
        assert_eq!(cloze["content"][0]["text"], "小于");
        assert_eq!(cloze["content"][0]["marks"][0]["type"], "bold");
    }

    #[test]
    fn cloze_is_literal_in_non_cloze_notes() {
        let c = convert("这里 {{c1::不是填空}}");
        let text = serde_json::to_string(&c.doc).unwrap();
        assert!(!text.contains("\"cloze\""));
        assert!(text.contains("{{c1::不是填空}}"));
    }

    #[test]
    fn math_delimiters_become_nodes() {
        let c = convert("行内 \\(\\frac{a}{b}\\) 与 \\(x^2\\)，独立：\\[a+b\\]，旧式 [$]y[/$]");
        let dump = serde_json::to_string(&c.doc).unwrap();
        assert!(dump.contains("\"math_inline\""), "{dump}");
        assert!(dump.contains("\"math_block\""), "{dump}");
        assert!(dump.contains("\\\\frac{a}{b}"), "{dump}");
        assert!(dump.contains("\"latex\":\"y\""), "{dump}");
    }

    #[test]
    fn images_resolve_or_keep_placeholder() {
        let c = to_doc(
            "<img src=\"pics/a%20b.png\" alt=\"图\"><img src=\"nope.png\">",
            false,
            &mut |name| {
                if name == "a b.png" {
                    Some("11111111-2222-3333-4444-555555555555.png".into())
                } else {
                    None
                }
            },
        );
        let nodes = c.doc["content"][0]["content"].as_array().unwrap();
        assert_eq!(nodes[0]["type"], "image");
        assert_eq!(
            nodes[0]["attrs"]["asset"],
            "11111111-2222-3333-4444-555555555555.png"
        );
        assert_eq!(nodes[1]["text"], "［缺图：nope.png］");
        assert_eq!(c.missing_images, vec!["nope.png"]);
    }

    #[test]
    fn entities_and_nbsp_are_decoded() {
        let c = convert("A&amp;B&nbsp;C&#39;s &#x4e2d;");
        assert_eq!(texts(&c.doc)[0], "A&B C's 中");
    }

    #[test]
    fn pre_becomes_code_block() {
        let c = convert("<pre class=\"language-rust\">fn main() {\n    let a = 1 &amp;&amp; 2;\n}</pre>");
        let block = &c.doc["content"][0];
        assert_eq!(block["type"], "code_block");
        assert_eq!(block["attrs"]["lang"], "rust");
        assert!(block["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("let a = 1 && 2;"));
    }

    #[test]
    fn table_cells_get_their_own_lines() {
        let c = convert("<table><tr><td>单词</td><td>释义</td></tr></table>");
        let t = texts(&c.doc);
        assert!(t.contains(&"单词".to_string()), "{t:?}");
        assert!(t.contains(&"释义".to_string()), "{t:?}");
    }

    #[test]
    fn broken_html_does_not_lose_text() {
        // 没闭合的标签、没闭合的公式、孤立的 `<`
        let c = convert("<div>甲<b>乙<div>丙 \\(x 丁");
        let all = texts(&c.doc).join("|");
        assert!(all.contains("甲"), "{all}");
        assert!(all.contains("乙"), "{all}");
        assert!(all.contains("丙"), "{all}");
        assert!(all.contains("丁"), "{all}");
    }

    #[test]
    fn empty_field_still_yields_one_paragraph() {
        let c = convert("");
        assert_eq!(c.doc["content"].as_array().unwrap().len(), 1);
        assert_eq!(c.doc["content"][0]["type"], "paragraph");
    }
}
