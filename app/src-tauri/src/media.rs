//! 图片附件（媒体库）。
//!
//! 卡片字段里只存 `![alt](asset:<id>)` 这样的引用，字节落在 `<data>/media/<id>`。
//!
//! 为什么不塞进 SQLite 的 BLOB：图片会把库从几百 KB 撑到几百 MB，备份、WAL、
//! 全文索引都跟着变慢，也破坏「复制整个 TiKu 文件夹即可备份」这条约定。
//! 文件系统天然按需读取，列表里不显示的图完全不占内存。
//!
//! id 用 `uuid.ext`，扩展名由魔数嗅探决定，不信前端传的 Content-Type。

use std::path::{Path, PathBuf};
use uuid::Uuid;

/// 单张图片上限。卡片里塞视频/超大原图不是这个工具的用途。
pub const MAX_BYTES: usize = 20 * 1024 * 1024;

const EXT_ALLOWED: [&str; 5] = ["png", "jpg", "gif", "webp", "bmp"];

pub fn media_dir() -> PathBuf {
    crate::data_dir().join("media")
}

/// 按文件头判断格式。只认位图：SVG 可以内嵌脚本，作为「图片」收进来没有意义。
fn sniff_ext(bytes: &[u8]) -> Option<&'static str> {
    match bytes {
        [0x89, b'P', b'N', b'G', ..] => Some("png"),
        [0xFF, 0xD8, 0xFF, ..] => Some("jpg"),
        [b'G', b'I', b'F', b'8', ..] => Some("gif"),
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => Some("webp"),
        [b'B', b'M', ..] => Some("bmp"),
        _ => None,
    }
}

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
fn is_safe_id(id: &str) -> bool {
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
    Ok(id)
}

pub fn read_bytes(dir: &Path, id: &str) -> Result<Vec<u8>, String> {
    if !is_safe_id(id) {
        return Err(format!("媒体 id 非法: {id}"));
    }
    std::fs::read(dir.join(id)).map_err(|e| format!("读取图片失败: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_dir() -> PathBuf {
        std::env::temp_dir().join(format!("tiku-media-{}", Uuid::new_v4()))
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
    fn rejects_oversize() {
        let dir = tmp_dir();
        let mut big = vec![0x89, b'P', b'N', b'G'];
        big.resize(MAX_BYTES + 1, 0);
        let err = save_bytes(&dir, &big).unwrap_err();
        assert!(err.contains("上限"), "{err}");
        let _ = std::fs::remove_dir_all(dir);
    }
}
