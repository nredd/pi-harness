//! Fail-closed decision boundary between live UIA evidence and physical input.
//!
//! UIA and Win32 are external dependencies. Callers supply their current results,
//! never screenshot coordinates, and keep the physical-input lease throughout.

use crate::{ErrorCode, ProtocolError};

/// Mark `error` uncertain when a state-changing transition already ran.
pub fn uncertain_if(uncertain: bool, error: ProtocolError) -> ProtocolError {
    if uncertain && !error.outcome_uncertain() {
        ProtocolError::uncertain(error.message, error.code)
    } else {
        error
    }
}

/// Observe the result of an already delivered mutation exactly once.
/// Post-delivery read failures cannot acknowledge that no action happened.
pub fn observe_after_delivery<T>(
    read: impl FnOnce() -> Result<T, ProtocolError>,
) -> Result<T, ProtocolError> {
    read().map_err(|error| {
        if error.outcome_uncertain() {
            error
        } else {
            ProtocolError::uncertain(
                format!("Post-delivery observation failed: {error}"),
                error.code,
            )
        }
    })
}

/// Capture is read-only unless a restore/focus transition really happened.
/// A failure after a real transition is uncertain; otherwise it is a plain refusal.
pub fn observe_capture<T>(
    transition_performed: bool,
    read: impl FnOnce() -> Result<T, ProtocolError>,
) -> Result<T, ProtocolError> {
    if transition_performed {
        observe_after_delivery(read)
    } else {
        read()
    }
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
/// plain refusal: `root_stale` keeps its code, anything else is `focus_not_acquired`.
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
    let failed = |error: ProtocolError| match error.code {
        ErrorCode::RootStale => refusal(&error.message, ErrorCode::RootStale),
        _ => refusal(&error.message, ErrorCode::FocusNotAcquired),
    };
    set().map_err(failed)?;
    if !verify().map_err(failed)? {
        return Err(refusal(
            "Keyboard focus did not reach the target",
            ErrorCode::FocusNotAcquired,
        ));
    }
    Ok(())
}

/// The read-only signals of a text control that may take input, or `None`. A read-only
/// signal from either query refuses, and so does a failed query: input is never posted
/// on a guess. `value` is `None` without a ValuePattern; `text` is `None` without a
/// TextPattern, `Some(None)` when it reports no flag.
pub fn writable_signals(
    value: Result<Option<bool>, ProtocolError>,
    text: Result<Option<Option<bool>>, ProtocolError>,
) -> Option<(Option<bool>, Option<Option<bool>>)> {
    let (value, text) = (value.ok()?, text.ok()?);
    (value != Some(true) && text != Some(Some(true))).then_some((value, text))
}

/// Whether a `Document` control takes typed text: it can hold focus, is enabled and
/// has a read-only signal that does not refuse (`writable_signals`).
pub fn document_editable(
    focusable: bool,
    enabled: bool,
    value: Result<Option<bool>, ProtocolError>,
    text: Result<Option<Option<bool>>, ProtocolError>,
) -> bool {
    focusable
        && enabled
        && writable_signals(value, text)
            .is_some_and(|(value, text)| value.is_some() || text.is_some())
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

/// Map a failed focus query made before any input was posted: `root_stale` keeps its
/// code, anything else is `focus_not_acquired`.
pub fn focus_refusal(error: ProtocolError) -> ProtocolError {
    match error.code {
        ErrorCode::RootStale => error,
        _ => ProtocolError::new(error.message, ErrorCode::FocusNotAcquired),
    }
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
/// focus from the child that has it, so those refuse. `root_stale` always refuses.
pub fn already_focused(
    probe: Result<bool, ProtocolError>,
    leaf: impl FnOnce() -> Result<bool, ProtocolError>,
) -> Result<bool, ProtocolError> {
    match probe {
        Err(error) if error.code == ErrorCode::RootStale => Err(error),
        Err(error) => match leaf() {
            Ok(true) => Ok(false),
            Ok(false) => Err(focus_refusal(error)),
            Err(unknown) => Err(focus_refusal(unknown)),
        },
        probe => probe,
    }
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

/// Walk actual hit identities; query failure never becomes ancestor evidence.
///
/// The hit element alone may report an empty RuntimeId, as a WinForms listbox item
/// does: it cannot be the target, so its ancestors decide. An empty ancestor id, or
/// an empty hit with no parent, still refuses.
pub fn hit_ancestry<T>(
    target: &[i32],
    mut hit: T,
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
    for depth in 0..64 {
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
