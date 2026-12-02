//! 百度网盘同步：OAuth 授权码模式 + 三步分片上传。
//!
//! 和 `webdav.rs` 给前端同一套接口（`CloudFile` + test/upload/list/download），
//! 所以备份面板里的文件列表、上传按钮两边共用，差别只在「怎么连上去」。
//!
//! 三处和 WebDAV 不一样的地方，写代码时踩过：
//!   1. 上传不是一次 PUT。要先 `precreate` 报上文件大小和各分片 MD5，拿 `uploadid`
//!      和「缺哪些分片」；再把缺的分片逐个 POST 到 `d.pcs.baidu.com`；最后 `create` 合并。
//!   2. 分片固定 4 MB（普通用户），所以哪怕只有 5 MB 也要切成两块，不能偷懒当单块传。
//!   3. 第三方应用只能读写 `/apps/<应用名>/` 这个目录，`/` 根目录和别人的目录一律无权，
//!      所以远端目录默认给 `/apps/TiKu`，且必须可配——应用名是建应用时填的，未必叫 TiKu。
//!
//! 授权走 `redirect_uri=oob`：百度授权页直接把 code 显示出来，用户复制粘贴回界面。
//! 桌面端没有公网域名，这是最省事的一条路；换成环回地址只需改 `redirect_uri` 并加本地监听。
//!
//! 凭据分两个文件存，区别是「谁写的」：
//!   - `data/baidu.json`：用户在开放平台申请到的 AppID / AppKey / SecretKey，手工配的；
//!   - `data/baidu_token.json`：授权后拿到的 token，程序自己写，过期自动刷新。

use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::webdav::{CloudFile, UploadResult};

const OAUTH_AUTHORIZE: &str = "https://openapi.baidu.com/oauth/2.0/authorize";
const OAUTH_TOKEN: &str = "https://openapi.baidu.com/oauth/2.0/token";
const PAN_FILE: &str = "https://pan.baidu.com/rest/2.0/xpan/file";
const PAN_NAS: &str = "https://pan.baidu.com/rest/2.0/xpan/nas";
const PAN_QUOTA: &str = "https://pan.baidu.com/api/quota";
const PAN_MEDIA: &str = "https://pan.baidu.com/rest/2.0/xpan/multimedia";
const PCS_UPLOAD: &str = "https://d.pcs.baidu.com/rest/2.0/pcs/superfile2";

/// 百度普通用户的分片上限就是 4 MB。会员能到 16 MB，但没必要为省几次请求去判断账号等级。
const BLOCK: usize = 4 * 1024 * 1024;

// ---------------- 数据结构 ----------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BaiduConfig {
    pub app_id: String,
    pub app_key: String,
    pub secret_key: String,
    #[serde(default)]
    pub sign_key: String,
    #[serde(default = "default_redirect")]
    pub redirect_uri: String,
    #[serde(default = "default_scope")]
    pub scope: String,
    #[serde(default = "default_remote_dir")]
    pub remote_dir: String,
}

fn default_redirect() -> String {
    "oob".into()
}

fn default_scope() -> String {
    "basic,netdisk".into()
}

fn default_remote_dir() -> String {
    "/apps/TiKu".into()
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BaiduToken {
    pub access_token: String,
    pub refresh_token: String,
    /// Unix 秒。百度给的是 `expires_in`（秒），落盘时换算成绝对时间，
    /// 否则隔天再读根本判断不了过没过期。
    pub expires_at: u64,
}

/// 给界面看的状态。`authorized=false` 时其余字段为空，前端据此决定显示「登录」还是「已登录」。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BaiduStatus {
    pub authorized: bool,
    pub nickname: String,
    pub quota_used: u64,
    pub quota_total: u64,
    pub remote_dir: String,
}

// ---------------- 配置读写 ----------------

fn config_path() -> PathBuf {
    crate::data_dir().join("baidu.json")
}

fn token_path() -> PathBuf {
    crate::data_dir().join("baidu_token.json")
}

/// 读开放平台凭据。文件缺失时给一条能照着做的错误，而不是抛 io 错。
pub fn load_config() -> Result<BaiduConfig, String> {
    let raw = fs::read_to_string(config_path()).map_err(|_| {
        format!(
            "还没配置百度网盘凭据：请在 {} 里填 AppID / AppKey / SecretKey",
            config_path().display()
        )
    })?;
    let mut cfg: BaiduConfig =
        serde_json::from_str(&raw).map_err(|e| format!("{} 格式不对：{e}", config_path().display()))?;
    if cfg.remote_dir.trim().is_empty() {
        cfg.remote_dir = default_remote_dir();
    }
    if !cfg.remote_dir.starts_with('/') {
        cfg.remote_dir.insert(0, '/');
    }
    Ok(cfg)
}

pub fn load_token() -> Option<BaiduToken> {
    let raw = fs::read_to_string(token_path()).ok()?;
    let t: BaiduToken = serde_json::from_str(&raw).ok()?;
    if t.access_token.is_empty() {
        return None;
    }
    Some(t)
}

/// 改远端目录，写回 `baidu.json`，其余字段原样保留。
/// 第三方应用只能写 `/apps/<应用名>/` 下面，所以这里不校验前缀，写错了由百度回 errno -7。
pub fn set_remote_dir(dir: &str) -> Result<String, String> {
    let mut c = load_config()?;
    let d = dir.trim();
    let fixed = if d.is_empty() {
        default_remote_dir()
    } else if let Some(rest) = d.strip_prefix('/') {
        format!("/{}", rest.trim_end_matches('/'))
    } else {
        format!("/{}", d.trim_end_matches('/'))
    };
    let fixed = if fixed.len() <= 1 { default_remote_dir() } else { fixed };
    c.remote_dir = fixed.clone();
    let text = serde_json::to_string_pretty(&c).map_err(|e| e.to_string())?;
    fs::write(config_path(), text).map_err(|e| format!("写配置失败：{e}"))?;
    Ok(fixed)
}

fn save_token(t: &BaiduToken) -> Result<(), String> {
    if let Some(dir) = token_path().parent() {
        fs::create_dir_all(dir).map_err(|e| format!("建数据目录失败：{e}"))?;
    }
    let text = serde_json::to_string_pretty(t).map_err(|e| e.to_string())?;
    fs::write(token_path(), text).map_err(|e| format!("写 token 失败：{e}"))
}

pub fn clear_token() {
    let _ = fs::remove_file(token_path());
}

// ---------------- 小工具 ----------------

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// query / form 用的转义。和 `webdav::percent_encode_path` 的区别是这里连 `/` 也要转义——
/// 它出现在参数值里（如 `path=/apps/TiKu/a.zip`），原样留着会被当成路径分隔符。
fn enc(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.as_bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                out.push(*b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

fn form(pairs: &[(&str, String)]) -> String {
    pairs
        .iter()
        .map(|(k, v)| format!("{}={}", enc(k), enc(v)))
        .collect::<Vec<_>>()
        .join("&")
}

fn agent(secs: u64) -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(secs))
        .build()
}

/// 发请求并把「2xx / 4xx / 连不上」归一成 (状态码, 文本)。
/// 百度的错误信息都在响应体的 `errno` / `error` 里，HTTP 状态码经常也是 200，
/// 所以状态码只用来判断「通没通到服务器」，具体失败原因看 body。
///
/// 注意 ureq 2 的 `send_string` / `send_bytes` 是终结方法，直接返回 `Result<Response>`，
/// 不像 `call()` 那样还挂在 Request 上——所以带 body 的请求走 `finish`，
/// 不能硬塞进接收 `Request` 的 `send`，否则类型对不上。
fn finish(r: Result<ureq::Response, ureq::Error>) -> Result<(u16, String), String> {
    let read = |r: ureq::Response| -> String {
        let mut s = String::new();
        let _ = r.into_reader().take(8 * 1024 * 1024).read_to_string(&mut s);
        s
    };
    match r {
        Ok(r) => Ok((r.status(), read(r))),
        Err(ureq::Error::Status(code, r)) => Ok((code, read(r))),
        Err(e) => Err(format!("连不上百度服务器：{e}")),
    }
}

fn finish_bytes(r: Result<ureq::Response, ureq::Error>) -> Result<(u16, Vec<u8>), String> {
    let read = |r: ureq::Response| -> Vec<u8> {
        let mut buf = Vec::new();
        let _ = r.into_reader().take(512 * 1024 * 1024).read_to_end(&mut buf);
        buf
    };
    match r {
        Ok(r) => Ok((r.status(), read(r))),
        Err(ureq::Error::Status(code, r)) => Ok((code, read(r))),
        Err(e) => Err(format!("连不上百度服务器：{e}")),
    }
}

/// GET 这类「请求还在 Request 上」的调用。
fn send(req: ureq::Request) -> Result<(u16, String), String> {
    finish(req.call())
}

fn send_bytes(req: ureq::Request) -> Result<(u16, Vec<u8>), String> {
    finish_bytes(req.call())
}

/// 从 JSON 里取字符串，数字也当字符串；取不到给空串。
fn jstr(v: &serde_json::Value, key: &str) -> String {
    match v.get(key) {
        Some(serde_json::Value::String(s)) => s.clone(),
        Some(serde_json::Value::Number(n)) => n.to_string(),
        Some(serde_json::Value::Bool(b)) => b.to_string(),
        _ => String::new(),
    }
}

fn ju64(v: &serde_json::Value, key: &str) -> u64 {
    match v.get(key) {
        Some(serde_json::Value::Number(n)) => n.as_u64().unwrap_or(0),
        Some(serde_json::Value::String(s)) => s.parse().unwrap_or(0),
        _ => 0,
    }
}

/// 百度的 `errno`。只列真会遇到的那些，其余原样带数字返回，方便对着文档查。
fn errno_text(n: i64) -> String {
    match n {
        0 => String::new(),
        -6 => "身份验证失败（access_token 无效或已过期）".into(),
        -7 => "文件或目录名不合法，或没有这个目录的权限".into(),
        -8 => "文件已存在".into(),
        -9 => "文件或目录不存在".into(),
        -10 => "网盘容量不足".into(),
        2 => "参数错误".into(),
        111 => "access_token 已失效，请重新登录".into(),
        31066 => "文件不存在".into(),
        _ => format!("百度返回错误码 {n}"),
    }
}

/// 从响应文本里读 `errno` 并翻译成人话；成功返回 Ok(()).
fn check_errno(body: &str) -> Result<serde_json::Value, String> {
    let v: serde_json::Value =
        serde_json::from_str(body).map_err(|_| format!("百度返回的不是 JSON：{}", tail(body)))?;
    let n = v.get("errno").and_then(|x| x.as_i64()).unwrap_or(0);
    if n != 0 {
        let msg = errno_text(n);
        let extra = jstr(&v, "errmsg");
        return Err(if extra.is_empty() {
            format!("{msg}（errno {n}）")
        } else {
            format!("{msg}（errno {n}，{extra}）")
        });
    }
    Ok(v)
}

fn tail(s: &str) -> String {
    let t = s.trim();
    if t.chars().count() <= 200 {
        t.to_string()
    } else {
        t.chars().take(200).collect::<String>() + "…"
    }
}

// ---------------- OAuth ----------------

/// 授权页地址。`redirect_uri=oob` 时百度授完权直接把 code 显示在页面上。
pub fn authorize_url() -> Result<String, String> {
    let c = load_config()?;
    Ok(format!(
        "{OAUTH_AUTHORIZE}?response_type=code&client_id={}&redirect_uri={}&scope={}&display=popup",
        enc(&c.app_key),
        enc(&c.redirect_uri),
        enc(&c.scope)
    ))
}

/// 把百度返回的 token JSON 转成落盘结构。`expires_in` 是相对秒数，这里换算成绝对时间，
/// 并提前 5 分钟算过期——省得刚好卡在边界上请求失败。
fn parse_token(v: &serde_json::Value) -> Result<BaiduToken, String> {
    if let Some(err) = v.get("error") {
        let d = jstr(v, "error_description");
        return Err(format!(
            "授权失败：{} {}",
            err.as_str().unwrap_or("unknown"),
            d
        ));
    }
    let access = jstr(v, "access_token");
    if access.is_empty() {
        return Err(format!("授权失败：百度没有返回 access_token（{}）", tail(&v.to_string())));
    }
    let expires_in = ju64(v, "expires_in");
    Ok(BaiduToken {
        access_token: access,
        refresh_token: jstr(v, "refresh_token"),
        expires_at: now_secs() + expires_in.saturating_sub(300),
    })
}

/// 用授权码换 token。code 只能用一次、10 分钟内有效，所以失败时要把话说清楚。
pub fn exchange_code(code: &str) -> Result<BaiduStatus, String> {
    let c = load_config()?;
    let code = code.trim();
    if code.is_empty() {
        return Err("授权码是空的".into());
    }
    // 用户从浏览器复制时经常会带上换行或者多余空格
    let code = code.split_whitespace().next().unwrap_or(code);
    let url = format!(
        "{OAUTH_TOKEN}?{}",
        form(&[
            ("grant_type", "authorization_code".into()),
            ("code", code.into()),
            ("client_id", c.app_key.clone()),
            ("client_secret", c.secret_key.clone()),
            ("redirect_uri", c.redirect_uri.clone()),
        ])
    );
    let (status, body) = send(agent(30).get(&url))?;
    if status != 200 {
        return Err(format!("换 token 失败：HTTP {status} {}", tail(&body)));
    }
    let v: serde_json::Value =
        serde_json::from_str(&body).map_err(|_| format!("百度返回的不是 JSON：{}", tail(&body)))?;
    let token = parse_token(&v)?;
    save_token(&token)?;
    status_now()
}

fn refresh_token(c: &BaiduConfig, t: &BaiduToken) -> Result<BaiduToken, String> {
    if t.refresh_token.is_empty() {
        return Err("登录已过期，且没有 refresh_token，需要重新授权".into());
    }
    let url = format!(
        "{OAUTH_TOKEN}?{}",
        form(&[
            ("grant_type", "refresh_token".into()),
            ("refresh_token", t.refresh_token.clone()),
            ("client_id", c.app_key.clone()),
            ("client_secret", c.secret_key.clone()),
        ])
    );
    let (status, body) = send(agent(30).get(&url))?;
    if status != 200 {
        return Err(format!("刷新登录失败：HTTP {status} {}", tail(&body)));
    }
    let v: serde_json::Value =
        serde_json::from_str(&body).map_err(|_| format!("百度返回的不是 JSON：{}", tail(&body)))?;
    let mut nt = parse_token(&v)?;
    // 刷新接口有时不回新的 refresh_token，那就沿用旧的
    if nt.refresh_token.is_empty() {
        nt.refresh_token = t.refresh_token.clone();
    }
    save_token(&nt)?;
    Ok(nt)
}

/// 拿一个可用的 access_token：没过期直接用，过期就用 refresh_token 换。
fn ensure_token() -> Result<(BaiduConfig, BaiduToken), String> {
    let c = load_config()?;
    let Some(t) = load_token() else {
        return Err("还没登录百度网盘".into());
    };
    if t.expires_at > now_secs() {
        return Ok((c, t));
    }
    let nt = refresh_token(&c, &t)?;
    Ok((c, nt))
}

// ---------------- 状态 / 探测 ----------------

/// 用户名 + 容量。登录成功后和「测试连接」都走这里。
pub fn status_now() -> Result<BaiduStatus, String> {
    let (c, t) = ensure_token()?;
    let url = format!(
        "{PAN_NAS}?method=uinfo&access_token={}",
        enc(&t.access_token)
    );
    let (_, body) = send(agent(30).get(&url))?;
    let v = check_errno(&body)?;
    // 昵称字段各接口叫法不一，挨个试
    let mut nick = jstr(&v, "netdisk_name");
    if nick.is_empty() {
        nick = jstr(&v, "baidu_name");
    }
    if nick.is_empty() {
        nick = jstr(&v, "uk");
    }

    let (used, total) = match quota(&t.access_token) {
        Ok(p) => p,
        Err(_) => (0, 0), // 配额查不到不影响「已登录」这个结论
    };
    Ok(BaiduStatus {
        authorized: true,
        nickname: nick,
        quota_used: used,
        quota_total: total,
        remote_dir: c.remote_dir,
    })
}

/// 只要有 token 就算登录了，不发请求——界面初始化时用它决定显示哪个态。
/// token 过不过期不在这里判断：过期会在下一次真实请求时自动用 refresh_token 续，对用户透明。
pub fn current_status() -> BaiduStatus {
    let dir = load_config()
        .map(|c| c.remote_dir)
        .unwrap_or_else(|_| default_remote_dir());
    BaiduStatus {
        authorized: load_token().is_some(),
        nickname: String::new(),
        quota_used: 0,
        quota_total: 0,
        remote_dir: dir,
    }
}

fn quota(token: &str) -> Result<(u64, u64), String> {
    let url = format!(
        "{PAN_QUOTA}?checkfree=1&checkexpire=1&access_token={}",
        enc(token)
    );
    let (_, body) = send(agent(30).get(&url))?;
    let v: serde_json::Value = serde_json::from_str(&body).map_err(|_| tail(&body))?;
    let total = ju64(&v, "total");
    let used = ju64(&v, "used");
    Ok((used, total))
}

/// 「测试连接」：真的发一次目录列表，顺带把用户名和容量拼成一句人话。
pub fn test() -> Result<String, String> {
    let s = status_now()?;
    let who = if s.nickname.is_empty() {
        "百度网盘账号".to_string()
    } else {
        s.nickname
    };
    let cap = if s.quota_total > 0 {
        format!(
            "，容量 {:.1} / {:.1} GB",
            s.quota_used as f64 / 1e9,
            s.quota_total as f64 / 1e9
        )
    } else {
        String::new()
    };
    Ok(format!("连接正常：{who}{cap}，远端目录 {}", s.remote_dir))
}

// ---------------- 上传 ----------------

fn md5_hex(bytes: &[u8]) -> String {
    use md5::{Digest, Md5};
    let mut h = Md5::new();
    h.update(bytes);
    h.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

/// 把字节切成 4 MB 块，返回各块 MD5。
///
/// 空输入也要给一个块：`chunks()` 对空切片返回空迭代器，直接 map 会得到空数组，
/// 而 precreate 的 block_list 不能是空的。
fn block_md5s(bytes: &[u8]) -> Vec<String> {
    if bytes.is_empty() {
        return vec![md5_hex(b"")];
    }
    bytes.chunks(BLOCK).map(md5_hex).collect()
}

/// 建远端目录。已存在（errno -8）算成功。
fn ensure_dir(token: &str, dir: &str) -> Result<(), String> {
    let url = format!("{PAN_FILE}?method=create&access_token={}", enc(token));
    let body = form(&[
        ("path", dir.to_string()),
        ("isdir", "1".into()),
        ("size", "0".into()),
        ("rtype", "0".into()),
    ]);
    let (_, text) = finish(
        agent(30)
            .post(&url)
            .set("Content-Type", "application/x-www-form-urlencoded")
            .send_string(&body),
    )?;
    // -8 = 已存在，可以继续
    if let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) {
        let n = v.get("errno").and_then(|x| x.as_i64()).unwrap_or(0);
        if n == 0 || n == -8 {
            return Ok(());
        }
        return Err(format!("建远端目录失败：{}（errno {n}）", errno_text(n)));
    }
    Err(format!("建远端目录失败：{}", tail(&text)))
}

/// 上传一份备份：`<remote_dir>/<备份文件夹名>.zip`，传完顺手清掉超出 `keep` 的旧包。
///
/// 三步走，任何一步失败都要能看出卡在哪：
///   precreate（报大小和分片 MD5）→ 逐块 superfile2 → create（合并）
pub fn upload(backup_dir: &Path, keep: usize) -> Result<UploadResult, String> {
    let name = backup_dir
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .ok_or_else(|| "备份路径没有名字".to_string())?;
    let zip_name = format!("{name}.zip");
    let bytes = crate::webdav::zip_dir(backup_dir)?;
    let size = bytes.len();

    let (c, t) = ensure_token()?;
    let dir = c.remote_dir.trim_end_matches('/').to_string();
    ensure_dir(&t.access_token, &dir)?;
    let path = format!("{dir}/{zip_name}");

    let md5s = block_md5s(&bytes);
    let block_json = serde_json::to_string(&md5s).map_err(|e| e.to_string())?;

    // 1) precreate：告诉百度「我要传这么大的文件，分成这些块」
    let url = format!("{PAN_FILE}?method=precreate&access_token={}", enc(&t.access_token));
    let body = form(&[
        ("path", path.clone()),
        ("size", size.to_string()),
        ("isdir", "0".into()),
        ("autoinit", "1".into()),
        ("block_list", block_json.clone()),
        ("rtype", "3".into()), // 同名自动改名，不覆盖旧备份
    ]);
    let (_, text) = finish(
        agent(60)
            .post(&url)
            .set("Content-Type", "application/x-www-form-urlencoded")
            .send_string(&body),
    )?;
    let v = check_errno(&text)?;
    let uploadid = jstr(&v, "uploadid");
    if uploadid.is_empty() {
        return Err(format!("precreate 没有返回 uploadid：{}", tail(&text)));
    }
    // 秒传：return_type=2 表示百度已有这个文件，直接 create 即可
    let return_type = v.get("return_type").and_then(|x| x.as_i64()).unwrap_or(1);
    let missing: Vec<usize> = if return_type == 2 {
        Vec::new()
    } else {
        match v.get("block_list") {
            Some(serde_json::Value::Array(a)) => a
                .iter()
                .filter_map(|x| x.as_i64().map(|n| n as usize))
                .collect(),
            _ => (0..md5s.len()).collect(),
        }
    };

    // 2) 逐个分片 POST 到 pcs 域
    for seq in missing {
        let start = seq * BLOCK;
        let end = (start + BLOCK).min(size);
        if start >= size {
            continue;
        }
        let chunk = &bytes[start..end];
        let url = format!(
            "{PCS_UPLOAD}?method=upload&type=tmpfile&access_token={}&path={}&uploadid={}&partseq={}",
            enc(&t.access_token),
            enc(&path),
            enc(&uploadid),
            seq
        );
        let boundary = format!("----tiku{}", md5_hex(uploadid.as_bytes()));
        let mut mp: Vec<u8> = Vec::with_capacity(chunk.len() + 256);
        mp.extend_from_slice(
            format!(
                "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{zip_name}\"\r\nContent-Type: application/octet-stream\r\n\r\n"
            )
            .as_bytes(),
        );
        mp.extend_from_slice(chunk);
        mp.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
        let (code, resp) = finish(
            agent(120)
                .post(&url)
                .set("Content-Type", &format!("multipart/form-data; boundary={boundary}"))
                .send_bytes(&mp),
        )?;
        if code != 200 {
            return Err(format!("第 {} 块上传失败：HTTP {code} {}", seq, tail(&resp)));
        }
        // pcs 接口成功也可能在 body 里报错，看有没有 md5 回执
        if !resp.contains("\"md5\"") && !resp.is_empty() {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&resp) {
                if let Some(n) = v.get("error_code").and_then(|x| x.as_i64()) {
                    return Err(format!("第 {seq} 块上传失败：{}（error_code {n}）", tail(&resp)));
                }
            }
        }
    }

    // 3) create：合并分片，生成正式文件
    let url = format!("{PAN_FILE}?method=create&access_token={}", enc(&t.access_token));
    let body = form(&[
        ("path", path.clone()),
        ("size", size.to_string()),
        ("isdir", "0".into()),
        ("rtype", "3".into()),
        ("uploadid", uploadid.clone()),
        ("block_list", block_json),
    ]);
    let (_, text) = finish(
        agent(60)
            .post(&url)
            .set("Content-Type", "application/x-www-form-urlencoded")
            .send_string(&body),
    )?;
    check_errno(&text)?;

    let file = CloudFile {
        name: zip_name,
        bytes: size as u64,
        modified: String::new(),
    };
    let (removed, prune_warning) = prune_remote(keep);
    Ok(UploadResult {
        file,
        removed,
        prune_warning,
    })
}

/// 清掉远端超出 `keep` 的旧备份，返回（删掉的名字，失败提示）。
///
/// 和 WebDAV 那边同一套规则（`webdav::prune_targets`），只是走百度自己的 list / delete。
pub fn prune_remote(keep: usize) -> (Vec<String>, Option<String>) {
    if keep == 0 {
        return (Vec::new(), None);
    }
    let targets = match list() {
        Ok(files) => crate::webdav::prune_targets(&files, keep),
        Err(e) => return (Vec::new(), Some(format!("列远端备份失败，没敢清理：{e}"))),
    };
    let mut removed = Vec::new();
    let mut warning = None;
    for name in targets {
        match delete(&name) {
            Ok(()) => removed.push(name),
            Err(e) => warning = Some(format!("旧备份没清干净：{e}")),
        }
    }
    (removed, warning)
}

/// 删掉远端一个备份包。已经不在了（errno -9 / 31066）也算成功。
///
/// 百度这条路走 `method=delete`，`async=0` 让它同步执行——异步会返回 taskid，
/// 界面还得再查任务状态，为了删个旧包不值当。
pub fn delete(name: &str) -> Result<(), String> {
    let (c, t) = ensure_token()?;
    let path = format!("{}/{}", c.remote_dir.trim_end_matches('/'), name);
    let filelist = serde_json::to_string(&[path]).map_err(|e| e.to_string())?;
    let body = form(&[("async", "0".into()), ("filelist", filelist)]);
    let url = format!("{PAN_FILE}?method=delete&access_token={}", enc(&t.access_token));
    let (_, text) = finish(
        agent(30)
            .post(&url)
            .set("Content-Type", "application/x-www-form-urlencoded")
            .send_string(&body),
    )?;
    let v: serde_json::Value = serde_json::from_str(&text)
        .map_err(|_| format!("百度返回的不是 JSON：{}", tail(&text)))?;
    let n = v.get("errno").and_then(|x| x.as_i64()).unwrap_or(0);
    if n == 0 || n == -9 || n == 31066 {
        return Ok(());
    }
    Err(format!("删远端备份失败：{}（errno {n}）", errno_text(n)))
}

// ---------------- 列目录 / 下载 ----------------

/// 列远端目录下的文件（跳过子目录）。
pub fn list() -> Result<Vec<CloudFile>, String> {
    let (c, t) = ensure_token()?;
    let url = format!(
        "{PAN_FILE}?method=list&order=time&desc=1&access_token={}&dir={}",
        enc(&t.access_token),
        enc(&c.remote_dir)
    );
    let (_, body) = send(agent(30).get(&url))?;
    // 目录还不存在时百度给 errno -9，对界面来说等价于「空列表」
    if let Ok(v) = serde_json::from_str::<serde_json::Value>(&body) {
        let n = v.get("errno").and_then(|x| x.as_i64()).unwrap_or(0);
        if n == -9 {
            return Ok(Vec::new());
        }
    }
    let v = check_errno(&body)?;
    let mut out = Vec::new();
    if let Some(arr) = v.get("list").and_then(|x| x.as_array()) {
        for item in arr {
            if item.get("isdir").and_then(|x| x.as_i64()).unwrap_or(0) == 1 {
                continue;
            }
            let name = jstr(item, "server_filename");
            if name.is_empty() {
                continue;
            }
            let mtime = ju64(item, "server_mtime");
            out.push(CloudFile {
                name,
                bytes: ju64(item, "size"),
                modified: fmt_mtime(mtime),
            });
        }
    }
    Ok(out)
}

/// 秒级时间戳转 `YYYY-MM-DD HH:MM`，不引 chrono，用 UTC 近似（列表里只看个新旧，不要求本地时区）。
fn fmt_mtime(secs: u64) -> String {
    if secs == 0 {
        return String::new();
    }
    let days = secs / 86400;
    let rem = secs % 86400;
    let (h, mi) = (rem / 3600 + 8, (rem % 3600) / 60); // 东八区
    let (h, carry) = if h >= 24 { (h - 24, 1) } else { (h, 0) };
    let d = days + carry;
    // 从 1970-01-01 起推年月日
    let (mut y, mut left) = (1970i64, d as i64);
    loop {
        let leap = (y % 4 == 0 && y % 100 != 0) || y % 400 == 0;
        let len = if leap { 366 } else { 365 };
        if left < len {
            break;
        }
        left -= len;
        y += 1;
    }
    let leap = (y % 4 == 0 && y % 100 != 0) || y % 400 == 0;
    let months = [31, 28 + leap as i64, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    let mut m = 0usize;
    while m < 12 && left >= months[m] {
        left -= months[m];
        m += 1;
    }
    format!("{y:04}-{:02}-{:02} {h:02}:{mi:02}", m + 1, left + 1)
}

/// 下载远端一个备份包到 `dest_dir`，返回落盘路径。
///
/// 百度不直接给下载地址：先用 fsid 换 dlink，再 GET dlink。
/// 超过 20 MB 的响应如果不带 `User-Agent: pan.baidu.com` 会被拒，所以一律带上。
pub fn download(name: &str, dest_dir: &Path) -> Result<String, String> {
    let (c, t) = ensure_token()?;
    let want = format!("{}/{}", c.remote_dir.trim_end_matches('/'), name);
    let url = format!(
        "{PAN_FILE}?method=list&order=time&desc=1&access_token={}&dir={}",
        enc(&t.access_token),
        enc(&c.remote_dir)
    );
    let (_, body) = send(agent(30).get(&url))?;
    let v = check_errno(&body)?;
    let mut fsid = 0i64;
    if let Some(arr) = v.get("list").and_then(|x| x.as_array()) {
        for item in arr {
            if jstr(item, "path") == want {
                fsid = item.get("fs_id").and_then(|x| x.as_i64()).unwrap_or(0);
                break;
            }
        }
    }
    if fsid == 0 {
        return Err(format!("远端找不到 {name}"));
    }

    let url = format!(
        "{PAN_MEDIA}?method=filemetas&dlink=1&access_token={}&fsids=[{fsid}]",
        enc(&t.access_token)
    );
    let (_, body) = send(agent(30).get(&url))?;
    let v = check_errno(&body)?;
    let dlink = v
        .get("info")
        .and_then(|x| x.as_array())
        .and_then(|a| a.first())
        .map(|i| jstr(i, "dlink"))
        .unwrap_or_default();
    if dlink.is_empty() {
        return Err("百度没有返回下载地址（可能是会员权限限制）".into());
    }

    let (code, bytes) = send_bytes(agent(300).get(&dlink).set("User-Agent", "pan.baidu.com"))?;
    if code != 200 {
        return Err(format!("下载失败：HTTP {code}"));
    }
    fs::create_dir_all(dest_dir).map_err(|e| format!("建下载目录失败：{e}"))?;
    let path = dest_dir.join(name);
    fs::write(&path, &bytes).map_err(|e| format!("写文件失败：{e}"))?;
    Ok(path.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enc_escapes_path_separator_and_cjk() {
        // 参数值里的 / 必须转义，否则百度会把它当路径层级
        assert_eq!(enc("/apps/TiKu/a.zip"), "%2Fapps%2FTiKu%2Fa.zip");
        assert_eq!(enc("a b"), "a%20b");
        assert_eq!(enc("basic,netdisk"), "basic%2Cnetdisk");
        // 未保留字符不动
        assert_eq!(enc("aB0-._~"), "aB0-._~");
    }

    #[test]
    fn form_joins_pairs_in_order() {
        let s = form(&[("a", "1".into()), ("b c", "d/e".into())]);
        assert_eq!(s, "a=1&b%20c=d%2Fe");
    }

    #[test]
    fn md5_hex_matches_known_vectors() {
        assert_eq!(md5_hex(b""), "d41d8cd98f00b204e9800998ecf8427e");
        assert_eq!(md5_hex(b"abc"), "900150983cd24fb0d6963f7d28e17f72");
    }

    #[test]
    fn block_md5s_splits_at_four_megabytes() {
        let small = vec![0u8; 100];
        assert_eq!(block_md5s(&small).len(), 1);
        // 正好 4 MB 是一个块，多一个字节就变两块
        assert_eq!(block_md5s(&vec![0u8; BLOCK]).len(), 1);
        assert_eq!(block_md5s(&vec![0u8; BLOCK + 1]).len(), 2);
        assert_eq!(block_md5s(&vec![0u8; BLOCK * 2 + 7]).len(), 3);
        // 空文件也要给一个块，否则 block_list 是空数组
        assert_eq!(block_md5s(&[]).len(), 1);
    }

    #[test]
    fn parse_token_converts_expires_in_to_absolute() {
        let v: serde_json::Value = serde_json::from_str(
            r#"{"access_token":"at","refresh_token":"rt","expires_in":2592000}"#,
        )
        .unwrap();
        let t = parse_token(&v).unwrap();
        assert_eq!(t.access_token, "at");
        assert_eq!(t.refresh_token, "rt");
        // 提前 5 分钟算过期
        let expect = now_secs() + 2592000 - 300;
        assert!((t.expires_at as i64 - expect as i64).abs() < 5);
    }

    #[test]
    fn parse_token_reports_error_field() {
        let v: serde_json::Value = serde_json::from_str(
            r#"{"error":"invalid_grant","error_description":"code is invalid"}"#,
        )
        .unwrap();
        let e = parse_token(&v).unwrap_err();
        assert!(e.contains("invalid_grant"), "{e}");
        assert!(e.contains("code is invalid"), "{e}");
    }

    #[test]
    fn errno_text_covers_common_codes() {
        assert!(errno_text(0).is_empty());
        assert!(errno_text(-6).contains("身份验证"));
        assert!(errno_text(-9).contains("不存在"));
        assert!(errno_text(999).contains("999"));
    }

    #[test]
    fn check_errno_passes_zero_and_rejects_others() {
        assert!(check_errno(r#"{"errno":0,"list":[]}"#).is_ok());
        let e = check_errno(r#"{"errno":-7,"errmsg":"forbidden"}"#).unwrap_err();
        assert!(e.contains("-7"), "{e}");
        assert!(e.contains("forbidden"), "{e}");
        // 不是 JSON 时给出原文片段，方便排查网关错误页
        let e2 = check_errno("<html>502</html>").unwrap_err();
        assert!(e2.contains("502"), "{e2}");
    }

    #[test]
    fn fmt_mtime_formats_east_eight() {
        // 2026-12-01 00:00:00 UTC = 2026-12-01 08:00 东八区
        assert_eq!(fmt_mtime(1796083200), "2026-12-01 08:00");
        assert_eq!(fmt_mtime(0), "");
    }
}
