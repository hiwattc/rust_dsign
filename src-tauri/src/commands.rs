//! Tauri commands (frontend wrappers in `src/ipc.ts`).

use std::path::{Path, PathBuf};

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use tauri::State;
use tauri_plugin_opener::OpenerExt;

use crate::convert::{self, DocKind, Engine};
use crate::error::{AppError, AppResult};
use crate::signatures::{SignatureInfo, Signatures};
use crate::stamp::{self, Placement};

pub struct AppState {
    pub data_dir: PathBuf,
    pub cache_dir: PathBuf,
    pub signatures: Signatures,
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> AppResult<T> + Send + 'static) -> AppResult<T> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| AppError::new("작업 중 내부 오류가 났습니다.", e))?
}

#[derive(Serialize)]
pub struct AppInfo {
    name: &'static str,
    version: &'static str,
    os: &'static str,
}

#[tauri::command]
pub fn app_info() -> AppInfo {
    AppInfo { name: env!("CARGO_PKG_NAME"), version: env!("CARGO_PKG_VERSION"), os: std::env::consts::OS }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ErrorDetail {
    message: String,
    detail: String,
    version: &'static str,
    log_file: Option<String>,
}

/// Technical detail of the last error, for the "자세히" button.
#[tauri::command]
pub fn last_error(app: tauri::AppHandle) -> Option<ErrorDetail> {
    use tauri::Manager;
    let (message, detail) = crate::error::last_error()?;
    let log_file = app.path().app_log_dir().ok().map(|d| d.join("dsign.log").display().to_string());
    Some(ErrorDetail { message, detail, version: env!("CARGO_PKG_VERSION"), log_file })
}

/// A file passed on the command line (Windows "Open with", file association, drag onto icon).
#[tauri::command]
pub fn startup_file() -> Option<String> {
    std::env::args_os().skip(1).map(PathBuf::from).find(|p| p.is_file()).map(|p| p.display().to_string())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenedDoc {
    source_path: String,
    pdf_path: String,
    name: String,
    kind: DocKind,
    engine: Option<String>,
}

#[tauri::command]
pub async fn open_document(state: State<'_, AppState>, path: String, engine: Engine) -> AppResult<OpenedDoc> {
    let cache = state.cache_dir.clone();
    blocking(move || {
        let src = PathBuf::from(&path);
        let kind = convert::doc_kind(&src).ok_or_else(|| AppError::new(convert::unsupported_message(&src), &path))?;
        let c = convert::to_pdf(&src, &cache, engine)?;
        Ok(OpenedDoc {
            name: src.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(),
            source_path: path,
            pdf_path: c.pdf.display().to_string(),
            kind,
            engine: c.engine,
        })
    })
    .await
}

/// Raw PDF bytes for pdf.js (an ArrayBuffer on the JS side).
#[tauri::command]
pub async fn read_pdf(path: String) -> AppResult<tauri::ipc::Response> {
    let p = PathBuf::from(&path);
    if convert::doc_kind(&p) != Some(DocKind::Pdf) {
        return Err(AppError::new("PDF 파일만 읽을 수 있습니다.", path));
    }
    let bytes = blocking(move || std::fs::read(&p).map_err(|e| AppError::new("PDF 파일을 읽을 수 없습니다.", e))).await?;
    Ok(tauri::ipc::Response::new(bytes))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportArgs {
    pdf_path: String,
    out_path: String,
    /// PNG images, base64 (data URL prefix allowed).
    images: Vec<String>,
    placements: Vec<Placement>,
}

#[tauri::command]
pub async fn export_pdf(args: ExportArgs) -> AppResult<String> {
    blocking(move || {
        let mut out = PathBuf::from(&args.out_path);
        if out.extension().is_none_or(|e| !e.eq_ignore_ascii_case("pdf")) {
            out.set_extension("pdf");
        }
        let images = args
            .images
            .iter()
            .map(|s| {
                let raw = s.split_once(',').map(|(_, d)| d).unwrap_or(s);
                base64::engine::general_purpose::STANDARD
                    .decode(raw)
                    .map_err(|e| AppError::new("서명 이미지를 읽을 수 없습니다.", e))
            })
            .collect::<AppResult<Vec<_>>>()?;
        stamp::stamp_file(Path::new(&args.pdf_path), &out, &images, &args.placements)?;
        tracing::info!(placements = args.placements.len(), "exported {}", out.display());
        Ok(out.display().to_string())
    })
    .await
}

#[tauri::command]
pub async fn list_signatures(state: State<'_, AppState>) -> AppResult<Vec<SignatureInfo>> {
    Ok(state.signatures.list())
}

#[tauri::command]
pub async fn import_signature(state: State<'_, AppState>, path: String, name: String, clean: bool) -> AppResult<String> {
    state.signatures.import_file(Path::new(&path), &name, clean)
}

#[tauri::command]
pub async fn save_drawn_signature(state: State<'_, AppState>, png: String, name: String) -> AppResult<String> {
    state.signatures.import_base64_png(&png, &name)
}

#[tauri::command]
pub async fn delete_signature(state: State<'_, AppState>, id: String) -> AppResult<()> {
    state.signatures.delete(&id)
}

#[tauri::command]
pub async fn rename_signature(state: State<'_, AppState>, id: String, name: String) -> AppResult<()> {
    state.signatures.rename(&id, &name)
}

/// Small JSON documents owned by the frontend (layout presets, settings).
fn store_path(state: &AppState, name: &str) -> AppResult<PathBuf> {
    match name {
        "presets" | "settings" | "recent" => Ok(state.data_dir.join(format!("{name}.json"))),
        _ => Err(AppError::new("알 수 없는 저장 항목입니다.", name)),
    }
}

#[tauri::command]
pub async fn load_store(state: State<'_, AppState>, name: String) -> AppResult<serde_json::Value> {
    let p = store_path(&state, &name)?;
    Ok(std::fs::read(p).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or(serde_json::Value::Null))
}

#[tauri::command]
pub async fn save_store(state: State<'_, AppState>, name: String, value: serde_json::Value) -> AppResult<()> {
    let p = store_path(&state, &name)?;
    let json = serde_json::to_vec_pretty(&value).map_err(|e| AppError::new("설정을 저장할 수 없습니다.", e))?;
    let tmp = p.with_extension("json.tmp");
    std::fs::write(&tmp, json)
        .and_then(|_| std::fs::rename(&tmp, &p))
        .map_err(|e| AppError::new("설정을 저장할 수 없습니다.", e))
}

#[tauri::command]
pub fn engine_info() -> convert::EngineInfo {
    convert::engine_info()
}

#[tauri::command]
pub fn open_external(app: tauri::AppHandle, path: String) -> AppResult<()> {
    app.opener().open_path(&path, None::<&str>).map_err(|e| AppError::new("파일을 열 수 없습니다.", e))
}

#[tauri::command]
pub fn reveal_path(app: tauri::AppHandle, path: String) -> AppResult<()> {
    app.opener().reveal_item_in_dir(&path).map_err(|e| AppError::new("폴더를 열 수 없습니다.", e))
}

#[tauri::command]
pub fn path_exists(path: String) -> bool {
    Path::new(&path).exists()
}
