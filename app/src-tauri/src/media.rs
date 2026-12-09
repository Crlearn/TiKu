//! 图片附件（媒体库）。
//!
//! 卡片字段里只存 `![alt](asset:<id>)` 这样的引用，字节落在 `<data>/media/<id>`。
//!
//! 为什么不塞进 SQLite 的 BLOB：图片会把库从几百 KB 撑到几百 MB，备份、WAL、
//! 全文索引都跟着变慢，也破坏「复制整个 TiKu 文件夹即可备份」这条约定。
//! 文件系统天然按需读取，列表里不显示的图完全不占内存。
//!
//! id 用 `uuid.ext`，扩展名由魔数嗅探决定，不信前端传的 Content-Type。

use image::ImageEncoder;
use rusqlite::Connection;
use serde::Serialize;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use uuid::Uuid;

/// 单张图片上限。卡片里塞视频/超大原图不是这个工具的用途。
pub const MAX_BYTES: usize = 20 * 1024 * 1024;

const EXT_ALLOWED: [&str; 5] = ["png", "jpg", "gif", "webp", "bmp"];

/// 缩略图放独立子目录：原图目录仍只放原图，备份、打包、GC 的既有逻辑不用改；
/// 缩略图丢了随时能从原图重建。
const THUMB_DIR: &str = "thumbs";
/// 缩略图最长边。列表里只显示两行高，480 已足够 2x 屏清晰。
const THUMB_MAX_EDGE: u32 = 480;
/// JPEG 质量：缩略图是给列表看的，78 已经看不出差别。
const THUMB_QUALITY: u8 = 78;

pub fn media_dir() -> PathBuf {
    crate::data_dir().join("media")
}

/// 按文件头判断格式。只认位图：SVG 可以内嵌脚本，作为「图片」收进来没有意义。
pub(crate) fn sniff_ext(bytes: &[u8]) -> Option<&'static str> {
    match bytes {
        [0x89, b'P', b'N', b'G', ..] => Some("png"),
        [0xFF, 0xD8, 0xFF, ..] => Some("jpg"),
        [b'G', b'I', b'F', b'8', ..] => Some("gif"),
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => Some("webp"),
        [b'B', b'M', ..] => Some("bmp"),
        _ => None,
    }
}

/// 由文件名推断 MIME。界面走 asset 协议直读文件，不经过这里；
/// 保留给测试与将来需要显式 Content-Type 的场景，故允许暂未使用。
#[allow(dead_code)]
pub fn mime_of(id: &str) -> &'static str {
    match id.rsplit_once('.').map(|(_, e)| e) {
        Some("png") => "image/png",
        Some("jpg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("bmp") => "image/bmp",
        _ => "application/octet-stream",
    }
}

/// 只接受 `hex-uuid.ext`。`read_bytes` 拿它拼路径，任何 `..`、分隔符、绝对路径
/// 都必须在这里被挡住，否则前端一句 `read_media("../../tiku.db")` 就能读库文件。
pub(crate) fn is_safe_id(id: &str) -> bool {
    let Some((stem, ext)) = id.rsplit_once('.') else {
        return false;
    };
    if !EXT_ALLOWED.contains(&ext) {
        return false;
    }
    stem.len() == 36 && stem.chars().all(|c| c.is_ascii_hexdigit() || c == '-')
}

/// 落盘并返回 id。`dir` 显式传入，测试才能指到临时目录。
pub fn save_bytes(dir: &Path, bytes: &[u8]) -> Result<String, String> {
    if bytes.is_empty() {
        return Err("图片是空的".into());
    }
    if bytes.len() > MAX_BYTES {
        return Err(format!(
            "图片 {:.1} MB，超过 {} MB 上限",
            bytes.len() as f64 / 1024.0 / 1024.0,
            MAX_BYTES / 1024 / 1024
        ));
    }
    let ext = sniff_ext(bytes).ok_or("只支持 PNG / JPEG / GIF / WebP / BMP")?;
    std::fs::create_dir_all(dir).map_err(|e| format!("创建媒体目录失败: {e}"))?;
    let id = format!("{}.{ext}", Uuid::new_v4());
    std::fs::write(dir.join(&id), bytes).map_err(|e| format!("写入图片失败: {e}"))?;
    // 缩略图是加速手段，生成失败不能拖垮上传：列表会退回原图。
    let _ = write_thumb(dir, &id, bytes);
    Ok(id)
}

fn thumb_path(dir: &Path, id: &str) -> Option<PathBuf> {
    let (stem, _) = id.rsplit_once('.')?;
    Some(dir.join(THUMB_DIR).join(format!("{stem}.jpg")))
}

/// 原图 → 最长边 480 的 JPEG。透明区域垫白（列表底色是纸色，黑块很突兀）。
fn write_thumb(dir: &Path, id: &str, bytes: &[u8]) -> Result<(), String> {
    let path = thumb_path(dir, id).ok_or_else(|| format!("媒体 id 非法: {id}"))?;
    // 先只读尺寸：20 MB 的 PNG 可能是两万见方，直接解码会吃掉一两个 G 内存
    let (w, h) = image::ImageReader::new(std::io::Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|e| format!("识别图片格式失败: {e}"))?
        .into_dimensions()
        .map_err(|e| format!("读取图片尺寸失败: {e}"))?;
    if w.saturating_mul(h) > 40_000_000 {
        return Err("图片像素过多，跳过缩略图".into());
    }
    let img = image::load_from_memory(bytes).map_err(|e| format!("解码图片失败: {e}"))?;
    let small = img.thumbnail(THUMB_MAX_EDGE, THUMB_MAX_EDGE).to_rgba8();
    let (w, h) = small.dimensions();
    if w == 0 || h == 0 {
        return Err("图片尺寸为空".into());
    }
    let mut rgb = image::RgbImage::new(w, h);
    for (x, y, px) in small.enumerate_pixels() {
        let a = px[3] as u32;
        let mix = |c: u8| ((c as u32 * a + 255 * (255 - a)) / 255) as u8;
        rgb.put_pixel(x, y, image::Rgb([mix(px[0]), mix(px[1]), mix(px[2])]));
    }
    let mut out = Vec::new();
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, THUMB_QUALITY)
        .write_image(rgb.as_raw(), w, h, image::ExtendedColorType::Rgb8)
        .map_err(|e| format!("编码缩略图失败: {e}"))?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建缩略图目录失败: {e}"))?;
    }
    std::fs::write(&path, out).map_err(|e| format!("写入缩略图失败: {e}"))
}

/// 读缩略图；老库没有缩略图时现场生成一次再返回。
pub fn thumb_bytes(dir: &Path, id: &str) -> Result<Vec<u8>, String> {
    if !is_safe_id(id) {
        return Err(format!("媒体 id 非法: {id}"));
    }
    let path = thumb_path(dir, id).ok_or_else(|| format!("媒体 id 非法: {id}"))?;
    if let Ok(bytes) = std::fs::read(&path) {
        return Ok(bytes);
    }
    let original = read_bytes(dir, id)?;
    write_thumb(dir, id, &original)?;
    std::fs::read(&path).map_err(|e| format!("读取缩略图失败: {e}"))
}

pub fn read_bytes(dir: &Path, id: &str) -> Result<Vec<u8>, String> {
    if !is_safe_id(id) {
        return Err(format!("媒体 id 非法: {id}"));
    }
    std::fs::read(dir.join(id)).map_err(|e| format!("读取图片失败: {e}"))
}

/// 从任意 JSON 值里找 `asset:<uuid.ext>` 引用。老卡的 fields 是纯字符串，
/// 新卡是 doc JSON，两种都可能在任意层出现，所以递归扫字符串而不是按字段名取。
pub(crate) fn collect_asset_ids(v: &serde_json::Value, out: &mut HashSet<String>) {
    match v {
        serde_json::Value::String(s) => {
            let mut rest = s.as_str();
            while let Some(at) = rest.find("asset:") {
                rest = &rest[at + 6..];
                let id: String = rest
                    .chars()
                    .take_while(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '.')
                    .collect();
                if is_safe_id(&id) {
                    out.insert(id.clone());
                }
                if id.is_empty() {
                    let step = rest.chars().next().map(|c| c.len_utf8()).unwrap_or(0);
                    rest = &rest[step..];
                } else {
                    rest = &rest[id.len()..];
                }
            }
        }
        serde_json::Value::Array(items) => {
            for item in items {
                collect_asset_ids(item, out);
            }
        }
        serde_json::Value::Object(map) => {
            // doc JSON 里的图片节点是 `{"type":"image","attrs":{"asset":"<id>"}}`，
            // 不带 `asset:` 前缀。只认字符串里的 `asset:` 会漏掉编辑器插入的所有图
            // ——GC 会当成孤儿删掉、打包会漏带，所以这里显式认一下。
            if map.get("type").and_then(|v| v.as_str()) == Some("image") {
                if let Some(id) = map
                    .get("attrs")
                    .and_then(|a| a.get("asset"))
                    .and_then(|v| v.as_str())
                {
                    if is_safe_id(id) {
                        out.insert(id.to_string());
                    }
                }
            }
            for item in map.values() {
                collect_asset_ids(item, out);
            }
        }
        _ => {}
    }
}

/// 未软删卡片引用到的图片 id 集合。
///
/// 打包（`.tiku`）与垃圾回收共用同一套判定：回收站里的卡被清掉后图片就无人使用，
/// 所以这里也只扫 `deleted = 0`。
pub fn referenced_ids(conn: &Connection) -> Result<HashSet<String>, String> {
    let mut referenced = HashSet::new();
    let mut stmt = conn
        .prepare("SELECT fields, config FROM card WHERE deleted = 0")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
        .map_err(|e| e.to_string())?;
    for row in rows {
        let (raw_fields, raw_config) = row.map_err(|e| e.to_string())?;
        let fields: serde_json::Value =
            serde_json::from_str(&raw_fields).unwrap_or(serde_json::Value::Null);
        collect_asset_ids(&fields, &mut referenced);
        // 一带多的附题存在 config.questions 里，里面的图也算在用：
        // 漏扫会让 GC 把它当孤儿删掉、`.tiku` 也会少带。
        let config: serde_json::Value =
            serde_json::from_str(&raw_config).unwrap_or(serde_json::Value::Null);
        collect_asset_ids(&config, &mut referenced);
    }
    Ok(referenced)
}

#[derive(Debug, Clone, Serialize)]
pub struct GcResult {
    /// 没被任何在用卡片引用的图片数
    pub candidates: usize,
    /// 这些图片占的字节数
    pub bytes: u64,
    /// 实际删掉的张数（预览时为 0）
    pub removed: usize,
    /// 实际释放的字节数（预览时为 0）
    pub freed: u64,
    /// 删不掉的文件，逐个记下来给用户看
    pub errors: Vec<String>,
}

/// 媒体库垃圾回收。只认 `data/media` 里名字合法的图片文件；
/// 引用只看未软删的卡片——回收站里的卡被清掉后图片就视为无人使用。
/// `apply = false` 只出预览，不动文件。
pub fn collect_garbage(conn: &Connection, dir: &Path, apply: bool) -> Result<GcResult, String> {
    let referenced = referenced_ids(conn)?;

    let mut orphans: Vec<(PathBuf, u64)> = Vec::new();
    if let Ok(rd) = std::fs::read_dir(dir) {
        for entry in rd.flatten() {
            let Ok(kind) = entry.file_type() else { continue };
            if !kind.is_file() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            if !is_safe_id(&name) || referenced.contains(&name) {
                continue;
            }
            let bytes = entry.metadata().map(|m| m.len()).unwrap_or(0);
            orphans.push((entry.path(), bytes));
        }
    }
    orphans.sort_by(|a, b| a.0.cmp(&b.0));

    let bytes = orphans.iter().map(|(_, n)| *n).sum();
    let mut result = GcResult {
        candidates: orphans.len(),
        bytes,
        removed: 0,
        freed: 0,
        errors: Vec::new(),
    };
    if apply {
        for (path, size) in orphans {
            match std::fs::remove_file(&path) {
                Ok(()) => {
                    result.removed += 1;
                    result.freed += size;
                    // 原图没了，缩略图不能留着占地方
                    if let Some(id) = path.file_name().and_then(|n| n.to_str()) {
                        if let Some(thumb) = thumb_path(dir, id) {
                            let _ = std::fs::remove_file(thumb);
                        }
                    }
                }
                Err(e) => result
                    .errors
                    .push(format!("{}：{e}", path.file_name().unwrap_or_default().to_string_lossy())),
            }
        }
        prune_orphan_thumbs(dir);
    }
    Ok(result)
}

/// 清掉「原图已经不在了」的缩略图。用户手动删原图、或旧版本 GC 没删缩略图时会留下。
fn prune_orphan_thumbs(dir: &Path) {
    let thumb_dir = dir.join(THUMB_DIR);
    let Ok(rd) = std::fs::read_dir(&thumb_dir) else {
        return;
    };
    for entry in rd.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Some(stem) = name.strip_suffix(".jpg") else {
            continue;
        };
        let alive = EXT_ALLOWED
            .iter()
            .any(|ext| dir.join(format!("{stem}.{ext}")).is_file());
        if !alive {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_dir() -> crate::testutil::TempDir {
        crate::testutil::TempDir::new("tiku-media")
    }

    // 1x1 PNG，够验证魔数嗅探与往返
    const PNG: &[u8] = &[
        0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, b'I', b'H', b'D',
        b'R', 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00,
    ];

    #[test]
    fn saves_and_reads_back() {
        let dir = tmp_dir();
        let id = save_bytes(&dir, PNG).unwrap();
        assert!(id.ends_with(".png"), "扩展名应由魔数决定: {id}");
        assert_eq!(read_bytes(&dir, &id).unwrap(), PNG);
        assert_eq!(mime_of(&id), "image/png");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn jpeg_is_detected() {
        let dir = tmp_dir();
        let mut jpg = vec![0xFF, 0xD8, 0xFF, 0xE0];
        jpg.extend_from_slice(&[0u8; 32]);
        let id = save_bytes(&dir, &jpg).unwrap();
        assert!(id.ends_with(".jpg"), "{id}");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn rejects_unknown_format_and_empty() {
        let dir = tmp_dir();
        assert!(save_bytes(&dir, b"hello world").is_err());
        assert!(save_bytes(&dir, b"").is_err());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn collects_ids_from_doc_nodes_and_markers() {
        let id = "8f14e45f-ceea-4670-8b5d-1a2b3c4d5e6f.png";
        let doc = serde_json::json!({
            "type": "doc",
            "content": [{
                "type": "paragraph",
                "content": [
                    { "type": "image", "attrs": { "asset": id, "alt": "图" } },
                    { "type": "text", "text": format!("![旧写法](asset:{id})") }
                ]
            }]
        });
        let mut ids = HashSet::new();
        collect_asset_ids(&doc, &mut ids);
        assert_eq!(ids.len(), 1, "两种写法指的是同一张图: {ids:?}");
        assert!(ids.contains(id));
    }

    #[test]
    fn rejects_path_traversal_ids() {
        let dir = tmp_dir();
        for bad in [
            "../tiku.db",
            "..\\tiku.db",
            "/abs/tiku.db",
            "a/b.png",
            "8f14e45f-ceea-4670-8b5d-1a2b3c4d5e6f.exe",
            "8f14e45f-ceea-4670-8b5d-1a2b3c4d5e6f",
            "short.png",
        ] {
            assert!(read_bytes(&dir, bad).is_err(), "应拒绝: {bad}");
        }
    }

    #[test]
    fn gc_keeps_referenced_images_and_cleans_orphans() {
        let dir = tmp_dir();
        let media = dir.join("media");
        std::fs::create_dir_all(&media).unwrap();
        let keep = save_bytes(&media, PNG).unwrap();
        let orphan = save_bytes(&media, PNG).unwrap();
        // 名字不合法的文件不归 GC 管，别误删用户放进去的东西
        std::fs::write(media.join("notes.txt"), b"x").unwrap();

        let db = crate::db::Db::open(&dir.join("tiku.db")).unwrap();
        let conn = db.0.lock().unwrap();
        let qa = crate::db::list_notetypes(&conn)
            .unwrap()
            .into_iter()
            .find(|n| n.r#type == "QA")
            .unwrap();
        let deck = crate::db::create_deck(&conn, "图床", None).unwrap();
        let cid = crate::db::create_card(
            &conn,
            &deck.id,
            &qa.id,
            serde_json::json!({ "问题": format!("![图](asset:{keep})"), "答案": "略" }),
            vec![],
        )
        .unwrap();

        let preview = collect_garbage(&conn, &media, false).unwrap();
        assert_eq!(preview.candidates, 1);
        assert_eq!(preview.removed, 0, "预览不能动文件");
        let applied = collect_garbage(&conn, &media, true).unwrap();
        assert_eq!(applied.removed, 1);
        assert!(media.join(&keep).exists());
        assert!(!media.join(&orphan).exists());
        assert!(media.join("notes.txt").exists());

        crate::db::delete_card(&conn, &cid).unwrap();
        let after_delete = collect_garbage(&conn, &media, true).unwrap();
        assert_eq!(after_delete.removed, 1, "删卡后图片应可回收");
        assert!(!media.join(&keep).exists());

        drop(conn);
        drop(db);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn rejects_oversize() {
        let dir = tmp_dir();
        let mut big = vec![0x89, b'P', b'N', b'G'];
        big.resize(MAX_BYTES + 1, 0);
        let err = save_bytes(&dir, &big).unwrap_err();
        assert!(err.contains("上限"), "{err}");
        let _ = std::fs::remove_dir_all(dir);
    }

    /// 造一张真能被解码的 PNG（测试里那 28 字节的假头只够嗅魔数）。
    fn real_png(w: u32, h: u32) -> Vec<u8> {
        let mut img = image::RgbaImage::new(w, h);
        for (x, y, px) in img.enumerate_pixels_mut() {
            *px = image::Rgba([(x % 256) as u8, (y % 256) as u8, 120, 255]);
        }
        let mut out = Vec::new();
        img.write_to(&mut std::io::Cursor::new(&mut out), image::ImageFormat::Png)
            .unwrap();
        out
    }

    #[test]
    fn thumbnail_is_created_on_save_and_bounded() {
        let dir = tmp_dir();
        let id = save_bytes(&dir, &real_png(900, 600)).unwrap();
        let thumb = thumb_path(&dir, &id).unwrap();
        assert!(thumb.is_file(), "落盘时应顺手生成缩略图");

        let small = image::load_from_memory(&std::fs::read(&thumb).unwrap()).unwrap();
        assert_eq!(small.width().max(small.height()), THUMB_MAX_EDGE);
        assert_eq!((small.width(), small.height()), (480, 320), "等比缩放");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn thumbnail_is_generated_lazily_for_existing_media() {
        let dir = tmp_dir();
        std::fs::create_dir_all(&dir).unwrap();
        let id = format!("{}.png", Uuid::new_v4());
        std::fs::write(dir.join(&id), real_png(800, 400)).unwrap();
        assert!(!thumb_path(&dir, &id).unwrap().exists());

        let bytes = thumb_bytes(&dir, &id).unwrap();
        let small = image::load_from_memory(&bytes).unwrap();
        assert_eq!(small.width().max(small.height()), THUMB_MAX_EDGE);
        assert!(thumb_path(&dir, &id).unwrap().is_file());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn gc_removes_thumbnail_with_its_original() {
        let dir = tmp_dir();
        let media = dir.join("media");
        std::fs::create_dir_all(&media).unwrap();
        let id = save_bytes(&media, &real_png(600, 600)).unwrap();
        let thumb = thumb_path(&media, &id).unwrap();
        assert!(thumb.is_file());

        let db = crate::db::Db::open(&dir.join("tiku.db")).unwrap();
        let conn = db.0.lock().unwrap();
        // 没有任何卡片引用 → 原图与缩略图都该被回收
        let res = collect_garbage(&conn, &media, true).unwrap();
        assert_eq!(res.removed, 1);
        assert!(!media.join(&id).exists());
        assert!(!thumb.exists(), "缩略图不留孤儿");

        drop(conn);
        drop(db);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn referenced_ids_include_images_inside_knowledge_questions() {
        let dir = tmp_dir();
        let media = dir.join("media");
        std::fs::create_dir_all(&media).unwrap();
        let id = save_bytes(&media, PNG).unwrap();

        let db = crate::db::Db::open(&dir.join("tiku.db")).unwrap();
        let conn = db.0.lock().unwrap();
        let nts = crate::db::list_notetypes(&conn).unwrap();
        let nt = nts.iter().find(|n| n.r#type == "KNOWLEDGE").unwrap();
        let deck = crate::db::create_deck(&conn, "一带多", None).unwrap();
        let config = serde_json::json!({
            "questions": [{
                "id": "q1",
                "kind": "CHOICE",
                "fields": { "题干": { "type": "doc", "content": [{
                    "type": "paragraph",
                    "content": [{ "type": "image", "attrs": { "asset": id, "width": 60 } }]
                }] } }
            }]
        });
        crate::db::create_card_with_config(
            &conn,
            &deck.id,
            &nt.id,
            serde_json::json!({ "内容": "正文" }),
            vec![],
            config,
        )
        .unwrap();

        assert!(referenced_ids(&conn).unwrap().contains(&id));
        let res = collect_garbage(&conn, &media, true).unwrap();
        assert_eq!(res.candidates, 0, "附题里的图不该被当成孤儿");

        drop(conn);
        drop(db);
        let _ = std::fs::remove_dir_all(dir);
    }
}
