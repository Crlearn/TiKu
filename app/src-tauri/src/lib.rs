mod backup;
mod baidu;
mod commands;
mod consolidate;
mod content;
mod db;
mod guard;
mod media;
mod render;
mod review;
mod search;
mod srs;
mod webdav;
mod wps_clipboard;

use std::path::PathBuf;
use tauri::Manager;

/// 数据目录。
///
/// 不用 Tauri 默认的 AppData：这是自用工具，代码和资料都在 D 盘，数据跟着走
/// 备份时整个 TiKu 文件夹复制即可。优先级：
///   1. 环境变量 TIKU_DATA_DIR（将来若分发，或需要临时切换数据目录时用）
///   2. 固定路径 D:\Develop\TiKu\data
pub(crate) fn data_dir() -> PathBuf {
    if let Some(dir) = std::env::var_os("TIKU_DATA_DIR") {
        return PathBuf::from(dir);
    }
    PathBuf::from(r"D:\Develop\TiKu\data")
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // 必须第一个注册：第二个实例起来时，插件会先把参数转给已有实例再退出，
        // 晚了的话别的插件可能已经在同一个库上开了连接。
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.show();
                let _ = w.set_focus();
            }
        }))
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let path = data_dir().join("tiku.db");
            let database = db::Db::open(&path)?;
            app.manage(database);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::list_decks,
            commands::create_deck,
            commands::rename_deck,
            commands::delete_deck,
            commands::move_deck,
            commands::set_deck_collapsed,
            commands::list_cards,
            commands::create_card,
            commands::update_card,
            commands::delete_card,
            commands::delete_cards,
            commands::move_cards,
            commands::add_tags,
            commands::list_tags,
            commands::rename_tag,
            commands::delete_tag,
            commands::duplicate_card,
            commands::reorder_card,
            commands::list_notetypes,
            commands::deck_stats,
            commands::search_cards,
            commands::review_quota,
            commands::review_history,
            commands::review_efficiency,
            commands::deck_limits,
            commands::set_deck_limits,
            commands::review_queue,
            commands::practice_queue,
            commands::quiz_queue,
            commands::quiz_pool_count,
            commands::review_preview,
            commands::grade_review,
            commands::undo_grade,
            commands::db_guard_state,
            commands::consolidate_queue,
            commands::consolidate_result,
            commands::consolidate_settings,
            commands::list_wrong_cards,
            commands::render_formula_png,
            commands::read_wps_clipboard_math,
            commands::save_media,
            commands::read_media,
            commands::default_backup_dir,
            commands::detect_sync_dirs,
            commands::backup_now,
            commands::list_backups,
            commands::export_data,
            commands::export_preview,
            commands::list_trash,
            commands::restore_card,
            commands::restore_deck,
            commands::media_gc,
            commands::restore_backup,
            commands::open_folder,
            commands::cloud_config,
            commands::cloud_save_config,
            commands::cloud_test,
            commands::cloud_upload,
            commands::cloud_list,
            commands::cloud_download,
            commands::cloud_delete,
            commands::cloud_latest,
            commands::baidu_status,
            commands::baidu_authorize_url,
            commands::baidu_open_authorize,
            commands::baidu_exchange_code,
            commands::baidu_logout,
            commands::baidu_set_remote_dir,
            commands::baidu_test,
            commands::baidu_upload,
            commands::baidu_list,
            commands::baidu_download,
            commands::baidu_delete,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
