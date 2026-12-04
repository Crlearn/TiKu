use crate::consolidate;
use crate::db::{self, CardSummary, Db, DeckNode, DeckStats, NotetypeInfo};
use crate::guard;
use crate::review;
use crate::search;
use crate::srs;
use serde::Serialize;
use tauri::{AppHandle, Emitter, State};

fn lock<'a>(
    db: &'a State<'_, Db>,
) -> Result<std::sync::MutexGuard<'a, rusqlite::Connection>, String> {
    db.0.lock().map_err(|e| format!("db lock failed: {e}"))
}

#[tauri::command]
pub fn list_decks(db: State<Db>) -> Result<Vec<DeckNode>, String> {
    let conn = lock(&db)?;
    db::list_decks(&conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn create_deck(
    db: State<Db>,
    name: String,
    parent_id: Option<String>,
) -> Result<DeckNode, String> {
    let conn = lock(&db)?;
    db::create_deck(&conn, &name, parent_id.as_deref()).map_err(|e| e.to_string())
}

/// 卡片列表。`tag` / `notetype_type` 为筛选条件（null = 不限），
/// `sort` 为排序（manual / due / created / updated / wrong / difficulty，未知回落到 manual）。
#[tauri::command]
pub fn list_cards(
    db: State<Db>,
    deck_id: Option<String>,
    tag: Option<String>,
    notetype_type: Option<String>,
    sort: Option<String>,
) -> Result<Vec<CardSummary>, String> {
    let conn = lock(&db)?;
    let filter = db::CardFilter {
        deck_id,
        tag,
        notetype_type,
        sort,
    };
    db::list_cards_filtered(&conn, &filter).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn create_card(
    db: State<Db>,
    deck_id: String,
    notetype_id: String,
    fields: serde_json::Value,
    tags: Vec<String>,
    config: serde_json::Value,
) -> Result<String, String> {
    let conn = lock(&db)?;
    db::create_card_with_config(&conn, &deck_id, &notetype_id, fields, tags, config)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn list_notetypes(db: State<Db>) -> Result<Vec<NotetypeInfo>, String> {
    let conn = lock(&db)?;
    db::list_notetypes(&conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn deck_stats(db: State<Db>) -> Result<DeckStats, String> {
    let conn = lock(&db)?;
    db::deck_stats(&conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn rename_deck(db: State<Db>, id: String, name: String) -> Result<(), String> {
    let conn = lock(&db)?;
    db::rename_deck(&conn, &id, &name).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn delete_deck(db: State<Db>, id: String) -> Result<usize, String> {
    let conn = lock(&db)?;
    db::delete_deck(&conn, &id).map_err(|e| e.to_string())
}

/// 换父级：`parent_id` 为 null 表示移到根。追加到新父级末尾。
#[tauri::command]
pub fn move_deck(db: State<Db>, id: String, parent_id: Option<String>) -> Result<(), String> {
    let conn = lock(&db)?;
    db::move_deck(&conn, &id, parent_id.as_deref()).map_err(|e| e.to_string())
}

/// 折叠/展开卡组。界面状态但存在库里：换机器后「哪些组是收起的」跟着走。
#[tauri::command]
pub fn set_deck_collapsed(db: State<Db>, id: String, collapsed: bool) -> Result<(), String> {
    let conn = lock(&db)?;
    db::set_deck_collapsed(&conn, &id, collapsed).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn update_card(
    db: State<Db>,
    id: String,
    fields: serde_json::Value,
    tags: Vec<String>,
    config: serde_json::Value,
) -> Result<(), String> {
    let conn = lock(&db)?;
    db::update_card_with_config(&conn, &id, fields, tags, config).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn delete_card(db: State<Db>, id: String) -> Result<(), String> {
    let conn = lock(&db)?;
    db::delete_card(&conn, &id).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn delete_cards(db: State<Db>, ids: Vec<String>) -> Result<usize, String> {
    let conn = lock(&db)?;
    db::delete_cards(&conn, &ids).map_err(|e| e.to_string())
}

/// 暂停 / 取消暂停。`suspended = true` 时这些卡不再进复习队列与巩固队列，
/// 到期日与复习进度原样保留；返回实际改动的复习单元数。
#[tauri::command]
pub fn set_cards_suspended(
    db: State<Db>,
    ids: Vec<String>,
    suspended: bool,
) -> Result<usize, String> {
    let conn = lock(&db)?;
    db::set_cards_suspended(&conn, &ids, suspended).map_err(|e| e.to_string())
}

/// 回收站：软删的卡组与卡片（跟卡组一起删的卡归到卡组那一行）。
#[tauri::command]
pub fn list_trash(db: State<Db>) -> Result<db::TrashItems, String> {
    let conn = lock(&db)?;
    db::list_trash(&conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn restore_card(db: State<Db>, id: String) -> Result<(), String> {
    let conn = lock(&db)?;
    db::restore_card(&conn, &id).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn restore_deck(db: State<Db>, id: String) -> Result<usize, String> {
    let conn = lock(&db)?;
    db::restore_deck(&conn, &id).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn move_cards(db: State<Db>, ids: Vec<String>, deck_id: String) -> Result<usize, String> {
    let conn = lock(&db)?;
    db::move_cards(&conn, &ids, &deck_id).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn add_tags(db: State<Db>, ids: Vec<String>, tags: Vec<String>) -> Result<usize, String> {
    let conn = lock(&db)?;
    db::add_tags(&conn, &ids, &tags).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn duplicate_card(db: State<Db>, id: String) -> Result<String, String> {
    let conn = lock(&db)?;
    db::duplicate_card(&conn, &id).map_err(|e| e.to_string())
}

/// 卡片拖拽排序：插到 prev 之后、next 之前（两个邻居都基于「已移除拖拽项」的列表）
#[tauri::command]
pub fn reorder_card(
    db: State<Db>,
    card_id: String,
    prev_id: Option<String>,
    next_id: Option<String>,
) -> Result<String, String> {
    let conn = lock(&db)?;
    db::reorder_card(&conn, &card_id, prev_id.as_deref(), next_id.as_deref())
        .map_err(|e| e.to_string())
}

/// 全文搜索。`deck_id` 为 None 时全库检索；`tag` / `notetype_type` 可再收窄。
/// 返回命中的卡片与实际参与匹配的 token（界面拿后者做高亮）。
#[tauri::command]
pub fn search_cards(
    db: State<Db>,
    query: String,
    deck_id: Option<String>,
    tag: Option<String>,
    notetype_type: Option<String>,
    limit: Option<i64>,
) -> Result<search::SearchResult, String> {
    let conn = lock(&db)?;
    let query = query.trim();
    if query.is_empty() {
        return Ok(search::SearchResult::default());
    }
    let filter = db::CardFilter {
        deck_id,
        tag,
        notetype_type,
        ..Default::default()
    };
    search::search(&conn, query, &filter, limit.unwrap_or(200)).map_err(|e| e.to_string())
}

/// 全库标签清单（含使用次数），按次数降序。
#[tauri::command]
pub fn list_tags(db: State<Db>) -> Result<Vec<db::TagStat>, String> {
    let conn = lock(&db)?;
    db::list_tags(&conn).map_err(|e| e.to_string())
}

/// 标签改名：逐张卡替换，同名合并。返回被改动的卡片数。
#[tauri::command]
pub fn rename_tag(db: State<Db>, old: String, new: String) -> Result<usize, String> {
    let conn = lock(&db)?;
    db::rename_tag(&conn, &old, &new).map_err(|e| e.to_string())
}

/// 删除一个标签（从所有卡上摘掉）。返回被改动的卡片数。
#[tauri::command]
pub fn delete_tag(db: State<Db>, tag: String) -> Result<usize, String> {
    let conn = lock(&db)?;
    db::delete_tag(&conn, &tag).map_err(|e| e.to_string())
}

// ---------------- 复习引擎 ----------------

/// 今日限额与进度。`deck_id` 为 None 时统计全库。
#[tauri::command]
pub fn review_quota(db: State<Db>, deck_id: Option<String>) -> Result<review::Quota, String> {
    let conn = lock(&db)?;
    review::quota(&conn, deck_id.as_deref()).map_err(|e| e.to_string())
}

/// 历史复习记录（按时间倒序）。days = 0 = 全部。
#[tauri::command]
pub fn review_history(
    db: State<Db>,
    card_id: Option<String>,
    days: i64,
    limit: i64,
) -> Result<Vec<review::HistoryEntry>, String> {
    let conn = lock(&db)?;
    review::history(&conn, card_id.as_deref(), days, limit).map_err(|e| e.to_string())
}

/// 按本地日期聚合的复习效率，供趋势图使用。
#[tauri::command]
pub fn review_efficiency(
    db: State<Db>,
    days: i64,
) -> Result<Vec<review::EfficiencyPoint>, String> {
    let conn = lock(&db)?;
    review::efficiency(&conn, days).map_err(|e| e.to_string())
}

/// 限额的生效值与来历。界面要显示「当前生效 20 · 继承自「资料分析」」，
/// 只给数字的话用户分不清是自己设的还是上级压下来的。
#[derive(serde::Serialize)]
pub struct LimitInfo {
    pub value: i64,
    /// self / inherited / global
    pub source: &'static str,
    pub deck_name: Option<String>,
}

#[derive(serde::Serialize)]
pub struct DeckLimits {
    pub new: LimitInfo,
    pub review: LimitInfo,
    /// 本卡组自己设的原始值，None = 没设、跟随上级
    pub own_new: Option<i64>,
    pub own_review: Option<i64>,
}

#[tauri::command]
pub fn deck_limits(db: State<Db>, deck_id: String) -> Result<DeckLimits, String> {
    let conn = lock(&db)?;
    let own: (Option<i64>, Option<i64>) = conn
        .query_row(
            "SELECT daily_new_limit, daily_review_limit FROM deck WHERE id = ?1 AND deleted = 0",
            rusqlite::params![deck_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(|_| "卡组不存在".to_string())?;
    let (nv, ns, nn) =
        review::resolve_limit_source(&conn, Some(&deck_id), review::LimitKind::New)
            .map_err(|e| e.to_string())?;
    let (rv, rs, rn) =
        review::resolve_limit_source(&conn, Some(&deck_id), review::LimitKind::Review)
            .map_err(|e| e.to_string())?;
    Ok(DeckLimits {
        new: LimitInfo { value: nv, source: ns, deck_name: nn },
        review: LimitInfo { value: rv, source: rs, deck_name: rn },
        own_new: own.0,
        own_review: own.1,
    })
}

/// 写限额；传 None 表示清空该字段 = 跟随上级。
#[tauri::command]
pub fn set_deck_limits(
    db: State<Db>,
    deck_id: String,
    new_limit: Option<i64>,
    review_limit: Option<i64>,
) -> Result<(), String> {
    // 负数会让队列算出来是 0，看着像「今天没卡」；直接拒掉比静默截断好
    for v in [new_limit, review_limit].into_iter().flatten() {
        if v < 0 {
            return Err("限额不能是负数".into());
        }
    }
    let conn = lock(&db)?;
    let n = conn
        .execute(
            "UPDATE deck SET daily_new_limit = ?2, daily_review_limit = ?3, updated_at = ?4
             WHERE id = ?1 AND deleted = 0",
            rusqlite::params![deck_id, new_limit, review_limit, db::now_ms()],
        )
        .map_err(|e| e.to_string())?;
    if n == 0 {
        return Err("卡组不存在".into());
    }
    Ok(())
}

/// 构建复习队列。mode: new / review / mixed
#[tauri::command]
pub fn review_queue(
    db: State<Db>,
    deck_id: Option<String>,
    mode: String,
) -> Result<Vec<review::QueueItem>, String> {
    let mode = match mode.as_str() {
        "new" => review::QueueMode::New,
        "review" => review::QueueMode::Review,
        "mixed" => review::QueueMode::Mixed,
        other => return Err(format!("未知队列模式: {other}")),
    };
    let conn = lock(&db)?;
    review::build_queue(&conn, deck_id.as_deref(), mode).map_err(|e| e.to_string())
}

/// 右键「立即练习」：无视限额与到期日
#[tauri::command]
pub fn practice_queue(db: State<Db>, card_id: String) -> Result<Vec<review::QueueItem>, String> {
    let conn = lock(&db)?;
    review::build_practice_queue(&conn, &card_id).map_err(|e| e.to_string())
}

/// 随机测验：从若干卡组（各含子组）的并集里随机抽 N 张卡，评分照常推进调度。
#[tauri::command]
pub fn quiz_queue(
    db: State<Db>,
    deck_ids: Option<Vec<String>>,
    count: i64,
) -> Result<Vec<review::QueueItem>, String> {
    let conn = lock(&db)?;
    review::build_quiz_queue(&conn, deck_ids.as_deref(), count).map_err(|e| e.to_string())
}

/// 测验面板的池子计数：给定卡组（各含子树）里未删卡片总数，供前端显示「可选 X 张」。
#[tauri::command]
pub fn quiz_pool_count(db: State<Db>, deck_ids: Option<Vec<String>>) -> Result<i64, String> {
    let conn = lock(&db)?;
    let ids = deck_ids.unwrap_or_default();
    if ids.is_empty() {
        return conn
            .query_row("SELECT COUNT(*) FROM card WHERE deleted = 0", [], |r| r.get(0))
            .map_err(|e| e.to_string());
    }
    let mut prefixes: Vec<String> = Vec::new();
    for id in &ids {
        if let Ok(p) = conn.query_row(
            "SELECT path FROM deck WHERE id = ?1 AND deleted = 0",
            rusqlite::params![id],
            |r| r.get::<_, String>(0),
        ) {
            prefixes.push(format!("{p}%"));
        }
    }
    if prefixes.is_empty() {
        return Ok(0);
    }
    let conds: Vec<String> = (1..=prefixes.len()).map(|i| format!("path LIKE ?{i}")).collect();
    conn.query_row(
        &format!(
            "SELECT COUNT(*) FROM card WHERE deleted = 0 AND deck_id IN
             (SELECT id FROM deck WHERE deleted = 0 AND ({}))",
            conds.join(" OR ")
        ),
        rusqlite::params_from_iter(prefixes.iter()),
        |r| r.get(0),
    )
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn review_preview(
    db: State<Db>,
    card_id: String,
    template_ord: Option<i64>,
    cloze_gid: Option<i64>,
) -> Result<review::GradePreview, String> {
    let conn = lock(&db)?;
    review::preview(
        &conn,
        &card_id,
        template_ord.unwrap_or(0),
        cloze_gid.unwrap_or(-1),
    )
    .map_err(|e| e.to_string())
}

/// 提交评分。rating: again / hard / good
#[tauri::command]
pub fn grade_review(
    db: State<Db>,
    card_id: String,
    template_ord: Option<i64>,
    cloze_gid: Option<i64>,
    rating: String,
    duration_ms: Option<i64>,
) -> Result<review::GradeOutcome, String> {
    let rating = srs::Rating::parse(&rating).ok_or_else(|| format!("未知评分: {rating}"))?;
    let conn = lock(&db)?;
    review::grade(
        &conn,
        &card_id,
        template_ord.unwrap_or(0),
        cloze_gid.unwrap_or(-1),
        rating,
        duration_ms.unwrap_or(0),
    )
    .map_err(|e| e.to_string())
}

/// 撤销该复习单元最近一次评分。`None` = 没有可撤销的记录。
#[tauri::command]
pub fn undo_grade(
    db: State<Db>,
    card_id: String,
    template_ord: Option<i64>,
    cloze_gid: Option<i64>,
) -> Result<Option<review::UndoOutcome>, String> {
    let conn = lock(&db)?;
    review::undo_last_grade(
        &conn,
        &card_id,
        template_ord.unwrap_or(0),
        cloze_gid.unwrap_or(-1),
    )
}

// ---------------- 错题巩固 ----------------

/// 错题巩固队列：只含 wrong_count > 0 的复习单元，按错误次数降序。
#[tauri::command]
pub fn consolidate_queue(
    db: State<Db>,
    deck_id: Option<String>,
) -> Result<Vec<consolidate::ConsolidateItem>, String> {
    let conn = lock(&db)?;
    consolidate::build_queue(&conn, deck_id.as_deref()).map_err(|e| e.to_string())
}

/// 记一次巩固结果。correct = true 才消减 wrong_count，答错不改任何数据。
#[tauri::command]
pub fn consolidate_result(
    db: State<Db>,
    card_id: String,
    template_ord: Option<i64>,
    cloze_gid: Option<i64>,
    correct: bool,
) -> Result<i64, String> {
    let conn = lock(&db)?;
    consolidate::apply_result(
        &conn,
        &card_id,
        template_ord.unwrap_or(0),
        cloze_gid.unwrap_or(-1),
        correct,
    )
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn consolidate_settings(db: State<Db>) -> Result<consolidate::Settings, String> {
    let conn = lock(&db)?;
    consolidate::settings(&conn).map_err(|e| e.to_string())
}

/// 错题集列表：仍有错题的卡片，一张一行。
#[tauri::command]
pub fn list_wrong_cards(
    db: State<Db>,
    deck_id: Option<String>,
) -> Result<Vec<consolidate::WrongCard>, String> {
    let conn = lock(&db)?;
    consolidate::list_wrong_cards(&conn, deck_id.as_deref()).map_err(|e| e.to_string())
}

/// 公式 SVG → PNG。返回二进制，前端按 ArrayBuffer 接收，省掉 base64 的 33% 膨胀。
#[tauri::command]
pub fn render_formula_png(
    svg: String,
    scale: Option<f32>,
    white_bg: Option<bool>,
) -> Result<tauri::ipc::Response, String> {
    let background = if white_bg.unwrap_or(true) {
        Some([255, 255, 255])
    } else {
        None
    };
    let out = crate::render::svg_to_png(&svg, scale.unwrap_or(2.0), background)?;
    Ok(tauri::ipc::Response::new(out.png))
}

/// 读取 WPS 复制公式时放在私有剪贴板格式里的 OMML（zip 包 / OLE Embed Source）。
///
/// WebView 的 `ClipboardEvent` 只能拿到 text/html 里的截图和压扁的纯文本，
/// 分式结构在文本层已经丢了；这条命令把 WPS 真正保存的 XML 取回来。
/// 返回 `None` 表示当前剪贴板不是 WPS 公式（或没有可用的 OMML）。
#[tauri::command]
pub fn read_wps_clipboard_math() -> Result<Option<String>, String> {
    #[cfg(windows)]
    {
        Ok(crate::wps_clipboard::read_wps_math_xml())
    }
    #[cfg(not(windows))]
    {
        Ok(None)
    }
}

/// 收一张图片，落进 `<data>/media`，返回卡片里引用的 id。
///
/// 走 **raw 通道**：前端 `invoke("save_media", bytes)` 把整块字节当请求体直接发过来
/// （`Content-Type: application/octet-stream`），后端按 [`tauri::ipc::InvokeBody::Raw`] 收。
///
/// 早先写的是 `save_media(data: Vec<u8>)` + `invoke(..., { data: bytes })`，
/// 那会走 JSON 通道：`Uint8Array` 被展开成 `[137,80,78,71,...]` 这样的数字数组，
/// 每个字节摊成 4 个字符左右，10 MB 图片的请求体涨到 40 MB 量级，
/// 序列化、跨进程拷贝、反序列化三处各吃一遍内存，耗时也从毫秒级涨到秒级。
/// raw 通道是原样传输，字节数一比一（`docs/PERF.md` 有实测）。
#[tauri::command]
pub fn save_media(request: tauri::ipc::Request<'_>) -> Result<String, String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("save_media 只收原始字节：invoke 时直接把 Uint8Array 当参数传，不要再包一层对象".into());
    };
    crate::media::save_bytes(&crate::media::media_dir(), bytes)
}

/// 按 id 读图片字节。同样走二进制通道，不走 base64。
#[tauri::command]
pub fn read_media(id: String) -> Result<tauri::ipc::Response, String> {
    crate::media::read_bytes(&crate::media::media_dir(), &id).map(tauri::ipc::Response::new)
}

/// 媒体库垃圾回收。`apply = false` 只预览，界面先报数再让用户确认清理。
#[tauri::command]
pub fn media_gc(db: State<Db>, apply: bool) -> Result<crate::media::GcResult, String> {
    let conn = lock(&db)?;
    crate::media::collect_garbage(&conn, &crate::media::media_dir(), apply)
}

/// 导出开关的即时预览：不落盘，纯给界面看剥离效果。
#[tauri::command]
pub fn export_preview(
    options: crate::backup::ExportOptions,
) -> crate::backup::ExportPreview {
    crate::backup::export_preview(&options)
}

// ---------------- 数据出口：备份与导出 ----------------

/// 默认备份目录：`<data>/backups`（跟着数据库走，整个 TiKu 文件夹拷走就全带上了）
#[tauri::command]
pub fn default_backup_dir() -> String {
    // 走 paths::show：`TIKU_DATA_DIR` 可能带正斜杠，直接拼出来是
    // 「D:/a/b\backups」这种两种分隔符混在一行的样子，界面上看着像两个路径
    crate::paths::show(&crate::data_dir().join("backups"))
}

/// 本机已存在的网盘同步目录，界面上一键填入用。
#[tauri::command]
pub fn detect_sync_dirs() -> Vec<crate::backup::SyncDir> {
    crate::backup::detect_sync_dirs()
}

/// 整库备份到 `dir` 下的新文件夹，返回快照信息与被清掉的旧备份。
#[tauri::command]
pub fn backup_now(
    db: State<Db>,
    dir: String,
    include_media: bool,
    keep: usize,
) -> Result<crate::backup::BackupResult, String> {
    let conn = lock(&db)?;
    crate::backup::backup_now(&conn, std::path::Path::new(&dir), include_media, keep)
}

#[tauri::command]
pub fn list_backups(dir: String) -> Vec<crate::backup::BackupEntry> {
    crate::backup::list_backups(std::path::Path::new(&dir))
}

/// 导出到 `<dir>/导出/tiku-<时间戳>.<csv|json>`。范围、筛选、列都由 `options` 决定。
///
/// 文件名由后端生成：时间戳要跟备份保持同一种格式，放前端还得自己拼日期。
#[tauri::command]
pub fn export_data(
    app: AppHandle,
    db: State<Db>,
    dir: String,
    format: String,
    options: crate::backup::ExportOptions,
) -> Result<crate::backup::ExportResult, String> {
    // 前端在导出期间显示进度条；DB 锁还握在手里，所以事件只能走 AppHandle，
    // 不能回头再调 invoke。发失败不影响导出本身。
    let progress = |label: &str, done: usize, total: usize| {
        let _ = app.emit(
            "tiku-export-progress",
            serde_json::json!({ "label": label, "done": done, "total": total }),
        );
    };
    let conn = lock(&db)?;
    let stamp: String = conn
        .query_row(
            "SELECT strftime('%Y%m%d-%H%M%S', 'now', 'localtime')",
            [],
            |r| r.get(0),
        )
        .unwrap_or_else(|_| "export".to_string());
    let out_dir = std::path::Path::new(&dir).join("导出");
    let ext = match format.as_str() {
        "csv" => "csv",
        "json" => "json",
        other => return Err(format!("不支持的导出格式：{other}")),
    };
    let path = out_dir.join(format!("tiku-{stamp}.{ext}"));
    match ext {
        "csv" => crate::backup::export_csv_with(&conn, &path, &options, progress),
        _ => crate::backup::export_json_with(&conn, &path, &options, progress),
    }
}

/// 在系统文件管理器里打开一个目录/文件。
///
/// 走 opener 插件的 **Rust API** 而不是前端的 `openPath`：
/// 前端那条路要额外开 capability 权限，这里只从自己的界面调，没必要放宽 IPC 面。
/// 用一份备份文件夹覆盖当前库。会先把当前库快照到 `data/backups/恢复前-…`，
/// 恢复错了还能再换回来。
#[tauri::command]
pub fn restore_backup(
    db: State<Db>,
    path: String,
) -> Result<crate::backup::RestoreResult, String> {
    let mut conn = lock(&db)?;
    let data = crate::data_dir();
    // 只读保护模式下也要能恢复：恢复本身就是唯一的出路，
    // 不先解锁的话 `restore_from` 里的「恢复前快照」会被 query_only 挡下。
    guard::unlock_read_only(&conn);
    let out = crate::backup::restore_from(
        &mut conn,
        &data.join("tiku.db"),
        std::path::Path::new(&path),
        &data.join("backups"),
        &crate::media::media_dir(),
    )?;
    reset_guard_after_swap(&db, &conn);
    Ok(out)
}

/// `.tiku` 题库包：整库替换。
///
/// 包先解到临时目录、逐文件校验，全部通过才动现有库；替换路径与恢复备份完全一致
/// （`restore_from` 会先留一份「恢复前-…」的现场）。
#[tauri::command]
pub fn import_tiku_pack(
    db: State<Db>,
    path: String,
) -> Result<crate::portable::ImportResult, String> {
    let mut conn = lock(&db)?;
    let data = crate::data_dir();
    guard::unlock_read_only(&conn);
    let out = crate::portable::import_pack(
        &mut conn,
        &data.join("tiku.db"),
        std::path::Path::new(&path),
        &data.join("backups"),
        &crate::media::media_dir(),
    )?;
    reset_guard_after_swap(&db, &conn);
    Ok(out)
}

/// 换掉库之后，护栏状态要整体重算：别让上一份库的只读/回退提示挂在新库上。
fn reset_guard_after_swap(db: &State<Db>, conn: &rusqlite::Connection) {
    if let Ok(mut st) = db.1.lock() {
        *st = guard::GuardState {
            version: guard::user_version(conn).unwrap_or(0),
            ..Default::default()
        };
        if let Some((detail, full)) = db::recheck(conn) {
            st.read_only = true;
            st.integrity = Some(detail);
            st.full_check = Some(full);
        }
    }
}

/// 启动护栏状态：是否只读保护、迁移有没有回退、完整性明细。
#[tauri::command]
pub fn db_guard_state(db: State<Db>) -> Result<guard::GuardState, String> {
    db.1
        .lock()
        .map(|s| s.clone())
        .map_err(|e| format!("db lock failed: {e}"))
}

/// 数据目录是从哪来的。位置文件丢了、回退到旧路径时，界面必须把这条显示出来。
#[tauri::command]
pub fn data_dir_info() -> crate::paths::DirInfo {
    crate::paths::info()
}

/// 打一个 `.tiku` 包到 `<dir>/导出/`。
#[tauri::command]
pub fn export_tiku_pack(
    db: State<Db>,
    dir: String,
) -> Result<crate::portable::PackResult, String> {
    let conn = lock(&db)?;
    crate::portable::export_pack(
        &conn,
        std::path::Path::new(&dir),
        &crate::media::media_dir(),
    )
}

/// `<dir>/导出/` 下已有的 `.tiku` 包。
#[tauri::command]
pub fn list_tiku_packs(dir: String) -> Vec<crate::portable::PackEntry> {
    crate::portable::list_packs(std::path::Path::new(&dir))
}

/// 导入前先看一眼：哪个版本、多少内容、包完不完整。
#[tauri::command]
pub fn inspect_tiku_pack(path: String) -> Result<crate::portable::PackInfo, String> {
    crate::portable::inspect_pack(std::path::Path::new(&path))
}

#[tauri::command]
pub fn open_folder(path: String) -> Result<(), String> {
    tauri_plugin_opener::open_path(&path, None::<&str>).map_err(|e| e.to_string())
}

// ---------------- 合并导入（P0-4） ----------------

/// `<dir>/导出/` 下已有的 JSON 导出，导入时当来源选。
#[tauri::command]
pub fn list_export_files(dir: String) -> Vec<crate::portable::PackEntry> {
    crate::importer::list_exports(std::path::Path::new(&dir))
}

/// `<dir>/导出/` 下已有的表格文件，导入 CSV 时当快捷来源选。
#[tauri::command]
pub fn list_csv_files(dir: String) -> Vec<crate::portable::PackEntry> {
    crate::importer::list_csv_files(std::path::Path::new(&dir))
}

/// 预检：只算「会新建多少、哪些重复」，不写库。确认框的数字全从这里来。
#[tauri::command]
pub fn inspect_import(
    db: State<Db>,
    path: String,
    keep_duplicates: bool,
) -> Result<crate::importer::Outcome, String> {
    let conn = lock(&db)?;
    let source = crate::importer::Source::read(std::path::Path::new(&path))?;
    crate::importer::inspect(
        &conn,
        &source,
        crate::importer::Options { keep_duplicates, strict_notetype: false, alias_suffix: "（Anki）" },
    )
}

/// 合并导入。整批一个事务：中途任何一条失败全部回滚，现有数据一个字节不动。
#[tauri::command]
pub fn import_merge(
    db: State<Db>,
    path: String,
    keep_duplicates: bool,
) -> Result<crate::importer::Outcome, String> {
    let conn = lock(&db)?;
    if db.1.lock().map(|s| s.read_only).unwrap_or(false) {
        return Err("数据库正在只读保护中，不能导入。请先在备份面板恢复一份完好的库".to_string());
    }
    let source = crate::importer::Source::read(std::path::Path::new(&path))?;
    let opt = crate::importer::Options { keep_duplicates, strict_notetype: false, alias_suffix: "（Anki）" };

    // 先预检一遍：致命问题（结构版本太新、文件不完整）在开事务之前就拦住，
    // 免得事务里写了一半才发现要回滚
    let pre = crate::importer::inspect(&conn, &source, opt)?;
    if !pre.plan.problems.is_empty() {
        return Err(pre.plan.problems.join("；"));
    }

    // 事务：`apply` 里任何一步返回 Err，Transaction 被 drop 时自动回滚。
    // 媒体不在事务范围内——合并只引用本机已有的图，不写新媒体文件。
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    let out = crate::importer::apply(&tx, &source, opt)?;
    tx.commit().map_err(|e| format!("提交失败，已回滚：{e}"))?;
    Ok(out)
}

/// Anki `.apkg` 预检：解包 + 算媒体 id + 跑一遍合并内核，不写库也不写媒体。
#[tauri::command]
pub fn inspect_apkg(
    db: State<Db>,
    path: String,
    keep_duplicates: bool,
) -> Result<crate::importer::Outcome, String> {
    let conn = lock(&db)?;
    crate::anki::inspect(
        &conn,
        std::path::Path::new(&path),
        crate::importer::Options { keep_duplicates, strict_notetype: false, alias_suffix: "（Anki）" },
        &crate::media::media_dir(),
    )
}

/// 导入 Anki 牌组。库走一个事务，媒体写在事务外；任何一步失败连媒体一起清。
#[tauri::command]
pub fn import_apkg(
    db: State<Db>,
    path: String,
    keep_duplicates: bool,
) -> Result<crate::importer::Outcome, String> {
    let conn = lock(&db)?;
    if db.1.lock().map(|s| s.read_only).unwrap_or(false) {
        return Err("数据库正在只读保护中，不能导入。请先在备份面板恢复一份完好的库".to_string());
    }
    crate::anki::import(
        &conn,
        std::path::Path::new(&path),
        crate::importer::Options { keep_duplicates, strict_notetype: false, alias_suffix: "（Anki）" },
        &crate::media::media_dir(),
    )
}

// ---------------- CSV 手工映射导入 ----------------
//
// 三步：读列名 → 用户逐列指定角色 → 预检/执行。文件路径由前端用系统文件框
// 拿到（`tauri-plugin-dialog`），后端只认路径，不猜用户想导哪个文件。

/// 读文件头：列名、前 20 行、自动猜的映射。不碰库。
#[tauri::command]
pub fn csv_snippet(
    path: String,
    delimiter: Option<String>,
    has_header: Option<bool>,
) -> Result<crate::csv_import::Snippet, String> {
    crate::csv_import::snippet(
        std::path::Path::new(&path),
        delimiter.as_deref(),
        has_header,
    )
}

/// 按映射预检：算清会新建几个卡组、多少新卡、多少重复。不写库。
#[tauri::command]
pub fn csv_plan(
    db: State<Db>,
    path: String,
    mapping: crate::csv_import::Mapping,
    keep_duplicates: bool,
) -> Result<crate::importer::Outcome, String> {
    let conn = lock(&db)?;
    crate::csv_import::plan(&conn, std::path::Path::new(&path), &mapping, keep_duplicates)
}

/// 按映射导入。整批一个事务。
#[tauri::command]
pub fn import_csv(
    db: State<Db>,
    path: String,
    mapping: crate::csv_import::Mapping,
    keep_duplicates: bool,
) -> Result<crate::importer::Outcome, String> {
    let conn = lock(&db)?;
    if db.1.lock().map(|s| s.read_only).unwrap_or(false) {
        return Err("数据库正在只读保护中，不能导入。请先在备份面板恢复一份完好的库".to_string());
    }
    crate::csv_import::import(&conn, std::path::Path::new(&path), &mapping, keep_duplicates)
}

// ---------------- 云同步（WebDAV） ----------------
//
// 这几个命令走网络，写成 async 让 Tauri 丢到异步运行时上跑，
// 不要占主线程——否则 30 秒超时期间整个界面卡死。

/// 读已保存的云端配置（没有就是 None）。
#[tauri::command]
pub fn cloud_config() -> Option<crate::webdav::CloudConfig> {
    crate::webdav::load_config()
}

#[tauri::command]
pub fn cloud_save_config(config: crate::webdav::CloudConfig) -> Result<(), String> {
    crate::webdav::save_config(&config)
}

/// 测试连接：PROPFIND 远端目录，验证地址 + 账号 + 应用密码。
#[tauri::command]
pub async fn cloud_test(config: crate::webdav::CloudConfig) -> Result<String, String> {
    crate::webdav::test(&config)
}

/// 把某份备份打包成 zip 传到远端目录；`keep` 是传完后远端保留几份（0 = 不清理）。
#[tauri::command]
pub async fn cloud_upload(
    config: crate::webdav::CloudConfig,
    backup_path: String,
    keep: u32,
) -> Result<crate::webdav::UploadResult, String> {
    crate::webdav::upload(&config, std::path::Path::new(&backup_path), keep as usize)
}

/// 手动删掉远端的一个备份包。
#[tauri::command]
pub async fn cloud_delete(config: crate::webdav::CloudConfig, name: String) -> Result<(), String> {
    crate::webdav::delete(&config, &name)
}

/// 云端最新备份与本地库的时间对比：多设备场景下，启动时检查「别的机器是不是传了新的」。
///
/// WebDAV 配置了就走 WebDAV，否则看百度是否已登录；两取一（界面也是二选一互斥）。
/// `newer` 只做提示，恢复永远要用户点确认——自动覆盖本地库太危险。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudLatestInfo {
    pub provider: Option<String>,
    pub latest_name: Option<String>,
    pub latest_bytes: Option<u64>,
    pub latest_modified: Option<String>,
    pub latest_ms: Option<i64>,
    pub local_ms: Option<i64>,
    pub newer: bool,
    pub error: Option<String>,
}

/// (ms, name, bytes, modified_raw)
type Latest = (i64, String, u64, String);

fn pick_latest(best: &mut Option<Latest>, files: Vec<(String, u64, String)>) {
    for (name, bytes, modified) in files {
        if let Some(ms) = crate::backup::parse_cloud_time(&modified) {
            if best.as_ref().map_or(true, |(b, _, _, _)| ms > *b) {
                *best = Some((ms, name, bytes, modified));
            }
        }
    }
}

fn cloud_latest_impl() -> CloudLatestInfo {
    let mut info = CloudLatestInfo {
        provider: None,
        latest_name: None,
        latest_bytes: None,
        latest_modified: None,
        latest_ms: None,
        local_ms: None,
        newer: false,
        error: None,
    };

    let mut best: Option<Latest> = None;
    if let Some(cfg) = crate::webdav::load_config() {
        info.provider = Some("webdav".into());
        match crate::webdav::list(&cfg) {
            Ok(files) => pick_latest(
                &mut best,
                files.into_iter().map(|f| (f.name, f.bytes, f.modified)).collect(),
            ),
            Err(e) => info.error = Some(e),
        }
    } else if crate::baidu::current_status().authorized {
        info.provider = Some("baidu".into());
        match crate::baidu::list() {
            Ok(files) => pick_latest(
                &mut best,
                files.into_iter().map(|f| (f.name, f.bytes, f.modified)).collect(),
            ),
            Err(e) => info.error = Some(e),
        }
    }

    if let Some((ms, name, bytes, modified)) = best {
        info.latest_ms = Some(ms);
        info.latest_name = Some(name);
        info.latest_bytes = Some(bytes);
        info.latest_modified = Some(modified);
    }

    let db_path = crate::data_dir().join("tiku.db");
    info.local_ms = std::fs::metadata(&db_path)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64);

    // 百度的时间串只精确到分钟，留 90 秒余量免得自己刚传完就被提示「云端更新」
    info.newer = match (info.latest_ms, info.local_ms) {
        (Some(latest), Some(local)) => latest > local + 90_000,
        (Some(_), None) => true,
        _ => false,
    };
    info
}

#[tauri::command]
pub async fn cloud_latest() -> Result<CloudLatestInfo, String> {
    // 与 cloud_list / baidu_list 同一模式：阻塞的网络调用直接跑。
    // 启动时只查这一次，卡一下运行时线程可以接受。
    Ok(cloud_latest_impl())
}

#[tauri::command]
pub async fn cloud_list(
    config: crate::webdav::CloudConfig,
) -> Result<Vec<crate::webdav::CloudFile>, String> {
    crate::webdav::list(&config)
}

/// 下载远端的一个备份包到本地目录，返回落盘路径。
#[tauri::command]
pub async fn cloud_download(
    config: crate::webdav::CloudConfig,
    name: String,
    dest_dir: String,
) -> Result<String, String> {
    crate::webdav::download(&config, &name, std::path::Path::new(&dest_dir))
}

// ---------------- 云同步（百度网盘） ----------------
//
// 和上面那组是同一个用途，只是通道不同。凭据不在前端传：百度那套要 AppKey / SecretKey，
// 让它们在 IPC 里来回跑没有意义，统一放后端 `data/baidu.json` 读。

/// 当前登录态（不发网络请求，界面初始化时用）。
#[tauri::command]
pub fn baidu_status() -> crate::baidu::BaiduStatus {
    crate::baidu::current_status()
}

/// 授权页地址，前端拿去用系统浏览器打开。
#[tauri::command]
pub fn baidu_authorize_url() -> Result<String, String> {
    crate::baidu::authorize_url()
}

/// 直接拉起系统浏览器打开授权页，同时把地址回给界面（用户可以复制备用）。
/// 走 opener 的 Rust API，和 `open_folder` 一样，不必为前端单开权限。
#[tauri::command]
pub fn baidu_open_authorize() -> Result<String, String> {
    let url = crate::baidu::authorize_url()?;
    tauri_plugin_opener::open_url(&url, None::<&str>).map_err(|e| e.to_string())?;
    Ok(url)
}

/// 用户把授权页上的 code 粘回来，换 token 落盘。
#[tauri::command]
pub async fn baidu_exchange_code(code: String) -> Result<crate::baidu::BaiduStatus, String> {
    crate::baidu::exchange_code(&code)
}

#[tauri::command]
pub fn baidu_logout() {
    crate::baidu::clear_token();
}

#[tauri::command]
pub fn baidu_set_remote_dir(dir: String) -> Result<String, String> {
    crate::baidu::set_remote_dir(&dir)
}

/// 测试连接：真的拉一次用户信息 + 容量。
#[tauri::command]
pub async fn baidu_test() -> Result<String, String> {
    crate::baidu::test()
}

#[tauri::command]
pub async fn baidu_upload(
    backup_path: String,
    keep: u32,
) -> Result<crate::webdav::UploadResult, String> {
    crate::baidu::upload(std::path::Path::new(&backup_path), keep as usize)
}

#[tauri::command]
pub async fn baidu_delete(name: String) -> Result<(), String> {
    crate::baidu::delete(&name)
}

#[tauri::command]
pub async fn baidu_list() -> Result<Vec<crate::webdav::CloudFile>, String> {
    crate::baidu::list()
}

#[tauri::command]
pub async fn baidu_download(name: String, dest_dir: String) -> Result<String, String> {
    crate::baidu::download(&name, std::path::Path::new(&dest_dir))
}
