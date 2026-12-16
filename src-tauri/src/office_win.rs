//! MS Office -> PDF on Windows through COM automation, called directly from Rust
//! (IDispatch late binding, the same calls a VBA macro makes).
//!
//! No PowerShell, VBScript or other script host is started: company PCs often block
//! those by policy (AppLocker, execution policy, EDR rules on `-EncodedCommand`).
//!
//! An Office instance the user already has open is never closed: `Quit` only when no
//! documents were open before we started and none are open after.

use std::mem::ManuallyDrop;
use std::os::windows::ffi::OsStrExt;
use std::path::Path;
use std::sync::mpsc;
use std::time::Duration;

use windows::Win32::Foundation::DISP_E_PARAMNOTFOUND;
use windows::Win32::System::Com::{
    CLSCTX_LOCAL_SERVER, CLSIDFromProgID, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx, CoUninitialize,
    DISPATCH_FLAGS, DISPATCH_METHOD, DISPATCH_PROPERTYGET, DISPATCH_PROPERTYPUT, DISPPARAMS, EXCEPINFO, IDispatch,
};
use windows::Win32::System::Ole::DISPID_PROPERTYPUT;
use windows::Win32::System::Variant::{VARIANT, VARIANT_0, VARIANT_0_0, VARIANT_0_0_0, VT_BSTR, VT_ERROR};
use windows::core::{BSTR, GUID, HSTRING, PCWSTR};

use crate::error::{AppError, AppResult};

const LOCALE_USER_DEFAULT: u32 = 0x0400;
// HRESULTs that mean "this Office program is not installed / not registered".
const CO_E_CLASSSTRING: i32 = 0x8004_01F3_u32 as i32;
const REGDB_E_CLASSNOTREG: i32 = 0x8004_0154_u32 as i32;
// The COM server (Office) could not be started.
const CO_E_SERVER_EXEC_FAILURE: i32 = 0x8008_0005_u32 as i32;

#[derive(Clone, Copy, Debug)]
pub enum App {
    Word,
    Excel,
    PowerPoint,
}

impl App {
    fn prog_id(self) -> &'static str {
        match self {
            App::Word => "Word.Application",
            App::Excel => "Excel.Application",
            App::PowerPoint => "PowerPoint.Application",
        }
    }
    fn name(self) -> &'static str {
        match self {
            App::Word => "Word",
            App::Excel => "Excel",
            App::PowerPoint => "PowerPoint",
        }
    }
}

/// Convert `input` to `output` (PDF) with the given Office program.
/// Runs on its own STA thread; gives up after `timeout` (e.g. a dialog Office shows).
pub fn export_pdf(app: App, input: &Path, output: &Path, timeout: Duration) -> AppResult<()> {
    let (tx, rx) = mpsc::channel();
    let (i, o) = (input.to_path_buf(), output.to_path_buf());
    std::thread::Builder::new()
        .name("dsign-office".into())
        .spawn(move || {
            let _ = tx.send(run(app, &i, &o));
        })
        .map_err(|e| AppError::new("변환 작업을 시작할 수 없습니다.", e))?;
    let name = app.name();
    let result = match rx.recv_timeout(timeout) {
        Ok(r) => r,
        Err(_) => {
            return Err(AppError::new(
                format!(
                    "MS {name} 변환이 {}초 안에 끝나지 않아 중단했습니다. 작업 표시줄에 {name} 확인 창이 떠 있는지 확인하세요.",
                    timeout.as_secs()
                ),
                "timeout",
            ));
        }
    };
    result.map_err(|e| {
        if e.hr == CO_E_CLASSSTRING || e.hr == REGDB_E_CLASSNOTREG {
            AppError::new(format!("MS {name} 프로그램이 설치되어 있지 않습니다."), format!("not installed: {name} ({e})"))
        } else if e.hr == CO_E_SERVER_EXEC_FAILURE {
            AppError::new(
                format!("MS {name}을(를) 시작할 수 없습니다. {name}을(를) 한 번 직접 실행해 라이선스·첫 실행 창을 닫은 뒤 다시 시도하세요."),
                e,
            )
        } else if e.msg.contains("password") || e.msg.contains("암호") {
            AppError::new("암호가 걸린 문서입니다. 암호를 풀고 저장한 뒤 다시 여세요.", e)
        } else {
            AppError::new(format!("MS {name}로 PDF 변환에 실패했습니다."), e)
        }
    })
}

// ---------------------------------------------------------------------------------------

#[derive(Debug)]
struct ComError {
    hr: i32,
    msg: String,
}

impl std::fmt::Display for ComError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "0x{:08X} {}", self.hr as u32, self.msg)
    }
}

impl ComError {
    fn from_win(e: windows::core::Error, what: &str) -> Self {
        Self { hr: e.code().0, msg: format!("{what}: {}", e.message()) }
    }
}

type ComResult<T> = Result<T, ComError>;

/// CoInitializeEx / CoUninitialize for this thread. Declared first, dropped last.
struct ComApartment;

impl ComApartment {
    fn enter() -> ComResult<Self> {
        unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }
            .ok()
            .map_err(|e| ComError::from_win(e, "CoInitializeEx"))?;
        Ok(Self)
    }
}

impl Drop for ComApartment {
    fn drop(&mut self) {
        unsafe { CoUninitialize() };
    }
}

/// An automation object (late bound).
struct Obj(IDispatch);

impl Obj {
    fn create(prog_id: &str) -> ComResult<Self> {
        let clsid = unsafe { CLSIDFromProgID(&HSTRING::from(prog_id)) }.map_err(|e| ComError::from_win(e, prog_id))?;
        let disp: IDispatch =
            unsafe { CoCreateInstance(&clsid, None, CLSCTX_LOCAL_SERVER) }.map_err(|e| ComError::from_win(e, prog_id))?;
        Ok(Self(disp))
    }

    fn dispid(&self, name: &str) -> ComResult<i32> {
        let wide = HSTRING::from(name);
        let names = [PCWSTR(wide.as_ptr())];
        let mut id = 0i32;
        unsafe { self.0.GetIDsOfNames(&GUID::zeroed(), names.as_ptr(), 1, LOCALE_USER_DEFAULT, &mut id) }
            .map_err(|e| ComError::from_win(e, name))?;
        Ok(id)
    }

    fn invoke(&self, name: &str, flags: DISPATCH_FLAGS, mut args: Vec<VARIANT>) -> ComResult<VARIANT> {
        let id = self.dispid(name)?;
        args.reverse(); // IDispatch takes arguments last-to-first
        let mut put_id = DISPID_PROPERTYPUT;
        let is_put = flags == DISPATCH_PROPERTYPUT;
        let params = DISPPARAMS {
            rgvarg: if args.is_empty() { std::ptr::null_mut() } else { args.as_mut_ptr() },
            rgdispidNamedArgs: if is_put { &mut put_id } else { std::ptr::null_mut() },
            cArgs: args.len() as u32,
            cNamedArgs: u32::from(is_put),
        };
        let mut result = VARIANT::default();
        let mut excep = EXCEPINFO::default();
        let r = unsafe {
            self.0.Invoke(id, &GUID::zeroed(), LOCALE_USER_DEFAULT, flags, &params, Some(&mut result), Some(&mut excep), None)
        };
        // Take ownership of the strings Office may have filled in (frees them on drop).
        let source = unsafe { ManuallyDrop::take(&mut excep.bstrSource) };
        let description = unsafe { ManuallyDrop::take(&mut excep.bstrDescription) };
        let _help = unsafe { ManuallyDrop::take(&mut excep.bstrHelpFile) };
        match r {
            Ok(()) => Ok(result),
            Err(e) => {
                let hr = if excep.scode != 0 { excep.scode } else { e.code().0 };
                let mut msg = format!("{name}: {}", e.message());
                if !description.is_empty() {
                    msg = format!("{name}: {source} {description}");
                }
                Err(ComError { hr, msg })
            }
        }
    }

    fn call(&self, name: &str, args: Vec<VARIANT>) -> ComResult<VARIANT> {
        self.invoke(name, DISPATCH_METHOD | DISPATCH_PROPERTYGET, args)
    }

    fn call_obj(&self, name: &str, args: Vec<VARIANT>) -> ComResult<Obj> {
        let v = self.call(name, args)?;
        IDispatch::try_from(&v).map(Obj).map_err(|e| ComError::from_win(e, name))
    }

    fn get_obj(&self, name: &str) -> ComResult<Obj> {
        self.call_obj(name, Vec::new())
    }

    fn get_i32(&self, name: &str) -> ComResult<i32> {
        let v = self.invoke(name, DISPATCH_PROPERTYGET, Vec::new())?;
        i32::try_from(&v).map_err(|e| ComError::from_win(e, name))
    }

    fn get_string(&self, name: &str) -> ComResult<String> {
        let v = self.invoke(name, DISPATCH_PROPERTYGET, Vec::new())?;
        if v.vt() != VT_BSTR {
            return Ok(String::new());
        }
        Ok(unsafe { v.Anonymous.Anonymous.Anonymous.bstrVal.to_string() })
    }

    fn put(&self, name: &str, value: VARIANT) -> ComResult<()> {
        self.invoke(name, DISPATCH_PROPERTYPUT, vec![value]).map(|_| ())
    }
}

fn path_arg(p: &Path) -> VARIANT {
    let wide: Vec<u16> = p.as_os_str().encode_wide().collect();
    BSTR::from_wide(&wide).into()
}

/// An omitted optional argument.
fn missing() -> VARIANT {
    VARIANT {
        Anonymous: VARIANT_0 {
            Anonymous: ManuallyDrop::new(VARIANT_0_0 {
                vt: VT_ERROR,
                wReserved1: 0,
                wReserved2: 0,
                wReserved3: 0,
                Anonymous: VARIANT_0_0_0 { scode: DISP_E_PARAMNOTFOUND.0 },
            }),
        },
    }
}

fn run(app: App, input: &Path, output: &Path) -> ComResult<()> {
    let _apartment = ComApartment::enter()?;
    let office = Obj::create(app.prog_id())?;
    // Collection of open documents: Documents / Workbooks / Presentations.
    let docs = office.get_obj(match app {
        App::Word => "Documents",
        App::Excel => "Workbooks",
        App::PowerPoint => "Presentations",
    })?;
    let ours = docs.get_i32("Count")? == 0;
    let version = office.get_string("Version").unwrap_or_default();
    tracing::info!(app = app.name(), version, ours, input = %input.display(), "office conversion");

    let result = convert(app, &office, &docs, input, output)
        .map_err(|e| ComError { hr: e.hr, msg: format!("[{} {version}] {}", app.name(), e.msg) });

    if ours && docs.get_i32("Count").unwrap_or(1) == 0 {
        let _ = match app {
            App::Word => office.call("Quit", vec![0i32.into()]), // wdDoNotSaveChanges
            App::Excel | App::PowerPoint => office.call("Quit", Vec::new()),
        };
    }
    result
}

fn convert(app: App, office: &Obj, docs: &Obj, input: &Path, output: &Path) -> ComResult<()> {
    // msoAutomationSecurityForceDisable: never run macros of a received document.
    let _ = office.put("AutomationSecurity", 3i32.into());
    // A wrong (dummy) password makes a protected file fail instead of showing a prompt.
    const NO_PASSWORD: &str = "dsign-no-password";
    match app {
        App::Word => {
            let _ = office.put("DisplayAlerts", 0i32.into()); // wdAlertsNone
            // Open(FileName, ConfirmConversions, ReadOnly, AddToRecentFiles, PasswordDocument)
            let doc = docs.call_obj(
                "Open",
                vec![path_arg(input), false.into(), true.into(), false.into(), NO_PASSWORD.into()],
            )?;
            // ExportAsFixedFormat(OutputFileName, wdExportFormatPDF); some installs (old
            // add-ins, policies) refuse it while SaveAs2(FileName, wdFormatPDF) still works.
            let r = doc
                .call("ExportAsFixedFormat", vec![path_arg(output), 17i32.into()])
                .map(|_| ())
                .or_else(|first| {
                    tracing::warn!(error = %first, "ExportAsFixedFormat failed, trying SaveAs2");
                    doc.call("SaveAs2", vec![path_arg(output), 17i32.into()])
                        .map(|_| ())
                        .map_err(|second| ComError { hr: first.hr, msg: format!("{} / {}", first.msg, second.msg) })
                });
            let _ = doc.call("Close", vec![0i32.into()]);
            r
        }
        App::Excel => {
            let _ = office.put("DisplayAlerts", false.into());
            let _ = office.put("AskToUpdateLinks", false.into());
            // Open(Filename, UpdateLinks, ReadOnly, Format, Password)
            let wb = docs.call_obj(
                "Open",
                vec![path_arg(input), 0i32.into(), true.into(), missing(), NO_PASSWORD.into()],
            )?;
            let r = wb.call("ExportAsFixedFormat", vec![0i32.into(), path_arg(output)]); // xlTypePDF
            let _ = wb.call("Close", vec![false.into()]);
            r.map(|_| ())
        }
        App::PowerPoint => {
            // Open(FileName, ReadOnly, Untitled, WithWindow) — MsoTriState: -1 true, 0 false
            let p = docs.call_obj("Open", vec![path_arg(input), (-1i32).into(), 0i32.into(), 0i32.into()])?;
            let r = p.call("SaveAs", vec![path_arg(output), 32i32.into()]); // ppSaveAsPDF
            let _ = p.call("Close", Vec::new());
            r.map(|_| ())
        }
    }
}
