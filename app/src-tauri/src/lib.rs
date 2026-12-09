mod agent_import;
mod anki;
mod anki_export;
mod anki_html;
mod backup;
mod baidu;
mod commands;
mod consolidate;
mod content;
mod csv_import;
mod db;
mod fenbi;
mod guard;
mod importer;
mod media;
mod obs;
mod paths;
mod pdf_import;
mod portable;
mod render;
mod review;
mod search;
mod snapshot;
mod sync;
mod sync_merge;
mod srs;
mod template;
#[cfg(test)]
mod testutil;
mod webdav;
mod wps_clipboard;

use std::path::PathBuf;
use tauri::Manager;

/// 数据目录。解析规则全在 `paths` 模块：环境变量 > 移动端沙箱 > 桌面位置文件 > 旧路径 > 标准目录。
///
/// 各模块统一从这里取，不要再自己拼 `D:\...`——那是安卓端会直接崩掉的做法。
pub(crate) fn data_dir() -> PathBuf {
    paths::current()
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
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .setup(|app| {

            // 先把数据目录钉死，再开库：之后所有命令、媒体、云同步都读同一份结果
            let dir = paths::init(app)?;
            let path = dir.join("tiku.db");
            let database = db::Db::open(&path)?;
            app.manage(database);
            // 日志落在同一个数据目录，且必须在库打开之后——诊断包要读 schema 版本
            obs::init()?;

            // 粉笔网页版收题：只监听 127.0.0.1，设置里开着才起。
            // 用独立连接，不跟界面命令抢同一把库锁。
            fenbi::init(app.handle().clone(), &path);

            // 快速记卡的全局热键：Ctrl+Alt+N 在任何程序里都能把主窗口叫出来。
            // 注册失败（组合被别的软件占了）不阻断启动，主窗口里的快捷键照常可用。
            #[cfg(desktop)]
            {
                use tauri::Emitter;
                use tauri_plugin_global_shortcut::{
                    Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState,
                };
                let shortcut =
                    Shortcut::new(Some(Modifiers::CONTROL | Modifiers::ALT), Code::KeyN);
                if let Err(e) = app.global_shortcut().on_shortcut(
                    shortcut,
                    move |app, sc, event| {
                        if sc == &shortcut && event.state() == ShortcutState::Pressed {
                            if let Some(w) = app.get_webview_window("main") {
                                let _ = w.unminimize();
                                let _ = w.show();
                                let _ = w.set_focus();
                            }
                            // 前端收到后打开新建卡片浮层；窗口已经在前台时也能用
                            let _ = app.emit("quick-capture", ());
                        }
                    },
                ) {
                    crate::obs::log("warn", "global-shortcut", &format!("注册全局热键失败：{e}"));
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::list_decks,
            commands::create_deck,
            commands::rename_deck,
            commands::delete_deck,
            commands::move_deck,
            commands::reorder_deck_before,
            commands::set_deck_collapsed,
            commands::list_cards,
            commands::create_card,
            commands::update_card,
            commands::change_card_notetype,
            commands::delete_card,
            commands::delete_cards,
            commands::set_cards_suspended,
            commands::set_cards_due,
            commands::reset_cards_progress,
            commands::snapshot_cards,
            commands::restore_cards,
            commands::snapshot_decks,
            commands::restore_decks,
            commands::snapshot_tags,
            commands::restore_tags,
            commands::cards_with_tag,
            commands::move_cards,
            commands::add_tags,
            commands::list_tags,
            commands::rename_tag,
            commands::delete_tag,
            commands::delete_tags,
            commands::create_tag,
            commands::set_tag_color,
            commands::reorder_tag,
            commands::duplicate_card,
            commands::reorder_card,
            commands::list_notetypes,
            commands::template_preview,
            commands::update_notetype_templates,
            commands::deck_stats,
            commands::search_cards,
            commands::review_quota,
            commands::review_history,
            commands::review_efficiency,
            commands::module_stats,
            commands::deck_limits,
            commands::set_deck_limits,
            commands::review_queue,
            commands::practice_queue,
            commands::quiz_queue,
            commands::tag_quiz_queue,
            commands::quiz_pool_count,
            commands::review_preview,
            commands::grade_review,
            commands::undo_grade,
            commands::db_guard_state,
            commands::data_dir_info,
            commands::list_export_files,
            commands::inspect_import,
            commands::import_merge,
            commands::inspect_apkg,
            commands::import_apkg,
            commands::csv_snippet,
            commands::list_csv_files,
            commands::csv_plan,
            commands::import_csv,
            commands::pdf_import_inspect,
            commands::pdf_import_apply,
            commands::export_import_report,
            fenbi::fenbi_bridge_status,
            fenbi::fenbi_bridge_save,
            commands::export_tiku_pack,
            commands::list_tiku_packs,
            commands::inspect_tiku_pack,
            commands::import_tiku_pack,
            commands::consolidate_queue,
            commands::consolidate_result,
            commands::consolidate_settings,
            commands::list_wrong_cards,
            commands::render_formula_png,
            commands::read_wps_clipboard_math,
            commands::read_clipboard_image,
            commands::save_media,
            commands::read_media,
            commands::read_media_thumb,
            commands::default_backup_dir,
            commands::detect_sync_dirs,
            commands::backup_now,
            commands::list_backups,
            commands::verify_backup,
            commands::export_data,
            commands::write_text_file,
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
            commands::report_frontend_error,
            commands::export_diagnostics,
            commands::sync_local_token,
            commands::sync_check_pack,
            commands::export_apkg,
            commands::due_forecast,
            commands::sync_inspect,
            commands::sync_apply,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
