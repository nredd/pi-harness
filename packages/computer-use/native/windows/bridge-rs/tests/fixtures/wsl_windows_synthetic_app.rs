//! Disposable Win32 GUI fixture for opt-in WSL2 -> Windows stock-Pi end-to-end tests.
//! Refuses launch unless `PI_CU_WSL_WINDOWS_LIVE=1` is set. A `state` line on stdin prints what the
//! menus and the owned popup saw and what the entry field holds. A right click opens a context
//! menu. `popup` shows an owned popup over this window, `popup <hwnd>` over another process's
//! window, and `popup-close` destroys it. `popup-through` shows one that clicks pass
//! through, as through a tooltip. After `slow <ms>`, the slow control sleeps that long before
//! it answers each UIA provider request (`WM_GETOBJECT`); `slow 0` ends that. `replaceable` shows a
//! second window whose button closes it and opens a successor.
#[cfg(windows)]
mod native {
    use serde_json::json;
    use std::ffi::OsStr;
    use std::io::{BufRead, BufReader};
    use std::sync::atomic::{AtomicIsize, AtomicU64, AtomicUsize, Ordering};
    use std::sync::{mpsc, Mutex, PoisonError};
    use std::time::Duration;
    use windows::core::{w, PCWSTR};
    use windows::Win32::Foundation::{COLORREF, HINSTANCE, HWND, LPARAM, LRESULT, RECT, WPARAM};
    use windows::Win32::Graphics::Gdi::{
        BeginPaint, CreateSolidBrush, DeleteObject, EndPaint, FillRect, InvalidateRect, HBRUSH,
        HDC, HGDIOBJ, PAINTSTRUCT,
    };
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::UI::Accessibility::UiaClientsAreListening;
    use windows::Win32::UI::HiDpi::{
        SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
    };
    use windows::Win32::UI::Input::KeyboardAndMouse::SetFocus;
    use windows::Win32::UI::WindowsAndMessaging::{
        AppendMenuW, CreateMenu, CreatePopupMenu, CreateWindowExW, DefWindowProcW, DestroyMenu,
        DestroyWindow, DispatchMessageW, GetMessageW, GetWindowRect, GetWindowTextLengthW,
        GetWindowTextW, PostMessageW, PostQuitMessage, RegisterClassW, SendMessageW,
        SetLayeredWindowAttributes, SetWindowTextW, ShowWindow, TrackPopupMenu, TranslateMessage,
        BM_SETSTYLE, BS_DEFPUSHBUTTON, ES_AUTOHSCROLL, HMENU, LWA_ALPHA, MA_NOACTIVATE, MF_POPUP,
        MF_STRING, MSG, SC_MINIMIZE, SW_SHOW, SW_SHOWNOACTIVATE, TPM_LEFTALIGN, TPM_RIGHTBUTTON,
        WINDOW_EX_STYLE, WINDOW_STYLE, WM_APP, WM_CLOSE, WM_COMMAND, WM_CONTEXTMENU, WM_DESTROY,
        WM_ENTERMENULOOP, WM_EXITMENULOOP, WM_GETOBJECT, WM_INITMENUPOPUP, WM_LBUTTONUP,
        WM_MENUCHAR, WM_MENUSELECT, WM_MOUSEACTIVATE, WM_PAINT, WM_PRINTCLIENT, WM_SETFOCUS,
        WM_SYSCOMMAND, WM_UNINITMENUPOPUP, WNDCLASSW, WS_BORDER, WS_CHILD, WS_EX_LAYERED,
        WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TRANSPARENT, WS_OVERLAPPEDWINDOW, WS_POPUP,
        WS_TABSTOP, WS_VISIBLE,
    };

    const ID_APPLY_BUTTON: usize = 102;
    const ID_FILE_NEW: usize = 201;
    const ID_FILE_OPEN: usize = 202;
    const ID_CONTEXT_ALPHA: usize = 301;
    const ID_CONTEXT_BETA: usize = 302;
    /// What the menus saw, in order.
    static MENU_EVENTS: Mutex<Vec<String>> = Mutex::new(Vec::new());
    /// Show the owned popup over the window whose handle is in `lParam` (0: this one),
    /// click-through when `wParam` is 1.
    const WM_SHOW_POPUP: u32 = WM_APP + 1;
    /// Destroy the owned popup.
    const WM_CLOSE_POPUP: u32 = WM_APP + 2;
    /// Show a window whose one button replaces it with another window of this process.
    const WM_SHOW_REPLACEABLE: u32 = WM_APP + 3;
    static POPUP_HWND: AtomicIsize = AtomicIsize::new(0);
    static CLICKS: AtomicUsize = AtomicUsize::new(0);
    /// Delay of the slow control's UIA provider, in milliseconds.
    static SLOW_MS: AtomicU64 = AtomicU64::new(0);
    static EDIT_HWND: AtomicIsize = AtomicIsize::new(0);
    static STATUS_HWND: AtomicIsize = AtomicIsize::new(0);

    unsafe fn set_text(hwnd: HWND, text: &str) {
        let mut wide: Vec<u16> = text.encode_utf16().collect();
        wide.push(0);
        let _ = SetWindowTextW(hwnd, PCWSTR(wide.as_ptr()));
        let _ = InvalidateRect(hwnd, None, true);
    }

    unsafe fn read_window_text(hwnd: HWND) -> String {
        let len = GetWindowTextLengthW(hwnd);
        if len <= 0 {
            return String::new();
        }
        let mut buf = vec![0u16; (len as usize) + 2];
        let copied = GetWindowTextW(hwnd, &mut buf);
        String::from_utf16_lossy(&buf[..copied as usize])
    }

    fn menu_event(event: String) {
        MENU_EVENTS
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .push(event);
    }

    fn is_menu_command(id: usize) -> bool {
        matches!(
            id,
            ID_FILE_NEW | ID_FILE_OPEN | ID_CONTEXT_ALPHA | ID_CONTEXT_BETA
        )
    }

    /// A context menu with two commands at the screen point of `WM_CONTEXTMENU`. It
    /// returns once the menu closed.
    unsafe fn track_context_menu(hwnd: HWND, point: LPARAM) {
        let menu = CreatePopupMenu().expect("create context menu");
        AppendMenuW(menu, MF_STRING, ID_CONTEXT_ALPHA, w!("&Alpha")).expect("append Alpha");
        AppendMenuW(menu, MF_STRING, ID_CONTEXT_BETA, w!("&Beta")).expect("append Beta");
        let _ = TrackPopupMenu(
            menu,
            TPM_LEFTALIGN | TPM_RIGHTBUTTON,
            i32::from(point.0 as u16 as i16),
            i32::from((point.0 >> 16) as u16 as i16),
            0,
            hwnd,
            None,
        );
        let _ = DestroyMenu(menu);
    }

    /// A `File` menu bar item with two commands, each with its mnemonic.
    unsafe fn file_menu_bar() -> HMENU {
        let file = CreatePopupMenu().expect("create File menu");
        AppendMenuW(file, MF_STRING, ID_FILE_NEW, w!("&New")).expect("append New");
        AppendMenuW(file, MF_STRING, ID_FILE_OPEN, w!("&Open")).expect("append Open");
        let bar = CreateMenu().expect("create menu bar");
        AppendMenuW(bar, MF_POPUP, file.0 as usize, w!("&File")).expect("append File");
        bar
    }

    unsafe extern "system" fn root_proc(
        hwnd: HWND,
        message: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        match message {
            WM_PAINT | WM_PRINTCLIENT => {
                let mut paint = PAINTSTRUCT::default();
                let dc = if message == WM_PAINT {
                    BeginPaint(hwnd, &mut paint)
                } else {
                    HDC(wparam.0 as *mut _)
                };
                let left = CreateSolidBrush(COLORREF(0x004080c0));
                let right = CreateSolidBrush(COLORREF(0x00c08040));
                FillRect(
                    dc,
                    &RECT {
                        left: 0,
                        top: 0,
                        right: 260,
                        bottom: 320,
                    },
                    left,
                );
                FillRect(
                    dc,
                    &RECT {
                        left: 260,
                        top: 0,
                        right: 520,
                        bottom: 320,
                    },
                    right,
                );
                let _ = DeleteObject(HGDIOBJ(left.0));
                let _ = DeleteObject(HGDIOBJ(right.0));
                if message == WM_PAINT {
                    let _ = EndPaint(hwnd, &paint);
                }
                LRESULT(0)
            }
            WM_ENTERMENULOOP | WM_EXITMENULOOP | WM_INITMENUPOPUP | WM_UNINITMENUPOPUP => {
                menu_event(
                    match message {
                        WM_ENTERMENULOOP => "enter",
                        WM_EXITMENULOOP => "exit",
                        WM_INITMENUPOPUP => "popup",
                        _ => "popup-closed",
                    }
                    .to_owned(),
                );
                DefWindowProcW(hwnd, message, wparam, lparam)
            }
            // A character the open menu read that is no mnemonic of its items.
            WM_MENUCHAR => {
                let code = (wparam.0 & 0xffff) as u32;
                menu_event(format!("char:{}", char::from_u32(code).unwrap_or('?')));
                DefWindowProcW(hwnd, message, wparam, lparam)
            }
            // The highlighted command; the menu bar item itself and the menu closing are not commands.
            WM_MENUSELECT => {
                let id = wparam.0 & 0xffff;
                if is_menu_command(id) {
                    menu_event(format!("select:{id}"));
                }
                DefWindowProcW(hwnd, message, wparam, lparam)
            }
            WM_COMMAND => {
                let id = wparam.0 & 0xffff;
                if is_menu_command(id) {
                    menu_event(format!("command:{id}"));
                }
                if id == ID_APPLY_BUTTON {
                    let edit = HWND(EDIT_HWND.load(Ordering::SeqCst) as *mut _);
                    let status = HWND(STATUS_HWND.load(Ordering::SeqCst) as *mut _);
                    if !edit.0.is_null() && !status.0.is_null() {
                        let entered = read_window_text(edit);
                        set_text(status, &format!("Applied: {entered}"));
                    }
                }
                LRESULT(0)
            }
            // A right click on the window or a child without its own context menu.
            WM_CONTEXTMENU if lparam.0 != -1 => {
                track_context_menu(hwnd, lparam);
                LRESULT(0)
            }
            WM_SHOW_POPUP => {
                let owner = if lparam.0 == 0 {
                    hwnd
                } else {
                    HWND(lparam.0 as *mut _)
                };
                show_popup(owner, wparam.0 == 1);
                LRESULT(0)
            }
            // A click on the window itself, such as one passed through a popup.
            WM_LBUTTONUP => {
                menu_event("window-click".to_owned());
                LRESULT(0)
            }
            WM_SHOW_REPLACEABLE => {
                let button = second_window(w!("Pi CU Replaceable"));
                CreateWindowExW(
                    WINDOW_EX_STYLE(0),
                    w!("BUTTON"),
                    w!("Replace"),
                    WS_CHILD | WS_VISIBLE,
                    20,
                    20,
                    160,
                    40,
                    button,
                    None,
                    None,
                    None,
                )
                .expect("create Replace button");
                LRESULT(0)
            }
            WM_CLOSE_POPUP => {
                close_popup();
                LRESULT(0)
            }
            // Like a dialog, hand the window's focus to its entry field.
            WM_SETFOCUS => {
                let edit = HWND(EDIT_HWND.load(Ordering::SeqCst) as *mut _);
                if !edit.0.is_null() {
                    let _ = SetFocus(edit);
                }
                LRESULT(0)
            }
            WM_CLOSE => {
                let _ = DestroyWindow(hwnd);
                LRESULT(0)
            }
            WM_DESTROY => {
                PostQuitMessage(0);
                LRESULT(0)
            }
            _ => DefWindowProcW(hwnd, message, wparam, lparam),
        }
    }

    /// Fill the `size` corner of `hwnd` with `color` for `WM_PAINT` or `WM_PRINTCLIENT`.
    unsafe fn paint_fill(
        hwnd: HWND,
        message: u32,
        wparam: WPARAM,
        color: COLORREF,
        size: (i32, i32),
    ) -> LRESULT {
        let mut paint = PAINTSTRUCT::default();
        let dc = if message == WM_PAINT {
            BeginPaint(hwnd, &mut paint)
        } else {
            HDC(wparam.0 as *mut _)
        };
        let fill = CreateSolidBrush(color);
        let area = RECT {
            left: 0,
            top: 0,
            right: size.0,
            bottom: size.1,
        };
        FillRect(dc, &area, fill);
        let _ = DeleteObject(HGDIOBJ(fill.0));
        if message == WM_PAINT {
            let _ = EndPaint(hwnd, &paint);
        }
        LRESULT(0)
    }

    /// A window beside the main one.
    unsafe fn second_window(title: PCWSTR) -> HWND {
        let instance = HINSTANCE(GetModuleHandleW(None).expect("module handle").0);
        CreateWindowExW(
            WINDOW_EX_STYLE(0),
            w!("PiWslSecondWindow"),
            title,
            WS_OVERLAPPEDWINDOW | WS_VISIBLE,
            700,
            120,
            320,
            160,
            None,
            None,
            instance,
            None,
        )
        .expect("create second window")
    }

    /// Its button opens the successor window, then destroys this one.
    unsafe extern "system" fn second_proc(
        hwnd: HWND,
        message: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        if message == WM_COMMAND {
            second_window(w!("Pi CU Successor"));
            let _ = DestroyWindow(hwnd);
            return LRESULT(0);
        }
        DefWindowProcW(hwnd, message, wparam, lparam)
    }

    /// A popup that never takes focus, as a flyout does, and records its clicks.
    unsafe extern "system" fn popup_proc(
        hwnd: HWND,
        message: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        match message {
            WM_MOUSEACTIVATE => LRESULT(MA_NOACTIVATE as isize),
            WM_LBUTTONUP => {
                menu_event("popup-click".to_owned());
                LRESULT(0)
            }
            WM_PAINT | WM_PRINTCLIENT => {
                paint_fill(hwnd, message, wparam, COLORREF(0x0000c000), (200, 40))
            }
            _ => DefWindowProcW(hwnd, message, wparam, lparam),
        }
    }

    /// Show the popup at a fixed offset inside `owner`, replacing an earlier one. A
    /// `through` popup is layered and transparent, so clicks pass to what lies beneath.
    unsafe fn show_popup(owner: HWND, through: bool) {
        close_popup();
        let mut rect = RECT::default();
        GetWindowRect(owner, &mut rect).expect("owner bounds");
        let instance = HINSTANCE(GetModuleHandleW(None).expect("module handle").0);
        let popup = CreateWindowExW(
            WS_EX_NOACTIVATE
                | WS_EX_TOOLWINDOW
                | if through {
                    WS_EX_LAYERED | WS_EX_TRANSPARENT
                } else {
                    WINDOW_EX_STYLE(0)
                },
            w!("PiWslOwnedPopup"),
            w!("Synthetic popup"),
            WS_POPUP,
            rect.left + 40,
            rect.top + 250,
            200,
            40,
            owner,
            None,
            instance,
            None,
        )
        .expect("create owned popup");
        if through {
            // A layered window is not shown before its attributes are set.
            SetLayeredWindowAttributes(popup, COLORREF(0), 255, LWA_ALPHA).expect("opaque popup");
        }
        let _ = ShowWindow(popup, SW_SHOWNOACTIVATE);
        POPUP_HWND.store(popup.0 as isize, Ordering::SeqCst);
    }

    unsafe fn close_popup() {
        let popup = POPUP_HWND.swap(0, Ordering::SeqCst);
        if popup != 0 {
            let _ = DestroyWindow(HWND(popup as *mut _));
        }
    }

    unsafe extern "system" fn label_proc(
        hwnd: HWND,
        message: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        if message == WM_LBUTTONUP {
            let count = CLICKS.fetch_add(1, Ordering::SeqCst) + 1;
            set_text(hwnd, &format!("Clicked: {count}"));
            return LRESULT(0);
        }
        if message == WM_GETOBJECT
            && CLICKS.load(Ordering::SeqCst) == 0
            && UiaClientsAreListening().as_bool()
        {
            let _ = SetWindowTextW(hwnd, w!("Unread message complete synthetic label"));
        }
        if message == WM_PAINT || message == WM_PRINTCLIENT {
            return paint_fill(hwnd, message, wparam, COLORREF(0x002266aa), (420, 44));
        }
        DefWindowProcW(hwnd, message, wparam, lparam)
    }

    /// A control behind a slow UIA provider; it records its clicks.
    unsafe extern "system" fn slow_proc(
        hwnd: HWND,
        message: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        match message {
            WM_GETOBJECT => {
                std::thread::sleep(Duration::from_millis(SLOW_MS.load(Ordering::SeqCst)));
                DefWindowProcW(hwnd, message, wparam, lparam)
            }
            WM_LBUTTONUP => {
                menu_event("slow-click".to_owned());
                LRESULT(0)
            }
            WM_PAINT | WM_PRINTCLIENT => {
                paint_fill(hwnd, message, wparam, COLORREF(0x00404040), (160, 30))
            }
            _ => DefWindowProcW(hwnd, message, wparam, lparam),
        }
    }

    pub fn run() -> i32 {
        if std::env::var_os("PI_CU_WSL_WINDOWS_LIVE").as_deref() != Some(OsStr::new("1")) {
            eprintln!("WSL_WINDOWS_FIXTURE_NOT_RUN: PI_CU_WSL_WINDOWS_LIVE=1 is required");
            return 77;
        }
        let title_wide: Vec<u16> = std::env::var("PI_CU_WSL_WINDOWS_TITLE")
            .unwrap_or_else(|_| "Pi WSL Windows Synthetic App".to_owned())
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();

        let (tx, rx) = mpsc::channel::<isize>();
        let ui_thread = std::thread::spawn(move || unsafe {
            let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
            let instance = HINSTANCE(GetModuleHandleW(None).expect("module handle").0);
            let root_class = WNDCLASSW {
                lpfnWndProc: Some(root_proc),
                hInstance: instance,
                hbrBackground: HBRUSH::default(),
                lpszClassName: w!("PiWslWindowsSyntheticApp"),
                ..Default::default()
            };
            assert_ne!(RegisterClassW(&root_class), 0, "register root class");
            let label_class = WNDCLASSW {
                lpfnWndProc: Some(label_proc),
                hInstance: instance,
                lpszClassName: w!("PiWslNoninvokableControl"),
                ..Default::default()
            };
            assert_ne!(RegisterClassW(&label_class), 0, "register label class");

            let popup_class = WNDCLASSW {
                lpfnWndProc: Some(popup_proc),
                hInstance: instance,
                lpszClassName: w!("PiWslOwnedPopup"),
                ..Default::default()
            };
            assert_ne!(RegisterClassW(&popup_class), 0, "register popup class");
            let slow_class = WNDCLASSW {
                lpfnWndProc: Some(slow_proc),
                hInstance: instance,
                lpszClassName: w!("PiWslSlowControl"),
                ..Default::default()
            };
            assert_ne!(RegisterClassW(&slow_class), 0, "register slow class");
            let second_class = WNDCLASSW {
                lpfnWndProc: Some(second_proc),
                hInstance: instance,
                lpszClassName: w!("PiWslSecondWindow"),
                ..Default::default()
            };
            assert_ne!(RegisterClassW(&second_class), 0, "register second class");

            let root = CreateWindowExW(
                WINDOW_EX_STYLE(0),
                w!("PiWslWindowsSyntheticApp"),
                PCWSTR(title_wide.as_ptr()),
                WS_OVERLAPPEDWINDOW | WS_VISIBLE,
                120,
                120,
                520,
                320,
                None,
                file_menu_bar(),
                instance,
                None,
            )
            .expect("create synthetic window");

            let _prompt = CreateWindowExW(
                WINDOW_EX_STYLE(0),
                w!("STATIC"),
                w!("Synthetic entry"),
                WS_CHILD | WS_VISIBLE,
                20,
                16,
                220,
                20,
                root,
                None,
                instance,
                None,
            )
            .expect("create prompt static");

            let edit = CreateWindowExW(
                WINDOW_EX_STYLE(0),
                w!("EDIT"),
                w!(""),
                WS_CHILD
                    | WS_VISIBLE
                    | WS_BORDER
                    | WS_TABSTOP
                    | WINDOW_STYLE(ES_AUTOHSCROLL as u32),
                20,
                40,
                320,
                28,
                root,
                HMENU(101 as *mut _),
                instance,
                None,
            )
            .expect("create edit control");
            EDIT_HWND.store(edit.0 as isize, Ordering::SeqCst);

            let apply = CreateWindowExW(
                WINDOW_EX_STYLE(0),
                w!("BUTTON"),
                w!("Apply"),
                WS_CHILD | WS_VISIBLE | WS_TABSTOP | WINDOW_STYLE(BS_DEFPUSHBUTTON as u32),
                356,
                40,
                110,
                28,
                root,
                HMENU(ID_APPLY_BUTTON as *mut _),
                instance,
                None,
            )
            .expect("create apply button");
            let _ = SendMessageW(apply, BM_SETSTYLE, WPARAM(0), LPARAM(0));

            let status = CreateWindowExW(
                WINDOW_EX_STYLE(0),
                w!("STATIC"),
                w!("Status: Ready"),
                WS_CHILD | WS_VISIBLE,
                20,
                84,
                440,
                24,
                root,
                HMENU(103 as *mut _),
                instance,
                None,
            )
            .expect("create status label");
            STATUS_HWND.store(status.0 as isize, Ordering::SeqCst);

            let _noninvokable = CreateWindowExW(
                WINDOW_EX_STYLE(0),
                w!("PiWslNoninvokableControl"),
                w!("Awaiting assistive discovery"),
                WS_CHILD | WS_VISIBLE,
                20,
                130,
                420,
                44,
                root,
                HMENU(104 as *mut _),
                instance,
                None,
            )
            .expect("create noninvokable child");

            // Clear of the popups, which lie over the window's lower left.
            let _slow = CreateWindowExW(
                WINDOW_EX_STYLE(0),
                w!("PiWslSlowControl"),
                w!("Slow provider control"),
                WS_CHILD | WS_VISIBLE,
                300,
                190,
                160,
                30,
                root,
                HMENU(105 as *mut _),
                instance,
                None,
            )
            .expect("create slow control");

            let _ = ShowWindow(root, SW_SHOW);
            let _ = SetFocus(edit);
            tx.send(root.0 as isize).expect("publish root hwnd");

            let mut msg = MSG::default();
            while GetMessageW(&mut msg, None, 0, 0).as_bool() {
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        });

        let hwnd = rx
            .recv_timeout(Duration::from_secs(5))
            .expect("synthetic window failed to initialize");
        println!("{}", json!({ "pid": std::process::id(), "hwnd": hwnd }));
        let _ = std::io::Write::flush(&mut std::io::stdout());

        for line in BufReader::new(std::io::stdin()).lines() {
            match line.as_deref() {
                Ok("minimize") => unsafe {
                    let _ = PostMessageW(
                        HWND(hwnd as *mut _),
                        WM_SYSCOMMAND,
                        WPARAM(SC_MINIMIZE as usize),
                        LPARAM(0),
                    );
                },
                Ok("state") => {
                    let edit = HWND(EDIT_HWND.load(Ordering::SeqCst) as *mut _);
                    // SAFETY: reads the text of this process's own edit control.
                    let entry = unsafe { read_window_text(edit) };
                    let menu = MENU_EVENTS
                        .lock()
                        .unwrap_or_else(PoisonError::into_inner)
                        .clone();
                    println!("{}", json!({ "menu": menu, "entry": entry }));
                    let _ = std::io::Write::flush(&mut std::io::stdout());
                }
                Ok("close") => break,
                // SAFETY: posts to this process's own window.
                Ok("replaceable") => unsafe {
                    let _ = PostMessageW(
                        HWND(hwnd as *mut _),
                        WM_SHOW_REPLACEABLE,
                        WPARAM(0),
                        LPARAM(0),
                    );
                },
                Ok(command) if command.starts_with("slow ") => {
                    let delay = command.trim_start_matches("slow ").parse();
                    SLOW_MS.store(delay.expect("slow <ms>"), Ordering::SeqCst);
                }
                Ok(command) if command.starts_with("popup") => {
                    let (name, owner) = command.split_once(' ').unwrap_or((command, ""));
                    let message = if name == "popup-close" {
                        WM_CLOSE_POPUP
                    } else {
                        WM_SHOW_POPUP
                    };
                    let through = usize::from(name == "popup-through");
                    let owner: isize = owner.parse().unwrap_or(0);
                    // SAFETY: posts to this process's own window.
                    unsafe {
                        let _ = PostMessageW(
                            HWND(hwnd as *mut _),
                            message,
                            WPARAM(through),
                            LPARAM(owner),
                        );
                    }
                }
                Ok(_) => {}
                Err(_) => break,
            }
        }
        unsafe {
            let _ = PostMessageW(HWND(hwnd as *mut _), WM_CLOSE, WPARAM(0), LPARAM(0));
        }
        let _ = ui_thread.join();
        0
    }
}

fn main() {
    #[cfg(windows)]
    std::process::exit(native::run());
    #[cfg(not(windows))]
    {
        eprintln!("WSL_WINDOWS_FIXTURE_NOT_RUN: Windows execution required");
        std::process::exit(77);
    }
}
