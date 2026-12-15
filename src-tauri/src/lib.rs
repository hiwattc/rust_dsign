//! dsign backend.
//!
//! - `convert`    : Word/Excel/PowerPoint -> PDF (MS Office automation or LibreOffice)
//! - `stamp`      : draw signature / text images onto PDF pages (lopdf)
//! - `signatures` : the user's signature images in the app data folder
//! - `commands`   : Tauri commands
//! - `error`      : user-facing message vs. log detail separation

mod commands;
pub mod convert;
pub mod error;
#[cfg(windows)]
mod office_win;
pub mod signatures;
pub mod stamp;

use std::time::Duration;

use tauri::Manager;

fn init_logging() {
    use tracing_subscriber::EnvFilter;
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    let _ = tracing_subscriber::fmt().with_env_filter(filter).try_init();
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    init_logging();
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let data_dir = app.path().app_data_dir()?;
            let cache_dir = app.path().app_cache_dir()?;
            std::fs::create_dir_all(&data_dir)?;
            std::fs::create_dir_all(&cache_dir)?;
            // Converted PDFs are only a speed-up for reopening the same file.
            let prune = cache_dir.clone();
            std::thread::spawn(move || convert::prune_cache(&prune, Duration::from_secs(7 * 24 * 3600)));
            app.manage(commands::AppState {
                signatures: signatures::Signatures::new(&data_dir),
                data_dir,
                cache_dir,
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::app_info,
            commands::startup_file,
            commands::open_document,
            commands::read_pdf,
            commands::export_pdf,
            commands::list_signatures,
            commands::import_signature,
            commands::save_drawn_signature,
            commands::delete_signature,
            commands::rename_signature,
            commands::load_store,
            commands::save_store,
            commands::engine_info,
            commands::open_external,
            commands::reveal_path,
            commands::path_exists,
        ])
        .run(tauri::generate_context!())
        .expect("error while running dsign");
}
