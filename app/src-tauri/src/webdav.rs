//! WebDAV 云同步：账号 + 应用密码，把备份传上自家网盘（坚果云 / 群晖 / Nextcloud / Alist）。
//!
//! 为什么是 WebDAV 而不是百度 / 夸克：
//!   - 百度有官方开放平台，但要先注册开发者应用拿 AppKey，属于另一条线；
//!   - 夸克、蓝奏云没有面向个人的官方 API，社区方案都是逆向 Cookie，密钥随客户端更新失效，
//!     而且蓝奏云会拒收 `.json` 这类格式。
//!
//! 上传的是一个 zip：网盘上一份备份就是一个文件，手机端网盘 App 也能直接下载。
//! 配置存在 `<data>/cloud.json`——密码是明文，这台机器自用可以接受，
//! 换机备份时注意别把它一起传到公开位置。

use std::fs;
use std::io::{Cursor, Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};

/// 云端连接配置。`password` 用应用密码（坚果云在「设置 → 安全 → 应用密码」生成），
/// 不要用登录密码：应用密码可以单独撤销，也不受两步验证影响。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct CloudConfig {
    pub url: String,
    pub username: String,
    pub password: String,
    /// 远端目录，如 `TiKu`。上传时不存在会自动创建。
    pub remote_dir: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct CloudFile {
    pub name: String,
    pub bytes: u64,
    /// 服务器返回的原始时间串（不同实现格式不一，原样给前端显示）
    pub modified: String,
}

/// 上传结果：传上去的那份 + 顺手清掉的旧备份。
///
/// 清理失败不该让上传本身失败（备份已经安全落在网盘上了），所以单独给一条提醒。
#[derive(Debug, Clone, Serialize)]
pub struct UploadResult {
    pub file: CloudFile,
    pub removed: Vec<String>,
    pub prune_warning: Option<String>,
}

/// 该从远端删掉的旧备份：只留最新的 `keep` 份。
///
/// 只认 `tiku-*.zip`——远端目录是用户自己的网盘目录，里面可能还有别的东西，不能顺手删。
/// 备份名带时间戳（`tiku-20261201-1530`），字典序即时间序，倒序排后 skip(keep)。
/// `keep == 0` 与本地备份的语义一致：不清理。
pub fn prune_targets(files: &[CloudFile], keep: usize) -> Vec<String> {
    if keep == 0 {
        return Vec::new();
    }
    let mut mine: Vec<&CloudFile> = files
        .iter()
        .filter(|f| f.name.starts_with("tiku-") && f.name.ends_with(".zip"))
        .collect();
    mine.sort_by(|a, b| b.name.cmp(&a.name));
    mine.into_iter().skip(keep).map(|f| f.name.clone()).collect()
}

fn config_path() -> PathBuf {
    crate::data_dir().join("cloud.json")
}

pub fn load_config() -> Option<CloudConfig> {
    let raw = fs::read_to_string(config_path()).ok()?;
    serde_json::from_str(&raw).ok()
}

pub fn save_config(c: &CloudConfig) -> Result<(), String> {
    if let Some(dir) = config_path().parent() {
        fs::create_dir_all(dir).map_err(|e| format!("建数据目录失败：{e}"))?;
    }
    let text = serde_json::to_string_pretty(c).map_err(|e| e.to_string())?;
    fs::write(config_path(), text).map_err(|e| format!("写配置失败：{e}"))
}

// ---------------- 小工具 ----------------

/// 只用于 Basic 认证头，够用就行，不引 base64 依赖。
pub(crate) fn b64(input: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = *chunk.get(1).unwrap_or(&0) as u32;
        let b2 = *chunk.get(2).unwrap_or(&0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(T[(n >> 18) as usize & 63] as char);
        out.push(T[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 {
            T[(n >> 6) as usize & 63] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            T[n as usize & 63] as char
        } else {
            '='
        });
    }
    out
}

/// 路径段里的非 ASCII / 空格要转义，否则中文目录名服务器认不出来。
/// `/` 保留——它是层级分隔符。
pub(crate) fn percent_encode_path(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for byte in s.as_bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' | b'/' => {
                out.push(*byte as char)
            }
            b => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

fn auth_header(c: &CloudConfig) -> String {
    format!("Basic {}", b64(format!("{}:{}", c.username, c.password).as_bytes()))
}

/// 拼 URL：base 去掉尾斜杠，part 去掉头斜杠。远端目录为空时就是 base。
fn join(base: &str, part: &str) -> String {
    let b = base.trim_end_matches('/');
    let p = part.trim_start_matches('/');
    if p.is_empty() {
        b.to_string()
    } else {
        format!("{b}/{}", percent_encode_path(p))
    }
}

fn agent() -> ureq::Agent {
    // 网盘都在公网，30 秒足够；不要让界面无限等
    ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(30))
        .build()
}

/// 发一个 WebDAV 请求，把「2xx」「4xx/5xx」「连不上」三种情况归一成 (状态码, 响应体)。
///
/// ureq 2 把 4xx/5xx 当作 `Err(Error::Status)` 返回，但 WebDAV 里 207、405、404
/// 都是有意义的结果（PROPFIND 正常返回 207，MKCOL 已存在返回 405），
/// 所以这里统一转成状态码交给调用方判断。
fn call(
    agent: &ureq::Agent,
    method: &str,
    url: &str,
    auth: &str,
    headers: &[(&str, &str)],
    body: Option<&[u8]>,
) -> Result<(u16, Vec<u8>), String> {
    let mut req = agent.request(method, url).set("Authorization", auth);
    for (k, v) in headers {
        req = req.set(k, v);
    }
    let result = match body {
        Some(bytes) => req.send_bytes(bytes),
        None => req.call(),
    };
    let read = |resp: ureq::Response| -> Vec<u8> {
        let mut buf = Vec::new();
        // 备份包可能几十 MB，给个上限防止异常响应把内存吃光
        let _ = resp
            .into_reader()
            .take(256 * 1024 * 1024)
            .read_to_end(&mut buf);
        buf
    };
    match result {
        Ok(resp) => Ok((resp.status(), read(resp))),
        Err(ureq::Error::Status(code, resp)) => Ok((code, read(resp))),
        Err(e) => Err(format!("连不上服务器：{e}")),
    }
}

/// 从 WebDAV 的 XML 里找某个「本地名」标签，返回 (内容起始, 内容结束, 内容)。
///
/// 不引 XML 解析器：WebDAV 响应结构简单，而且各家命名空间前缀不统一
/// （`D:` / `d:` / `lp1:`，大小写也不一样），按本地名找反而更稳。
/// 用位置而不是切块，是为了让 `list` 能把 href 和它后面的 size 正确配对——
/// 按 `<d:response` 切块的话，服务器换个前缀就全乱了。
fn find_tag(s: &str, local: &str, from: usize) -> Option<(usize, usize, String)> {
    let mut search = from;
    while let Some(i) = s[search..].find(local) {
        let idx = search + i;
        // 往回找最近的 '<'，判断是开标签还是闭标签
        let Some(open) = s[..idx].rfind('<') else {
            search = idx + local.len();
            continue;
        };
        let head = &s[open + 1..idx];
        let is_open = !head.starts_with('/')
            && (head.is_empty() || head.ends_with(':'))
            && !head.contains(['<', '>', ' ']);
        if !is_open {
            search = idx + local.len();
            continue;
        }
        let after = idx + local.len();
        let Some(gt) = s[after..].find('>') else { return None };
        // 自闭合元素没有内容
        if s[after..after + gt].trim_end().ends_with('/') {
            return Some((after + gt + 1, after + gt + 1, String::new()));
        }
        let start = after + gt + 1;
        // 结束标签：`</任意前缀:local>`
        let Some(close) = s[start..].find("</") else { return None };
        let end = start + close;
        return Some((start, end, s[start..end].trim().to_string()));
    }
    None
}

/// 取某个本地名的全部标签内容，按出现顺序。
pub(crate) fn tag_texts(xml: &str, local: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cursor = 0;
    while let Some((_, end, text)) = find_tag(xml, local, cursor) {
        out.push(text);
        cursor = end.max(cursor + 1);
    }
    out
}

/// `href` 里最后一段就是文件/目录名；目录以 `/` 结尾。
fn name_of_href(href: &str) -> String {
    let trimmed = href.trim_end_matches('/');
    let seg = trimmed.rsplit('/').next().unwrap_or("");
    percent_decode(seg)
}

pub(crate) fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hi = (bytes[i + 1] as char).to_digit(16);
            let lo = (bytes[i + 2] as char).to_digit(16);
            if let (Some(h), Some(l)) = (hi, lo) {
                out.push((h * 16 + l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn status_text(code: u16) -> String {
    match code {
        401 => "认证失败（检查账号与应用密码）".into(),
        403 => "没有权限（检查该目录是否可写）".into(),
        404 => "路径不存在（检查服务器地址与远端目录）".into(),
        405 => "服务器不接受这个操作".into(),
        507 => "网盘空间不足".into(),
        c => format!("服务器返回 {c}"),
    }
}

// ---------------- WebDAV 操作 ----------------

/// 探测服务器并列出远端目录，用来验证账号密码是否真的能用。
/// 返回一行给人看的结果（目录下条目数）。
pub fn test(c: &CloudConfig) -> Result<String, String> {
    let agent = agent();
    let url = join(&c.url, &c.remote_dir);
    let body = r#"<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:"><d:prop><d:displayname/><d:resourcetype/><d:getcontentlength/></d:prop></d:propfind>"#;
    let (code, bytes) = call(
        &agent,
        "PROPFIND",
        &url,
        &auth_header(c),
        &[("Depth", "1"), ("Content-Type", "application/xml; charset=utf-8")],
        Some(body.as_bytes()),
    )?;
    let text = String::from_utf8_lossy(&bytes).into_owned();
    if code == 207 {
        let n = tag_texts(&text, "href").len().saturating_sub(1); // 去掉目录自身
        return Ok(format!("连接正常，远端目录里有 {n} 个条目"));
    }
    if code == 404 {
        // 目录还不存在也算「账号密码通了」，上传时会自动建
        return Ok("连接正常（远端目录还不存在，上传时会自动创建）".to_string());
    }
    Err(status_text(code))
}

/// MKCOL 建目录；已存在（405 / 301）视为成功。
fn ensure_dir(agent: &ureq::Agent, c: &CloudConfig, url: &str) -> Result<(), String> {
    let (code, _) = call(agent, "MKCOL", url, &auth_header(c), &[], Some(b""))?;
    match code {
        200 | 201 | 204 | 301 | 405 => Ok(()),
        c => Err(format!("建远端目录失败：{}", status_text(c))),
    }
}

/// 把备份文件夹打成一个 zip（内存里完成，不落临时文件）。
///
/// 条目名用 `/` 分隔、不带顶层目录：解压出来直接是 `tiku.db` + `media/`，
/// 恢复时把它俩覆盖回 data 目录就行。
pub fn zip_dir(dir: &Path) -> Result<Vec<u8>, String> {
    use zip::write::SimpleFileOptions;
    use zip::{CompressionMethod, ZipWriter};

    let options = SimpleFileOptions::default()
        .compression_method(CompressionMethod::Deflated)
        .unix_permissions(0o644);
    let mut zw = ZipWriter::new(Cursor::new(Vec::new()));

    fn walk(
        root: &Path,
        dir: &Path,
        zw: &mut ZipWriter<Cursor<Vec<u8>>>,
        options: SimpleFileOptions,
    ) -> Result<(), String> {
        let rd = fs::read_dir(dir).map_err(|e| format!("读目录失败：{e}"))?;
        for entry in rd.flatten() {
            let path = entry.path();
            if path.is_dir() {
                walk(root, &path, zw, options)?;
                continue;
            }
            let name = path
                .strip_prefix(root)
                .map_err(|e| e.to_string())?
                .to_string_lossy()
                .replace('\\', "/");
            zw.start_file(name, options)
                .map_err(|e| format!("写 zip 失败：{e}"))?;
            let bytes = fs::read(&path).map_err(|e| format!("读 {path:?} 失败：{e}"))?;
            zw.write_all(&bytes).map_err(|e| format!("写 zip 失败：{e}"))?;
        }
        Ok(())
    }

    walk(dir, dir, &mut zw, options)?;
    let cursor = zw.finish().map_err(|e| format!("打包失败：{e}"))?;
    Ok(cursor.into_inner())
}

/// 上传一份备份：`<remote_dir>/<备份文件夹名>.zip`，传完顺手清掉超出 `keep` 的旧包。
pub fn upload(c: &CloudConfig, backup_dir: &Path, keep: usize) -> Result<UploadResult, String> {
    let name = backup_dir
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .ok_or_else(|| "备份路径没有名字".to_string())?;
    let bytes = zip_dir(backup_dir)?;
    let zip_name = format!("{name}.zip");

    let agent = agent();
    let dir_url = join(&c.url, &c.remote_dir);
    ensure_dir(&agent, c, &dir_url)?;

    let file_url = join(
        &c.url,
        &format!("{}/{}", c.remote_dir.trim_end_matches('/'), zip_name),
    );
    let (code, _) = call(
        &agent,
        "PUT",
        &file_url,
        &auth_header(c),
        &[("Content-Type", "application/zip")],
        Some(&bytes),
    )?;
    if !(200..300).contains(&code) {
        return Err(format!("上传失败：{}", status_text(code)));
    }

    let file = CloudFile {
        name: zip_name,
        bytes: bytes.len() as u64,
        modified: String::new(),
    };
    let (removed, prune_warning) = prune_remote(c, keep);
    Ok(UploadResult {
        file,
        removed,
        prune_warning,
    })
}

/// 清掉远端超出 `keep` 的旧备份，返回（删掉的名字，失败提示）。
///
/// 各家的 list / delete 都走本模块自己的 HTTP 封装，这里只负责「挑哪些、挨个删」，
/// 单份删失败不中断，把最后一条错误带回去给界面提示。
pub fn prune_remote(c: &CloudConfig, keep: usize) -> (Vec<String>, Option<String>) {
    if keep == 0 {
        return (Vec::new(), None);
    }
    let targets = match list(c) {
        Ok(files) => prune_targets(&files, keep),
        Err(e) => return (Vec::new(), Some(format!("列远端备份失败，没敢清理：{e}"))),
    };
    let mut removed = Vec::new();
    let mut warning = None;
    for name in targets {
        match delete(c, &name) {
            Ok(()) => removed.push(name),
            Err(e) => warning = Some(format!("旧备份没清干净：{e}")),
        }
    }
    (removed, warning)
}

/// 删掉远端一个文件。已经不在了（404）也算成功——清理旧备份时这是正常情况。
pub fn delete(c: &CloudConfig, name: &str) -> Result<(), String> {
    let agent = agent();
    let url = join(
        &c.url,
        &format!("{}/{}", c.remote_dir.trim_end_matches('/'), name),
    );
    let (code, _) = call(&agent, "DELETE", &url, &auth_header(c), &[], None)?;
    if code == 404 || (200..300).contains(&code) {
        return Ok(());
    }
    Err(format!("删除失败：{}", status_text(code)))
}

/// 列出远端目录下的文件（只要文件，不要子目录）。
pub fn list(c: &CloudConfig) -> Result<Vec<CloudFile>, String> {
    let agent = agent();
    let url = join(&c.url, &c.remote_dir);
    let body = r#"<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getcontentlength/><d:getlastmodified/></d:prop></d:propfind>"#;
    let (code, bytes) = call(
        &agent,
        "PROPFIND",
        &url,
        &auth_header(c),
        &[("Depth", "1"), ("Content-Type", "application/xml; charset=utf-8")],
        Some(body.as_bytes()),
    )?;
    let text = String::from_utf8_lossy(&bytes).into_owned();
    if code == 404 {
        return Ok(Vec::new());
    }
    if code != 207 {
        return Err(format!("列目录失败：{}", status_text(code)));
    }

    // 每个条目一个 <response>；按 href 出现位置往后找 size / mtime，
    // 这样不依赖服务器用什么命名空间前缀
    let mut files = Vec::new();
    let mut cursor = 0usize;
    while let Some((_, href_end, href)) = find_tag(&text, "href", cursor) {
        cursor = href_end;
        if href.is_empty() {
            continue;
        }
        // 目录自身：以 / 结尾
        if href.ends_with('/') {
            continue;
        }
        let next_href = find_tag(&text, "href", href_end).map(|(s, _, _)| s).unwrap_or(text.len());
        let bytes = find_tag(&text, "getcontentlength", href_end)
            .filter(|(s, _, _)| *s < next_href)
            .and_then(|(_, _, v)| v.parse::<u64>().ok())
            .unwrap_or(0);
        let modified = find_tag(&text, "getlastmodified", href_end)
            .filter(|(s, _, _)| *s < next_href)
            .map(|(_, _, v)| v)
            .unwrap_or_default();
        let name = name_of_href(&href);
        if name.is_empty() {
            continue;
        }
        files.push(CloudFile {
            name,
            bytes,
            modified,
        });
    }
    files.sort_by(|a, b| b.name.cmp(&a.name));
    Ok(files)
}

/// 从云端下载一个文件到 `dest_dir`，返回落盘路径。
pub fn download(c: &CloudConfig, name: &str, dest_dir: &Path) -> Result<String, String> {
    let agent = agent();
    let url = join(
        &c.url,
        &format!("{}/{}", c.remote_dir.trim_end_matches('/'), name),
    );
    let (code, bytes) = call(&agent, "GET", &url, &auth_header(c), &[], None)?;
    if !(200..300).contains(&code) {
        return Err(format!("下载失败：{}", status_text(code)));
    }
    fs::create_dir_all(dest_dir).map_err(|e| format!("建下载目录失败：{e}"))?;
    let path = dest_dir.join(name);
    fs::write(&path, &bytes).map_err(|e| format!("写文件失败：{e}"))?;
    Ok(path.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cf(name: &str) -> CloudFile {
        CloudFile {
            name: name.into(),
            bytes: 0,
            modified: String::new(),
        }
    }

    #[test]
    fn prune_targets_keeps_newest_and_ignores_foreign_files() {
        let files = vec![
            cf("tiku-20261201-1530.zip"),
            cf("tiku-20261201-1200.zip"),
            cf("tiku-20261130-0900.zip"),
            cf("说明.txt"),
            cf("other.zip"),
            cf("tiku-20261129-0800.zip"),
        ];
        // 留最新 2 份：更早的两个删掉，别人的文件一个都不碰
        assert_eq!(
            prune_targets(&files, 2),
            vec![
                "tiku-20261130-0900.zip".to_string(),
                "tiku-20261129-0800.zip".to_string()
            ]
        );
        // 没超出 keep 就不删；keep = 0 与本地备份同义：不清理
        assert!(prune_targets(&files[..2], 2).is_empty());
        assert!(prune_targets(&files, 0).is_empty());
        assert!(prune_targets(&[], 5).is_empty());
    }

    #[test]
    fn base64_matches_rfc4648() {
        assert_eq!(b64(b""), "");
        assert_eq!(b64(b"f"), "Zg==");
        assert_eq!(b64(b"fo"), "Zm8=");
        assert_eq!(b64(b"foo"), "Zm9v");
        assert_eq!(b64(b"foob"), "Zm9vYg==");
        assert_eq!(b64(b"martin:secret"), "bWFydGluOnNlY3JldA==");
        // 中文按 UTF-8 字节编码
        assert_eq!(b64("题库".as_bytes()), "6aKY5bqT");
    }

    #[test]
    fn path_encoding_keeps_slashes_and_escapes_cjk() {
        assert_eq!(percent_encode_path("/TiKu/a.zip"), "/TiKu/a.zip");
        assert_eq!(percent_encode_path("题库/备份.zip"), "%E9%A2%98%E5%BA%93/%E5%A4%87%E4%BB%BD.zip");
        // 空格必须转义，否则 URL 里会被截断
        assert_eq!(percent_encode_path("a b"), "a%20b");
    }

    #[test]
    fn percent_decode_roundtrip() {
        let raw = "题库 备份.zip";
        assert_eq!(percent_decode(&percent_encode_path(raw)), raw);
    }

    #[test]
    fn join_handles_trailing_and_leading_slashes() {
        assert_eq!(join("https://dav.example.com/dav/", "TiKu"), "https://dav.example.com/dav/TiKu");
        assert_eq!(join("https://dav.example.com/dav", "/TiKu"), "https://dav.example.com/dav/TiKu");
        assert_eq!(join("https://dav.example.com/dav", ""), "https://dav.example.com/dav");
    }

    #[test]
    fn parses_href_and_size_from_propfind() {
        let xml = r#"<?xml version="1.0"?>
<D:multistatus xmlns:D="DAV:">
  <D:response>
    <D:href>/dav/TiKu/</D:href>
    <D:propstat><D:prop>
      <D:resourcetype><D:collection/></D:resourcetype>
    </D:prop></D:propstat>
  </D:response>
  <D:response>
    <D:href>/dav/TiKu/tiku-20261201-170530.zip</D:href>
    <D:propstat><D:prop>
      <D:getcontentlength>20480</D:getcontentlength>
      <D:getlastmodified>Mon, 01 Dec 2026 09:05:30 GMT</D:getlastmodified>
    </D:prop></D:propstat>
  </D:response>
</D:multistatus>"#;
        let hrefs = tag_texts(xml, "href");
        assert_eq!(hrefs.len(), 2);
        assert_eq!(name_of_href(&hrefs[1]), "tiku-20261201-170530.zip");

        let chunks: Vec<&str> = xml.split("<D:response").skip(1).collect();
        let sizes = tag_texts(chunks[1], "getcontentlength");
        assert_eq!(sizes, vec!["20480".to_string()]);
    }

    #[test]
    fn zip_dir_packs_nested_files_without_top_folder() {
        let root = std::env::temp_dir().join(format!("tiku-zip-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(root.join("media")).unwrap();
        fs::write(root.join("tiku.db"), b"SQLite format 3\0").unwrap();
        fs::write(root.join("media").join("a.png"), b"png").unwrap();

        let bytes = zip_dir(&root).unwrap();
        let mut zip = zip::ZipArchive::new(Cursor::new(bytes)).unwrap();
        let mut names: Vec<String> = (0..zip.len())
            .map(|i| zip.by_index(i).unwrap().name().to_string())
            .collect();
        names.sort();
        assert_eq!(names, vec!["media/a.png".to_string(), "tiku.db".to_string()]);
        // 内容没走样
        let mut db = zip.by_name("tiku.db").unwrap();
        let mut buf = Vec::new();
        std::io::Read::read_to_end(&mut db, &mut buf).unwrap();
        assert!(buf.starts_with(b"SQLite format 3"));

        let _ = fs::remove_dir_all(&root);
    }
}
