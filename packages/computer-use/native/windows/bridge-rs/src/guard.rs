//! Fail-closed decision boundary between live UIA evidence and physical input.
//!
//! UIA and Win32 are external dependencies. Callers supply their current results,
//! never screenshot coordinates, and keep the physical-input lease throughout.

use crate::window::WindowInstance;
use crate::{ErrorCode, ProtocolError};
use serde::Serialize;
use std::panic::Location;

/// Mark `error` uncertain when input or a mutating call already ran.
#[track_caller]
pub fn uncertain_if(uncertain: bool, mut error: ProtocolError) -> ProtocolError {
    if uncertain {
        error.mark_uncertain();
    }
    error
}

/// Observe the result of an already delivered mutation exactly once.
/// Post-delivery read failures cannot acknowledge that no action happened.
/// The exit report names the step that posted input, or else this call (a semantic mutation).
#[track_caller]
pub fn observe_after_delivery<T>(
    read: impl FnOnce() -> Result<T, ProtocolError>,
) -> Result<T, ProtocolError> {
    let step = Location::caller();
    read().map_err(|error| {
        let plain = !error.outcome_uncertain();
        let mut error = crate::input::uncertain_if_posted(error);
        if plain {
            error.message = format!("Post-delivery observation failed: {error}");
            error.mark_uncertain_at(step);
        }
        error
    })
}

/// Report observed value evidence without replaying or hiding a definite mismatch.
/// Password writes have no readable evidence and therefore remain unknown.
pub fn written_text_response(expected: &str, actual: Option<&str>) -> serde_json::Value {
    let mut response = serde_json::json!({
        "outcome": actual.map_or("unknown", |value| if value == expected { "worked" } else { "didnt" }),
        "performed": { "grounding": "description", "delivery": "ax" }
    });
    if let Some(value) = actual {
        response["evidence"] = serde_json::json!({ "value": value });
    }
    response
}

/// Observe a value after SetValue; the password property is queried before delivery.
#[track_caller]
pub fn read_written_text(
    password: bool,
    read: impl FnOnce() -> Result<String, ProtocolError>,
) -> Result<Option<String>, ProtocolError> {
    if password {
        return Ok(None);
    }
    observe_after_delivery(read).map(Some)
}

/// Physical screen bounds in the helper's per-monitor-aware coordinate space.
#[derive(Clone, Copy, Debug)]
pub struct Bounds {
    /// Left edge, including negative virtual desktop origins.
    pub x: f64,
    /// Top edge.
    pub y: f64,
    /// Positive width.
    pub width: f64,
    /// Positive height.
    pub height: f64,
}

impl Bounds {
    /// Whether all edges are finite and the rectangle has positive extent.
    pub fn valid(self) -> bool {
        [
            self.x,
            self.y,
            self.width,
            self.height,
            self.x + self.width,
            self.y + self.height,
        ]
        .iter()
        .all(|value| value.is_finite())
            && self.width > 0.0
            && self.height > 0.0
    }

    /// Containment of an actual integer pixel; right/bottom edges are exclusive.
    pub fn contains(self, x: f64, y: f64) -> bool {
        self.valid()
            && x.is_finite()
            && y.is_finite()
            && x >= self.x
            && y >= self.y
            && x < self.x + self.width
            && y < self.y + self.height
    }
}

/// Validate the whole path before the first mutation, never skipping a vertex.
pub fn validate_path(
    window: Bounds,
    target: Option<Bounds>,
    points: &[(f64, f64)],
    mut hit: impl FnMut(f64, f64) -> Result<bool, ProtocolError>,
) -> Result<(), ProtocolError> {
    if points.is_empty() {
        return Err(ProtocolError::new(
            "No resolved input points",
            ErrorCode::CoordinateBlocked,
        ));
    }
    for &(x, y) in points {
        if x != x.round()
            || y != y.round()
            || !window.contains(x, y)
            || target.is_some_and(|bounds| !bounds.contains(x, y))
        {
            return Err(ProtocolError::new(
                "Input vertex is outside its current target",
                ErrorCode::CoordinateBlocked,
            ));
        }
        if !hit(x, y)? {
            return Err(ProtocolError::new(
                "Input vertex is occluded",
                ErrorCode::OccludedTarget,
            ));
        }
    }
    Ok(())
}

/// Admit every vertex before invoking any mutation, including focus/restore.
pub fn deliver_path<T>(
    window: Bounds,
    target: Option<Bounds>,
    points: &[(f64, f64)],
    hit: impl FnMut(f64, f64) -> Result<bool, ProtocolError>,
    mutate: impl FnOnce() -> Result<T, ProtocolError>,
) -> Result<T, ProtocolError> {
    validate_path(window, target, points, hit)?;
    mutate()
}

/// Move focus and read it back. No input has been posted yet, so every failure is a
/// plain refusal: `root_stale` keeps its code, what `rewrite` keeps is left as it is,
/// anything else is `focus_not_acquired`. A read-back past the request deadline keeps
/// that code and, like the others, says focus may have moved.
pub fn deliver_focus(
    set: impl FnOnce() -> Result<(), ProtocolError>,
    verify: impl FnOnce() -> Result<bool, ProtocolError>,
) -> Result<(), ProtocolError> {
    let refusal = |detail: &str, code: ErrorCode| {
        ProtocolError::new(
            format!("{detail}; no input was posted, though focus may have moved"),
            code,
        )
    };
    let failed = |error: ProtocolError| {
        let rewritten = error.rewrite(|error| {
            Ok(match error.code {
                ErrorCode::RootStale => refusal(&error.message, ErrorCode::RootStale),
                _ => refusal(&error.message, ErrorCode::FocusNotAcquired),
            })
        });
        let (Ok(error) | Err(error)) = rewritten;
        error
    };
    set().map_err(failed)?;
    let reached = verify().map_err(|error| match error.code {
        ErrorCode::InputDeadlineExpired => refusal(&error.message, error.code),
        _ => failed(error),
    })?;
    if !reached {
        return Err(refusal(
            "Keyboard focus did not reach the target",
            ErrorCode::FocusNotAcquired,
        ));
    }
    Ok(())
}

/// What a control's `ValuePattern` and TextPattern report about being read-only.
pub type ReadOnlySignals = (Option<bool>, Option<Option<bool>>);

/// The read-only signals of a text control that may take input, or `None`. A read-only
/// signal from either query refuses, and so does a failed query: input is never posted
/// on a guess. `value` is `None` without a ValuePattern; `text` is `None` without a
/// TextPattern, `Some(None)` when it reports no flag. A query failure that
/// `ProtocolError::rewrite` keeps is returned, not read as read-only.
pub fn writable_signals(
    value: Result<Option<bool>, ProtocolError>,
    text: Result<Option<Option<bool>>, ProtocolError>,
) -> Result<Option<ReadOnlySignals>, ProtocolError> {
    for failure in [value.as_ref().err(), text.as_ref().err()]
        .into_iter()
        .flatten()
    {
        failure.clone().rewrite(|_| Ok(()))?;
    }
    let (Ok(value), Ok(text)) = (value, text) else {
        return Ok(None);
    };
    Ok((value != Some(true) && text != Some(Some(true))).then_some((value, text)))
}

/// Whether a `Document` control takes typed text: it can hold focus, is enabled and
/// has a read-only signal that does not refuse (`writable_signals`).
pub fn document_editable(
    focusable: bool,
    enabled: bool,
    value: Result<Option<bool>, ProtocolError>,
    text: Result<Option<Option<bool>>, ProtocolError>,
) -> Result<bool, ProtocolError> {
    let signals = writable_signals(value, text)?;
    Ok(focusable
        && enabled
        && signals.is_some_and(|(value, text)| value.is_some() || text.is_some()))
}

/// Refuse a `ValuePattern` write to a control whose value is read-only.
pub fn admit_value_write(read_only: bool) -> Result<(), ProtocolError> {
    if read_only {
        return Err(ProtocolError::new(
            "Target value is read-only",
            ErrorCode::TargetNotEditable,
        ));
    }
    Ok(())
}

/// `GUITHREADINFO.flags` bits of an open menu: `GUI_INMENUMODE`, `GUI_SYSTEMMENUMODE`
/// and `GUI_POPUPMENUMODE`. A menu takes no focus, yet its modal loop reads the keys.
pub const GUI_MENU_FLAGS: u32 = 0x04 | 0x08 | 0x10;

/// `GUITHREADINFO.flags` bit of a thread in its modal loop for moving or sizing a
/// window: `GUI_INMOVESIZE`.
pub const GUI_MOVE_SIZE_FLAG: u32 = 0x02;

/// Whether the foreground GUI thread, with `flags` and `hwndMoveSize` `moving`, is
/// moving or sizing the window `hwnd` itself.
pub fn moving_or_sizing(hwnd: isize, flags: u32, moving: isize) -> bool {
    flags & GUI_MOVE_SIZE_FLAG != 0 && moving == hwnd
}

/// The window that has keyboard focus, as input admission sees it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FocusedWindow {
    /// Its handle: the focus window, else the active one.
    pub window: isize,
    /// Owning process.
    pub pid: u32,
    /// Its thread is in menu mode.
    pub in_menu: bool,
}

impl FocusedWindow {
    /// The process `input` would reach. An open menu reads typed characters as its
    /// mnemonics, so only `keypress`, which may navigate or dismiss it, goes through.
    pub fn admit(self, input: Keyboard) -> Result<u32, ProtocolError> {
        if self.in_menu && input != Keyboard::Keys {
            return Err(ProtocolError::new(
                "An open menu would read the text as commands; dismiss the menu first",
                ErrorCode::FocusNotAcquired,
            ));
        }
        Ok(self.pid)
    }
}

/// Map a failed focus query made before any input was posted: `root_stale` and what
/// `rewrite` keeps keep their code, anything else is `focus_not_acquired`.
pub fn focus_refusal(error: ProtocolError) -> ProtocolError {
    let rewritten = error.rewrite(|error| {
        Ok(match error.code {
            ErrorCode::RootStale => error,
            _ => ProtocolError::new(error.message, ErrorCode::FocusNotAcquired),
        })
    });
    let (Ok(error) | Err(error)) = rewritten;
    error
}

/// Whether `target` is a control that can take focus only for itself: not the window
/// root, and nothing inside it.
pub fn leaf_control(
    target: &[i32],
    window_root: &[i32],
    has_child: impl FnOnce() -> Result<bool, ProtocolError>,
) -> Result<bool, ProtocolError> {
    Ok(target != window_root && !has_child()?)
}

/// Whether focus is known to be inside the target already. When that read fails, only a
/// `leaf` target goes on to `SetFocus`: on the window root or a container it could take
/// focus from the child that has it, so those refuse. `root_stale` and what
/// `ProtocolError::rewrite` keeps always refuse.
pub fn already_focused(
    probe: Result<bool, ProtocolError>,
    leaf: impl FnOnce() -> Result<bool, ProtocolError>,
) -> Result<bool, ProtocolError> {
    probe.or_else(|error| {
        error.rewrite(|error| match error.code {
            ErrorCode::RootStale => Err(error),
            _ => match leaf() {
                Ok(true) => Ok(false),
                Ok(false) => Err(focus_refusal(error)),
                Err(unknown) => Err(focus_refusal(unknown)),
            },
        })
    })
}

/// What `GUITHREADINFO` says about the foreground thread.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct GuiThread {
    /// `hwndFocus`, 0 where none is reported.
    pub focus: isize,
    /// `hwndActive`.
    pub active: isize,
    /// `flags`, with the menu-mode bits of `GUI_MENU_FLAGS`.
    pub flags: u32,
}

/// Refuse text for an open menu in the focused `window`; an unidentified window is
/// left to the focus checks that follow.
pub fn refuse_menu(input: Keyboard, window: Option<FocusedWindow>) -> Result<(), ProtocolError> {
    window.map(|window| window.admit(input)).transpose()?;
    Ok(())
}

/// The process of the window that has keyboard focus, while the foreground window and
/// that focused window both belong to the top-level `hwnd`; `None` otherwise, or when
/// either is unidentified. `gui` describes the foreground thread: the active window
/// stands in when no focus window is reported.
pub fn focused_window(
    hwnd: isize,
    foreground: isize,
    gui: Option<GuiThread>,
    root_of: impl Fn(isize) -> isize,
    pid_of: impl Fn(isize) -> Option<u32>,
) -> Option<FocusedWindow> {
    let inside = |window: isize| window != 0 && root_of(window) == hwnd;
    let GuiThread {
        focus,
        active,
        flags,
    } = gui?;
    let focused = if focus != 0 { focus } else { active };
    (inside(foreground) && inside(focused))
        .then(|| pid_of(focused))
        .flatten()
        .map(|pid| FocusedWindow {
            window: focused,
            pid,
            in_menu: flags & GUI_MENU_FLAGS != 0,
        })
}

/// `WS_POPUP`: a window style of a top-level window that is not a framed window.
pub const WS_POPUP_STYLE: u32 = 0x8000_0000;

/// `WS_CAPTION`: both bits set means a title bar, as a dialog or tool window has.
pub const WS_CAPTION_STYLE: u32 = 0x00C0_0000;

/// `WS_EX_LAYERED | WS_EX_TRANSPARENT`: with both set, clicks pass through the window to
/// what lies beneath, as through a tooltip.
pub const WS_EX_CLICK_THROUGH: u32 = 0x0008_0020;

/// `WS_EX_DLGMODALFRAME`: the double border of a modal dialog.
pub const WS_EX_DLGMODALFRAME: u32 = 0x0000_0001;

/// Dialog class or modal frame; feeds `isModal` and popup exclusion.
pub fn is_dialog(class: &str, ex_style: u32) -> bool {
    class == "#32770" || ex_style & WS_EX_DLGMODALFRAME != 0
}

/// The `kind` a window root is listed as.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum RootKind {
    /// A `#32768` menu.
    Menu,
    /// A dialog.
    Dialog,
    /// Any other window with an owner.
    Popover,
    /// Any other window.
    Window,
}

/// The root kind a window is listed as, `owned` when it has an owner window. The dialog
/// frame alone makes only a window with an owner a `dialog`: an application's main window
/// may carry it too.
pub fn root_kind(class: &str, ex_style: u32, owned: bool) -> RootKind {
    if class == "#32768" {
        RootKind::Menu
    } else if is_dialog(class, ex_style) && (owned || class == "#32770") {
        RootKind::Dialog
    } else if owned {
        RootKind::Popover
    } else {
        RootKind::Window
    }
}

/// Longest owner chain followed from a popup to its window: nested submenus.
const MAX_POPUP_OWNERS: usize = 8;

/// Live reads of one top-level window for `owned_popup`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TopLevel {
    /// Its owner window (`GW_OWNER`), 0 without one.
    pub owner: isize,
    /// Owning process.
    pub pid: u32,
    /// `GWL_STYLE`.
    pub style: u32,
    /// `GWL_EXSTYLE`.
    pub ex_style: u32,
    /// A dialog by class (`#32770`) or `WS_EX_DLGMODALFRAME`, captioned or not.
    pub dialog: bool,
}

/// Which popup a window is and where it lies, at one moment.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PopupPlace {
    /// Its handle.
    pub hwnd: isize,
    /// Its instance: a handle reused for another window reads differently.
    pub instance: WindowInstance,
    /// Left, top, width and height in screen pixels.
    pub rect: (i32, i32, i32, i32),
}

/// A popup as a look's image drew it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DrawnPopup {
    /// The popup when it was rendered.
    pub place: PopupPlace,
    /// One bit per popup pixel, rows top down, lowest bit first: set where the image shows it.
    pub painted: Vec<u8>,
}

impl DrawnPopup {
    /// Whether the image shows this popup at screen point `(x, y)`.
    fn painted_at(&self, (x, y): (i32, i32)) -> bool {
        let (left, top, width, height) = self.place.rect;
        let (column, row) = (
            i64::from(x) - i64::from(left),
            i64::from(y) - i64::from(top),
        );
        if !(0..i64::from(width)).contains(&column) || !(0..i64::from(height)).contains(&row) {
            return false;
        }
        usize::try_from(row * i64::from(width) + column).is_ok_and(|index| {
            self.painted
                .get(index / 8)
                .is_some_and(|byte| byte & (1 << (index % 8)) != 0)
        })
    }
}

/// Whether pointer input at `point` may land on `at_point`, the window there now. What the
/// look's image showed at the point decides: the topmost popup it painted there, which
/// `drawn` lists last, must be `at_point` and `live` must still read it as the same owned
/// window in the same place. Only where it painted no popup is the window itself accepted,
/// so a click aimed at a popup that has closed never reaches what was beneath it.
pub fn pointer_lands_on_window(
    target: isize,
    at_point: isize,
    point: (i32, i32),
    drawn: &[DrawnPopup],
    live: impl FnOnce(isize) -> Option<PopupPlace>,
) -> bool {
    match drawn.iter().rev().find(|popup| popup.painted_at(point)) {
        Some(popup) => at_point == popup.place.hwnd && live(at_point) == Some(popup.place),
        None => at_point == target,
    }
}

/// The drawn popups `action` may reach by screen point. Text never goes to a popup, so
/// `typeText` and `setText` get none.
pub fn popups_admitted<'a>(action: &str, drawn: &'a [DrawnPopup]) -> &'a [DrawnPopup] {
    match Keyboard::parse(action) {
        Some(Keyboard::Text | Keyboard::Replace) => &[],
        Some(Keyboard::Keys) | None => drawn,
    }
}

/// Whether the top-level `window` is a transient popup (context menu, flyout,
/// drop-down) of the admitted `target`: every window from it up to `target` along the
/// owner chain is a `WS_POPUP` without a title bar that is no dialog, and belongs to the process of
/// `target` or to `content`, the process of the window holding keyboard focus inside
/// `target` (a hosted app's frame is another process than its content). Any process can
/// name another's window as its owner, so the chain alone proves nothing. An unread
/// window is not a popup. Nor is a `window` that clicks pass through (`WS_EX_CLICK_THROUGH`):
/// it takes no pointer input, so what lies at the point decides without it. The caller
/// still applies the blocklist to the popup.
pub fn owned_popup(
    target: isize,
    window: isize,
    content: impl FnOnce() -> Option<u32>,
    read: impl Fn(isize) -> Option<TopLevel>,
) -> bool {
    if window == 0 || window == target {
        return false;
    }
    let Some(frame) = read(target) else {
        return false;
    };
    let content = content();
    let mut current = window;
    for _ in 0..MAX_POPUP_OWNERS {
        let Some(popup) = read(current) else {
            return false;
        };
        let transient =
            popup.style & WS_POPUP_STYLE != 0 && popup.style & WS_CAPTION_STYLE != WS_CAPTION_STYLE;
        let click_through =
            current == window && popup.ex_style & WS_EX_CLICK_THROUGH == WS_EX_CLICK_THROUGH;
        if !transient
            || click_through
            || popup.dialog
            || (popup.pid != frame.pid && Some(popup.pid) != content)
        {
            return false;
        }
        if popup.owner == target {
            return true;
        }
        current = popup.owner;
    }
    false
}

/// Whether a native window met between the focused element and the window root leaves that
/// element inside `target` for `input`. An element without a window of its own (`native` 0)
/// does, and so does a window under `target`. For `keypress` so does a popup `target` owns
/// (`owned_popup`), which reads keys for it; text still needs the window.
pub fn focus_stays_within(
    target: isize,
    native: isize,
    input: Keyboard,
    root_of: impl FnOnce(isize) -> isize,
    content: impl FnOnce() -> Option<u32>,
    read: impl Fn(isize) -> Option<TopLevel>,
) -> bool {
    if native == 0 {
        return true;
    }
    let root = root_of(native);
    root == target || input == Keyboard::Keys && owned_popup(target, root, content, read)
}

/// Admit one more input unit: focus must still be in a window of the process
/// `verified` before the first unit, with no open menu in the way of `input`
/// (`FocusedWindow::admit`). Returns that process's executable for the blocklist.
pub fn unit_owner(
    verified: u32,
    input: Keyboard,
    current: Option<FocusedWindow>,
    executable: impl FnOnce(u32) -> Option<String>,
) -> Result<Vec<Option<String>>, ProtocolError> {
    if current.map(|window| window.admit(input)).transpose()? != Some(verified) {
        return Err(ProtocolError::new(
            "Keyboard focus left the verified process in the observed window",
            ErrorCode::FocusNotAcquired,
        ));
    }
    Ok(vec![executable(verified)])
}

/// The keyboard actions the helper delivers.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Keyboard {
    /// `keypress`: key chords for whatever control has focus.
    Keys,
    /// `typeText`: text inserted into the focused edit control.
    Text,
    /// `setText`: replaces the value of the named edit control.
    Replace,
}

impl Keyboard {
    /// Parse a protocol action name; `None` for actions that are not keyboard input.
    pub fn parse(action: &str) -> Option<Self> {
        match action {
            "keypress" => Some(Self::Keys),
            "typeText" => Some(Self::Text),
            "setText" => Some(Self::Replace),
            _ => None,
        }
    }

    /// Whether it may go to current focus or name the window by its root ref.
    pub fn follows_focus(self) -> bool {
        self != Self::Replace
    }
}

/// Where system keyboard focus sits relative to a target.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Receiver {
    /// Not on the target, or not in its admitted window.
    Outside,
    /// On the target, in an edit control.
    Editable,
    /// On the target, in any other control.
    Other,
}

/// Admit the control that will receive `input`.
pub fn admit_receiver(receiver: Receiver, input: Keyboard) -> Result<(), ProtocolError> {
    match receiver {
        Receiver::Outside => Err(ProtocolError::new(
            "Keyboard focus is not on the target inside the observed window; no input was posted. Click a control in that window or target its ref",
            ErrorCode::FocusNotAcquired,
        )),
        Receiver::Other if input != Keyboard::Keys => Err(ProtocolError::new(
            "The focused control is not an editable text control; no input was posted",
            ErrorCode::TargetNotEditable,
        )),
        Receiver::Editable | Receiver::Other => Ok(()),
    }
}

/// Whether the `focused` element is `target` or its descendant, and every step up to
/// `window_root` stays in the admitted window (`owned`). An owned popup, dialog or
/// another window is outside, even where the UIA tree nests it under the window.
pub fn focus_ancestry<T>(
    target: &[i32],
    window_root: &[i32],
    mut focused: T,
    input: Keyboard,
    mut identity: impl FnMut(&T) -> Result<Vec<i32>, ProtocolError>,
    mut parent: impl FnMut(&T) -> Result<Option<T>, ProtocolError>,
    mut owned: impl FnMut(&T) -> Result<bool, ProtocolError>,
) -> Result<bool, ProtocolError> {
    if target.is_empty() || window_root.is_empty() {
        return Err(ProtocolError::new(
            "Missing target RuntimeId",
            ErrorCode::StaleRef,
        ));
    }
    let mut through_target = false;
    for depth in 0..64 {
        // Each level asks the provider, which may be slow.
        crate::deadline::check()?;
        if !owned(&focused)? {
            return Ok(false);
        }
        let current = identity(&focused)?;
        // `setText` selects all in whatever has focus, so only the target itself will do.
        through_target |= current == target && (depth == 0 || input != Keyboard::Replace);
        if current == window_root {
            return Ok(through_target);
        }
        let Some(next) = parent(&focused)? else {
            return Ok(false);
        };
        focused = next;
    }
    Ok(false)
}

/// Whether a `LegacyIAccessible` pattern names a default action for a press to run.
/// `read` is one provider call, made only before the request deadline.
pub fn has_default_action(
    read: impl FnOnce() -> Result<String, ProtocolError>,
) -> Result<bool, ProtocolError> {
    crate::deadline::check()?;
    Ok(!read()?.trim().is_empty())
}

/// Hit-test and walk actual hit identities; query failure never becomes ancestor evidence.
/// `hit` reads the element at the point, only before the request deadline.
///
/// The hit element alone may report an empty RuntimeId, as a WinForms listbox item
/// does: it cannot be the target, so its ancestors decide. An empty ancestor id, or
/// an empty hit with no parent, still refuses.
pub fn hit_ancestry<T>(
    target: &[i32],
    hit: impl FnOnce() -> Result<T, ProtocolError>,
    mut identity: impl FnMut(&T) -> Result<Vec<i32>, ProtocolError>,
    mut parent: impl FnMut(&T) -> Result<Option<T>, ProtocolError>,
) -> Result<bool, ProtocolError> {
    if target.is_empty() {
        return Err(ProtocolError::new(
            "Missing target RuntimeId",
            ErrorCode::StaleRef,
        ));
    }
    let unidentified = || ProtocolError::new("Missing hit RuntimeId", ErrorCode::StaleRef);
    crate::deadline::check()?;
    let mut hit = hit()?;
    for depth in 0..64 {
        crate::deadline::check()?;
        let current = identity(&hit)?;
        if current == target {
            return Ok(true);
        }
        if current.is_empty() && depth > 0 {
            return Err(unidentified());
        }
        match parent(&hit)? {
            Some(next) => hit = next,
            None if current.is_empty() => return Err(unidentified()),
            None => return Ok(false),
        }
    }
    Ok(false)
}

/// Current identity and geometry read from the same live UIA element.
pub struct LiveTarget {
    /// UIA runtime identity; AutomationId alone is not authoritative.
    pub runtime_id: Vec<i32>,
    /// Fresh, physical screen bounds.
    pub bounds: Bounds,
}

/// Read-only identity/geometry admission, before any foreground or focus mutation.
pub fn validate_live_target(
    expected_runtime_id: &[i32],
    window: Bounds,
    target: &LiveTarget,
) -> Result<(), ProtocolError> {
    if expected_runtime_id.is_empty() || target.runtime_id != expected_runtime_id {
        return Err(ProtocolError::new(
            "Element reference is stale",
            ErrorCode::StaleRef,
        ));
    }
    let bounds = target.bounds;
    if !window.valid()
        || !bounds.valid()
        || bounds.x < window.x
        || bounds.y < window.y
        || bounds.x + bounds.width > window.x + window.width
        || bounds.y + bounds.height > window.y + window.height
    {
        return Err(ProtocolError::new(
            "Live target bounds are outside the owning window",
            ErrorCode::CoordinateBlocked,
        ));
    }
    Ok(())
}
