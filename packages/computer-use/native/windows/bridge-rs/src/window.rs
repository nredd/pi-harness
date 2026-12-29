//! Window discovery on Windows.
//!
//! On Windows this module enumerates top-level visible windows, extracts
//! metadata (title, PID, process name, bounds, focus state), classifies
//! known browsers, and returns the results with window refs scoped to a
//! fresh state ID.
//!
//! On non-Windows platforms all entry points return a deterministic
//! `unsupported_platform` error.

use serde_json::Value;
#[cfg(windows)]
use std::collections::{HashMap, VecDeque};
#[cfg(windows)]
use std::sync::atomic::{AtomicU64, Ordering};
#[cfg(windows)]
use std::sync::{Mutex, OnceLock};

use crate::error::{ErrorCode, ProtocolError};
use crate::refs::RefStore;

#[cfg(windows)]
use crate::refs::NativeHandle;
#[cfg(any(windows, test))]
use crate::state::StateId;
#[cfg(any(windows, test))]
use serde_json::json;

// ---------------------------------------------------------------------------
// Browser classification  (cross-platform)
// ---------------------------------------------------------------------------

/// Classify a process name as one of the known browser families.
///
/// Returns `(is_browser, browser_family)` where `browser_family` is one of
/// `"chrome"`, `"edge"`, `"brave"`, or `None`.
///
/// Matching is case-insensitive and strips the `.exe` suffix when present.
pub fn classify_browser(process_name: &str) -> (bool, Option<&'static str>) {
    // Example inputs:  "chrome.exe", "msedge.exe", "NOTEPAD.EXE", "firefox"
    let lower = process_name.to_lowercase();
    let stem = lower.strip_suffix(".exe").unwrap_or(&lower);
    match stem {
        "chrome" | "chromium" => (true, Some("chrome")),
        "msedge" | "edge" => (true, Some("edge")),
        "brave" | "brave-browser" => (true, Some("brave")),
        "firefox" => (true, Some("firefox")),
        "vivaldi" => (true, Some("vivaldi")),
        "opera" | "opera_gx" => (true, Some("opera")),
        _ => (false, None),
    }
}

// ---------------------------------------------------------------------------
// Window enumeration
// ---------------------------------------------------------------------------

/// Enumerate visible top-level windows and return a JSON response value.
///
/// On non-Windows this always returns `UnsupportedPlatform`.
/// On Windows it enumerates visible top-level windows, inserts their native
/// handles into `store`, and returns a fresh stateId along with per-window
/// metadata.
///
/// If `filter_pid` is `Some(pid)`, only windows belonging to the given
/// process are returned. When `filter_pid` is `None`, all visible windows
/// are enumerated (used by the TypeScript `listApps` fallback).
pub fn list_windows(store: &mut RefStore, filter_pid: Option<u64>) -> Result<Value, ProtocolError> {
    #[cfg(not(windows))]
    {
        let _ = store; // unused on non-Windows
        let _ = filter_pid;
        Err(ProtocolError::new(
            "Window discovery is only supported on Windows",
            ErrorCode::UnsupportedPlatform,
        ))
    }

    #[cfg(windows)]
    {
        list_windows_impl(store, filter_pid)
    }
}

// ---------------------------------------------------------------------------
// Windows-specific implementation
// ---------------------------------------------------------------------------

#[cfg(windows)]
use std::thread;
#[cfg(windows)]
use windows::core::PWSTR;
#[cfg(windows)]
use windows::Win32::Foundation::{
    CloseHandle, BOOL, ERROR_INSUFFICIENT_BUFFER, HANDLE, HWND, LPARAM, RECT, TRUE,
};
#[cfg(windows)]
use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED};
#[cfg(windows)]
use windows::Win32::System::Threading::{
    OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION,
};
#[cfg(windows)]
use windows::Win32::UI::Accessibility::{SetWinEventHook, HWINEVENTHOOK};
#[cfg(windows)]
use windows::Win32::UI::HiDpi::GetDpiForWindow;
#[cfg(windows)]
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetAncestor, GetClassNameW, GetForegroundWindow, GetGUIThreadInfo, GetMessageW,
    GetPropW, GetWindow, GetWindowLongPtrW, GetWindowRect, GetWindowTextW,
    GetWindowThreadProcessId, IsIconic, IsWindow, IsWindowVisible, SetForegroundWindow, SetPropW,
    EVENT_OBJECT_CREATE, EVENT_OBJECT_DESTROY, EVENT_OBJECT_HIDE, EVENT_SYSTEM_FOREGROUND, GA_ROOT,
    GUITHREADINFO, GWL_EXSTYLE, GWL_STYLE, GW_OWNER, MSG, WINEVENT_OUTOFCONTEXT,
    WS_EX_DLGMODALFRAME,
};

#[cfg(windows)]
const ROOT_EVENT_CAPACITY: usize = 256;

#[cfg(windows)]
#[derive(Clone)]
struct JournalEvent {
    sequence: u64,
    pid: u64,
    payload: Value,
}

#[cfg(windows)]
#[derive(Default)]
struct RootEventJournal {
    events: VecDeque<JournalEvent>,
    roots: HashMap<isize, Value>,
}

#[cfg(windows)]
fn event_journal() -> &'static Mutex<RootEventJournal> {
    static JOURNAL: OnceLock<Mutex<RootEventJournal>> = OnceLock::new();
    JOURNAL.get_or_init(|| Mutex::new(RootEventJournal::default()))
}

#[cfg(windows)]
fn event_sequence() -> &'static AtomicU64 {
    static SEQUENCE: AtomicU64 = AtomicU64::new(0);
    &SEQUENCE
}

/// Start the WinEvent message pump used as an acceleration and transient-root
/// journal. Final root snapshots remain authoritative.
pub fn start_root_event_journal() {
    #[cfg(windows)]
    std::thread::spawn(|| unsafe {
        let foreground = SetWinEventHook(
            EVENT_SYSTEM_FOREGROUND,
            EVENT_SYSTEM_FOREGROUND,
            None,
            Some(root_event_callback),
            0,
            0,
            WINEVENT_OUTOFCONTEXT,
        );
        let objects = SetWinEventHook(
            EVENT_OBJECT_CREATE,
            EVENT_OBJECT_HIDE,
            None,
            Some(root_event_callback),
            0,
            0,
            WINEVENT_OUTOFCONTEXT,
        );
        if foreground.is_invalid() && objects.is_invalid() {
            return;
        }
        let mut message = MSG::default();
        while GetMessageW(&mut message, None, 0, 0).as_bool() {}
    });
}

pub fn root_event_cursor() -> u64 {
    #[cfg(windows)]
    {
        event_sequence().load(Ordering::Acquire)
    }
    #[cfg(not(windows))]
    {
        0
    }
}

pub fn root_events_since(cursor: u64, pid: u64) -> Vec<Value> {
    #[cfg(windows)]
    {
        event_journal()
            .lock()
            .map(|journal| {
                journal
                    .events
                    .iter()
                    .filter(|event| event.sequence > cursor && event.pid == pid)
                    .map(|event| event.payload.clone())
                    .collect()
            })
            .unwrap_or_default()
    }
    #[cfg(not(windows))]
    {
        let _ = (cursor, pid);
        Vec::new()
    }
}

#[cfg(windows)]
unsafe extern "system" fn root_event_callback(
    _hook: HWINEVENTHOOK,
    event: u32,
    hwnd: HWND,
    object_id: i32,
    child_id: i32,
    _thread: u32,
    _time: u32,
) {
    if hwnd.0.is_null() || (event != EVENT_SYSTEM_FOREGROUND && (object_id != 0 || child_id != 0)) {
        return;
    }
    if event != EVENT_OBJECT_DESTROY && GetAncestor(hwnd, GA_ROOT) != hwnd {
        return;
    }
    let mut pid = 0u32;
    GetWindowThreadProcessId(hwnd, Some(&mut pid));
    if pid == 0 {
        return;
    }
    let raw = hwnd.0 as isize;
    let mut journal = match event_journal().lock() {
        Ok(journal) => journal,
        Err(_) => return,
    };
    let change = match event {
        EVENT_OBJECT_DESTROY | EVENT_OBJECT_HIDE => "closed",
        EVENT_SYSTEM_FOREGROUND => "focused",
        _ => "appeared",
    };
    let root = if change == "closed" {
        journal.roots.remove(&raw).unwrap_or_else(|| {
            json!({
                "kind": "window", "title": "", "pid": pid, "windowId": raw
            })
        })
    } else {
        let root = event_root_payload(hwnd, pid);
        journal.roots.insert(raw, root.clone());
        root
    };
    let sequence = event_sequence().fetch_add(1, Ordering::AcqRel) + 1;
    let payload = json!({
        "change": change,
        "kind": root.get("kind").and_then(Value::as_str).unwrap_or("window"),
        "title": root.get("title").and_then(Value::as_str).unwrap_or(""),
        "pid": pid,
        "isModal": root.get("isModal").and_then(Value::as_bool).unwrap_or(false),
        "metadata": root.get("metadata").cloned().unwrap_or_else(|| json!({}))
    });
    journal.events.push_back(JournalEvent {
        sequence,
        pid: u64::from(pid),
        payload,
    });
    while journal.events.len() > ROOT_EVENT_CAPACITY {
        journal.events.pop_front();
    }
}

/// Whether a window of this class and extended style is a dialog.
#[cfg(windows)]
fn is_dialog(class: &str, ex_style: u32) -> bool {
    class == "#32770" || ex_style & WS_EX_DLGMODALFRAME.0 != 0
}

#[cfg(windows)]
unsafe fn event_root_payload(hwnd: HWND, pid: u32) -> Value {
    let class_name = get_window_class(hwnd);
    let title = get_window_title(hwnd);
    let owner = GetWindow(hwnd, GW_OWNER).ok();
    let kind = if class_name == "#32768" {
        "menu"
    } else if class_name == "#32770" {
        "dialog"
    } else if owner.map(|owner| !owner.0.is_null()).unwrap_or(false) {
        "popover"
    } else {
        "window"
    };
    let ex_style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32;
    json!({
        "kind": kind,
        "title": title,
        "pid": pid,
        "windowId": hwnd.0 as isize,
        "isModal": is_dialog(&class_name, ex_style),
        "metadata": { "className": class_name, "exStyle": ex_style }
    })
}

#[cfg(windows)]
unsafe extern "system" fn enum_windows_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
    let handles = &mut *(lparam.0 as *mut Vec<HWND>);
    handles.push(hwnd);
    TRUE
}

#[cfg(windows)]
unsafe fn get_window_title(hwnd: HWND) -> String {
    let mut buf = [0u16; 512];
    let len = GetWindowTextW(hwnd, &mut buf);
    if len > 0 {
        String::from_utf16_lossy(&buf[..len as usize])
    } else {
        String::new()
    }
}

#[cfg(windows)]
unsafe fn get_window_class(hwnd: HWND) -> String {
    let mut buf = [0u16; 256];
    let len = GetClassNameW(hwnd, &mut buf);
    if len > 0 {
        String::from_utf16_lossy(&buf[..len as usize])
    } else {
        String::new()
    }
}

#[cfg(any(windows, test))]
enum QueryError {
    InsufficientBuffer,
    Unavailable,
}

/// Read the UTF-16 image path with at most one bounded retry. Length excludes the NUL.
#[cfg(any(windows, test))]
fn query_process_path(
    mut query: impl FnMut(&mut [u16]) -> Result<usize, QueryError>,
) -> Option<String> {
    let mut initial = [0u16; 260];
    match query(&mut initial) {
        Ok(len) => String::from_utf16(initial.get(..len)?).ok(),
        Err(QueryError::InsufficientBuffer) => {
            let mut extended = vec![0u16; 32_767];
            let len = query(&mut extended).ok()?;
            String::from_utf16(extended.get(..len)?).ok()
        }
        Err(QueryError::Unavailable) => None,
    }
}

#[cfg(windows)]
unsafe fn get_process_name_by_pid(pid: u32) -> String {
    let handle = match OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) {
        Ok(handle) => handle,
        Err(_) => return String::new(),
    };

    let path = query_process_path(|buf| {
        let mut size = buf.len() as u32;
        // SAFETY: the handle stays open and buf is writable for size UTF-16 units.
        // On success the API returns the length excluding the NUL; the caller checks it.
        let result = unsafe {
            QueryFullProcessImageNameW(
                handle,
                Default::default(),
                PWSTR(buf.as_mut_ptr()),
                &mut size,
            )
        };
        match result {
            Ok(()) => Ok(size as usize),
            Err(err)
                if err.code()
                    == windows::core::HRESULT::from_win32(ERROR_INSUFFICIENT_BUFFER.0) =>
            {
                Err(QueryError::InsufficientBuffer)
            }
            Err(_) => Err(QueryError::Unavailable),
        }
    });
    let _ = CloseHandle(handle);

    let full_path = path.unwrap_or_default();
    std::path::Path::new(&full_path)
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or(full_path)
}

#[cfg(windows)]
unsafe fn get_window_bounds_json(hwnd: HWND) -> Result<Value, ()> {
    let mut rect = RECT::default();
    if GetWindowRect(hwnd, &mut rect).is_err() {
        return Err(());
    }
    Ok(json!({
        "x": rect.left,
        "y": rect.top,
        "width": rect.right - rect.left,
        "height": rect.bottom - rect.top,
    }))
}

/// Why a visible window puts nothing on screen.
#[cfg(any(windows, test))]
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
enum NotDrawn {
    /// DWM does not compose the window.
    Cloaked,
    /// The window's measured bounds are empty.
    ZeroArea,
}

/// Classify a window from its `DWMWA_CLOAKED` value and measured bounds. Minimized
/// windows never qualify, and unread bounds prove no area.
#[cfg(any(windows, test))]
fn not_drawn(cloaked: u32, minimized: bool, bounds: Option<&Value>) -> Option<NotDrawn> {
    if minimized {
        return None;
    }
    if cloaked != 0 {
        return Some(NotDrawn::Cloaked);
    }
    let empty = |side: &str| {
        bounds
            .and_then(|bounds| bounds.get(side))
            .and_then(Value::as_i64)
            .is_some_and(|length| length <= 0)
    };
    (empty("width") || empty("height")).then_some(NotDrawn::ZeroArea)
}

/// Read the DWM cloak reason of `hwnd`; zero when it is not cloaked or the query fails,
/// so a window is only ever marked on evidence.
#[cfg(windows)]
unsafe fn cloak_state(hwnd: HWND) -> u32 {
    let mut cloaked = 0u32;
    // SAFETY: the attribute is a DWORD written into a local of exactly that size.
    let queried = DwmGetWindowAttribute(
        hwnd,
        DWMWA_CLOAKED,
        std::ptr::addr_of_mut!(cloaked).cast(),
        std::mem::size_of::<u32>() as u32,
    );
    if queried.is_ok() {
        cloaked
    } else {
        0
    }
}

#[cfg(any(windows, test))]
#[derive(Debug, PartialEq)]
struct WindowEnumeration {
    windows: Vec<Value>,
    complete: bool,
}

#[cfg(any(windows, test))]
#[derive(Debug, PartialEq)]
enum WindowRead {
    Entry { value: Value, complete: bool },
    Closed,
}

#[cfg(any(windows, test))]
fn enumerate_windows_with<H: Copy>(
    hwnds: &[H],
    filter_pid: Option<u64>,
    mut is_visible: impl FnMut(H) -> bool,
    mut is_live: impl FnMut(H) -> bool,
    mut thread_pid: impl FnMut(H) -> Option<u64>,
    mut read_window: impl FnMut(H, u64, usize) -> WindowRead,
) -> WindowEnumeration {
    let mut windows = Vec::new();
    let mut complete = true;
    for &hwnd in hwnds {
        if !is_visible(hwnd) {
            continue;
        }
        let Some(pid) = thread_pid(hwnd) else {
            // A still-live visible window whose PID could not be read may belong
            // to the requested PID; only a closed window is safely omitted.
            if is_live(hwnd) {
                complete = false;
            }
            continue;
        };
        if let Some(requested_pid) = filter_pid {
            if pid != requested_pid {
                continue;
            }
        }
        match read_window(hwnd, pid, windows.len()) {
            WindowRead::Entry {
                value,
                complete: entry_complete,
            } => {
                if !entry_complete {
                    complete = false;
                }
                windows.push(value);
            }
            WindowRead::Closed => {}
        }
    }
    WindowEnumeration { windows, complete }
}

#[cfg(windows)]
unsafe fn mark_live_incomplete(hwnd: HWND, entry_complete: &mut bool) -> bool {
    if !IsWindow(hwnd).as_bool() {
        return false;
    }
    *entry_complete = false;
    true
}

#[cfg(windows)]
unsafe fn read_listed_window(
    store: &mut RefStore,
    hwnd: HWND,
    pid: u64,
    z_order: usize,
    foreground: HWND,
) -> WindowRead {
    let mut entry_complete = true;
    let title = get_window_title(hwnd);
    let process_name = u32::try_from(pid)
        .ok()
        .map(|pid32| get_process_name_by_pid(pid32))
        .unwrap_or_default();
    if process_name.is_empty() && !mark_live_incomplete(hwnd, &mut entry_complete) {
        return WindowRead::Closed;
    }
    let measured = get_window_bounds_json(hwnd);
    let is_minimized = IsIconic(hwnd).as_bool();
    let not_drawn = not_drawn(cloak_state(hwnd), is_minimized, measured.as_ref().ok());
    let bounds = match measured {
        Ok(bounds) => bounds,
        Err(()) => {
            if !mark_live_incomplete(hwnd, &mut entry_complete) {
                return WindowRead::Closed;
            }
            json!({ "x": 0, "y": 0, "width": 0, "height": 0 })
        }
    };
    let class_name = get_window_class(hwnd);
    if class_name.is_empty() && !mark_live_incomplete(hwnd, &mut entry_complete) {
        return WindowRead::Closed;
    }
    let (is_browser, browser_family) = classify_browser(&process_name);
    // A root is bound only to an instance admitted for its listed owner. The ref
    // is per instance, so a replacement reusing this HWND gets a new ref.
    let (bound, generation) = match admit_window_instance(hwnd.0 as isize) {
        Some(instance) if instance.pid == pid => (true, instance.token),
        Some(_) => {
            entry_complete = false;
            (false, 0)
        }
        None => {
            if !mark_live_incomplete(hwnd, &mut entry_complete) {
                return WindowRead::Closed;
            }
            (false, 0)
        }
    };
    let dpi = GetDpiForWindow(hwnd);
    let scale_factor = if dpi > 0 {
        f64::from(dpi) / 96.0
    } else {
        if !mark_live_incomplete(hwnd, &mut entry_complete) {
            return WindowRead::Closed;
        }
        1.0
    };
    let wref = store.insert_window(NativeHandle::new(hwnd.0 as isize), generation);
    let owner = GetWindow(hwnd, GW_OWNER).ok();
    let kind = if class_name == "#32768" {
        "menu"
    } else if class_name == "#32770" {
        "dialog"
    } else if owner.map(|hwnd| !hwnd.0.is_null()).unwrap_or(false) {
        "popover"
    } else {
        "window"
    };
    let role = if kind == "menu" { "Menu" } else { "Window" };
    let ex_style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32;
    let is_modal = is_dialog(&class_name, ex_style);

    WindowRead::Entry {
        value: json!({
            "kind": kind,
            "rootRef": wref.to_string(),
            "windowRef": wref.to_string(),
            "ref": wref.to_string(),
            "windowId": hwnd.0 as isize,
            "title": title,
            "pid": pid,
            "appName": process_name.trim_end_matches(".exe"),
            "processName": process_name,
            "role": role,
            "subrole": class_name,
            "zOrder": z_order,
            "framePoints": bounds,
            "bounds": bounds,
            "scaleFactor": scale_factor,
            "isFocused": hwnd == foreground,
            "isMain": hwnd == foreground,
            "isMinimized": is_minimized,
            "isOnscreen": !is_minimized,
            "isModal": is_modal,
            "metadata": { "className": class_name, "exStyle": ex_style, "isBrowser": is_browser, "browserFamily": browser_family },
            "isBrowser": is_browser,
            "browserFamily": browser_family,
            "instanceUnavailable": !bound,
            "notDrawn": not_drawn,
        }),
        complete: entry_complete,
    }
}

/// Where the owned popup `popup` of `target` is right now, and which window it is.
#[cfg(windows)]
pub fn popup_place(target: isize, popup: isize) -> Option<crate::guard::PopupPlace> {
    if !owned_popup(target, popup) {
        return None;
    }
    let mut rect = RECT::default();
    // SAFETY: borrowed HWND and a writable local RECT.
    unsafe { GetWindowRect(HWND(popup as *mut _), &mut rect) }.ok()?;
    Some(crate::guard::PopupPlace {
        hwnd: popup,
        instance: window_instance(popup)?,
        rect: (
            rect.left,
            rect.top,
            rect.right - rect.left,
            rect.bottom - rect.top,
        ),
    })
}

/// Every top-level window, top-most first.
#[cfg(windows)]
fn top_level_windows() -> Result<Vec<HWND>, ProtocolError> {
    let mut hwnds: Vec<HWND> = Vec::new();
    // SAFETY: EnumWindows borrows the Vec pointer synchronously for this call only.
    unsafe {
        EnumWindows(
            Some(enum_windows_proc),
            LPARAM(&mut hwnds as *mut Vec<HWND> as isize),
        )
        .map_err(|e| {
            ProtocolError::new(format!("EnumWindows failed: {e}"), ErrorCode::InternalError)
        })?;
    }
    Ok(hwnds)
}

#[cfg(windows)]
fn list_windows_impl(
    store: &mut RefStore,
    filter_pid: Option<u64>,
) -> Result<Value, ProtocolError> {
    let hwnds = top_level_windows()?;

    // SAFETY: GetForegroundWindow takes no pointers and returns a borrowed HWND.
    let foreground = unsafe { GetForegroundWindow() };
    let enumeration = enumerate_windows_with(
        &hwnds,
        filter_pid,
        // SAFETY: hwnds came from EnumWindows; IsWindowVisible/IsWindow accept arbitrary HWNDs safely.
        |hwnd| unsafe { IsWindowVisible(hwnd).as_bool() },
        |hwnd| unsafe { IsWindow(hwnd).as_bool() },
        |hwnd| owner_pid(hwnd.0 as isize),
        // SAFETY: enumerated HWND read synchronously inside this helper thread.
        |hwnd, pid, z_order| unsafe { read_listed_window(store, hwnd, pid, z_order, foreground) },
    );

    Ok(window_list_response(
        enumeration.windows,
        enumeration.complete,
    ))
}

/// Serialize an enumeration without requiring an interactive desktop in tests.
#[cfg(any(windows, test))]
fn window_list_response(windows_info: Vec<Value>, complete: bool) -> Value {
    json!({
        "stateId": StateId::fresh("w"),
        "windows": windows_info,
        "roots": windows_info,
        "complete": complete,
    })
}

/// Return the current owner of this exact HWND, or `None` if it no longer exists.
pub fn owner_pid(hwnd: isize) -> Option<u64> {
    #[cfg(not(windows))]
    {
        let _ = hwnd;
        None
    }
    #[cfg(windows)]
    {
        let mut pid = 0u32;
        // SAFETY: Windows validates the borrowed HWND and only writes to this local PID.
        let thread = unsafe { GetWindowThreadProcessId(HWND(hwnd as *mut _), Some(&mut pid)) };
        (thread != 0 && pid != 0).then_some(u64::from(pid))
    }
}

/// Read the executable basename for a live HWND, refusing an owner change or failed query.
#[cfg(windows)]
pub fn owner_executable(hwnd: isize) -> Option<String> {
    let pid = owner_pid(hwnd)?;
    let name = process_executable(u32::try_from(pid).ok()?)?;
    (owner_pid(hwnd) == Some(pid)).then_some(name)
}

/// Executable basename of a process, or `None` when it cannot be queried.
#[cfg(windows)]
pub fn process_executable(pid: u32) -> Option<String> {
    // SAFETY: the query opens, reads and closes its own limited-information handle.
    let name = unsafe { get_process_name_by_pid(pid) };
    (!name.is_empty()).then_some(name)
}

/// `GetGUIThreadInfo` of the foreground thread. Thread 0 asks for it, which also
/// answers for a console window whose reported thread is its client's.
#[cfg(windows)]
fn foreground_gui_thread() -> Option<GUITHREADINFO> {
    let mut info = GUITHREADINFO {
        cbSize: std::mem::size_of::<GUITHREADINFO>() as u32,
        ..Default::default()
    };
    // SAFETY: Windows writes only the sized local struct.
    unsafe { GetGUIThreadInfo(0, &mut info) }
        .ok()
        .map(|()| info)
}

/// Whether the user or a drag is moving or sizing `hwnd` itself right now. A failed
/// read answers no, which keeps the window-at-point check.
#[cfg(windows)]
pub fn moving_or_sizing(hwnd: isize) -> bool {
    foreground_gui_thread().is_some_and(|info| {
        crate::guard::moving_or_sizing(hwnd, info.flags.0, info.hwndMoveSize.0 as isize)
    })
}

/// Owning process of the window with keyboard focus inside the foreground `hwnd`
/// (`guard::focused_window`). Win32 reads only, cheap enough to repeat before every
/// input unit.
#[cfg(windows)]
pub fn focused_window(hwnd: isize) -> Option<crate::guard::FocusedWindow> {
    let window = |handle: isize| HWND(handle as *mut _);
    let gui = foreground_gui_thread().map(|info| crate::guard::GuiThread {
        focus: info.hwndFocus.0 as isize,
        active: info.hwndActive.0 as isize,
        flags: info.flags.0,
    });
    crate::guard::focused_window(
        hwnd,
        // SAFETY: borrowed handle, used only for the reads below.
        unsafe { GetForegroundWindow() }.0 as isize,
        gui,
        // SAFETY: plain Win32 read of a borrowed HWND.
        |handle| unsafe { GetAncestor(window(handle), GA_ROOT) }.0 as isize,
        |handle| owner_pid(handle).and_then(|pid| u32::try_from(pid).ok()),
    )
}

/// Whether the top-level `popup` is, right now, a transient popup of `target`
/// (`guard::owned_popup`).
#[cfg(windows)]
pub fn owned_popup(target: isize, popup: isize) -> bool {
    crate::guard::owned_popup(target, popup, || content_pid(target), top_level)
}

/// The process of the window holding keyboard focus inside `target`.
#[cfg(windows)]
pub fn content_pid(target: isize) -> Option<u32> {
    focused_window(target).map(|focused| focused.pid)
}

/// The live reads `guard::owned_popup` takes of the top-level window `handle`.
#[cfg(windows)]
pub fn top_level(handle: isize) -> Option<crate::guard::TopLevel> {
    let window = HWND(handle as *mut _);
    let pid = owner_pid(handle).and_then(|pid| u32::try_from(pid).ok())?;
    // SAFETY: plain Win32 reads of a borrowed HWND; a closed one reads as zero.
    let (owner, style) = unsafe {
        (
            GetWindow(window, GW_OWNER).map_or(0, |owner| owner.0 as isize),
            GetWindowLongPtrW(window, GWL_STYLE) as u32,
        )
    };
    // SAFETY: as above.
    let ex_style = unsafe { GetWindowLongPtrW(window, GWL_EXSTYLE) } as u32;
    // SAFETY: as above.
    let class = unsafe { get_window_class(window) };
    Some(crate::guard::TopLevel {
        owner,
        pid,
        style,
        ex_style,
        dialog: is_dialog(&class, ex_style),
    })
}

/// The visible transient popups of `target`, bottom-most first.
#[cfg(windows)]
pub fn owned_popups(target: isize) -> Vec<isize> {
    // An unlisted popup is not drawn, so pointer input refuses it too.
    top_level_windows()
        .unwrap_or_default()
        .into_iter()
        // EnumWindows lists top-most first.
        .rev()
        // SAFETY: enumerated HWNDs; both reads accept any handle.
        .filter(|&hwnd| unsafe { IsWindowVisible(hwnd).as_bool() && cloak_state(hwnd) == 0 })
        .map(|hwnd| hwnd.0 as isize)
        .filter(|&hwnd| owned_popup(target, hwnd))
        .collect()
}

/// Off Windows there is no focus to read.
#[cfg(not(windows))]
pub fn focused_window(_hwnd: isize) -> Option<crate::guard::FocusedWindow> {
    None
}

/// Off Windows there is no process to query.
#[cfg(not(windows))]
pub fn process_executable(_pid: u32) -> Option<String> {
    None
}

/// Window property naming the helper's instance tag on a discovered window.
///
/// Windows frees a window's properties when it is destroyed, so a replacement window
/// that reuses the exact HWND value never carries the tag of the window it replaced.
#[cfg(windows)]
pub const INSTANCE_PROPERTY: windows::core::PCWSTR =
    windows::core::w!("PiComputerUseWindowInstance-v1");

/// One live window instance: its owning PID, that process's creation time and the
/// helper's instance tag. Equal HWND and PID values with a different tag or process
/// creation time are a different window.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct WindowInstance {
    pub pid: u64,
    pub process_started: u64,
    pub token: usize,
}

/// Return the live instance of `hwnd` without tagging it, or `None` when the owner,
/// its creation time or the instance tag cannot be verified.
pub fn window_instance(hwnd: isize) -> Option<WindowInstance> {
    #[cfg(not(windows))]
    {
        let _ = hwnd;
        None
    }
    #[cfg(windows)]
    {
        sample_instance(|| owner_pid(hwnd), process_started, || instance_token(hwnd))
    }
}

/// Tag `hwnd` with an instance token unless it already carries one, then return its
/// instance. `None` when the tag cannot be written and confirmed, so the caller must
/// refuse the window rather than admit it unbound.
///
/// Admissions in this helper are serialized, so two concurrent first admissions of
/// one window never overwrite each other's tag. Separate helper processes are not
/// serialized against each other (see the README limits).
pub fn admit_window_instance(hwnd: isize) -> Option<WindowInstance> {
    #[cfg(not(windows))]
    {
        let _ = hwnd;
        None
    }
    #[cfg(windows)]
    {
        use std::hash::BuildHasher;
        static MINTED: AtomicU64 = AtomicU64::new(0);
        static ADMISSION: Mutex<()> = Mutex::new(());
        // Held across the read, write and read-back so a concurrent first admission
        // reads this tag instead of writing its own over it.
        let _serial = ADMISSION.lock().ok()?;
        let nonce = std::collections::hash_map::RandomState::new()
            .hash_one(MINTED.fetch_add(1, Ordering::Relaxed)) as usize;
        ensure_instance_token(
            || instance_token(hwnd),
            // SAFETY: SetPropW validates the borrowed HWND; the tag is an opaque value, never dereferenced.
            |token| unsafe {
                SetPropW(
                    HWND(hwnd as *mut _),
                    INSTANCE_PROPERTY,
                    HANDLE(token as *mut _),
                )
                .is_ok()
            },
            nonce.max(1),
        )?;
        window_instance(hwnd)
    }
}

/// Return `outcome` only while `hwnd` is still exactly the `admitted` instance.
///
/// Sample the instance AFTER the live call that produced `outcome`: a refusal or
/// result seen across a replacement (or a closed window) reports `root_stale`
/// instead. Pass `Ok(())` for a bare check. Never pass a mutation's outcome; a
/// performed or uncertain mutation must not be relabelled.
#[track_caller]
pub fn ensure_instance<T>(
    hwnd: isize,
    admitted: WindowInstance,
    outcome: Result<T, ProtocolError>,
) -> Result<T, ProtocolError> {
    if window_instance(hwnd) == Some(admitted) {
        outcome
    } else {
        Err(unverified_instance(true))
    }
}

/// Message of the refusal for an admitted window that is gone or replaced. UIA helpers
/// report that as [`crate::uia::OwnedWalkError::RootStale`], never as this text.
pub const STALE_INSTANCE: &str =
    "Target window is no longer the admitted instance; rediscover it with find_roots";

/// The `root_stale` refusal for a window that is not provably its admitted instance:
/// `admitted` names a verified root that went stale, otherwise discovery could never
/// bind it (its owner, process start or instance tag was unreadable).
#[track_caller]
pub fn unverified_instance(admitted: bool) -> ProtocolError {
    ProtocolError::new(
        if admitted {
            STALE_INSTANCE
        } else {
            "Target window could not be admitted: its owner, process start or instance tag is unverifiable, so it cannot be observed or controlled"
        },
        ErrorCode::RootStale,
    )
}

/// Read an instance, requiring the same owner before and after the process and tag reads.
#[cfg(any(windows, test))]
fn sample_instance(
    mut owner: impl FnMut() -> Option<u64>,
    started: impl FnOnce(u64) -> Option<u64>,
    token: impl FnOnce() -> Option<usize>,
) -> Option<WindowInstance> {
    let pid = owner()?;
    let instance = WindowInstance {
        pid,
        process_started: started(pid)?,
        token: token()?,
    };
    (owner()? == pid).then_some(instance)
}

/// Keep an existing tag, or write `minted` and return the tag read back afterwards.
#[cfg(any(windows, test))]
fn ensure_instance_token(
    mut read: impl FnMut() -> Option<usize>,
    write: impl FnOnce(usize) -> bool,
    minted: usize,
) -> Option<usize> {
    if let Some(token) = read() {
        return Some(token);
    }
    // A concurrent helper may win the write; its tag still names this instance.
    write(minted).then(read)?
}

/// Read this window's instance tag; zero means untagged, closed or unreadable.
#[cfg(windows)]
fn instance_token(hwnd: isize) -> Option<usize> {
    // SAFETY: GetPropW validates the borrowed HWND and returns an opaque value.
    let token = unsafe { GetPropW(HWND(hwnd as *mut _), INSTANCE_PROPERTY) }.0 as usize;
    (token != 0).then_some(token)
}

/// Return the creation time of process `pid`, which changes when the PID is reused.
#[cfg(windows)]
fn process_started(pid: u64) -> Option<u64> {
    use windows::Win32::Foundation::FILETIME;
    use windows::Win32::System::Threading::GetProcessTimes;
    let pid = u32::try_from(pid).ok()?;
    // SAFETY: the handle stays open for the query and is closed on every path; the
    // FILETIME outputs are local.
    unsafe {
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut times = [FILETIME::default(); 4];
        let [created, exited, kernel, user] = &mut times;
        let queried = GetProcessTimes(process, created, exited, kernel, user);
        let _ = CloseHandle(process);
        queried.ok()?;
        let started =
            (u64::from(times[0].dwHighDateTime) << 32) | u64::from(times[0].dwLowDateTime);
        (started != 0).then_some(started)
    }
}

pub fn foreground_pid() -> Option<u64> {
    #[cfg(not(windows))]
    {
        None
    }
    #[cfg(windows)]
    {
        let hwnd = unsafe { GetForegroundWindow() };
        if hwnd.0.is_null() {
            return None;
        }
        let mut pid = 0u32;
        unsafe {
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
        }
        (pid != 0).then_some(u64::from(pid))
    }
}

/// Seam for foreground raise/restore transitions so instance checks around each step can be tested.
#[cfg(any(windows, test))]
// Only exercised under #[cfg(test)] on non-Windows targets.
#[cfg_attr(not(windows), allow(dead_code))]
struct ForegroundOps<'a> {
    pre_check: &'a mut dyn FnMut() -> Result<(), ProtocolError>,
    is_admitted: &'a mut dyn FnMut() -> bool,
    is_minimized: &'a mut dyn FnMut() -> bool,
    restore: &'a mut dyn FnMut(),
    is_foreground: &'a mut dyn FnMut() -> bool,
    set_foreground: &'a mut dyn FnMut(),
    attach_transfer: &'a mut dyn FnMut() -> bool,
    send_input_hint: &'a mut dyn FnMut() -> Result<(), ProtocolError>,
    bring_to_top: &'a mut dyn FnMut() -> Result<(), ()>,
    sleep: &'a mut dyn FnMut(std::time::Duration),
}

/// Refuse once the admitted instance is gone, naming the calling step.
#[cfg(any(windows, test))]
// Only exercised under #[cfg(test)] on non-Windows targets.
#[cfg_attr(not(windows), allow(dead_code))]
#[track_caller]
fn check(is_admitted: &mut dyn FnMut() -> bool) -> Result<(), ProtocolError> {
    if is_admitted() {
        Ok(())
    } else {
        Err(unverified_instance(true))
    }
}

/// Admit one restore or raise: the instance is still live and the request deadline not passed.
#[cfg(any(windows, test))]
// Only exercised under #[cfg(test)] on non-Windows targets.
#[cfg_attr(not(windows), allow(dead_code))]
#[track_caller]
fn admit_raise(is_admitted: &mut dyn FnMut() -> bool) -> Result<(), ProtocolError> {
    check(is_admitted)?;
    crate::deadline::check()
}

/// Run the restore, foreground transfer, input hint, and verification retries while verifying the
/// admitted instance before and after every step that can alter focus state.
///
/// Restoring and raising a window posts no input, so a refusal here is a plain one. The Alt hint does
/// post: `input::with_blocklist` marks every later refusal of that request uncertain.
#[cfg(any(windows, test))]
// Only exercised under #[cfg(test)] on non-Windows targets.
#[cfg_attr(not(windows), allow(dead_code))]
fn foreground_transition(
    allow_input_hint: bool,
    ops: ForegroundOps<'_>,
) -> Result<(), ProtocolError> {
    (ops.pre_check)()?;
    let was_minimized = (ops.is_minimized)();
    check(ops.is_admitted)?;
    if was_minimized {
        crate::deadline::check()?;
        (ops.restore)();
        check(ops.is_admitted)?;
    }
    if !(ops.is_foreground)() {
        admit_raise(ops.is_admitted)?;
        (ops.set_foreground)();
        check(ops.is_admitted)?;
        if !(ops.is_foreground)() {
            crate::deadline::check()?;
            if (ops.attach_transfer)() {
                check(ops.is_admitted)?;
            }
        }
        if allow_input_hint && !(ops.is_foreground)() {
            check(ops.is_admitted)?;
            if let Err(error) = (ops.send_input_hint)() {
                check(ops.is_admitted)?;
                return Err(error);
            }
            admit_raise(ops.is_admitted)?;
            if (ops.bring_to_top)().is_err() {
                check(ops.is_admitted)?;
                return Err(ProtocolError::new(
                    "Windows refused to raise the target after a focus attempt",
                    ErrorCode::TargetNotFound,
                ));
            }
            check(ops.is_admitted)?;
        }
    }
    for _ in 0..4 {
        check(ops.is_admitted)?;
        if (ops.is_foreground)() {
            check(ops.is_admitted)?;
            return Ok(());
        }
        crate::deadline::check()?;
        (ops.set_foreground)();
        check(ops.is_admitted)?;
        (ops.sleep)(std::time::Duration::from_millis(20));
    }
    check(ops.is_admitted)?;
    if (ops.is_foreground)() {
        check(ops.is_admitted)?;
        Ok(())
    } else {
        Err(ProtocolError::new(
            "Windows foreground transition could not be verified",
            ErrorCode::TargetNotFound,
        ))
    }
}

pub fn focus_window(
    store: &RefStore,
    target_ref: &crate::refs::WindowRef,
    instance: WindowInstance,
) -> Result<Value, ProtocolError> {
    #[cfg(not(windows))]
    {
        let _ = (store, target_ref, instance);
        Err(ProtocolError::new(
            "Window focus is only supported on Windows",
            ErrorCode::UnsupportedPlatform,
        ))
    }

    #[cfg(windows)]
    {
        let native = store.get_window(target_ref).ok_or_else(|| {
            ProtocolError::new(
                format!("Window ref '{}' not found", target_ref),
                ErrorCode::TargetNotFound,
            )
        })?;
        let hwnd = HWND(native.raw() as *mut _);
        // SAFETY: GetForegroundWindow returns a borrowed handle used only for comparison.
        let already_focused = unsafe { GetForegroundWindow() == hwnd };
        foreground_impl(native.raw(), instance, true)?;
        Ok(json!({ "focused": true, "alreadyFocused": already_focused }))
    }
}

/// Admit one UIA write: the window is still `instance` and the request deadline not passed.
#[track_caller]
pub fn admit_write(hwnd: isize, instance: WindowInstance) -> Result<(), ProtocolError> {
    crate::deadline::check()?;
    ensure_instance(hwnd, instance, Ok(()))
}

/// Read physical bounds for `hwnd` and refuse unless `hwnd` still belongs to `instance`.
pub fn validated_instance_bounds(
    hwnd: isize,
    instance: WindowInstance,
) -> Result<crate::guard::Bounds, ProtocolError> {
    ensure_instance(
        hwnd,
        instance,
        crate::desktop::validated_bounds(hwnd, Some(instance.pid)),
    )
}

/// Read-only foreground admission. Only explicit focus/capture may raise/restore.
pub fn ensure_foreground(hwnd: isize) -> Result<(), ProtocolError> {
    crate::desktop::validated_bounds(hwnd, None)?;
    #[cfg(windows)]
    {
        // SAFETY: borrowed validated HWND; this only observes current focus.
        if unsafe { GetForegroundWindow() } == HWND(hwnd as *mut _) {
            return Ok(());
        }
    }
    Err(ProtocolError::new(
        "Explicit focus and fresh observation required",
        ErrorCode::ForegroundRequired,
    ))
}

/// Explicit focus/capture transition, including one paired Alt hint if needed.
/// The caller must hold the shared physical-input lease. Action preflight uses
/// `ensure_foreground` instead, so stale/occluded refs never send an Alt hint.
pub fn request_foreground(hwnd: isize, instance: WindowInstance) -> Result<(), ProtocolError> {
    foreground_impl(hwnd, instance, true)
}

fn foreground_impl(
    hwnd: isize,
    instance: WindowInstance,
    allow_input_hint: bool,
) -> Result<(), ProtocolError> {
    #[cfg(not(windows))]
    {
        let _ = (hwnd, instance, allow_input_hint);
        Err(ProtocolError::new(
            "Window focus is only supported on Windows",
            ErrorCode::UnsupportedPlatform,
        ))
    }
    #[cfg(windows)]
    {
        let target = HWND(hwnd as *mut _);
        foreground_transition(
            allow_input_hint,
            ForegroundOps {
                pre_check: &mut || {
                    validated_instance_bounds(hwnd, instance)?;
                    crate::input::admit_target(hwnd, instance)
                },
                is_admitted: &mut || window_instance(hwnd) == Some(instance),
                // SAFETY: IsIconic borrows the validated HWND and retains no pointers.
                is_minimized: &mut || unsafe {
                    windows::Win32::UI::WindowsAndMessaging::IsIconic(target).as_bool()
                },
                // SW_RESTORE is idempotent, unlike taskbar toggles or SW_SHOW.
                // SAFETY: target is a validated borrowed HWND; SW_RESTORE is a documented command.
                restore: &mut || {
                    let _ = unsafe {
                        windows::Win32::UI::WindowsAndMessaging::ShowWindow(
                            target,
                            windows::Win32::UI::WindowsAndMessaging::SW_RESTORE,
                        )
                    };
                },
                // SAFETY: foreground queries return borrowed handles used only for comparison.
                is_foreground: &mut || unsafe { GetForegroundWindow() == target },
                // SAFETY: SetForegroundWindow borrows the validated HWND; success is verified by callers.
                set_foreground: &mut || {
                    let _ = unsafe { SetForegroundWindow(target) };
                },
                // SAFETY: zero-input AttachThreadInput transfer avoids posting Alt to a blocked foreground window.
                attach_transfer: &mut || {
                    let fg = unsafe { GetForegroundWindow() };
                    let fg_tid = if !fg.0.is_null() {
                        unsafe {
                            windows::Win32::UI::WindowsAndMessaging::GetWindowThreadProcessId(
                                fg, None,
                            )
                        }
                    } else {
                        0
                    };
                    let cur_tid =
                        unsafe { windows::Win32::System::Threading::GetCurrentThreadId() };
                    if fg_tid != 0
                        && fg_tid != cur_tid
                        && !unsafe {
                            windows::Win32::UI::WindowsAndMessaging::IsHungAppWindow(fg).as_bool()
                        }
                        && unsafe {
                            windows::Win32::System::Threading::AttachThreadInput(
                                cur_tid, fg_tid, true,
                            )
                            .as_bool()
                        }
                    {
                        let _ = unsafe {
                            windows::Win32::UI::WindowsAndMessaging::BringWindowToTop(target)
                        };
                        let _ = unsafe { SetForegroundWindow(target) };
                        let _ = unsafe {
                            windows::Win32::System::Threading::AttachThreadInput(
                                cur_tid, fg_tid, false,
                            )
                        };
                        true
                    } else {
                        false
                    }
                },
                // Windows documents Alt as releasing the foreground lock.
                send_input_hint: &mut || {
                    crate::input::with_target(hwnd, instance, crate::input::foreground_hint)
                },
                // SAFETY: target remains a borrowed HWND; the API reports a vanished/refused target.
                bring_to_top: &mut || unsafe {
                    windows::Win32::UI::WindowsAndMessaging::BringWindowToTop(target).map_err(drop)
                },
                sleep: &mut thread::sleep,
            },
        )
    }
}

/// The refusal for a delivery whose target lost its claim to the screen.
#[cfg(windows)]
fn ownership_refused() -> ProtocolError {
    ProtocolError::new(
        "Screen point ownership could not be verified",
        ErrorCode::OccludedTarget,
    )
}

/// Refuse unless `instance` still owns `hwnd` and that window is in the foreground.
#[cfg(windows)]
pub fn ensure_foreground_owned(hwnd: isize, instance: WindowInstance) -> Result<(), ProtocolError> {
    ensure_instance(hwnd, instance, Ok(()))?;
    // SAFETY: plain Win32 read with no pointer arguments.
    let owned = unsafe { GetForegroundWindow() } == HWND(hwnd as *mut _);
    ensure_instance(
        hwnd,
        instance,
        owned.then_some(()).ok_or_else(ownership_refused),
    )
}

/// Refuse physical screen points not owned by the selected foreground window.
#[cfg(windows)]
pub fn ensure_point_owned(
    hwnd: isize,
    instance: WindowInstance,
    point: &Value,
) -> Result<(), ProtocolError> {
    use windows::Win32::Foundation::POINT;
    use windows::Win32::UI::WindowsAndMessaging::{GetAncestor, WindowFromPoint, GA_ROOT};
    ensure_instance(hwnd, instance, Ok(()))?;
    let refused = ownership_refused;
    let x = point.get("x").and_then(Value::as_f64).ok_or_else(refused)?;
    let y = point.get("y").and_then(Value::as_f64).ok_or_else(refused)?;
    if !x.is_finite()
        || !y.is_finite()
        || x < f64::from(i32::MIN)
        || x > f64::from(i32::MAX)
        || y < f64::from(i32::MIN)
        || y > f64::from(i32::MAX)
    {
        return Err(refused());
    }
    let target = HWND(hwnd as *mut _);
    // SAFETY: WindowFromPoint and GetAncestor accept borrowed handles/points.
    let (foreground, at_point) = unsafe {
        (
            GetForegroundWindow() == target,
            GetAncestor(
                WindowFromPoint(POINT {
                    x: x.round() as i32,
                    y: y.round() as i32,
                }),
                GA_ROOT,
            ),
        )
    };
    // A popup of the window that the look drew, such as its open flyout, is part of it.
    let owned = foreground
        && DRAWN_POPUPS.with(|drawn| {
            crate::guard::pointer_lands_on_window(
                hwnd,
                at_point.0 as isize,
                (x.round() as i32, y.round() as i32),
                &drawn.borrow(),
                |popup| popup_place(hwnd, popup),
            )
        });
    ensure_instance(hwnd, instance, if owned { Ok(()) } else { Err(refused()) })
}

thread_local! {
    /// The popups the image of the act's look drew, for `ensure_point_owned`.
    static DRAWN_POPUPS: std::cell::RefCell<Vec<crate::guard::DrawnPopup>> = const { std::cell::RefCell::new(Vec::new()) };
}

/// While held, pointer input of this thread may land on the drawn popups of the act's look.
pub struct DrawnPopups;

impl DrawnPopups {
    /// Admit the `drawn` popups until the returned value is dropped.
    pub fn admit(drawn: &[crate::guard::DrawnPopup]) -> Self {
        DRAWN_POPUPS.with(|slot| slot.replace(drawn.to_vec()));
        Self
    }
}

impl Drop for DrawnPopups {
    fn drop(&mut self) {
        DRAWN_POPUPS.with(|slot| slot.borrow_mut().clear());
    }
}

/// Non-Windows builds cannot admit physical ownership.
#[cfg(not(windows))]
pub fn ensure_point_owned(
    _hwnd: isize,
    _instance: WindowInstance,
    _point: &Value,
) -> Result<(), ProtocolError> {
    Err(ProtocolError::new(
        "Physical ownership requires Windows",
        ErrorCode::UnsupportedPlatform,
    ))
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod unit_tests {
    #[test]
    fn image_path_retries_once_with_larger_buffer() {
        let mut capacities = Vec::new();
        let path = query_process_path(|buf| {
            capacities.push(buf.len());
            if buf.len() == 260 {
                return Err(QueryError::InsufficientBuffer);
            }
            buf[..261].fill(u16::from(b'x'));
            Ok(261)
        });
        assert_eq!(path, Some("x".repeat(261)));
        assert_eq!(capacities, [260, 32_767]);
    }

    #[test]
    fn image_path_succeeds_without_retry() {
        let mut calls = 0;
        let path = query_process_path(|buf| {
            calls += 1;
            buf[0] = u16::from(b'x');
            Ok(1)
        });
        assert_eq!(path.as_deref(), Some("x"));
        assert_eq!(calls, 1);
    }

    #[test]
    fn image_path_does_not_retry_access_denied() {
        let mut calls = 0;
        assert_eq!(
            query_process_path(|_| {
                calls += 1;
                Err(QueryError::Unavailable)
            }),
            None
        );
        assert_eq!(calls, 1);
    }

    #[test]
    fn image_path_refuses_invalid_reported_length() {
        assert_eq!(query_process_path(|buf| Ok(buf.len() + 1)), None);
        assert_eq!(
            query_process_path(|buf| if buf.len() == 260 {
                Err(QueryError::InsufficientBuffer)
            } else {
                Ok(buf.len() + 1)
            }),
            None
        );
    }

    #[test]
    fn image_path_stops_at_maximum_capacity() {
        let mut capacities = Vec::new();
        assert_eq!(
            query_process_path(|buf| {
                capacities.push(buf.len());
                Err(QueryError::InsufficientBuffer)
            }),
            None
        );
        assert_eq!(capacities, [260, 32_767]);
    }

    use super::*;
    #[cfg(not(windows))]
    use crate::error::ErrorCode;

    // -- Window instance identity (cross-platform seams) ---------------------

    #[test]
    fn instance_samples_require_every_part_and_a_stable_owner() {
        let sample = |owners: [Option<u64>; 2], started: Option<u64>, token: Option<usize>| {
            let mut owners = owners.into_iter();
            let mut queried = Vec::new();
            let instance = sample_instance(
                || owners.next().unwrap(),
                |pid| {
                    queried.push(pid);
                    started
                },
                || token,
            );
            (instance, queried)
        };
        let instance = WindowInstance {
            pid: 7,
            process_started: 70,
            token: 700,
        };
        assert_eq!(
            sample([Some(7), Some(7)], Some(70), Some(700)),
            (Some(instance), vec![7])
        );
        assert_eq!(sample([None, Some(7)], Some(70), Some(700)), (None, vec![]));
        for (owners, started, token) in [
            ([Some(7), Some(7)], None, Some(700)),
            ([Some(7), Some(7)], Some(70), None),
            ([Some(7), Some(8)], Some(70), Some(700)),
            ([Some(7), None], Some(70), Some(700)),
        ] {
            assert_eq!(sample(owners, started, token), (None, vec![7]));
        }
    }

    #[test]
    fn instance_tags_are_kept_or_written_and_confirmed() {
        let tag = |reads: &[Option<usize>], written: bool| {
            let mut reads = reads.iter().copied();
            let mut writes = Vec::new();
            let token = ensure_instance_token(
                || reads.next().unwrap(),
                |minted| {
                    writes.push(minted);
                    written
                },
                42,
            );
            (token, writes)
        };
        assert_eq!(tag(&[Some(9)], true), (Some(9), vec![]), "keep a tag");
        assert_eq!(tag(&[None, Some(42)], true), (Some(42), vec![42]));
        // A concurrent helper's tag still names this instance.
        assert_eq!(tag(&[None, Some(43)], true), (Some(43), vec![42]));
        assert_eq!(tag(&[None], false), (None, vec![42]), "write refused");
        assert_eq!(tag(&[None, None], true), (None, vec![42]), "not confirmed");
    }

    #[test]
    #[cfg(not(windows))]
    fn window_instances_are_never_verified_off_windows() {
        assert_eq!(window_instance(1), None);
        assert_eq!(admit_window_instance(1), None);
        let admitted = WindowInstance {
            pid: 1,
            process_started: 1,
            token: 1,
        };
        // A refusal seen after the window went away reports the lost instance.
        let refused = ensure_instance(
            1,
            admitted,
            Err::<(), _>(ProtocolError::new("blocked", ErrorCode::CoordinateBlocked)),
        )
        .unwrap_err();
        assert_eq!(refused.code, ErrorCode::RootStale);
        assert_eq!(refused.message, STALE_INSTANCE);
        assert_eq!(
            ensure_instance(1, admitted, Ok(5)).unwrap_err().code,
            ErrorCode::RootStale
        );
    }

    #[test]
    fn instance_refusals_tell_unadmitted_roots_from_stale_ones() {
        let stale = unverified_instance(true);
        let unadmitted = unverified_instance(false);
        assert_eq!(
            (stale.code, unadmitted.code),
            (ErrorCode::RootStale, ErrorCode::RootStale)
        );
        assert_eq!(stale.message, STALE_INSTANCE);
        assert!(unadmitted.message.contains("could not be admitted"));
    }

    /// Real Win32 instance tags on a message-only window owned by this test process.
    #[test]
    #[cfg(windows)]
    fn window_instances_tag_live_windows_and_refuse_destroyed_ones() {
        use windows::core::w;
        use windows::Win32::UI::WindowsAndMessaging::{
            CreateWindowExW, DestroyWindow, RemovePropW, HWND_MESSAGE, WINDOW_EX_STYLE,
            WINDOW_STYLE,
        };
        // SAFETY: the predefined STATIC class needs no registration; the window is
        // owned by this thread and destroyed below.
        let hwnd = unsafe {
            CreateWindowExW(
                WINDOW_EX_STYLE(0),
                w!("STATIC"),
                w!("instance tag fixture"),
                WINDOW_STYLE(0),
                0,
                0,
                0,
                0,
                HWND_MESSAGE,
                None,
                None,
                None,
            )
        }
        .expect("create a message-only window");
        let raw = hwnd.0 as isize;
        assert_eq!(
            window_instance(raw),
            None,
            "untagged windows are unverified"
        );
        let admitted = admit_window_instance(raw).expect("tag an owned window");
        assert_eq!(admitted.pid, u64::from(std::process::id()));
        assert_ne!(admitted.process_started, 0);
        assert_eq!(window_instance(raw), Some(admitted));
        assert_eq!(admit_window_instance(raw), Some(admitted), "keep the tag");
        assert_eq!(ensure_instance(raw, admitted, Ok(5)).unwrap(), 5);
        // A refusal while the admitted instance is still live is kept as is.
        let blocked = ProtocolError::new("blocked", ErrorCode::CoordinateBlocked);
        assert_eq!(
            ensure_instance(raw, admitted, Err::<(), _>(blocked))
                .unwrap_err()
                .code,
            ErrorCode::CoordinateBlocked
        );
        let replaced = WindowInstance {
            token: admitted.token.wrapping_add(1),
            ..admitted
        };
        assert_eq!(
            ensure_instance(raw, replaced, Ok(())).unwrap_err().code,
            ErrorCode::RootStale
        );
        assert_eq!(process_started(u64::from(u32::MAX) + 1), None);
        // SAFETY: this thread owns the window; the removed value is an opaque tag.
        unsafe {
            RemovePropW(hwnd, INSTANCE_PROPERTY).expect("remove the instance tag");
        }
        assert_eq!(
            ensure_instance(raw, admitted, Ok(())).unwrap_err().code,
            ErrorCode::RootStale,
            "same HWND and PID without the tag is a different instance"
        );
        // Concurrent first admissions of one window agree on a single tag.
        let admissions = std::thread::scope(|scope| {
            let workers = (0..8)
                .map(|_| scope.spawn(move || admit_window_instance(raw)))
                .collect::<Vec<_>>();
            workers
                .into_iter()
                .map(|worker| worker.join().expect("admission thread"))
                .collect::<Vec<_>>()
        });
        let live = window_instance(raw).expect("one admitted tag");
        assert!(admissions.iter().all(|admitted| *admitted == Some(live)));
        // SAFETY: this thread created the window and destroys it exactly once.
        unsafe { DestroyWindow(hwnd) }.expect("destroy the fixture window");
        assert_eq!(window_instance(raw), None);
        assert_eq!(
            admit_window_instance(raw),
            None,
            "closed windows refuse tags"
        );
    }

    // -- Browser classification (cross-platform) ----------------------------

    #[test]
    fn test_classify_browser_chrome_exe() {
        let (is_browser, family) = classify_browser("chrome.exe");
        assert!(is_browser);
        assert_eq!(family, Some("chrome"));
    }

    #[test]
    fn test_classify_browser_chromium_exe() {
        let (is_browser, family) = classify_browser("chromium.exe");
        assert!(is_browser);
        assert_eq!(family, Some("chrome"));
    }

    #[test]
    fn test_classify_browser_chrome_no_ext() {
        // Some process names may not include .exe
        let (is_browser, family) = classify_browser("chrome");
        assert!(is_browser);
        assert_eq!(family, Some("chrome"));
    }

    #[test]
    fn test_classify_browser_edge_exe() {
        let (is_browser, family) = classify_browser("msedge.exe");
        assert!(is_browser);
        assert_eq!(family, Some("edge"));
    }

    #[test]
    fn test_classify_browser_edge_no_ext() {
        let (is_browser, family) = classify_browser("edge");
        assert!(is_browser);
        assert_eq!(family, Some("edge"));
    }

    #[test]
    fn test_classify_browser_brave_exe() {
        let (is_browser, family) = classify_browser("brave.exe");
        assert!(is_browser);
        assert_eq!(family, Some("brave"));
    }

    #[test]
    fn test_classify_browser_brave_browser_exe() {
        let (is_browser, family) = classify_browser("brave-browser.exe");
        assert!(is_browser);
        assert_eq!(family, Some("brave"));
    }

    #[test]
    fn test_classify_browser_not_a_browser() {
        let (is_browser, family) = classify_browser("notepad.exe");
        assert!(!is_browser);
        assert_eq!(family, None);
    }

    #[test]
    fn test_classify_browser_empty_string() {
        let (is_browser, family) = classify_browser("");
        assert!(!is_browser);
        assert_eq!(family, None);
    }

    #[test]
    fn test_classify_browser_case_insensitive() {
        let (is_browser, family) = classify_browser("CHROME.EXE");
        assert!(is_browser);
        assert_eq!(family, Some("chrome"));
    }

    // -- Platform support check (non-Windows) -------------------------------

    #[test]
    #[cfg(not(windows))]
    fn test_list_windows_unsupported_platform() {
        let mut store = RefStore::new();
        let result = list_windows(&mut store, None);
        assert!(result.is_err());
        let err = result.unwrap_err();
        assert_eq!(err.code, ErrorCode::UnsupportedPlatform);
    }

    // -- Windows that draw nothing ------------------------------------------

    #[test]
    fn cloaked_and_zero_area_windows_draw_nothing_unless_minimized() {
        let sized = |width: i32, height: i32| json!({ "width": width, "height": height });
        let area = sized(1, 1);
        assert_eq!(not_drawn(0, false, Some(&area)), None);
        for cloak in [1, 2, 4] {
            assert_eq!(
                not_drawn(cloak, false, Some(&area)),
                Some(NotDrawn::Cloaked)
            );
        }
        for empty in [sized(0, 0), sized(0, 1), sized(1, 0), sized(-1, 1)] {
            assert_eq!(not_drawn(0, false, Some(&empty)), Some(NotDrawn::ZeroArea));
        }
        assert_eq!(
            not_drawn(1, false, Some(&sized(0, 0))),
            Some(NotDrawn::Cloaked)
        );
        // One failed read leaves the other read's evidence standing.
        assert_eq!(not_drawn(1, false, None), Some(NotDrawn::Cloaked));
        assert_eq!(
            json!([NotDrawn::Cloaked, NotDrawn::ZeroArea]),
            json!(["cloaked", "zero_area"])
        );
        // A minimized window is still a window the user can restore.
        assert_eq!(not_drawn(2, true, Some(&sized(0, 0))), None);
        // Unread bounds prove nothing about the window's area.
        assert_eq!(not_drawn(0, false, None), None);
        assert_eq!(not_drawn(0, false, Some(&json!({}))), None);
    }

    // -- JSON result shape --------------------------------------------------

    #[test]
    fn test_list_windows_response_preserves_the_enumerated_roots() {
        // Synthetic metadata, not enumeration of the CI worker's desktop.
        let windows = vec![json!({"ref":"@w1", "windowId":42, "title":"Fixture"})];
        let response = window_list_response(windows.clone(), true);
        assert_eq!(response["windows"], json!(windows));
        assert_eq!(response["roots"], response["windows"]);
        assert_eq!(response["complete"], json!(true));
        assert!(response["stateId"].as_str().unwrap().starts_with("w-"));
        let incomplete = window_list_response(windows, false);
        assert_eq!(incomplete["complete"], json!(false));
    }

    // -- Window refs and state IDs are fresh (Windows-only) -----------------

    #[test]
    fn test_list_windows_produces_unique_state_ids() {
        let result_a = window_list_response(vec![], true);
        let result_b = window_list_response(vec![], true);

        let id_a = result_a["stateId"].as_str().unwrap().to_owned();
        let id_b = result_b["stateId"].as_str().unwrap().to_owned();
        assert_ne!(
            id_a, id_b,
            "each listWindows call must produce a fresh stateId"
        );
    }

    #[test]
    fn test_list_windows_window_ref_prefix() {
        let mut store = RefStore::new();
        let reference = store.insert_window(crate::refs::NativeHandle::new(42), 0);
        let result = window_list_response(vec![json!({"ref":reference.to_string()})], true);
        if let Some(windows) = result["windows"].as_array() {
            for w in windows {
                let wref = w["ref"].as_str().unwrap();
                assert!(
                    wref.starts_with("@w"),
                    "window ref must start with @w, got {wref}"
                );
            }
        }
    }

    #[test]
    fn a_passed_deadline_admits_no_uia_write() {
        let instance = WindowInstance {
            pid: 1,
            process_started: 2,
            token: 3,
        };
        let late = crate::deadline::within(|| true, || admit_write(1, instance));
        assert_eq!(late.unwrap_err().code, ErrorCode::InputDeadlineExpired);
        // Off Windows no instance can be read.
        let stale = admit_write(1, instance).unwrap_err();
        assert_eq!(stale.code, ErrorCode::RootStale);
    }

    #[test]
    fn a_passed_deadline_stops_the_foreground_transition_before_its_next_mutation() {
        use std::cell::Cell;
        use std::rc::Rc;
        // Restore, raise, thread transfer, Alt hint, raise to top, then the retries.
        for allowed in 0..7 {
            let mutations = Rc::new(Cell::new(0));
            let mutate = || mutations.set(mutations.get() + 1);
            let seen = mutations.clone();
            let error = crate::deadline::within(
                move || seen.get() >= allowed,
                || {
                    foreground_transition(
                        true,
                        ForegroundOps {
                            pre_check: &mut || Ok(()),
                            is_admitted: &mut || true,
                            is_minimized: &mut || true,
                            restore: &mut || mutate(),
                            is_foreground: &mut || false,
                            set_foreground: &mut || mutate(),
                            attach_transfer: &mut || {
                                mutate();
                                true
                            },
                            // Posts through the same gate as every input unit.
                            send_input_hint: &mut || {
                                crate::deadline::check()?;
                                mutate();
                                Ok(())
                            },
                            bring_to_top: &mut || {
                                mutate();
                                Ok(())
                            },
                            sleep: &mut |_| {},
                        },
                    )
                },
            )
            .unwrap_err();
            assert_eq!(error.code, ErrorCode::InputDeadlineExpired);
            assert!(!error.outcome_uncertain());
            assert_eq!(mutations.get(), allowed);
        }
    }

    #[test]
    fn foreground_transition_refuses_replacement_before_any_raise_without_uncertainty() {
        use std::cell::Cell;
        for (minimized, foreground, fail_at_check) in [
            (false, false, 1usize),
            (true, false, 1usize),
            (false, false, 2usize),
        ] {
            let mut checks = 0usize;
            let raises = Cell::new(0usize);
            let result = foreground_transition(
                true,
                ForegroundOps {
                    pre_check: &mut || Ok(()),
                    is_admitted: &mut || {
                        checks += 1;
                        checks < fail_at_check
                    },
                    is_minimized: &mut || minimized,
                    restore: &mut || raises.set(raises.get() + 1),
                    is_foreground: &mut || foreground,
                    set_foreground: &mut || raises.set(raises.get() + 1),
                    attach_transfer: &mut || {
                        raises.set(raises.get() + 1);
                        true
                    },
                    send_input_hint: &mut || {
                        raises.set(raises.get() + 1);
                        Ok(())
                    },
                    bring_to_top: &mut || {
                        raises.set(raises.get() + 1);
                        Ok(())
                    },
                    sleep: &mut |_| {},
                },
            );
            let error = result.unwrap_err();
            assert_eq!(error.code, ErrorCode::RootStale);
            assert!(
                !error.outcome_uncertain(),
                "pre-raise replacement must stay plain root_stale"
            );
            assert_eq!(raises.get(), 0, "replacement must never be raised");
        }
    }

    #[test]
    fn foreground_transition_replacements_and_hint_refusals_are_plain_until_input_posts() {
        // 1) Replacement right after SW_RESTORE -> plain root_stale, no SetForegroundWindow.
        {
            use std::cell::RefCell;
            let mut checks = 0usize;
            let raises = RefCell::new(Vec::new());
            let err = foreground_transition(
                true,
                ForegroundOps {
                    pre_check: &mut || Ok(()),
                    is_admitted: &mut || {
                        checks += 1;
                        checks == 1
                    },
                    is_minimized: &mut || true,
                    restore: &mut || raises.borrow_mut().push("restore"),
                    is_foreground: &mut || false,
                    set_foreground: &mut || raises.borrow_mut().push("set_foreground"),
                    attach_transfer: &mut || {
                        raises.borrow_mut().push("attach");
                        true
                    },
                    send_input_hint: &mut || {
                        raises.borrow_mut().push("hint");
                        Ok(())
                    },
                    bring_to_top: &mut || {
                        raises.borrow_mut().push("top");
                        Ok(())
                    },
                    sleep: &mut |_| {},
                },
            )
            .unwrap_err();
            assert_eq!(err.code, ErrorCode::RootStale);
            assert!(!err.outcome_uncertain());
            assert_eq!(*raises.borrow(), ["restore"]);
        }

        // 2) Replacement right after initial SetForegroundWindow, attach_transfer, hint, and bring_to_top.
        for fail_at_check in [3usize, 4, 6, 7] {
            let mut checks = 0usize;
            let mut retries = 0usize;
            let err = foreground_transition(
                true,
                ForegroundOps {
                    pre_check: &mut || Ok(()),
                    is_admitted: &mut || {
                        checks += 1;
                        checks < fail_at_check
                    },
                    is_minimized: &mut || false,
                    restore: &mut || {},
                    is_foreground: &mut || false,
                    set_foreground: &mut || retries += 1,
                    attach_transfer: &mut || true,
                    send_input_hint: &mut || Ok(()),
                    bring_to_top: &mut || Ok(()),
                    sleep: &mut |_| {},
                },
            )
            .unwrap_err();
            assert_eq!(err.code, ErrorCode::RootStale, "fail_at={fail_at_check}");
            assert!(!err.outcome_uncertain(), "fail_at={fail_at_check}");
            assert_eq!(retries, 1, "must stop before retrying on replacement");
        }

        // 3) Replacement during send_input_hint failure stays plain even when not minimized.
        {
            let mut checks = 0usize;
            let err = foreground_transition(
                true,
                ForegroundOps {
                    pre_check: &mut || Ok(()),
                    is_admitted: &mut || {
                        checks += 1;
                        checks <= 4
                    },
                    is_minimized: &mut || false,
                    restore: &mut || {},
                    is_foreground: &mut || false,
                    set_foreground: &mut || {},
                    attach_transfer: &mut || false,
                    send_input_hint: &mut || {
                        Err(ProtocolError::new("blocked", ErrorCode::AppBlocked))
                    },
                    bring_to_top: &mut || Ok(()),
                    sleep: &mut |_| {},
                },
            )
            .unwrap_err();
            assert_eq!(err.code, ErrorCode::RootStale);
            assert!(!err.outcome_uncertain());
        }

        // 3b) send_input_hint failure after set_foreground (still admitted, not minimized) stays plain.
        {
            let err = foreground_transition(
                true,
                ForegroundOps {
                    pre_check: &mut || Ok(()),
                    is_admitted: &mut || true,
                    is_minimized: &mut || false,
                    restore: &mut || {},
                    is_foreground: &mut || false,
                    set_foreground: &mut || {},
                    attach_transfer: &mut || false,
                    send_input_hint: &mut || {
                        Err(ProtocolError::new("blocked", ErrorCode::AppBlocked))
                    },
                    bring_to_top: &mut || Ok(()),
                    sleep: &mut |_| {},
                },
            )
            .unwrap_err();
            assert_eq!(err.code, ErrorCode::AppBlocked);
            assert!(!err.outcome_uncertain());
        }

        // 4) Replacement between retry iterations (after retry 1 + sleep, before retry 2).
        {
            let mut checks = 0usize;
            let mut retries = 0usize;
            let mut sleeps = 0usize;
            let err = foreground_transition(
                false,
                ForegroundOps {
                    pre_check: &mut || Ok(()),
                    is_admitted: &mut || {
                        checks += 1;
                        checks <= 5
                    },
                    is_minimized: &mut || false,
                    restore: &mut || {},
                    is_foreground: &mut || false,
                    set_foreground: &mut || retries += 1,
                    attach_transfer: &mut || false,
                    send_input_hint: &mut || Ok(()),
                    bring_to_top: &mut || Ok(()),
                    sleep: &mut |_| sleeps += 1,
                },
            )
            .unwrap_err();
            assert_eq!(err.code, ErrorCode::RootStale);
            assert!(!err.outcome_uncertain());
            assert_eq!(retries, 2, "initial set_foreground + 1 retry before drift");
            assert_eq!(sleeps, 1);
        }

        // 5) Replacement at final post-retry verification stays plain.
        {
            let mut checks = 0usize;
            let mut retries = 0usize;
            let err = foreground_transition(
                false,
                ForegroundOps {
                    pre_check: &mut || Ok(()),
                    is_admitted: &mut || {
                        checks += 1;
                        checks <= 11
                    },
                    is_minimized: &mut || false,
                    restore: &mut || {},
                    is_foreground: &mut || false,
                    set_foreground: &mut || retries += 1,
                    attach_transfer: &mut || false,
                    send_input_hint: &mut || Ok(()),
                    bring_to_top: &mut || Ok(()),
                    sleep: &mut |_| {},
                },
            )
            .unwrap_err();
            assert_eq!(err.code, ErrorCode::RootStale);
            assert!(!err.outcome_uncertain());
            assert_eq!(retries, 5);
        }
    }

    #[test]
    fn foreground_transition_allows_safe_unaffected_captures_and_raises() {
        use std::cell::Cell;
        // Already foreground and not minimized: zero mutations, succeeds.
        let mutations = Cell::new(0usize);
        foreground_transition(
            true,
            ForegroundOps {
                pre_check: &mut || Ok(()),
                is_admitted: &mut || true,
                is_minimized: &mut || false,
                restore: &mut || mutations.set(mutations.get() + 1),
                is_foreground: &mut || true,
                set_foreground: &mut || mutations.set(mutations.get() + 1),
                attach_transfer: &mut || {
                    mutations.set(mutations.get() + 1);
                    true
                },
                send_input_hint: &mut || {
                    mutations.set(mutations.get() + 1);
                    Ok(())
                },
                bring_to_top: &mut || {
                    mutations.set(mutations.get() + 1);
                    Ok(())
                },
                sleep: &mut |_| mutations.set(mutations.get() + 1),
            },
        )
        .unwrap();
        assert_eq!(mutations.get(), 0);

        // Replacement while already foreground without any raise stays plain root_stale.
        let mut checks = 0usize;
        let err = foreground_transition(
            true,
            ForegroundOps {
                pre_check: &mut || Ok(()),
                is_admitted: &mut || {
                    checks += 1;
                    checks < 3
                },
                is_minimized: &mut || false,
                restore: &mut || {},
                is_foreground: &mut || true,
                set_foreground: &mut || {},
                attach_transfer: &mut || false,
                send_input_hint: &mut || Ok(()),
                bring_to_top: &mut || Ok(()),
                sleep: &mut |_| {},
            },
        )
        .unwrap_err();
        assert_eq!(err.code, ErrorCode::RootStale);
        assert!(!err.outcome_uncertain());

        // A raise that reaches the foreground succeeds.
        let mut foreground_calls = 0usize;
        foreground_transition(
            true,
            ForegroundOps {
                pre_check: &mut || Ok(()),
                is_admitted: &mut || true,
                is_minimized: &mut || true,
                restore: &mut || {},
                is_foreground: &mut || {
                    foreground_calls += 1;
                    foreground_calls >= 4
                },
                set_foreground: &mut || {},
                attach_transfer: &mut || false,
                send_input_hint: &mut || Ok(()),
                bring_to_top: &mut || Ok(()),
                sleep: &mut |_| {},
            },
        )
        .unwrap();
    }

    #[test]
    fn a_deadline_that_passes_after_the_hint_is_uncertain() {
        use std::cell::Cell;
        use std::rc::Rc;
        let hinted = Rc::new(Cell::new(false));
        let seen = hinted.clone();
        let error = crate::deadline::within(
            move || seen.get(),
            || {
                crate::input::with_blocklist(&json!({"blockedApps":["secret.exe"]}), || {
                    foreground_transition(
                        true,
                        ForegroundOps {
                            pre_check: &mut || Ok(()),
                            is_admitted: &mut || true,
                            is_minimized: &mut || false,
                            restore: &mut || {},
                            is_foreground: &mut || false,
                            set_foreground: &mut || {},
                            attach_transfer: &mut || false,
                            send_input_hint: &mut || {
                                crate::input::tests::post_once()?;
                                hinted.set(true);
                                Ok(())
                            },
                            bring_to_top: &mut || panic!("raised past the deadline"),
                            sleep: &mut |_| {},
                        },
                    )
                })
            },
        )
        .unwrap_err();
        assert_eq!(error.code, ErrorCode::InputDeadlineExpired);
        assert!(error.outcome_uncertain());
    }

    #[test]
    fn foreground_transition_failures_after_a_posted_hint_are_uncertain() {
        // Admission checks 6 and 7 follow the hint; `None` keeps the instance, so a
        // refused raise or a foreground that never arrives ends the transition.
        for (fail_at_check, top_refused, code) in [
            (Some(6usize), false, ErrorCode::RootStale),
            (Some(7), false, ErrorCode::RootStale),
            (None, true, ErrorCode::TargetNotFound),
            (None, false, ErrorCode::TargetNotFound),
        ] {
            let mut checks = 0usize;
            let err = crate::input::with_blocklist(&json!({"blockedApps":["secret.exe"]}), || {
                foreground_transition(
                    true,
                    ForegroundOps {
                        pre_check: &mut || Ok(()),
                        is_admitted: &mut || {
                            checks += 1;
                            fail_at_check.is_none_or(|fail| checks < fail)
                        },
                        is_minimized: &mut || false,
                        restore: &mut || {},
                        is_foreground: &mut || false,
                        set_foreground: &mut || {},
                        attach_transfer: &mut || true,
                        send_input_hint: &mut crate::input::tests::post_once,
                        bring_to_top: &mut || if top_refused { Err(()) } else { Ok(()) },
                        sleep: &mut |_| {},
                    },
                )
            })
            .unwrap_err();
            assert_eq!(err.code, code, "{fail_at_check:?} {top_refused}");
            assert!(err.outcome_uncertain(), "{fail_at_check:?} {top_refused}");
        }
    }

    #[test]
    fn window_enumeration_reports_incomplete_live_reads_and_preserves_pid_isolation() {
        // 1: visible, live, PID 7, complete
        // 2: invisible (skipped cleanly)
        // 3: visible, live, unreadable PID (taints both unfiltered and PID-scoped listings)
        // 4: visible, destroyed, unreadable PID (closed mid-scan, stays complete)
        // 5: visible, live, PID 8, incomplete per-window read (ignored when scoped to PID 7)
        // 6: visible, live, PID 7, closed mid-read
        let hwnds = [1isize, 2, 3, 4, 5, 6];
        let run = |filter_pid: Option<u64>, skip_unreadable_pid: bool| {
            let active: Vec<isize> = hwnds
                .iter()
                .copied()
                .filter(|&h| !(skip_unreadable_pid && h == 3))
                .collect();
            enumerate_windows_with(
                &active,
                filter_pid,
                |h| h != 2,
                |h| h != 4,
                |h| match h {
                    1 | 6 => Some(7),
                    5 => Some(8),
                    _ => None,
                },
                |h, pid, z_order| match h {
                    1 => WindowRead::Entry {
                        value: json!({ "windowId": h, "pid": pid, "zOrder": z_order }),
                        complete: true,
                    },
                    5 => WindowRead::Entry {
                        value: json!({ "windowId": h, "pid": pid, "zOrder": z_order }),
                        complete: false,
                    },
                    other => {
                        assert_eq!(other, 6);
                        WindowRead::Closed
                    }
                },
            )
        };

        // Unreadable PID on live hwnd 3 marks PID-7 listing incomplete.
        let tainted_pid7 = run(Some(7), false);
        assert!(!tainted_pid7.complete);
        assert_eq!(tainted_pid7.windows.len(), 1);
        assert_eq!(tainted_pid7.windows[0]["windowId"], 1);

        // Once hwnd 3 is absent, PID-8's per-window failure does not taint PID-7.
        let clean_pid7 = run(Some(7), true);
        assert!(clean_pid7.complete);
        assert_eq!(clean_pid7.windows.len(), 1);

        // Unfiltered listing still sees PID-8's incomplete per-window read.
        let unfiltered = run(None, true);
        assert!(!unfiltered.complete);
        assert_eq!(unfiltered.windows.len(), 2);
    }
}
