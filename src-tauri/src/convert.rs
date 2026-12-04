//! Word / Excel / PowerPoint -> PDF through an installed office suite.
//!
//! - MS Office: Windows COM automation through PowerShell (`ExportAsFixedFormat`),
//!   macOS AppleScript. Layout is the same as what the user sees in Office.
//! - LibreOffice: `soffice --headless --convert-to pdf` (Windows / macOS / Linux).
//!
//! The input is copied into a private work folder first, so the original file is never
//! locked or modified, and paths with Korean characters or spaces never reach a shell.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::error::{AppError, AppResult};

const TIMEOUT: Duration = Duration::from_secs(180);

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Engine {
    #[default]
    Auto,
    Office,
    LibreOffice,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum DocKind {
    Pdf,
    Word,
    Excel,
    PowerPoint,
    Html,
}

impl DocKind {
    fn office_app(self) -> &'static str {
        match self {
            DocKind::Word | DocKind::Html => "Word",
            DocKind::Excel => "Excel",
            DocKind::PowerPoint => "PowerPoint",
            DocKind::Pdf => "",
        }
    }
}

pub fn doc_kind(path: &Path) -> Option<DocKind> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    Some(match ext.as_str() {
        "pdf" => DocKind::Pdf,
        "doc" | "docx" | "docm" | "dot" | "dotx" | "rtf" | "odt" => DocKind::Word,
        "xls" | "xlsx" | "xlsm" | "xlsb" | "csv" | "ods" => DocKind::Excel,
        "ppt" | "pptx" | "pptm" | "odp" => DocKind::PowerPoint,
        "html" | "htm" | "xhtml" | "mht" | "mhtml" => DocKind::Html,
        _ => return None,
    })
}

pub fn unsupported_message(path: &Path) -> String {
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    if ext == "hwp" || ext == "hwpx" {
        "한글(HWP) 문서는 아직 직접 열 수 없습니다. 한글에서 'PDF로 저장'한 뒤 그 PDF를 여세요.".into()
    } else {
        "열 수 없는 형식입니다. Word·Excel·PowerPoint·HTML·PDF 파일을 여세요.".into()
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Converted {
    pub pdf: PathBuf,
    /// "MS Office" / "LibreOffice" / "Microsoft Edge" … / None (input was already PDF).
    pub engine: Option<String>,
}

/// Cache key: same file, same size and modification time, same engine -> reuse the PDF.
fn cache_name(input: &Path, engine: Engine) -> String {
    let meta = std::fs::metadata(input).ok();
    let mtime = meta
        .as_ref()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let mut h = Sha256::new();
    h.update(input.to_string_lossy().as_bytes());
    h.update(meta.map(|m| m.len()).unwrap_or(0).to_le_bytes());
    h.update(mtime.to_le_bytes());
    h.update(format!("{engine:?}").as_bytes());
    h.finalize().iter().take(12).map(|b| format!("{b:02x}")).collect()
}

/// Convert `input` (any supported kind) to a PDF under `cache_dir`.
pub fn to_pdf(input: &Path, cache_dir: &Path, engine: Engine) -> AppResult<Converted> {
    if !input.is_file() {
        return Err(AppError::new("파일을 찾을 수 없습니다.", input.display()));
    }
    let kind = doc_kind(input).ok_or_else(|| AppError::new(unsupported_message(input), input.display()))?;
    if kind == DocKind::Pdf {
        return Ok(Converted { pdf: input.to_path_buf(), engine: None });
    }

    let name = cache_name(input, engine);
    let out_dir = cache_dir.join("converted");
    std::fs::create_dir_all(&out_dir).map_err(|e| AppError::new("임시 폴더를 만들 수 없습니다.", e))?;
    let cached = out_dir.join(format!("{name}.pdf"));
    let engine_file = out_dir.join(format!("{name}.engine"));
    if cached.is_file() {
        let engine = std::fs::read_to_string(&engine_file).ok();
        return Ok(Converted { pdf: cached, engine });
    }

    // Private copy with an ASCII name: no locking of the original, no quoting problems.
    // HTML gets a <base> pointing at its own folder so relative images / CSS still load.
    let work = cache_dir.join("work").join(&name);
    let _ = std::fs::remove_dir_all(&work);
    std::fs::create_dir_all(&work).map_err(|e| AppError::new("임시 폴더를 만들 수 없습니다.", e))?;
    let ext = input.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    let src = if kind == DocKind::Html && (ext == "mht" || ext == "mhtml") {
        input.to_path_buf() // self-contained archive: read in place
    } else if kind == DocKind::Html {
        let bytes = std::fs::read(input).map_err(|e| AppError::new("파일을 읽을 수 없습니다.", e))?;
        let copy = work.join("input.html");
        std::fs::write(&copy, prepare_html(&bytes, input)).map_err(|e| AppError::new("임시 파일을 만들 수 없습니다.", e))?;
        copy
    } else {
        let ext = input.extension().and_then(|e| e.to_str()).unwrap_or("bin").to_ascii_lowercase();
        let copy = work.join(format!("input.{ext}"));
        std::fs::copy(input, &copy).map_err(|e| {
            AppError::new("파일을 읽을 수 없습니다. 다른 프로그램이 파일을 잠그고 있지 않은지 확인하세요.", e)
        })?;
        copy
    };
    let produced = work.join("output.pdf");

    #[derive(Debug, Clone, Copy)]
    enum Step {
        Browser,
        Office,
        LibreOffice,
    }
    let mut order: Vec<Step> = match engine {
        Engine::Office => vec![Step::Office],
        Engine::LibreOffice => vec![Step::LibreOffice],
        Engine::Auto if cfg!(windows) => vec![Step::Office, Step::LibreOffice],
        Engine::Auto => vec![Step::LibreOffice, Step::Office],
    };
    if kind == DocKind::Html {
        // A browser renders HTML exactly as it looks in the mail / browser; Edge is on every Windows PC.
        order.insert(0, Step::Browser);
    }
    let mut errors: Vec<AppError> = Vec::new();
    let mut used: Option<String> = None;
    for step in order {
        let r = match step {
            Step::Browser => browser(&src, &produced, &work),
            Step::Office => office(kind, &src, &produced).map(|()| "MS Office".to_string()),
            Step::LibreOffice => libreoffice(&src, &work, &produced).map(|()| "LibreOffice".to_string()),
        };
        match r {
            Ok(name) if produced.is_file() => {
                used = Some(name);
                break;
            }
            Ok(_) => errors.push(AppError::new("변환 결과 PDF가 만들어지지 않았습니다.", format!("{step:?}: no output"))),
            Err(err) => errors.push(err),
        }
    }
    let Some(used) = used else {
        let _ = std::fs::remove_dir_all(&work);
        // Prefer the message of an engine that exists but failed over "not installed".
        let pick = errors
            .iter()
            .find(|e| !e.detail.starts_with("not installed"))
            .or(errors.first())
            .map(|e| e.user_message.clone())
            .unwrap_or_else(|| "문서를 PDF로 바꾸지 못했습니다.".into());
        let all_missing = !errors.is_empty() && errors.iter().all(|e| e.detail.starts_with("not installed"));
        let msg = if all_missing && kind == DocKind::Html {
            "HTML을 PDF로 바꿀 프로그램이 없습니다. Microsoft Edge 또는 Chrome을 설치하세요.".into()
        } else if all_missing {
            "문서를 PDF로 바꿀 프로그램이 없습니다. MS Office 또는 LibreOffice를 설치하세요. (PDF 파일은 바로 열 수 있습니다)".into()
        } else {
            pick
        };
        return Err(AppError::new(msg, errors.iter().map(|e| e.detail.as_str()).collect::<Vec<_>>().join(" | ")));
    };
    std::fs::rename(&produced, &cached)
        .or_else(|_| std::fs::copy(&produced, &cached).map(|_| ()))
        .map_err(|e| AppError::new("변환한 PDF를 저장할 수 없습니다.", e))?;
    let _ = std::fs::write(&engine_file, &used);
    let _ = std::fs::remove_dir_all(&work);
    tracing::info!(engine = %used, "converted {}", input.display());
    Ok(Converted { pdf: cached, engine: Some(used) })
}

/// Copy of an HTML page for printing: `<base>` = the original folder (relative images / CSS
/// keep working) and A4 as the default paper. Rules in the page itself come later and win.
fn prepare_html(bytes: &[u8], original: &Path) -> Vec<u8> {
    let lower: Vec<u8> = bytes.iter().take(64 * 1024).map(|b| b.to_ascii_lowercase()).collect();
    let find = |pat: &[u8]| lower.windows(pat.len()).position(|w| w == pat);
    let dir = original.parent().unwrap_or(Path::new("/"));
    let mut base = file_url(dir);
    if !base.ends_with('/') {
        base.push('/');
    }
    let mut inject = String::new();
    if find(b"<base").is_none() {
        inject.push_str(&format!("<base href=\"{base}\">"));
    }
    inject.push_str("<style>@page{size:A4;margin:12mm}</style>");
    // After <head ...>, else after <html ...>, else after <!doctype ...>, else at the start.
    let after_tag = |tag: &[u8]| {
        let start = lower.windows(tag.len()).position(|w| w == tag)?;
        let next = *lower.get(start + tag.len())?;
        if next != b'>' && !next.is_ascii_whitespace() {
            return None;
        }
        lower[start..].iter().position(|&b| b == b'>').map(|e| start + e + 1)
    };
    let at = after_tag(b"<head").or_else(|| after_tag(b"<html")).or_else(|| after_tag(b"<!doctype")).unwrap_or(0);
    let mut out = Vec::with_capacity(bytes.len() + inject.len());
    out.extend_from_slice(&bytes[..at]);
    out.extend_from_slice(inject.as_bytes());
    out.extend_from_slice(&bytes[at..]);
    out
}

/// Drop converted PDFs older than `max_age` (called at startup).
pub fn prune_cache(cache_dir: &Path, max_age: Duration) {
    for sub in ["converted", "work"] {
        let Ok(rd) = std::fs::read_dir(cache_dir.join(sub)) else { continue };
        for entry in rd.flatten() {
            let old = entry
                .metadata()
                .and_then(|m| m.modified())
                .ok()
                .and_then(|t| t.elapsed().ok())
                .is_some_and(|age| age > max_age);
            if old {
                let p = entry.path();
                let _ = if p.is_dir() { std::fs::remove_dir_all(p) } else { std::fs::remove_file(p) };
            }
        }
    }
}

// ---------------------------------------------------------------------------------------
// Process helpers

struct Finished {
    success: bool,
    stdout: String,
    stderr: String,
}

fn run(mut cmd: Command, what: &str) -> AppResult<Finished> {
    cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = cmd.spawn().map_err(|e| AppError::new(format!("{what}을(를) 실행할 수 없습니다."), e))?;
    let mut out = child.stdout.take();
    let mut err = child.stderr.take();
    let t_out = std::thread::spawn(move || {
        let mut v = Vec::new();
        if let Some(o) = out.as_mut() {
            let _ = std::io::Read::read_to_end(o, &mut v);
        }
        v
    });
    let t_err = std::thread::spawn(move || {
        let mut v = Vec::new();
        if let Some(o) = err.as_mut() {
            let _ = std::io::Read::read_to_end(o, &mut v);
        }
        v
    });
    let start = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(s)) => break s,
            Ok(None) if start.elapsed() > TIMEOUT => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(AppError::new(
                    format!("{what} 변환이 {}초 안에 끝나지 않아 중단했습니다. 문서에 확인 창이 떠 있는지 확인하세요.", TIMEOUT.as_secs()),
                    "timeout",
                ));
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(100)),
            Err(e) => return Err(AppError::new(format!("{what} 실행 중 오류가 났습니다."), e)),
        }
    };
    Ok(Finished {
        success: status.success(),
        stdout: String::from_utf8_lossy(&t_out.join().unwrap_or_default()).into_owned(),
        stderr: String::from_utf8_lossy(&t_err.join().unwrap_or_default()).into_owned(),
    })
}

// ---------------------------------------------------------------------------------------
// LibreOffice

fn find_soffice() -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if cfg!(windows) {
        for var in ["ProgramFiles", "ProgramFiles(x86)", "ProgramW6432"] {
            if let Ok(base) = std::env::var(var) {
                candidates.push(Path::new(&base).join("LibreOffice").join("program").join("soffice.exe"));
            }
        }
    } else if cfg!(target_os = "macos") {
        candidates.push("/Applications/LibreOffice.app/Contents/MacOS/soffice".into());
        if let Ok(home) = std::env::var("HOME") {
            candidates.push(Path::new(&home).join("Applications/LibreOffice.app/Contents/MacOS/soffice"));
        }
    } else {
        candidates.extend(["/usr/bin/soffice", "/usr/local/bin/soffice", "/usr/bin/libreoffice"].map(PathBuf::from));
    }
    if let Some(path) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path) {
            candidates.push(dir.join(if cfg!(windows) { "soffice.exe" } else { "soffice" }));
        }
    }
    candidates.into_iter().find(|p| p.is_file())
}

/// `file:///C:/x%20y` / `file:///home/x`
fn file_url(p: &Path) -> String {
    let s = p.to_string_lossy().replace('\\', "/");
    let s = s.trim_start_matches('/');
    let mut url = String::from("file:///");
    for ch in s.chars() {
        match ch {
            'A'..='Z' | 'a'..='z' | '0'..='9' | '/' | ':' | '-' | '_' | '.' | '~' => url.push(ch),
            _ => {
                let mut buf = [0u8; 4];
                for b in ch.encode_utf8(&mut buf).bytes() {
                    url.push_str(&format!("%{b:02X}"));
                }
            }
        }
    }
    url
}

fn libreoffice(input: &Path, work: &Path, output: &Path) -> AppResult<()> {
    let soffice = find_soffice().ok_or_else(|| AppError::new("LibreOffice가 설치되어 있지 않습니다.", "not installed: LibreOffice"))?;
    // Own profile: works even while the user has LibreOffice open.
    let profile = work.join("lo-profile");
    let mut cmd = Command::new(soffice);
    cmd.arg(format!("-env:UserInstallation={}", file_url(&profile)))
        .args(["--headless", "--norestore", "--nolockcheck", "--convert-to", "pdf", "--outdir"])
        .arg(work)
        .arg(input);
    let r = run(cmd, "LibreOffice")?;
    if !r.success {
        return Err(AppError::new("LibreOffice로 PDF 변환에 실패했습니다.", format!("{} {}", r.stdout, r.stderr)));
    }
    // soffice names the result after the input: <stem>.pdf in --outdir.
    let stem = input.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    let made = work.join(format!("{stem}.pdf"));
    if made.is_file() && made != output {
        std::fs::rename(&made, output).map_err(|e| AppError::new("변환한 PDF를 옮길 수 없습니다.", e))?;
    }
    Ok(())
}

// ---------------------------------------------------------------------------------------
// Chromium browser (Edge / Chrome) for HTML

fn find_browser() -> Option<(PathBuf, &'static str)> {
    let mut c: Vec<(PathBuf, &'static str)> = Vec::new();
    if cfg!(windows) {
        for var in ["ProgramFiles(x86)", "ProgramFiles", "ProgramW6432"] {
            if let Ok(base) = std::env::var(var) {
                c.push((Path::new(&base).join(r"Microsoft\Edge\Application\msedge.exe"), "Microsoft Edge"));
            }
        }
        for var in ["LOCALAPPDATA", "ProgramFiles", "ProgramFiles(x86)"] {
            if let Ok(base) = std::env::var(var) {
                c.push((Path::new(&base).join(r"Google\Chrome\Application\chrome.exe"), "Google Chrome"));
            }
        }
    } else if cfg!(target_os = "macos") {
        let home = std::env::var("HOME").unwrap_or_default();
        for root in ["/Applications".to_string(), format!("{home}/Applications")] {
            c.push((Path::new(&root).join("Google Chrome.app/Contents/MacOS/Google Chrome"), "Google Chrome"));
            c.push((Path::new(&root).join("Microsoft Edge.app/Contents/MacOS/Microsoft Edge"), "Microsoft Edge"));
            c.push((Path::new(&root).join("Chromium.app/Contents/MacOS/Chromium"), "Chromium"));
        }
    } else {
        for (p, n) in [
            ("/usr/bin/microsoft-edge", "Microsoft Edge"),
            ("/usr/bin/google-chrome", "Google Chrome"),
            ("/usr/bin/chromium", "Chromium"),
            ("/usr/bin/chromium-browser", "Chromium"),
        ] {
            c.push((p.into(), n));
        }
    }
    c.into_iter().find(|(p, _)| p.is_file())
}

/// Headless print to PDF. Own profile folder: works while the user's browser is open.
fn browser(input: &Path, output: &Path, work: &Path) -> AppResult<String> {
    let (exe, name) =
        find_browser().ok_or_else(|| AppError::new("Edge·Chrome 브라우저를 찾을 수 없습니다.", "not installed: browser"))?;
    let mut cmd = Command::new(exe);
    cmd.args([
        "--headless",
        "--disable-gpu",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-extensions",
        "--disable-sync",
        "--no-pdf-header-footer",
        "--print-to-pdf-no-header",
        "--run-all-compositor-stages-before-draw",
        "--virtual-time-budget=5000",
    ])
    .arg(format!("--user-data-dir={}", work.join("browser-profile").display()))
    .arg(format!("--print-to-pdf={}", output.display()))
    .arg(file_url(input));
    let r = run(cmd, name)?;
    if output.is_file() {
        return Ok(name.to_string());
    }
    Err(AppError::new(format!("{name}로 HTML을 PDF로 바꾸지 못했습니다."), format!("{} {}", r.stdout, r.stderr)))
}

// ---------------------------------------------------------------------------------------
// MS Office

#[cfg(windows)]
fn office(kind: DocKind, input: &Path, output: &Path) -> AppResult<()> {
    use base64::Engine as _;
    // Paths travel in environment variables: no quoting / encoding issues.
    // An Office instance the user already has open is never closed: Quit only when we
    // were the ones who started it (no documents were open before).
    let body = match kind {
        DocKind::Word | DocKind::Html => r#"
$app = New-Object -ComObject Word.Application
$own = ($app.Documents.Count -eq 0)
try {
  $app.DisplayAlerts = 0
  try { $app.AutomationSecurity = 3 } catch {}
  $doc = $app.Documents.Open($in, $false, $true, $false, 'dsign-no-password')
  try { $doc.ExportAsFixedFormat($out, 17) } finally { $doc.Close(0) }
} finally {
  if ($own -and $app.Documents.Count -eq 0) { $app.Quit(0) }
  [void][Runtime.InteropServices.Marshal]::ReleaseComObject($app)
}"#,
        DocKind::Excel => r#"
$app = New-Object -ComObject Excel.Application
$own = ($app.Workbooks.Count -eq 0)
try {
  $app.DisplayAlerts = $false
  $app.AskToUpdateLinks = $false
  try { $app.AutomationSecurity = 3 } catch {}
  $wb = $app.Workbooks.Open($in, 0, $true, [Type]::Missing, 'dsign-no-password')
  try { $wb.ExportAsFixedFormat(0, $out) } finally { $wb.Close($false) }
} finally {
  if ($own -and $app.Workbooks.Count -eq 0) { $app.Quit() }
  [void][Runtime.InteropServices.Marshal]::ReleaseComObject($app)
}"#,
        DocKind::PowerPoint => r#"
$app = New-Object -ComObject PowerPoint.Application
$own = ($app.Presentations.Count -eq 0)
try {
  try { $app.AutomationSecurity = 3 } catch {}
  $p = $app.Presentations.Open($in, -1, 0, 0)
  try { $p.SaveAs($out, 32) } finally { $p.Close() }
} finally {
  if ($own -and $app.Presentations.Count -eq 0) { $app.Quit() }
  [void][Runtime.InteropServices.Marshal]::ReleaseComObject($app)
}"#,
        DocKind::Pdf => return Ok(()),
    };
    let script = format!(
        "$ErrorActionPreference = 'Stop'\n[Console]::OutputEncoding = [Text.Encoding]::UTF8\n\
         $in = $env:DSIGN_IN; $out = $env:DSIGN_OUT\n\
         try {{ {body} }} catch {{ Write-Output ('DSIGN_ERR:' + $_.Exception.HResult + ':' + $_.Exception.Message); exit 2 }}"
    );
    let utf16: Vec<u8> = script.encode_utf16().flat_map(u16::to_le_bytes).collect();
    let encoded = base64::engine::general_purpose::STANDARD.encode(utf16);
    let mut cmd = Command::new("powershell.exe");
    cmd.args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", &encoded])
        .env("DSIGN_IN", input)
        .env("DSIGN_OUT", output);
    let app = kind.office_app();
    let r = run(cmd, "PowerShell")?;
    if r.success && output.is_file() {
        return Ok(());
    }
    let text = format!("{} {}", r.stdout, r.stderr);
    // REGDB_E_CLASSNOTREG: Office (that app) is not installed.
    if text.contains("80040154") || text.contains("-2147221164") {
        return Err(AppError::new(format!("MS {app} 프로그램이 설치되어 있지 않습니다."), format!("not installed: {app}")));
    }
    if text.contains("password") || text.contains("암호") {
        return Err(AppError::new("암호가 걸린 문서입니다. 암호를 풀고 저장한 뒤 다시 여세요.", text));
    }
    Err(AppError::new(format!("MS {app}로 PDF 변환에 실패했습니다."), text))
}

#[cfg(target_os = "macos")]
fn office(kind: DocKind, input: &Path, output: &Path) -> AppResult<()> {
    let app = kind.office_app();
    let bundle = format!("/Applications/Microsoft {app}.app");
    if !Path::new(&bundle).is_dir() {
        return Err(AppError::new(format!("MS {app} 프로그램이 설치되어 있지 않습니다."), format!("not installed: {app}")));
    }
    let body = match kind {
        DocKind::Word | DocKind::Html => {
            r#"tell application "Microsoft Word"
  open (POSIX file inPath)
  set theDoc to active document
  save as theDoc file name outHfs file format format PDF
  close theDoc saving no
  if not wasRunning then quit saving no
end tell"#
        }
        DocKind::Excel => {
            r#"tell application "Microsoft Excel"
  open (POSIX file inPath)
  set theBook to active workbook
  save theBook in outHfs as PDF file format
  close theBook saving no
  if not wasRunning then quit saving no
end tell"#
        }
        DocKind::PowerPoint => {
            r#"tell application "Microsoft PowerPoint"
  open (POSIX file inPath)
  set thePres to active presentation
  save thePres in outHfs as save as PDF
  close thePres
  if not wasRunning then quit
end tell"#
        }
        DocKind::Pdf => return Ok(()),
    };
    let script = format!(
        "on run argv\nset inPath to item 1 of argv\nset outHfs to (POSIX file (item 2 of argv)) as text\n\
         set wasRunning to application \"Microsoft {app}\" is running\n{body}\nend run\n"
    );
    let mut cmd = Command::new("osascript");
    cmd.arg("-e").arg(script).arg(input).arg(output);
    let r = run(cmd, &format!("MS {app}"))?;
    if r.success && output.is_file() {
        return Ok(());
    }
    Err(AppError::new(
        format!("MS {app}로 PDF 변환에 실패했습니다. {app}에 파일 접근 권한을 허용했는지 확인하세요."),
        format!("{} {}", r.stdout, r.stderr),
    ))
}

#[cfg(not(any(windows, target_os = "macos")))]
fn office(kind: DocKind, _input: &Path, _output: &Path) -> AppResult<()> {
    let app = kind.office_app();
    Err(AppError::new(format!("MS {app} 프로그램이 설치되어 있지 않습니다."), format!("not installed: {app}")))
}

/// What the settings screen shows.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineInfo {
    pub libreoffice: Option<String>,
    pub browser: Option<String>,
    pub office_hint: &'static str,
}

pub fn engine_info() -> EngineInfo {
    EngineInfo {
        libreoffice: find_soffice().map(|p| p.display().to_string()),
        browser: find_browser().map(|(_, n)| n.to_string()),
        office_hint: if cfg!(windows) {
            "설치된 Word·Excel·PowerPoint를 화면 없이 실행해 PDF로 저장합니다."
        } else if cfg!(target_os = "macos") {
            "Word·Excel·PowerPoint for Mac을 AppleScript로 실행합니다. 처음에 파일 접근 허용 창이 뜰 수 있습니다."
        } else {
            "이 OS에서는 지원하지 않습니다."
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kinds() {
        assert_eq!(doc_kind(Path::new("a/점검표.DOCX")), Some(DocKind::Word));
        assert_eq!(doc_kind(Path::new("x.xlsx")), Some(DocKind::Excel));
        assert_eq!(doc_kind(Path::new("x.pdf")), Some(DocKind::Pdf));
        assert_eq!(doc_kind(Path::new("메일.HTM")), Some(DocKind::Html));
        assert_eq!(doc_kind(Path::new("x.mhtml")), Some(DocKind::Html));
        assert_eq!(doc_kind(Path::new("x.hwp")), None);
        assert!(unsupported_message(Path::new("x.hwp")).contains("한글"));
    }

    #[test]
    fn html_prepare() {
        let p = Path::new("/mail/점검/a.html");
        let out = String::from_utf8(prepare_html(b"<!DOCTYPE html><HTML><Head><title>x</title></head><img src=a.png>", p)).unwrap();
        assert!(out.starts_with("<!DOCTYPE html><HTML><Head><base href=\"file:///mail/%EC%A0%90%EA%B2%80/\"><style>@page"), "{out}");
        let out = String::from_utf8(prepare_html(b"<header>x</header>", p)).unwrap();
        assert!(out.starts_with("<base"), "<header> is not <head>: {out}");
        let out = String::from_utf8(prepare_html(b"<head><base href='http://x/'></head>", p)).unwrap();
        assert!(!out.contains("file:///"), "existing <base> kept: {out}");
    }

    #[test]
    fn urls() {
        assert_eq!(file_url(Path::new("/tmp/a b")), "file:///tmp/a%20b");
        assert_eq!(file_url(Path::new(r"C:\Users\홍\x")), "file:///C:/Users/%ED%99%8D/x");
    }

    #[test]
    fn pdf_passthrough_and_missing() {
        let dir = std::env::temp_dir().join(format!("dsign-conv-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let pdf = dir.join("a.pdf");
        std::fs::write(&pdf, b"%PDF-1.4").unwrap();
        let c = to_pdf(&pdf, &dir, Engine::Auto).unwrap();
        assert_eq!(c.pdf, pdf);
        assert!(c.engine.is_none());
        assert!(to_pdf(&dir.join("none.docx"), &dir, Engine::Auto).is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// Real conversion through the installed Edge / Chrome (skipped when there is none).
    #[test]
    fn html_through_browser() {
        if find_browser().is_none() {
            eprintln!("no browser: skipped");
            return;
        }
        let dir = std::env::temp_dir().join(format!("dsign-html-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        // Relative image: must resolve because HTML is read in place.
        let png = {
            let img = image::RgbaImage::from_pixel(20, 20, image::Rgba([255, 0, 0, 255]));
            let mut c = std::io::Cursor::new(Vec::new());
            img.write_to(&mut c, image::ImageFormat::Png).unwrap();
            c.into_inner()
        };
        std::fs::write(dir.join("sub/logo.png"), png).unwrap();
        let html = dir.join("IT 정기점검 결과.html");
        std::fs::write(
            &html,
            "<!doctype html><meta charset=utf-8><h1>IT 정기점검 결과</h1><img src='sub/logo.png'><table border=1><tr><td>서버</td><td>정상</td></tr></table>",
        )
        .unwrap();
        let c = to_pdf(&html, &dir.join("cache"), Engine::Auto).unwrap();
        assert!(c.engine.as_deref().is_some_and(|e| e.contains("Chrome") || e.contains("Edge") || e.contains("Chromium")));
        let doc = lopdf::Document::load(&c.pdf).unwrap();
        let pages = doc.get_pages();
        let page = doc.get_dictionary(pages[&1]).unwrap();
        let mb = page.get(b"MediaBox").unwrap().as_array().unwrap();
        let w = mb[2].as_float().unwrap() - mb[0].as_float().unwrap();
        assert!((w - 595.0).abs() < 2.0, "A4 width, got {w}");
        // Image beside the HTML file was found (an image XObject exists).
        let has_image = doc.objects.values().any(|o| {
            o.as_stream().is_ok_and(|s| s.dict.get(b"Subtype").is_ok_and(|v| v.as_name().is_ok_and(|n| n == b"Image")))
        });
        assert!(has_image, "relative image missing");
        // Second open hits the cache.
        let again = to_pdf(&html, &dir.join("cache"), Engine::Auto).unwrap();
        assert_eq!(again.pdf, c.pdf);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
