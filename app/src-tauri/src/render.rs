//! 公式 SVG → PNG（P0-A-1 / A-3）。
//!
//! 链路：ProseMirror 公式节点存 LaTeX 原文 → 前端 MathJax 渲染成 SVG → 传到这里转 PNG。
//! 导出（PDF / Word / 图片）时用，复习界面直接用 SVG 内联显示，不走这里。
//!
//! 关键结论（已用 Node 侧同引擎验证）：MathJax SVG 输出模式把字形全部转成 `<path>`，
//! 纯数学公式渲染时不需要加载任何字体，R-6「干净环境字体缺失变方框」的风险基本消除。
//! 仍然依赖字体的只有 `\text{中文}` 这类走系统字体的节点，所以这里额外返回
//! `has_text_nodes`，让调用方能在导出前告警。

use resvg::{tiny_skia, usvg};
use std::sync::{Arc, OnceLock};

/// 系统字体库只扫一次（Windows 上约 20\~50 ms），之后共享 Arc。
///
/// 不加载字体的后果已经实测过：含 `\text{中文}` 的公式会**整段中文消失**
/// （不是显示方框，是直接不画），只剩数学符号。resvg-js 之所以正常，
/// 是因为它默认就加载了系统字体。
static FONTDB: OnceLock<Arc<usvg::fontdb::Database>> = OnceLock::new();

fn fontdb() -> Arc<usvg::fontdb::Database> {
    FONTDB
        .get_or_init(|| {
            let mut db = usvg::fontdb::Database::new();
            db.load_system_fonts();
            Arc::new(db)
        })
        .clone()
}

pub struct Rendered {
    /// 输出像素宽（PNG 头里也有，导出排版要提前算位时用）
    #[allow(dead_code)]
    pub width: u32,
    #[allow(dead_code)]
    pub height: u32,
    pub png: Vec<u8>,
    /// SVG 内含 `<text>` 节点：说明依赖系统字体，干净环境可能缺字。
    /// 导出前的告警判断在前端做（SVG 字符串本来就在前端），这里保留供 Rust 侧复用。
    #[allow(dead_code)]
    pub has_text_nodes: bool,
}

/// 把 SVG 字符串渲染成 PNG。
///
/// `scale` 是输出倍率（按 usvg 解析出的逻辑尺寸乘），导出印刷建议 3\~4，
/// 屏幕预览 1\~2 足够。`background` 为 None 时输出透明底。
pub fn svg_to_png(svg: &str, scale: f32, background: Option<[u8; 3]>) -> Result<Rendered, String> {
    let svg = ensure_namespace(svg);
    let scale = if scale.is_finite() && scale > 0.0 { scale } else { 1.0 };

    let opt = usvg::Options {
        fontdb: fontdb(),
        ..usvg::Options::default()
    };
    let tree = usvg::Tree::from_str(&svg, &opt).map_err(|e| format!("SVG 解析失败: {e}"))?;

    let size = tree.size();
    let width = ((size.width() * scale).round() as u32).max(1);
    let height = ((size.height() * scale).round() as u32).max(1);

    let mut pixmap = tiny_skia::Pixmap::new(width, height)
        .ok_or_else(|| format!("画布创建失败（{width}×{height} 过大）"))?;
    if let Some([r, g, b]) = background {
        pixmap.fill(tiny_skia::Color::from_rgba8(r, g, b, 255));
    }

    resvg::render(
        &tree,
        tiny_skia::Transform::from_scale(scale, scale),
        &mut pixmap.as_mut(),
    );

    let png = pixmap
        .encode_png()
        .map_err(|e| format!("PNG 编码失败: {e}"))?;

    Ok(Rendered {
        width,
        height,
        png,
        has_text_nodes: svg.contains("<text"),
    })
}

/// MathJax 的 `<svg>` 有时不带 xmlns，usvg 会当成非法文档。
fn ensure_namespace(svg: &str) -> String {
    if svg.contains("xmlns=") {
        return svg.to_string();
    }
    svg.replacen("<svg", "<svg xmlns=\"http://www.w3.org/2000/svg\"", 1)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 纯 path 的公式（MathJax 实际产物，缩略）。
    const MATH_SVG: &str = include_str!("../tests/fixtures/math.svg");

    #[test]
    fn renders_math_svg_without_fonts() {
        let out = svg_to_png(MATH_SVG, 2.0, Some([255, 255, 255])).unwrap();
        assert!(out.width > 0 && out.height > 0);
        assert!(!out.has_text_nodes, "纯公式不该有 <text> 节点");
        // PNG magic
        assert_eq!(&out.png[..8], b"\x89PNG\r\n\x1a\n");
        // 至少几 KB，说明真的画了东西而不是空白
        assert!(out.png.len() > 2000, "PNG 太小，可能渲染成空白: {} B", out.png.len());
    }

    #[test]
    fn scale_changes_pixel_size() {
        let a = svg_to_png(MATH_SVG, 1.0, None).unwrap();
        let b = svg_to_png(MATH_SVG, 3.0, None).unwrap();
        assert!(b.width >= a.width * 2, "倍率未生效: {} vs {}", b.width, a.width);
    }

    #[test]
    fn cjk_svg_is_flagged() {
        let out = svg_to_png(include_str!("../tests/fixtures/cjk.svg"), 2.0, None).unwrap();
        assert!(out.has_text_nodes, "含中文的公式应被标记为依赖字体");
    }

    /// 回归护栏：不加载系统字体时中文会整段消失。
    /// 用墨迹像素数判断「字到底画没画出来」，而不是只看不报错。
    #[test]
    fn cjk_text_is_actually_drawn() {
        let out = svg_to_png(
            include_str!("../tests/fixtures/cjk.svg"),
            2.0,
            Some([255, 255, 255]),
        )
        .unwrap();
        let pm = tiny_skia::Pixmap::decode_png(&out.png).unwrap();
        let ink = pm.pixels().iter().filter(|p| p.red() < 128).count();
        println!("cjk ink pixels = {ink}");
        assert!(ink > 800, "中文没画出来，墨迹像素仅 {ink}");
    }

    #[test]
    fn bad_svg_errors_instead_of_panicking() {
        assert!(svg_to_png("not an svg at all", 1.0, None).is_err());
        // 非法几何（负宽度）不该 panic：usvg 宽容解析，跳过或修正即可
        let _ = svg_to_png("<svg><rect width='-5'/></svg>", 1.0, None);
    }

    #[test]
    fn missing_namespace_is_patched() {
        let svg = "<svg width=\"10\" height=\"10\"><rect width=\"10\" height=\"10\" fill=\"#000\"/></svg>";
        let out = svg_to_png(svg, 1.0, None).unwrap();
        assert_eq!((out.width, out.height), (10, 10));
    }

    /// 人工目视检查：`cargo test dump_render_for_eyeball -- --ignored`
    /// 产物写到 `app/_verify/rust-*.png`，用于对比 Node 侧结果。
    #[test]
    #[ignore]
    fn dump_render_for_eyeball() {
        let dir = std::path::Path::new("../_verify");
        std::fs::create_dir_all(dir).unwrap();
        for (name, svg) in [("math", MATH_SVG), ("cjk", include_str!("../tests/fixtures/cjk.svg"))] {
            let out = svg_to_png(svg, 3.0, Some([255, 255, 255])).unwrap();
            let path = dir.join(format!("rust-{name}.png"));
            std::fs::write(&path, &out.png).unwrap();
            println!("{name}: {}x{} -> {}", out.width, out.height, path.display());
        }
    }
}
