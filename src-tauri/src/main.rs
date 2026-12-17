#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod ai;
mod commands;
mod db;
mod fonts;
mod grading;
mod mcp;
mod models;
mod repo;

use std::path::{Path, PathBuf};
use tauri::Manager;

fn boxed(e: String) -> Box<dyn std::error::Error> {
    Box::new(std::io::Error::new(std::io::ErrorKind::Other, e))
}

fn exe_dir() -> Option<PathBuf> {
    std::env::current_exe().ok().and_then(|p| p.parent().map(Path::to_path_buf))
}

/* 覆盖安装时若旧版仍在运行，安装器会把旧 exe 改名为 tokero.exe.oldN。
   旧进程退出后残留的备份不应一直占着 16 MB；下次启动顺手清掉。 */
fn cleanup_old_binaries() {
    let Some(dir) = exe_dir() else { return };
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let n = name.to_string_lossy().to_string();
        if n.starts_with("tokero.exe.old") || n.starts_with("tokeru.exe.old") {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/* 启动失败时留一份日志在 exe 旁边，并弹窗说明，避免「双击没反应」。 */
fn write_startup_log(msg: &str) -> Option<PathBuf> {
    let path = exe_dir()?.join("tokero-startup-error.log");
    let stamp = chrono::Local::now().format("%Y-%m-%d %H:%M:%S");
    let body = format!("[{stamp}] Tokeru 启动失败\n\n{msg}\n");
    std::fs::write(&path, body).ok().map(|_| path)
}

fn copy_profile_dir(src: &Path, dst: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dst)?;
    for entry in std::fs::read_dir(src)? {
        let entry = entry?;
        let from = entry.path();
        let to = dst.join(entry.file_name());
        if from.is_dir() {
            copy_profile_dir(&from, &to)?;
        } else if from.is_file() {
            let _ = std::fs::copy(&from, &to)?;
        }
    }
    Ok(())
}

/// WebView2 的用户数据目录必须跨进程稳定，localStorage 里的排版、题目标记、侧栏与主题偏好才不会每次重启丢失。
/// 兼容旧版按 PID 命名的目录：首次升级时把最近一份有效配置迁到稳定目录，再清理旧的数字目录。
fn prepare_webview_dir(data_dir: &Path) -> PathBuf {
    let mut root = data_dir.join("webview");
    if std::fs::create_dir_all(&root).is_err() {
        /* 数据目录可写但 webview 子目录不行时，退到临时目录的稳定位置，不阻断启动。 */
        root = std::env::temp_dir().join("Tokeru").join("webview");
        let _ = std::fs::create_dir_all(&root);
    }
    let stable = root.join("default");
    let stable_ready = std::fs::read_dir(&stable).map(|mut it| it.next().is_some()).unwrap_or(false);
    let mut legacy_dirs: Vec<(std::time::SystemTime, PathBuf)> = Vec::new();
    if let Ok(entries) = std::fs::read_dir(&root) {
        for entry in entries.flatten() {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().to_string();
            if path.is_dir() && !name.is_empty() && name.chars().all(|c| c.is_ascii_digit()) {
                let modified = entry.metadata().and_then(|m| m.modified()).unwrap_or(std::time::UNIX_EPOCH);
                legacy_dirs.push((modified, path));
            }
        }
    }
    let mut migrated_ok = stable_ready;
    if !stable_ready {
        legacy_dirs.sort_by(|a, b| b.0.cmp(&a.0));
        if let Some((_, latest)) = legacy_dirs.first() {
            // 先完整复制到临时目录，成功后再改名；中途失败不会留下半份配置被下次启动误用。
            let staging = root.join(format!(".migrating-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&staging);
            if copy_profile_dir(latest, &staging).is_ok() {
                let _ = std::fs::remove_dir_all(&stable);
                if std::fs::rename(&staging, &stable).is_ok() {
                    migrated_ok = true;
                } else {
                    let _ = std::fs::remove_dir_all(&staging);
                }
            } else {
                let _ = std::fs::remove_dir_all(&staging);
            }
        }
    }
    if migrated_ok && !legacy_dirs.is_empty() {
        // 迁移成功或稳定目录已有配置后，旧 PID 目录仅占空间，保留会不断膨胀。
        if !stable_ready || migrated_ok {
            for (_, dir) in &legacy_dirs {
                let _ = std::fs::remove_dir_all(dir);
            }
        }
    }
    stable
}

#[cfg(windows)]
fn show_startup_error(msg: &str) {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "user32")]
    extern "system" {
        fn MessageBoxW(hwnd: *mut core::ffi::c_void, text: *const u16, caption: *const u16, u_type: u32) -> i32;
    }
    let wide = |s: &str| -> Vec<u16> { std::ffi::OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect() };
    let text = wide(msg);
    let caption = wide("Tokeru 启动失败");
    unsafe {
        MessageBoxW(std::ptr::null_mut(), text.as_ptr(), caption.as_ptr(), 0x10);
    }
}

#[cfg(not(windows))]
fn show_startup_error(msg: &str) {
    eprintln!("Tokeru 启动失败: {msg}");
}

fn setup_app(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    cleanup_old_binaries();
    /* 数据目录候选链：系统数据目录 → LocalAppData → exe 同目录 data/ → 临时目录。
       便携版放在受控文件夹、只读目录或权限异常时，逐级回退，尽量让应用能开起来。 */
    let explicit = std::env::var_os("TOKERU_DATA_DIR").map(PathBuf::from);
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(dir) = explicit.clone() {
        candidates.push(dir);
    } else {
        if let Ok(dir) = app.path().app_data_dir() {
            candidates.push(dir);
        }
        if let Some(local) = std::env::var_os("LOCALAPPDATA") {
            candidates.push(PathBuf::from(local).join("com.tokero.app"));
        }
        if let Some(dir) = exe_dir() {
            candidates.push(dir.join("data"));
        }
        candidates.push(std::env::temp_dir().join("Tokeru").join("data"));
    }
    let mut errors: Vec<String> = Vec::new();
    let mut opened: Option<(db::Db, PathBuf)> = None;
    let mut used_index = 0usize;
    for (index, dir) in candidates.iter().enumerate() {
        match db::Db::open(dir) {
            Ok(db) => {
                used_index = index;
                opened = Some((db, dir.clone()));
                break;
            }
            Err(error) => {
                eprintln!("数据目录不可用（{}）：{error}", dir.display());
                errors.push(format!("{}：{error}", dir.display()));
            }
        }
    }
    let (db, data_dir) = match opened {
        Some(pair) => pair,
        None => {
            return Err(boxed(format!(
                "所有数据目录都不可用：\n{}",
                errors.join("\n")
            )))
        }
    };
    if used_index > 0 {
        let first = errors.first().cloned().unwrap_or_default();
        eprintln!("数据目录不可用（{first}）；已改用 {}", data_dir.display());
    }

    app.manage(db);
    app.manage(mcp::McpManager::new());
    let webview_dir = prepare_webview_dir(&data_dir);
    let handle = app.handle().clone();
    tauri::async_runtime::spawn(async move { mcp::boot(handle).await; });

    let mut build_window = |dir: PathBuf| -> Result<(), String> {
        tauri::WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::App("index.html".into()))
            .title("Tokeru")
            .inner_size(1440.0, 920.0)
            .min_inner_size(1080.0, 700.0)
            .data_directory(dir)
            .disable_drag_drop_handler()
            .build()
            .map(|_| ())
            .map_err(|e| e.to_string())
    };
    if let Err(first_err) = build_window(webview_dir.clone()) {
        /* 多开或配置目录被占用时，退回本次进程独立目录，保证第二个窗口也能打开；不影响主实例的稳定配置。 */
        let mut fallback = data_dir.join("webview").join(format!("instance-{}", std::process::id()));
        if std::fs::create_dir_all(&fallback).is_err() {
            fallback = std::env::temp_dir().join("Tokeru").join("webview").join(format!("instance-{}", std::process::id()));
            std::fs::create_dir_all(&fallback).map_err(|e| boxed(e.to_string()))?;
        }
        if let Err(second_err) = build_window(fallback) {
            return Err(boxed(format!("创建窗口失败：{first_err}；备用目录也失败：{second_err}")));
        }
    }
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            if let Err(error) = setup_app(app) {
                let message = error.to_string();
                let detail = match write_startup_log(&message) {
                    Some(path) => format!("{message}\n\n日志：{}", path.display()),
                    None => message,
                };
                show_startup_error(&detail);
                std::process::exit(1);
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::list_sets,
            commands::get_set,
            commands::list_bank,
            commands::list_bank_ids,
            commands::list_qtypes,
            commands::get_questions,
            commands::create_attempt,
            commands::resume_attempt,
            commands::restart_attempt,
            commands::get_attempt,
            commands::save_answer,
            commands::submit_attempt,
            commands::self_grade,
            commands::set_attempt_timer,
            commands::list_records,
            commands::get_home_overview,
            commands::list_drafts,
            commands::list_record_ids,
            commands::delete_attempt,
            commands::list_mistakes,
            commands::collect_mistakes,
            commands::set_mistake_status,
            commands::get_settings,
            commands::save_settings,
            commands::ai_test,
            commands::ai_models,
            commands::ai_complete,
            commands::ai_explain,
            commands::ai_vision_segment,
            commands::ai_vision_ocr,
            mcp::mcp_status,
            mcp::mcp_configure,
            mcp::mcp_regenerate_token,
            commands::ai_plan_scores,
            commands::apply_score_plan,
            commands::ai_grade_attempt,
            commands::ai_organize_tags,
            commands::apply_tag_suggestions,
            commands::ai_classify,
            commands::update_question,
            commands::list_system_fonts,
            commands::rename_set,
            commands::update_set_tags,
            commands::delete_set,
            commands::list_tags,
            commands::delete_tag,
            commands::list_tag_groups,
            commands::create_tag_group,
            commands::rename_tag_group,
            commands::delete_tag_group,
            commands::assign_tag_group,
            commands::assign_tags_group,
            commands::list_folders,
            commands::create_folder,
            commands::rename_folder,
            commands::delete_folder,
            commands::assign_folder,
            commands::backup_now,
            commands::list_backups,
            commands::backup_dir,
            commands::restore_backup,
            commands::preview_import,
            commands::confirm_import,
            commands::undo_import,
            commands::get_import_batch,
            commands::media_path
        ])
        .run(tauri::generate_context!())
        .expect("error while running Tokeru");
}

fn main() {
    run();
}
