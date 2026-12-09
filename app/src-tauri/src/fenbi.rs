//! 粉笔网页版 → TiKu 的本地桥接。
//!
//! 浏览器里跑一个手动触发的扩展：在粉笔做题页点「收进 TiKu」，确认题干 /
//! 选项 / 答案 / 解析后 POST 到这里。服务只监听 `127.0.0.1`，并且每个请求都要
//! 带设置里那串 token——不然任意网页都能往你的题库里塞内容。
//!
//! 入库复用 `importer` 的「按名字合并卡组 + 内容指纹去重 + 整批事务」，
//! 自己不另写一套写库逻辑。题型按 `type` 找本机已有的（基础问答 / 选择题 /
//! 正反面 / 填空），字段名跟着本机题型走，所以收进来的卡能直接进现有调度。
//!
//! 为什么用独立线程 + 独立 SQLite 连接：Tauri 的命令都跑在主连接上，
//! 桥接请求不能去抢那把锁；WAL 允许多连接读写，`busy_timeout` 已经配好。

use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use rusqlite::{Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use crate::csv_import;
use crate::db;
use crate::guard;
use crate::importer::{self, Options, Source};

const DEFAULT_PORT: u16 = 37421;
const MAX_HEADER: usize = 64 * 1024;
/// 请求体上限：图片单张 20 MB，留一点余量给 JSON。
const MAX_BODY: usize = 24 * 1024 * 1024;

const SETTING_ENABLED: &str = "fenbi_bridge_enabled";
const SETTING_PORT: &str = "fenbi_bridge_port";
const SETTING_TOKEN: &str = "fenbi_bridge_token";

// ------------------------------------------------------------
// 配置与状态
// ------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    pub enabled: bool,
    pub port: u16,
    pub token: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigInput {
    pub enabled: bool,
    pub port: u16,
    /// 留空 = 沿用现有 token（没有就自动生成）
    #[serde(default)]
    pub token: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub enabled: bool,
    pub port: u16,
    pub token: String,
    pub running: bool,
    pub last_error: Option<String>,
}

struct Handle {
    stop: Arc<AtomicBool>,
    join: Option<std::thread::JoinHandle<()>>,
}

#[derive(Default)]
struct Manager {
    app: Option<tauri::AppHandle>,
    db_path: Option<PathBuf>,
    handle: Option<Handle>,
    last_error: Option<String>,
}

fn manager() -> &'static Mutex<Manager> {
    static MANAGER: OnceLock<Mutex<Manager>> = OnceLock::new();
    MANAGER.get_or_init(|| Mutex::new(Manager::default()))
}

// ------------------------------------------------------------
// 启动 / 停止
// ------------------------------------------------------------

/// 应用启动时调用：读设置，开着就把服务拉起来。
pub fn init(app: tauri::AppHandle, db_path: &Path) {
    let cfg = match open_conn(db_path) {
        Ok(conn) => load_config(&conn).unwrap_or_else(|e| {
            set_last_error(Some(e));
            Config {
                enabled: false,
                port: DEFAULT_PORT,
                token: String::new(),
            }
        }),
        Err(e) => {
            set_last_error(Some(e));
            return;
        }
    };
    let mut m = match manager().lock() {
        Ok(g) => g,
        Err(_) => return,
    };
    m.app = Some(app);
    m.db_path = Some(db_path.to_path_buf());
    if cfg.enabled && !cfg.token.is_empty() {
        let app = m.app.clone().expect("刚刚写入");
        match start(app, db_path.to_path_buf(), &cfg) {
            Ok(h) => m.handle = Some(h),
            Err(e) => m.last_error = Some(e),
        }
    }
}

fn start(
    app: tauri::AppHandle,
    db_path: PathBuf,
    cfg: &Config,
) -> Result<Handle, String> {
    let listener = TcpListener::bind(("127.0.0.1", cfg.port))
        .map_err(|e| format!("端口 {} 绑定失败：{e}", cfg.port))?;
    listener
        .set_nonblocking(true)
        .map_err(|e| format!("设置监听模式失败：{e}"))?;
    // 连接先在这里打开：打不开就别假装「已运行」。
    let conn = open_conn(&db_path)?;

    let stop = Arc::new(AtomicBool::new(false));
    let thread_stop = stop.clone();
    let token = cfg.token.clone();
    let join = std::thread::spawn(move || {
        while !thread_stop.load(Ordering::SeqCst) {
            match listener.accept() {
                Ok((mut stream, _)) => serve(&mut stream, &conn, &token, &app),
                Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(80));
                }
                Err(_) => std::thread::sleep(Duration::from_millis(200)),
            }
        }
    });

    Ok(Handle { stop, join: Some(join) })
}

fn stop_handle(slot: &mut Option<Handle>) {
    if let Some(mut h) = slot.take() {
        h.stop.store(true, Ordering::SeqCst);
        if let Some(join) = h.join.take() {
            let _ = join.join();
        }
    }
}

fn restart(cfg: &Config) {
    let mut m = match manager().lock() {
        Ok(g) => g,
        Err(_) => return,
    };
    stop_handle(&mut m.handle);
    m.last_error = None;
    if !cfg.enabled || cfg.token.is_empty() {
        return;
    }
    let (Some(app), Some(db_path)) = (m.app.clone(), m.db_path.clone()) else {
        m.last_error = Some("桥接尚未初始化，重启程序后再试".into());
        return;
    };
    match start(app, db_path, cfg) {
        Ok(h) => m.handle = Some(h),
        Err(e) => m.last_error = Some(e),
    }
}

fn set_last_error(msg: Option<String>) {
    if let Ok(mut m) = manager().lock() {
        m.last_error = msg;
    }
}

// ------------------------------------------------------------
// 设置读写
// ------------------------------------------------------------

fn get_setting(conn: &Connection, key: &str) -> Option<String> {
    conn.query_row(
        "SELECT value FROM app_setting WHERE key = ?1",
        [key],
        |r| r.get::<_, String>(0),
    )
    .optional()
    .ok()
    .flatten()
}

fn put_setting(conn: &Connection, key: &str, value: &str) -> Result<(), String> {
    conn.execute(
        "INSERT INTO app_setting (key, value, updated_at) VALUES (?1, ?2, ?3)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        rusqlite::params![key, value, db::now_ms()],
    )
    .map_err(|e| format!("保存设置失败：{e}"))?;
    Ok(())
}

fn new_token() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

fn load_config(conn: &Connection) -> Result<Config, String> {
    let enabled = get_setting(conn, SETTING_ENABLED).as_deref() == Some("true");
    let port = get_setting(conn, SETTING_PORT)
        .and_then(|v| v.parse::<u16>().ok())
        .filter(|p| *p >= 1024)
        .unwrap_or(DEFAULT_PORT);
    let token = match get_setting(conn, SETTING_TOKEN).filter(|t| !t.trim().is_empty()) {
        Some(t) => t,
        None => {
            let t = new_token();
            put_setting(conn, SETTING_TOKEN, &t)?;
            t
        }
    };
    Ok(Config {
        enabled,
        port,
        token,
    })
}

fn save_config(conn: &Connection, input: &ConfigInput) -> Result<Config, String> {
    if input.port < 1024 {
        return Err("端口要 ≥ 1024（1–1023 是系统保留端口）".into());
    }
    let current = load_config(conn)?;
    let token = match input
        .token
        .as_deref()
        .map(str::trim)
        .filter(|t| !t.is_empty())
    {
        Some(t) => t.to_string(),
        None => current.token,
    };
    put_setting(conn, SETTING_ENABLED, if input.enabled { "true" } else { "false" })?;
    put_setting(conn, SETTING_PORT, &input.port.to_string())?;
    put_setting(conn, SETTING_TOKEN, &token)?;
    Ok(Config {
        enabled: input.enabled,
        port: input.port,
        token,
    })
}

fn status(conn: &Connection) -> Result<Status, String> {
    let cfg = load_config(conn)?;
    let m = manager()
        .lock()
        .map_err(|_| "桥接状态锁失效".to_string())?;
    Ok(Status {
        enabled: cfg.enabled,
        port: cfg.port,
        token: cfg.token,
        running: m.handle.is_some(),
        last_error: m.last_error.clone(),
    })
}

// Tauri 命令

#[tauri::command]
pub fn fenbi_bridge_status(db: tauri::State<crate::db::Db>) -> Result<Status, String> {
    let conn = db.0.lock().map_err(|e| format!("db lock failed: {e}"))?;
    status(&conn)
}

#[tauri::command]
pub fn fenbi_bridge_save(
    db: tauri::State<crate::db::Db>,
    config: ConfigInput,
) -> Result<Status, String> {
    let conn = db.0.lock().map_err(|e| format!("db lock failed: {e}"))?;
    let cfg = save_config(&conn, &config)?;
    restart(&cfg);
    status(&conn)
}

// ------------------------------------------------------------
// HTTP
// ------------------------------------------------------------

struct HttpRequest {
    method: String,
    path: String,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

fn open_conn(path: &Path) -> Result<Connection, String> {
    let conn = Connection::open(path).map_err(|e| format!("打开数据库失败：{e}"))?;
    guard::configure(&conn).map_err(|e| format!("初始化连接失败：{e}"))?;
    Ok(conn)
}

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .position(|w| w == needle)
}

fn read_http(stream: &mut TcpStream) -> Result<HttpRequest, String> {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(15)));
    let mut buf: Vec<u8> = Vec::new();
    let mut chunk = [0u8; 8192];

    let header_end = loop {
        let n = stream.read(&mut chunk).map_err(|e| e.to_string())?;
        if n == 0 {
            return Err("连接提前关闭".into());
        }
        buf.extend_from_slice(&chunk[..n]);
        if let Some(p) = find(&buf, b"\r\n\r\n") {
            break p + 4;
        }
        if buf.len() > MAX_HEADER {
            return Err("请求头过大".into());
        }
    };

    let head = String::from_utf8_lossy(&buf[..header_end]).into_owned();
    let mut lines = head.split("\r\n");
    let request_line = lines.next().unwrap_or("");
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("").to_string();
    let path = parts.next().unwrap_or("/").to_string();
    let mut headers = HashMap::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }

    let length: usize = headers
        .get("content-length")
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    if length > MAX_BODY {
        return Err(format!(
            "请求体 {} MB，超过 {} MB 上限",
            length / 1024 / 1024,
            MAX_BODY / 1024 / 1024
        ));
    }
    let mut body = buf[header_end..].to_vec();
    while body.len() < length {
        let n = stream.read(&mut chunk).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&chunk[..n]);
    }
    body.truncate(length);

    Ok(HttpRequest {
        method,
        path,
        headers,
        body,
    })
}

fn serve(stream: &mut TcpStream, conn: &Connection, token: &str, app: &tauri::AppHandle) {
    let req = match read_http(stream) {
        Ok(r) => r,
        Err(e) => {
            respond(stream, 400, "application/json; charset=utf-8", &json!({ "ok": false, "error": e }).to_string().into_bytes());
            return;
        }
    };
    let (code, ctype, body) = route(&req, conn, token, app);
    respond(stream, code, &ctype, &body);
}

fn respond(stream: &mut TcpStream, code: u16, content_type: &str, body: &[u8]) {
    let reason = match code {
        200 => "OK",
        204 => "No Content",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        _ => "Internal Server Error",
    };
    let head = format!(
        "HTTP/1.1 {code} {reason}\r\n\
         Content-Type: {content_type}\r\n\
         Access-Control-Allow-Origin: *\r\n\
         Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n\
         Access-Control-Allow-Headers: Content-Type, X-Tiku-Token\r\n\
         Cache-Control: no-store\r\n\
         Content-Length: {}\r\n\
         Connection: close\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(body);
    let _ = stream.flush();
}

fn json_resp(code: u16, value: Value) -> (u16, String, Vec<u8>) {
    (
        code,
        "application/json; charset=utf-8".to_string(),
        serde_json::to_vec(&value).unwrap_or_else(|_| b"{\"ok\":false}".to_vec()),
    )
}

fn bad(code: u16, msg: impl Into<String>) -> (u16, String, Vec<u8>) {
    json_resp(code, json!({ "ok": false, "error": msg.into() }))
}

/// 只接受本机 Host。挡住 DNS rebinding：恶意域名解析到 127.0.0.1 时 Host 仍是那个域名。
fn host_ok(headers: &HashMap<String, String>) -> bool {
    let host = headers
        .get("host")
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    if host.is_empty() {
        return true; // 非浏览器客户端（curl / 测试）
    }
    host.starts_with("127.0.0.1")
        || host.starts_with("localhost")
        || host.starts_with("[::1]")
}

fn authorized(headers: &HashMap<String, String>, token: &str) -> bool {
    headers
        .get("x-tiku-token")
        .map(|v| v == token)
        .unwrap_or(false)
}

fn route(
    req: &HttpRequest,
    conn: &Connection,
    token: &str,
    app: &tauri::AppHandle,
) -> (u16, String, Vec<u8>) {
    if !host_ok(&req.headers) {
        return bad(403, "只接受本机访问");
    }
    if req.method == "OPTIONS" {
        return (204, "text/plain".into(), Vec::new());
    }
    if !authorized(&req.headers, token) {
        return bad(401, "token 不对：请在 TiKu 设置里复制最新的连接令牌");
    }

    let path = req.path.split('?').next().unwrap_or("/");
    match (req.method.as_str(), path) {
        ("GET", "/ping") | ("GET", "/health") => json_resp(
            200,
            json!({
                "ok": true,
                "app": "TiKu",
                "version": app.package_info().version.to_string(),
                "host": req.headers.get("host").cloned().unwrap_or_default(),
            }),
        ),
        ("GET", "/meta") => match meta(conn) {
            Ok(v) => json_resp(200, v),
            Err(e) => bad(500, e),
        },
        ("POST", "/media") => upload_media(req),
        ("POST", "/ingest") => ingest_route(conn, req, app),
        _ => bad(404, format!("没有这个接口：{} {}", req.method, path)),
    }
}

fn meta(conn: &Connection) -> Result<Value, String> {
    let decks = db::list_decks(conn).map_err(|e| e.to_string())?;
    let tags = db::list_tags(conn).map_err(|e| e.to_string())?;
    let notetypes = db::list_notetypes(conn).map_err(|e| e.to_string())?;
    Ok(json!({
        "ok": true,
        "decks": decks.iter().map(|d| json!({
            "id": d.id,
            "name": d.name,
            "parentId": d.parent_id,
            "path": d.path,
        })).collect::<Vec<_>>(),
        "tags": tags.iter().map(|t| t.tag.clone()).collect::<Vec<_>>(),
        "notetypes": notetypes.iter().map(|n| json!({
            "id": n.id,
            "name": n.name,
            "type": n.r#type,
            "fields": n.fields.as_array().map(|a| a.iter()
                .filter_map(|f| f.get("name").and_then(|v| v.as_str()))
                .collect::<Vec<_>>()).unwrap_or_default(),
        })).collect::<Vec<_>>(),
    }))
}

fn upload_media(req: &HttpRequest) -> (u16, String, Vec<u8>) {
    if req.body.is_empty() {
        return bad(400, "图片是空的");
    }
    match crate::media::save_bytes(&crate::media::media_dir(), &req.body) {
        Ok(id) => json_resp(200, json!({ "ok": true, "id": id })),
        Err(e) => bad(400, e),
    }
}

fn ingest_route(
    conn: &Connection,
    req: &HttpRequest,
    app: &tauri::AppHandle,
) -> (u16, String, Vec<u8>) {
    let input: IngestRequest = match serde_json::from_slice(&req.body) {
        Ok(v) => v,
        Err(e) => return bad(400, format!("请求不是合法的 JSON：{e}")),
    };
    match ingest(conn, &input) {
        Ok(v) => {
            if v.get("status").and_then(|s| s.as_str()) != Some("duplicate") {
                use tauri::Emitter;
                let _ = app.emit("fenbi-ingested", ());
            }
            json_resp(200, v)
        }
        Err(e) => bad(400, e),
    }
}

// ------------------------------------------------------------
// 收题
// ------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct IngestRequest {
    #[serde(default)]
    deck_path: Option<String>,
    /// `CHOICE` / `QA` / `NOTE` / `CLOZE`，也接受「选择题」这种中文写法
    #[serde(default, rename = "type")]
    kind: Option<String>,
    #[serde(default)]
    fields: Value,
    #[serde(default)]
    tags: Vec<String>,
    #[serde(default)]
    source_url: Option<String>,
    #[serde(default)]
    keep_duplicates: bool,
}

struct Nt {
    name: String,
    ty: String,
    fields: Value,
    templates: Value,
}

fn normalize_type(label: &str) -> &'static str {
    let t = label.trim();
    if t.is_empty() {
        return "QA";
    }
    csv_import::notetype_type(t)
}

/// 找本机该类型的题型；没有就按内置字段建一个。
fn notetype_for(conn: &Connection, ty: &str) -> Result<Nt, String> {
    let row: Option<(String, String, String, String)> = conn
        .query_row(
            "SELECT name, type, fields, templates FROM notetype
              WHERE deleted = 0 AND type = ?1 ORDER BY created_at LIMIT 1",
            [ty],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()
        .map_err(|e| format!("读题型失败：{e}"))?;

    let (name, ty, fields, templates) = match row {
        Some((name, ty, fields, templates)) => (name, ty, fields, templates),
        None => canonical_notetype(ty),
    };
    Ok(Nt {
        name,
        ty,
        fields: serde_json::from_str(&fields).unwrap_or_else(|_| json!([])),
        templates: serde_json::from_str(&templates).unwrap_or_else(|_| json!([])),
    })
}

/// 内置题型的字段顺序。本机缺这类题型时用它兜底（正常种子都在）。
fn canonical_notetype(ty: &str) -> (String, String, String, String) {
    match ty {
        "CHOICE" => (
            "选择题".into(),
            "CHOICE".into(),
            r#"[{"name":"题干","order":0},{"name":"选项","order":1},{"name":"答案","order":2},{"name":"解析","order":3}]"#.into(),
            r#"[{"name":"Card 1","front":"{{题干}}","back":"{{题干}}\n\n{{选项}}"}]"#.into(),
        ),
        "NOTE" => (
            "正反面".into(),
            "NOTE".into(),
            r#"[{"name":"正面","order":0},{"name":"背面","order":1},{"name":"解析","order":2}]"#.into(),
            r#"[{"name":"Card 1","front":"{{正面}}","back":"{{背面}}"}]"#.into(),
        ),
        "CLOZE" => (
            "填空".into(),
            "CLOZE".into(),
            r#"[{"name":"内容","order":0},{"name":"解析","order":1}]"#.into(),
            r#"[{"name":"Card 1","front":"{{cloze:内容}}","back":"{{cloze:内容}}"}]"#.into(),
        ),
        _ => (
            "基础问答".into(),
            "QA".into(),
            r#"[{"name":"问题","order":0},{"name":"答案","order":1},{"name":"解析","order":2}]"#.into(),
            r#"[{"name":"Card 1","front":"{{问题}}","back":"{{答案}}"}]"#.into(),
        ),
    }
}

fn field_aliases(name: &str) -> &'static [&'static str] {
    match name {
        "问题" | "题干" | "正面" | "内容" => &[
            "问题", "题干", "正面", "内容", "题目", "question", "stem", "front", "content",
        ],
        "选项" => &["选项", "options", "option"],
        "答案" => &["答案", "answer", "correct", "correctAnswer", "正确答案"],
        "解析" => &["解析", "analysis", "explain", "explanation", "答案解析"],
        "背面" => &["背面", "back"],
        _ => &[],
    }
}

fn value_text(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Array(items) => items
            .iter()
            .map(value_text)
            .filter(|s| !s.trim().is_empty())
            .collect::<Vec<_>>()
            .join("\n"),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

fn lookup_field(incoming: Option<&Map<String, Value>>, canonical: &str) -> Option<String> {
    let map = incoming?;
    let mut keys: Vec<&str> = vec![canonical];
    keys.extend(field_aliases(canonical).iter().copied());
    for key in keys {
        for (k, v) in map {
            if k.trim().eq_ignore_ascii_case(key) {
                let text = value_text(v);
                if !text.trim().is_empty() {
                    return Some(text);
                }
            }
        }
    }
    None
}

fn build_fields(defs: &Value, incoming: &Value, cloze: bool) -> Result<Value, String> {
    let map = incoming.as_object();
    let mut out = Map::new();
    let mut has_content = false;
    if let Some(arr) = defs.as_array() {
        for f in arr {
            let Some(name) = f.get("name").and_then(|v| v.as_str()) else {
                continue;
            };
            let text = lookup_field(map, name);
            if text.as_deref().map(|t| !t.trim().is_empty()).unwrap_or(false) {
                has_content = true;
            }
            out.insert(
                name.to_string(),
                csv_import::marker_to_doc(text.as_deref().unwrap_or(""), cloze),
            );
        }
    }
    if !has_content {
        return Err("题干 / 正文是空的，没什么可收".into());
    }
    Ok(Value::Object(out))
}

/// `父::子` 或「父 / 子」都拆成层级；空路径落到「粉笔」。
fn deck_parts(raw: Option<&str>) -> Vec<String> {
    let s = raw.map(str::trim).unwrap_or("");
    let s = if s.is_empty() { "粉笔" } else { s };
    let parts: Vec<String> = if s.contains("::") {
        s.split("::").map(|x| x.trim().to_string()).collect()
    } else if s.contains('/') {
        s.split('/').map(|x| x.trim().to_string()).collect()
    } else {
        vec![s.to_string()]
    };
    let parts: Vec<String> = parts.into_iter().filter(|p| !p.is_empty()).collect();
    if parts.is_empty() {
        vec!["粉笔".to_string()]
    } else {
        parts
    }
}

fn build_source(conn: &Connection, req: &IngestRequest) -> Result<(Source, String), String> {
    let kind = normalize_type(req.kind.as_deref().unwrap_or(""));
    let nt = notetype_for(conn, kind)?;
    let fields = build_fields(&nt.fields, &req.fields, kind == "CLOZE")?;
    let parts = deck_parts(req.deck_path.as_deref());

    let mut decks: Vec<Value> = Vec::new();
    let mut parent: Option<String> = None;
    for (i, name) in parts.iter().enumerate() {
        let id = format!("fenbi-deck-{i}");
        decks.push(json!({
            "id": id,
            "name": name,
            "parent_id": parent.clone(),
        }));
        parent = Some(id);
    }
    let deck_id = parent.ok_or_else(|| "卡组路径不能为空".to_string())?;

    let mut tags: Vec<String> = req
        .tags
        .iter()
        .map(|t| t.trim().trim_start_matches('#').to_string())
        .filter(|t| !t.is_empty())
        .collect();
    if !tags.iter().any(|t| t == "粉笔") {
        tags.insert(0, "粉笔".to_string());
    }

    let note_id = "fenbi-note";
    let source_url = req
        .source_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("fenbi://当前题目");

    let source = Source::from_parts(
        source_url.to_string(),
        0,
        "tiku-fenbi".to_string(),
        guard::SCHEMA_VERSION,
        None,
        decks,
        vec![json!({
            "id": note_id,
            "name": nt.name,
            "type": nt.ty,
            "fields": nt.fields,
            "templates": nt.templates,
        })],
        vec![json!({
            "id": "fenbi-card",
            "deck_id": deck_id,
            "notetype_id": note_id,
            "fields": fields,
            "tags": tags,
            "config": {},
        })],
        Vec::new(),
    );
    Ok((source, parts.join(" / ")))
}

fn ingest(conn: &Connection, req: &IngestRequest) -> Result<Value, String> {
    let (source, deck_label) = build_source(conn, req)?;
    let opt = Options {
        keep_duplicates: req.keep_duplicates,
        strict_notetype: false,
        alias_suffix: "（粉笔）",
    };

    let pre = importer::inspect(conn, &source, opt)?;
    if !pre.plan.problems.is_empty() {
        return Err(pre.plan.problems.join("；"));
    }
    let decks_new = pre.plan.decks_new;
    let notetypes_new = pre.plan.notetypes_new;
    let duplicates = pre.plan.cards_duplicate;
    if pre.plan.cards_new == 0 {
        return Ok(json!({
            "ok": true,
            "status": "duplicate",
            "deck": deck_label,
            "cardsAdded": 0,
            "cardsDuplicate": duplicates,
            "decksNew": decks_new,
            "notetypesNew": notetypes_new,
        }));
    }

    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("开事务失败：{e}"))?;
    let out = importer::apply(&tx, &source, opt)?;
    tx.commit()
        .map_err(|e| format!("提交失败，已回滚：{e}"))?;

    Ok(json!({
        "ok": true,
        "status": "added",
        "deck": deck_label,
        "cardsAdded": out.report.cards_added,
        "cardsDuplicate": duplicates,
        "decksNew": out.report.decks_created,
        "notetypesNew": out.report.notetypes_created,
    }))
}

// ------------------------------------------------------------
// 测试
// ------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_db() -> (db::Db, PathBuf) {
        let dir = std::env::temp_dir().join(format!(
            "tiku-fenbi-{}-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0),
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let mut db = db::Db::open(&dir.join("tiku.db")).expect("open db");
        db.2 = Some(dir.clone());
        (db, dir)
    }

    fn request(fields: Value, ty: &str) -> IngestRequest {
        IngestRequest {
            deck_path: Some("粉笔 / 判断推理".into()),
            kind: Some(ty.into()),
            fields,
            tags: vec!["知识点A".into()],
            source_url: Some("https://www.fenbi.com/x".into()),
            keep_duplicates: false,
        }
    }

    #[test]
    fn choice_uses_native_notetype_and_nested_deck() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let req = request(
            json!({
                "题干": "以下哪项正确？",
                "选项": "A. 甲\nB. 乙",
                "答案": "B",
                "解析": "乙对",
            }),
            "CHOICE",
        );
        let out = ingest(&conn, &req).unwrap();
        assert_eq!(out["status"], "added", "{out}");
        assert_eq!(out["decksNew"], 2, "父与子各建一个");
        assert_eq!(out["notetypesNew"], 0, "应复用本机选择题题型");

        let (deck_name, ty): (String, String) = conn
            .query_row(
                "SELECT d.name, n.type FROM card c
                   JOIN deck d ON d.id = c.deck_id
                   JOIN notetype n ON n.id = c.notetype_id
                  WHERE c.deleted = 0 LIMIT 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(deck_name, "判断推理");
        assert_eq!(ty, "CHOICE");

        let (fields, tags): (String, String) = conn
            .query_row("SELECT fields, tags FROM card WHERE deleted = 0", [], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .unwrap();
        let fields: Value = serde_json::from_str(&fields).unwrap();
        assert_eq!(fields["答案"]["type"], "doc");
        assert!(tags.contains("知识点A"), "{tags}");
        assert!(tags.contains("粉笔"), "{tags}");
        drop(conn);
        drop(db);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn same_content_is_reported_as_duplicate() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let req = request(
            json!({ "问题": "1+1=?", "答案": "2" }),
            "QA",
        );
        assert_eq!(ingest(&conn, &req).unwrap()["status"], "added");
        let second = ingest(&conn, &req).unwrap();
        assert_eq!(second["status"], "duplicate", "{second}");
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM card WHERE deleted = 0", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 1, "重复内容不该写第二张");
        drop(conn);
        drop(db);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn empty_fields_are_rejected() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let req = request(json!({ "题干": "   " }), "CHOICE");
        let err = ingest(&conn, &req).unwrap_err();
        assert!(err.contains("空的"), "{err}");
        drop(conn);
        drop(db);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn config_round_trip_generates_token() {
        let (db, dir) = temp_db();
        let conn = db.0.lock().unwrap();
        let cfg = load_config(&conn).unwrap();
        assert!(!cfg.token.is_empty(), "首次读设置应生成 token");
        assert!(!cfg.enabled);
        assert_eq!(cfg.port, DEFAULT_PORT);

        let saved = save_config(
            &conn,
            &ConfigInput {
                enabled: true,
                port: 38000,
                token: None,
            },
        )
        .unwrap();
        assert!(saved.enabled);
        assert_eq!(saved.port, 38000);
        assert_eq!(saved.token, cfg.token, "留空应沿用原 token");

        let rotated = save_config(
            &conn,
            &ConfigInput {
                enabled: false,
                port: 38000,
                token: Some("abc".into()),
            },
        )
        .unwrap();
        assert_eq!(rotated.token, "abc");
        drop(conn);
        drop(db);
        let _ = std::fs::remove_dir_all(dir);
    }
}
