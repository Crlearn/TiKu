//! 从系统剪贴板取 WPS 公式的真实结构。
//!
//! 浏览器能看到的只有 `text/html`（一张 ksohtml 截图）和压扁的 `text/plain`
//! （`基期=现期−增长量=现期1+增长率=…`），分式的分子分母在文本层已经拼在一起，
//! 前端再怎么解析也还原不了。WPS 实际把完整的 OMML 放在两个私有格式里：
//!
//!   * `Kingsoft WPS 9.0 Format`：一个 zip 包，`word/document.xml` 里有 `<m:oMath>`
//!   * `Embed Source`：OLE 复合文档，内嵌的 WordML 里也有 `<m:oMath>`
//!
//! 这两个格式在 WebView 的 ClipboardEvent 里都拿不到，所以粘贴时由 Rust 侧
//! 直接读 Windows 剪贴板，把含 OMML 的 XML 交回前端，复用 `extractWordMath`
//! 转成 LaTeX。返回值只关心「有没有 OMML」，找不到返回 `None`。

use std::io::{Cursor, Read};

/// 从 zip 包（WPS 私有格式）里取出含 OMML 的 XML。
///
/// 优先 `word/document.xml`；其他 xml 里带 `oMath` 的作为兜底
/// （WPS 不同版本的文件名可能不同）。
pub fn omml_from_package(bytes: &[u8]) -> Option<String> {
    let mut archive = zip::ZipArchive::new(Cursor::new(bytes)).ok()?;
    let mut fallback: Option<String> = None;

    for i in 0..archive.len() {
        let Ok(mut file) = archive.by_index(i) else {
            continue;
        };
        if file.is_dir() {
            continue;
        }
        let name = file.name().to_ascii_lowercase();
        if !name.ends_with(".xml") {
            continue;
        }
        let mut xml = String::new();
        if file.read_to_string(&mut xml).is_err() {
            continue;
        }
        if !xml.to_ascii_lowercase().contains("omath") {
            continue;
        }
        if name.ends_with("document.xml") {
            return Some(xml);
        }
        if fallback.is_none() {
            fallback = Some(xml);
        }
    }

    fallback
}

/// 从任意二进制里扫出包含 OMML 的 WordML 文档。
///
/// `Embed Source` 是 OLE 复合文档，WordML 以明文 XML 存在某个流里，
/// 直接找 `<w:wordDocument>` 到闭合标签即可；找不到或没有 OMML 返回 `None`。
pub fn omml_from_wordml_bytes(bytes: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(bytes);
    let lower = text.to_ascii_lowercase();
    let start_tag = lower.find("<w:worddocument")?;
    let start = lower[..start_tag].rfind("<?xml").unwrap_or(start_tag);
    let end_tag = "</w:worddocument>";
    let rel_end = lower[start_tag..].find(end_tag)?;
    let end = start_tag + rel_end + end_tag.len();
    let xml = text[start..end].to_string();
    xml.to_ascii_lowercase()
        .contains("omath")
        .then_some(xml)
}

#[cfg(windows)]
pub fn read_wps_math_xml() -> Option<String> {
    use windows_sys::Win32::System::DataExchange::{
        CloseClipboard, EnumClipboardFormats, GetClipboardData, GetClipboardFormatNameW,
        OpenClipboard, RegisterClipboardFormatW,
    };
    use windows_sys::Win32::System::Memory::{GlobalLock, GlobalSize, GlobalUnlock};

    /// WPS 可能短暂占用剪贴板，重试几次比直接失败稳。
    fn open_clipboard() -> bool {
        for _ in 0..20 {
            if unsafe { OpenClipboard(std::ptr::null_mut()) } != 0 {
                return true;
            }
            std::thread::sleep(std::time::Duration::from_millis(15));
        }
        false
    }

    fn format_name(format: u32) -> String {
        let mut buf = [0u16; 256];
        let len = unsafe { GetClipboardFormatNameW(format, buf.as_mut_ptr(), buf.len() as i32) };
        if len <= 0 {
            return String::new();
        }
        String::from_utf16_lossy(&buf[..len as usize])
    }

    fn read_bytes(format: u32) -> Option<Vec<u8>> {
        let handle = unsafe { GetClipboardData(format) };
        if handle.is_null() {
            return None;
        }
        let ptr = unsafe { GlobalLock(handle) };
        if ptr.is_null() {
            return None;
        }
        let size = unsafe { GlobalSize(handle) };
        if size == 0 {
            unsafe {
                GlobalUnlock(handle);
            }
            return None;
        }
        let bytes = unsafe { std::slice::from_raw_parts(ptr as *const u8, size).to_vec() };
        unsafe {
            GlobalUnlock(handle);
        }
        Some(bytes)
    }

    if !open_clipboard() {
        return None;
    }

    let mut result = None;
    let mut format = 0u32;
    loop {
        format = unsafe { EnumClipboardFormats(format) };
        if format == 0 {
            break;
        }
        let name = format_name(format).to_ascii_lowercase();
        if !(name.contains("kingsoft") || name.contains("wps")) {
            continue;
        }
        let Some(bytes) = read_bytes(format) else {
            continue;
        };
        if bytes.starts_with(b"PK\x03\x04") {
            if let Some(xml) = omml_from_package(&bytes) {
                result = Some(xml);
                break;
            }
        }
        if let Some(xml) = omml_from_wordml_bytes(&bytes) {
            result = Some(xml);
            break;
        }
    }

    // 私有格式没有时的兜底：WPS/Word 老式 OLE 对象的 Embed Source
    if result.is_none() {
        let name: Vec<u16> = "Embed Source\0".encode_utf16().collect();
        let format = unsafe { RegisterClipboardFormatW(name.as_ptr()) };
        if format != 0 {
            if let Some(bytes) = read_bytes(format) {
                result = omml_from_package(&bytes).or_else(|| omml_from_wordml_bytes(&bytes));
            }
        }
    }

    unsafe {
        CloseClipboard();
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use zip::write::SimpleFileOptions;

    fn make_zip(xml: &str) -> Vec<u8> {
        let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
        writer
            .start_file("word/document.xml", SimpleFileOptions::default())
            .unwrap();
        writer.write_all(xml.as_bytes()).unwrap();
        writer.finish().unwrap().into_inner()
    }

    #[test]
    fn package_extracts_document_xml_with_omml() {
        let xml = "<w:document><w:body><m:oMathPara><m:oMath><m:t>x</m:t></m:oMath></m:oMathPara></w:body></w:document>";
        let zip = make_zip(xml);
        assert!(zip.starts_with(b"PK\x03\x04"));
        assert_eq!(omml_from_package(&zip).as_deref(), Some(xml));
    }

    #[test]
    fn package_without_omml_is_ignored() {
        let zip = make_zip("<w:document><w:body><w:p/></w:body></w:document>");
        assert!(omml_from_package(&zip).is_none());
    }

    #[test]
    fn scans_wordml_from_ole_bytes() {
        let xml = "<?xml version=\"1.0\"?><w:wordDocument><w:body><m:oMath><m:t>y</m:t></m:oMath></w:body></w:wordDocument>";
        let mut bytes = b"\xD0\xCF\x11\xE0 junk\0\0".to_vec();
        bytes.extend_from_slice(xml.as_bytes());
        bytes.extend_from_slice(b"tail");
        assert_eq!(omml_from_wordml_bytes(&bytes).as_deref(), Some(xml));
    }
}
