use std::cell::RefCell;
use std::panic::Location;

use serde_json::{json, Value};

use crate::error::{ErrorCode, ProtocolError};
use crate::window::WindowInstance;

#[cfg(any(windows, test))]
#[derive(Clone, Copy)]
struct TargetBinding {
    hwnd: isize,
    instance: WindowInstance,
    /// Where `with_target` bound this target: the step an exit report names for its posts.
    bound_at: &'static Location<'static>,
}

/// Re-reads keyboard focus before a unit and returns the focused control's owners.
#[cfg(any(windows, test))]
type ReceiverCheck = std::rc::Rc<dyn Fn() -> Result<Vec<Option<String>>, ProtocolError>>;

struct InputPolicy {
    #[cfg(any(windows, test))]
    blocked: Option<Vec<String>>,
    /// The step that first posted input, if any did.
    posted_at: Option<&'static Location<'static>>,
    #[cfg(any(windows, test))]
    target: Option<TargetBinding>,
    #[cfg(any(windows, test))]
    receiver: Option<ReceiverCheck>,
    /// Input events posted so far, each press counted with its owed release.
    #[cfg(any(windows, test))]
    events: u64,
}

thread_local! { static INPUT_POLICY: RefCell<Option<InputPolicy>> = const { RefCell::new(None) }; }

/// Bind the caller's effective executable blocklist to one request worker.
/// Missing or malformed lists refuse physical input, without affecting read-only routes.
pub fn with_blocklist<T>(
    args: &Value,
    work: impl FnOnce() -> Result<T, ProtocolError>,
) -> Result<T, ProtocolError> {
    #[cfg(not(any(windows, test)))]
    let _ = args;
    #[cfg(any(windows, test))]
    let blocked = args
        .get("blockedApps")
        .and_then(Value::as_array)
        .and_then(|items| {
            items
                .iter()
                .map(|item| {
                    item.as_str()
                        .filter(|name| !name.trim().is_empty())
                        .map(str::to_owned)
                })
                .collect()
        });
    INPUT_POLICY.with(|slot| {
        *slot.borrow_mut() = Some(InputPolicy {
            #[cfg(any(windows, test))]
            blocked,
            posted_at: None,
            #[cfg(any(windows, test))]
            target: None,
            #[cfg(any(windows, test))]
            receiver: None,
            #[cfg(any(windows, test))]
            events: 0,
        })
    });
    let result = work();
    let policy = INPUT_POLICY.with(|slot| slot.borrow_mut().take());
    match (result, policy) {
        (Err(error), Some(policy)) => Err(after_post(error, policy.posted_at)),
        (result, _) => result,
    }
}

/// Whether this request already posted physical input, so that any error it ends with is
/// uncertain.
pub fn has_posted() -> bool {
    INPUT_POLICY.with(|slot| {
        slot.borrow()
            .as_ref()
            .is_some_and(|p| p.posted_at.is_some())
    })
}

/// Preserve uncertainty when a later batch step refuses after an earlier physical post.
/// A deadline refusal is left plain: it precedes its action's first post (a later one is
/// a reply), so the batch can still report the steps that ran.
pub fn uncertain_if_posted(error: ProtocolError) -> ProtocolError {
    if error.code == ErrorCode::InputDeadlineExpired {
        return error;
    }
    let posted_at = INPUT_POLICY.with(|slot| slot.borrow().as_ref().and_then(|p| p.posted_at));
    after_post(error, posted_at)
}

/// Mark `error` uncertain when input was already posted, at the step that posted it.
fn after_post(
    mut error: ProtocolError,
    posted_at: Option<&'static Location<'static>>,
) -> ProtocolError {
    if let Some(step) = posted_at {
        error.mark_uncertain_at(step);
    }
    error
}

/// Refuse missing, blocked or unreadable identities before posting an input unit.
pub fn admit_owners(
    blocked: Option<&[String]>,
    owners: &[Option<String>],
) -> Result<(), ProtocolError> {
    let refused = || {
        ProtocolError::new(
            "Physical input owner is blocked or unverifiable",
            ErrorCode::AppBlocked,
        )
    };
    let blocked = blocked
        .filter(|items| !items.is_empty())
        .ok_or_else(refused)?;
    if owners.is_empty()
        || owners.iter().any(|owner| {
            owner
                .as_deref()
                .filter(|name| !name.is_empty())
                .is_none_or(|name| {
                    blocked
                        .iter()
                        .any(|entry| entry.to_lowercase() == name.to_lowercase())
                })
        })
    {
        return Err(refused());
    }
    Ok(())
}

/// Require a foreground owner unless the foreground focus hint runs with no active foreground window.
#[cfg(any(windows, test))]
fn foreground_owner_required(allow_no_foreground: bool, foreground_hwnd: isize) -> bool {
    !allow_no_foreground || foreground_hwnd != 0
}

/// Admit owners read outside a post, the focused control's or those at a drag vertex,
/// against the active effect-time blocklist.
pub fn admit_focused(owners: &[Option<String>]) -> Result<(), ProtocolError> {
    #[cfg(not(any(windows, test)))]
    let blocked: Option<Vec<String>> = None;
    #[cfg(any(windows, test))]
    let blocked = INPUT_POLICY.with(|slot| {
        slot.borrow()
            .as_ref()
            .and_then(|policy| policy.blocked.clone())
    });
    admit_owners(blocked.as_deref(), owners)
}

/// Admit a target HWND and its admitted instance against the active effect-time
/// blocklist before focus/restore transitions.
#[cfg(windows)]
pub fn admit_target(target: isize, instance: WindowInstance) -> Result<(), ProtocolError> {
    let outcome = INPUT_POLICY.with(|slot| {
        let slot = slot.borrow();
        let policy = slot.as_ref().ok_or_else(|| {
            ProtocolError::new("Missing physical input policy", ErrorCode::AppBlocked)
        })?;
        admit_owners(
            policy.blocked.as_deref(),
            &[crate::window::owner_executable(target)],
        )
    });
    crate::window::ensure_instance(target, instance, outcome)
}

/// Bind a live selected HWND and its admitted instance while delivering an operation.
#[track_caller]
pub fn with_target<T>(
    target: isize,
    instance: WindowInstance,
    work: impl FnOnce() -> Result<T, ProtocolError>,
) -> Result<T, ProtocolError> {
    #[cfg(not(any(windows, test)))]
    let _ = (target, instance);
    #[cfg(any(windows, test))]
    let bound_at = Location::caller();
    #[cfg(any(windows, test))]
    let previous = INPUT_POLICY.with(|slot| {
        slot.borrow_mut().as_mut().and_then(|policy| {
            policy.target.replace(TargetBinding {
                hwnd: target,
                instance,
                bound_at,
            })
        })
    });
    let result = work();
    #[cfg(any(windows, test))]
    INPUT_POLICY.with(|slot| {
        if let Some(policy) = slot.borrow_mut().as_mut() {
            policy.target = previous;
        }
    });
    result
}

/// Run keyboard delivery with `check` repeated before every posted unit: it fails
/// when focus left the admitted window, else names the owners of the focused control,
/// which must pass the same blocklist as the window's.
pub fn with_receiver<T>(
    check: impl Fn() -> Result<Vec<Option<String>>, ProtocolError> + 'static,
    work: impl FnOnce() -> Result<T, ProtocolError>,
) -> Result<T, ProtocolError> {
    #[cfg(not(any(windows, test)))]
    let _ = check;
    #[cfg(any(windows, test))]
    let set = |receiver: Option<ReceiverCheck>| {
        INPUT_POLICY.with(|slot| {
            if let Some(policy) = slot.borrow_mut().as_mut() {
                policy.receiver = receiver;
            }
        })
    };
    #[cfg(any(windows, test))]
    set(Some(std::rc::Rc::new(check)));
    let result = work();
    #[cfg(any(windows, test))]
    set(None);
    result
}

/// Gate one raw OS input step: confirm the admitted `WindowInstance` before and after
/// owner/foreground admission, mark physical delivery before posting, and preserve uncertainty.
#[cfg(any(windows, test))]
// Only exercised under #[cfg(test)] on non-Windows targets.
#[cfg_attr(not(windows), allow(dead_code))]
fn post_input_on_sink<S: delivery::RawInputSink, T>(
    sink: &S,
    point: Option<(i32, i32)>,
    current_pointer: bool,
    allow_no_foreground: bool,
    post: impl FnOnce(&S) -> Result<T, ProtocolError>,
) -> Result<T, ProtocolError> {
    let (target, blocked, posted_at, receiver) = INPUT_POLICY.with(|slot| {
        let slot = slot.borrow();
        let policy = slot.as_ref().ok_or_else(|| {
            ProtocolError::new("Missing physical input policy", ErrorCode::AppBlocked)
        })?;
        let target = policy.target.ok_or_else(|| {
            ProtocolError::new("Missing physical input target", ErrorCode::AppBlocked)
        })?;
        Ok::<_, ProtocolError>((
            target,
            policy.blocked.clone(),
            policy.posted_at,
            policy.receiver.clone(),
        ))
    })?;
    let check_instance = || -> Result<(), ProtocolError> {
        if sink.read_instance(target.hwnd) == Some(target.instance) {
            Ok(())
        } else {
            Err(after_post(
                crate::window::unverified_instance(true),
                posted_at,
            ))
        }
    };
    check_instance()?;
    let owners = sink.owners(target.hwnd, point, current_pointer, allow_no_foreground);
    if let Err(error) = admit_owners(blocked.as_deref(), &owners) {
        check_instance()?;
        return Err(after_post(error, posted_at));
    }
    if let Some(check) = receiver {
        if let Err(error) = check().and_then(|owners| admit_owners(blocked.as_deref(), &owners)) {
            check_instance()?;
            return Err(after_post(error, posted_at));
        }
    }
    // Resample the admitted WindowInstance directly before posting so a replacement
    // arriving during owner, foreground, or pointer checks cannot receive raw input.
    check_instance()?;
    // The one deadline check of every posted unit. Left unmarked: this unit was not
    // posted, and the caller reports what was. Releases bypass it.
    crate::deadline::check()?;
    // A failing OS post may have partially delivered; preserve that uncertainty.
    INPUT_POLICY.with(|slot| {
        if let Some(policy) = slot.borrow_mut().as_mut() {
            policy.posted_at.get_or_insert(target.bound_at);
        }
    });
    post(sink)
}

#[derive(Debug, Clone, PartialEq)]
pub enum ActTarget {
    Ref(String),
    Point { x: f64, y: f64 },
}

#[derive(Debug, Clone, PartialEq)]
pub struct ParsedActRequest {
    pub look_id: String,
    pub pid: Option<u64>,
    pub action: String,
    pub policy: String,
    pub target: ActTarget,
    pub params: Value,
}

pub fn parse_act_request(args: &Value) -> Result<ParsedActRequest, ProtocolError> {
    let look_id = args
        .get("lookId")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| invalid("act requires lookId"))?
        .to_owned();
    let action = args
        .get("action")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| invalid("act requires action"))?
        .to_owned();
    let policy = args
        .get("policy")
        .and_then(Value::as_str)
        .unwrap_or("default")
        .to_owned();
    let target_value = args
        .get("target")
        .ok_or_else(|| invalid("act requires target"))?;
    let target = if let Some(reference) = target_value.get("ref").and_then(Value::as_str) {
        ActTarget::Ref(reference.to_owned())
    } else if let (Some(x), Some(y)) = (
        target_value.get("x").and_then(Value::as_f64),
        target_value.get("y").and_then(Value::as_f64),
    ) {
        ActTarget::Point { x, y }
    } else {
        return Err(invalid("act target must include ref or x/y"));
    };
    let params = args.get("params").cloned().unwrap_or_else(|| json!({}));
    if !params.is_object() {
        return Err(invalid("act params must be an object"));
    }
    match action.as_str() {
        "setText" | "typeText" if params.get("text").and_then(Value::as_str).is_none() => {
            return Err(invalid("text must be an explicit string"))
        }
        "press" | "click" => {
            if params
                .get("clickCount")
                .is_some_and(|count| !matches!(count.as_u64(), Some(1..=3)))
            {
                return Err(invalid("clickCount must be an integer from 1 to 3"));
            }
            if let Some(button) = params.get("button") {
                if !matches!(button.as_str(), Some("left" | "right" | "middle")) {
                    return Err(invalid("Unsupported mouse button"));
                }
            }
        }
        "keypress" => {
            if !params
                .get("keys")
                .and_then(Value::as_array)
                .is_some_and(|keys| {
                    !keys.is_empty()
                        && keys
                            .iter()
                            .all(|key| key.as_str().is_some_and(|name| !name.is_empty()))
                })
            {
                return Err(invalid("keys must contain only nonempty strings"));
            }
        }
        "scroll" => {
            for axis in ["scrollX", "scrollY"] {
                if params
                    .get(axis)
                    .is_some_and(|value| !value.as_f64().is_some_and(f64::is_finite))
                {
                    return Err(invalid("Scroll deltas must be finite numbers"));
                }
            }
        }
        "drag" | "moveMouse" | "setText" | "typeText" => {}
        _ => return Err(invalid("Unsupported action")),
    }
    Ok(ParsedActRequest {
        look_id,
        pid: args.get("pid").and_then(Value::as_u64),
        action,
        policy,
        target,
        params,
    })
}

/// Rebuild only public request fields; caller-derived resolution is never trusted.
pub fn executable_request(request: &ParsedActRequest) -> Value {
    fn public_params(value: &Value) -> Value {
        match value {
            Value::Object(fields) => Value::Object(
                fields
                    .iter()
                    .filter(|(key, _)| !key.starts_with("resolved"))
                    .map(|(key, value)| (key.clone(), public_params(value)))
                    .collect(),
            ),
            Value::Array(values) => Value::Array(values.iter().map(public_params).collect()),
            value => value.clone(),
        }
    }
    let target = match &request.target {
        ActTarget::Ref(reference) => json!({"ref":reference}),
        ActTarget::Point { x, y } => json!({"x":x,"y":y}),
    };
    json!({"lookId":request.look_id,"pid":request.pid,"action":request.action,
        "policy":request.policy,"target":target,"params":public_params(&request.params)})
}

/// Keyboard text/keys have no pointer target: a validated point is never focused
/// or read back, so such input would go to whatever control already has focus.
/// Callers must target a ref, whose control is focused and verified first, or ask
/// for current focus (`typeText`/`keypress` with `preserveFocus`), where the point
/// is ignored and the focused control is verified inside the observed window.
pub fn refuse_keyboard_at_point(request: &ParsedActRequest) -> Result<(), ProtocolError> {
    let Some(keyboard) = crate::guard::Keyboard::parse(&request.action) else {
        return Ok(());
    };
    let current_focus =
        keyboard.follows_focus() && request.params.get("preserveFocus") == Some(&Value::Bool(true));
    if matches!(request.target, ActTarget::Point { .. }) && !current_focus {
        return Err(ProtocolError::new(
            "Keyboard input cannot target a coordinate; target a ref so its control is focused and verified",
            ErrorCode::CoordinateBlocked,
        ));
    }
    Ok(())
}

pub fn policy_allows_raw_input(request: &ParsedActRequest) -> Result<(), ProtocolError> {
    if request.policy != "foreground" {
        Err(ProtocolError::new(
            "Background policy blocks global Windows coordinate/raw input grounding",
            if request.policy == "ax_only" {
                ErrorCode::CoordinateBlocked
            } else {
                ErrorCode::ForegroundRequired
            },
        ))
    } else {
        Ok(())
    }
}

/// Set once the helper is shutting down: no further unit may start.
pub static INPUT_CLOSED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Mark a reply whose delivery stopped after `delivered` input events: the error
/// and the count stop the caller's transaction instead of letting it assume the
/// whole request ran.
pub fn stopped_early(mut response: Value, delivered: u64, code: &str, message: &str) -> Value {
    response["evidence"]["deliveredUnits"] = json!(delivered);
    response["error"] = json!({ "code": code, "message": message });
    response
}

/// Nominal pixels of one wheel notch: what Chromium scrolls per notch at 100% display
/// scale.
pub const PIXELS_PER_NOTCH: f64 = 100.0;

/// Most pixels one `scrollX`/`scrollY` delta scrolls either way, as in TypeScript's
/// `scrollDelta`.
pub const MAX_SCROLL_PIXELS: f64 = 10_000.0;

/// Wheel notches for a `scrollX`/`scrollY` delta in pixels, the one scroll unit of
/// ref and coordinate targets.
pub fn scroll_notches(pixels: f64) -> f64 {
    scroll_pixels(pixels) / PIXELS_PER_NOTCH
}

/// A `scrollX`/`scrollY` delta clamped like TypeScript's.
pub fn scroll_pixels(pixels: f64) -> f64 {
    pixels.clamp(-MAX_SCROLL_PIXELS, MAX_SCROLL_PIXELS)
}

/// The pixels of a delta left unscrolled when `left` of its `total` units were not
/// posted, whole and with the request's sign.
pub fn unscrolled_pixels(pixels: f64, left: u32, total: u32) -> i64 {
    (scroll_pixels(pixels) * f64::from(left) / f64::from(total.max(1))).round() as i64
}

/// Report a nonzero unscrolled amount of one axis of a reply.
pub fn report_unmoved(response: &mut Value, field: &str, pixels: i64) {
    if pixels != 0 {
        response["evidence"][field] = json!(pixels);
    }
}

pub fn response_with_delta(mut response: Value, source: &str, delta: Vec<Value>) -> Value {
    if !response
        .get("performed")
        .map(Value::is_object)
        .unwrap_or(false)
    {
        response["performed"] = json!({});
    }
    response["performed"]["deltaSource"] = json!(source);
    if !delta.is_empty() {
        response["rootDelta"] = Value::Array(delta);
    }
    response
}

/// Send a paired Alt hint for an explicitly requested foreground transition.
/// The caller must own the physical-input lease for the complete transition.
pub fn foreground_hint() -> Result<(), ProtocolError> {
    #[cfg(windows)]
    {
        native::foreground_hint()
    }
    #[cfg(not(windows))]
    {
        Err(ProtocolError::new(
            "Foreground input requires Windows",
            ErrorCode::UnsupportedPlatform,
        ))
    }
}

pub fn open_browser_location(url: &str) -> Result<(), ProtocolError> {
    #[cfg(not(windows))]
    {
        let _ = url;
        Ok(())
    }
    #[cfg(windows)]
    {
        native::open_browser_location(url)
    }
}

pub fn act(args: &Value) -> Result<Value, ProtocolError> {
    act_with(args, dispatch)
}

/// Validate raw-input policy before entering the OS delivery boundary.
/// Tests inject delivery here, never a synthetic-input API or a foreground window.
fn act_with(
    args: &Value,
    deliver: impl FnOnce(&ParsedActRequest, &Value, &str) -> Result<Value, ProtocolError>,
) -> Result<Value, ProtocolError> {
    let request = parse_act_request(args)?;
    let grounding = args
        .get("resolvedPoint")
        .map(|_| "coordinates")
        .unwrap_or("description");

    if matches!(
        request.action.as_str(),
        "typeText" | "keypress" | "drag" | "moveMouse"
    ) {
        policy_allows_raw_input(&request)?;
    }
    if grounding == "coordinates" {
        policy_allows_raw_input(&request)?;
    }

    deliver(&request, args, grounding)
}

fn dispatch(
    request: &ParsedActRequest,
    args: &Value,
    grounding: &str,
) -> Result<Value, ProtocolError> {
    #[cfg(not(windows))]
    {
        let _ = (request, args);
        Ok(json!({
            "outcome": "unknown",
            "performed": { "grounding": grounding, "delivery": if grounding == "description" { "ax" } else { "hid" } },
            "evidence": { "platform": "non-windows-test-stub" }
        }))
    }

    #[cfg(windows)]
    {
        native::act(request, args, grounding)
    }
}

/// Run one physical-input operation and its bounded key/button release exactly once.
/// Cleanup also runs after partial OS failure; neither callback is retried. A
/// failed cleanup cannot report success; cleanup uncertainty outranks an ordinary refusal.
pub fn with_input_cleanup<T>(
    work: impl FnOnce() -> Result<T, ProtocolError>,
    release: impl FnOnce() -> Result<(), ProtocolError>,
) -> Result<T, ProtocolError> {
    let result = work();
    let cleanup = release();
    match (result, cleanup) {
        (Err(_), Err(cleanup)) if cleanup.outcome_uncertain() => Err(cleanup),
        (Err(error), _) | (Ok(_), Err(error)) => Err(error),
        (Ok(value), Ok(())) => Ok(value),
    }
}

fn invalid(message: impl Into<String>) -> ProtocolError {
    ProtocolError::new(message.into(), ErrorCode::InvalidRequest)
}

#[cfg(any(windows, test))]
// Only exercised under #[cfg(test)] on non-Windows targets.
#[cfg_attr(not(windows), allow(dead_code))]
mod delivery {
    use super::*;
    use std::cell::Cell;

    /// `WHEEL_DELTA`: the wheel data of one notch.
    pub(super) const WHEEL_DELTA_UNITS: f64 = 120.0;
    /// Pause before each drag motion: without one the target's queue coalesces
    /// consecutive mouse moves into the last one.
    const DRAG_PACE_MS: u64 = 50;
    /// Most one drag spends pausing, well under the helper's two-second shutdown
    /// grace so a held button is still released. Long paths pause less per vertex.
    const DRAG_PACE_BUDGET_MS: u64 = 1_000;

    /// Pause before each later press of a multi-click, so a window the previous press
    /// opens is there for the ownership check. A slower one can still take the press.
    const CLICK_PACE_MS: u64 = 100;

    /// Wheel data for a scroll delta in pixels.
    fn wheel_data(pixels: f64) -> i32 {
        (scroll_notches(pixels) * WHEEL_DELTA_UNITS).round() as i32
    }

    /// The `MOUSEEVENTF_ABSOLUTE` coordinate naming pixel `offset` of a desktop axis
    /// `extent` pixels long: the smallest value Windows maps back to that pixel.
    pub fn absolute_coordinate(offset: i32, extent: i32) -> i32 {
        let extent = i64::from(extent.max(1));
        i32::try_from((i64::from(offset) * 65_536 + extent - 1) / extent).unwrap_or(0)
    }

    /// How close in time and space successive presses must be to form a multi-click.
    #[derive(Clone, Copy, Debug)]
    pub struct DoubleClick {
        /// Longest gap between two presses, in milliseconds.
        pub time_ms: u64,
        /// Width of the rectangle around the first press, in pixels.
        pub width: i32,
        /// Height of that rectangle, in pixels.
        pub height: i32,
    }

    pub const VK_BACK_CODE: u16 = 0x08;
    pub const VK_TAB_CODE: u16 = 0x09;
    pub const VK_RETURN_CODE: u16 = 0x0D;
    pub const VK_SHIFT_CODE: u16 = 0x10;
    pub const VK_CONTROL_CODE: u16 = 0x11;
    pub const VK_MENU_CODE: u16 = 0x12;
    pub const VK_ESCAPE_CODE: u16 = 0x1B;
    pub const VK_SPACE_CODE: u16 = 0x20;
    pub const VK_PRIOR_CODE: u16 = 0x21;
    pub const VK_NEXT_CODE: u16 = 0x22;
    pub const VK_END_CODE: u16 = 0x23;
    pub const VK_HOME_CODE: u16 = 0x24;
    pub const VK_LEFT_CODE: u16 = 0x25;
    pub const VK_UP_CODE: u16 = 0x26;
    pub const VK_RIGHT_CODE: u16 = 0x27;
    pub const VK_DOWN_CODE: u16 = 0x28;
    pub const VK_DELETE_CODE: u16 = 0x2E;
    pub const VK_A_CODE: u16 = 0x41;
    pub const VK_L_CODE: u16 = 0x4C;
    pub const VK_LWIN_CODE: u16 = 0x5B;
    pub const VK_F1_CODE: u16 = 0x70;

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    pub enum MouseButton {
        Left,
        Right,
        Middle,
    }

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    pub enum RawUnit {
        MouseDown(MouseButton),
        MouseUp(MouseButton),
        Wheel(u32),
        HWheel(u32),
        KeyDown(u16),
        KeyUp(u16),
        UnicodeDown(u16),
        UnicodeUp(u16),
    }

    impl RawUnit {
        /// Input events this unit stands for: a press with the release it owes.
        fn events(self) -> u64 {
            match self {
                Self::MouseDown(_) | Self::KeyDown(_) | Self::UnicodeDown(_) => 2,
                _ => 1,
            }
        }

        pub fn is_mouse(self) -> bool {
            matches!(
                self,
                Self::MouseDown(_) | Self::MouseUp(_) | Self::Wheel(_) | Self::HWheel(_)
            )
        }
    }

    pub trait RawInputSink {
        fn read_instance(&self, hwnd: isize) -> Option<WindowInstance>;
        fn owners(
            &self,
            hwnd: isize,
            point: Option<(i32, i32)>,
            current_pointer: bool,
            allow_no_foreground: bool,
        ) -> Vec<Option<String>>;
        /// Refuse unless `instance` still owns the foreground and the root window at `point`.
        fn point_owned(
            &self,
            hwnd: isize,
            instance: WindowInstance,
            point: (i32, i32),
        ) -> Result<(), ProtocolError>;
        /// Refuse unless `instance` still owns the foreground.
        fn foreground_owned(
            &self,
            hwnd: isize,
            instance: WindowInstance,
        ) -> Result<(), ProtocolError>;
        /// Whether `hwnd` itself is being moved or sized by its thread's modal loop.
        fn in_move_size(&self, hwnd: isize) -> bool;
        fn cursor_pos(&self) -> Result<(i32, i32), ProtocolError>;
        /// `VkKeyScanExW` on the keyboard layout of the window that has focus inside
        /// `hwnd`: the virtual key that types `unit`, its shift state in the high byte,
        /// or -1 when the layout has none. Refuses when that layout cannot be read.
        fn layout_key(&self, hwnd: isize, unit: u16) -> Result<i16, ProtocolError>;
        fn move_cursor_raw(&self, x: i32, y: i32) -> Result<(), ProtocolError>;
        fn send_raw(&self, units: &[RawUnit]) -> Result<(), ProtocolError>;
        /// The system's multi-click limits.
        fn double_click(&self) -> DoubleClick;
        /// Monotonic milliseconds.
        fn ticks_ms(&self) -> u64;
        /// Block the delivering thread.
        fn pause_ms(&self, milliseconds: u64);
        /// Whether the helper is shutting down.
        fn closed(&self) -> bool;
    }

    #[track_caller]
    pub fn input_failed(error: impl std::fmt::Display) -> ProtocolError {
        ProtocolError::uncertain(format!("Input failed: {error}"), ErrorCode::CaptureFailed)
    }

    fn point_value(value: &Value) -> Option<(i32, i32)> {
        Some((
            value.get("x")?.as_f64()?.round() as i32,
            value.get("y")?.as_f64()?.round() as i32,
        ))
    }

    fn point_value_required(value: &Value) -> Result<(i32, i32), ProtocolError> {
        point_value(value).ok_or_else(|| invalid("point requires x and y"))
    }

    fn ok(outcome: &str, grounding: &str, delivery: &str) -> Result<Value, ProtocolError> {
        Ok(
            json!({ "outcome": outcome, "performed": { "grounding": grounding, "delivery": delivery } }),
        )
    }

    fn move_cursor(sink: &impl RawInputSink, x: i32, y: i32) -> Result<(), ProtocolError> {
        post_input_on_sink(sink, Some((x, y)), false, false, |sink| {
            sink.move_cursor_raw(x, y)
        })?;
        count_events(1);
        // `SendInput` reports success for input that another process's integrity
        // level swallows, so only the pointer itself shows the move happened.
        if sink.cursor_pos().map_err(uncertain_if_posted)? == (x, y) {
            Ok(())
        } else {
            Err(input_failed(
                "the pointer did not reach the requested point",
            ))
        }
    }

    /// Refuse the next unit of a delivery already under way once shutdown began, so
    /// the owed release runs before the forced exit.
    fn still_open(sink: &impl RawInputSink) -> Result<(), ProtocolError> {
        if sink.closed() {
            return Err(input_failed("the helper is shutting down"));
        }
        Ok(())
    }

    /// Why a multi-click or drag stopped short, as the reply's error code and message.
    type Short = (&'static str, &'static str);

    const LATE_CLICK: Short = (
        "input_deadline_expired",
        "A click missed the system double-click time",
    );
    const STRAY_CLICK: Short = (
        "coordinate_blocked",
        "The pointer left the system double-click rectangle",
    );
    const STRAY_SCROLL: Short = ("coordinate_blocked", "The pointer left the scroll point");
    const PAST_DEADLINE: Short = ("input_deadline_expired", crate::deadline::MESSAGE);
    const LOST_POINT: Short = (
        "occluded_target",
        "The point no longer belongs to the foreground target window",
    );

    /// The window this delivery is bound to.
    fn bound_target() -> Result<TargetBinding, ProtocolError> {
        INPUT_POLICY
            .with(|slot| slot.borrow().as_ref().and_then(|policy| policy.target))
            .ok_or_else(|| {
                ProtocolError::new("Missing physical input target", ErrorCode::AppBlocked)
            })
    }

    /// The up-front path check ages while a delivery runs (the first press can open
    /// a window), so ask again whether the bound target still owns `point`.
    fn lost_point(
        sink: &impl RawInputSink,
        point: (i32, i32),
    ) -> Result<Option<Short>, ProtocolError> {
        let target = bound_target()?;
        lost(sink.point_owned(target.hwnd, target.instance, point))
    }

    /// `lost_point` for a drag vertex. A window that the drag itself moves or sizes
    /// leaves the later vertices behind, so while that is happening the window at the
    /// point need not be the target. Its owner must still pass the blocklist: a
    /// refusal there stops the drag here, before the motion's own admission would
    /// make it uncertain.
    fn lost_vertex(
        sink: &impl RawInputSink,
        point: (i32, i32),
    ) -> Result<Option<Short>, ProtocolError> {
        let target = bound_target()?;
        if !sink.in_move_size(target.hwnd) {
            return lost_point(sink, point);
        }
        let owners = sink.owners(target.hwnd, Some(point), false, false);
        // Asked after the owners, so a replaced window is reported as that.
        if let Some(short) = lost(sink.foreground_owned(target.hwnd, target.instance))? {
            return Ok(Some(short));
        }
        Ok(admit_focused(&owners).is_err().then_some(LOST_POINT))
    }

    /// An ownership refusal stops the delivery short; any other failure ends it.
    fn lost(owned: Result<(), ProtocolError>) -> Result<Option<Short>, ProtocolError> {
        match owned {
            Ok(()) => Ok(None),
            Err(error) if error.code == ErrorCode::OccludedTarget => Ok(Some(LOST_POINT)),
            Err(error) => Err(uncertain_if_posted(error)),
        }
    }

    fn send_mark_with(
        sink: &impl RawInputSink,
        units: &[RawUnit],
        allow_no_foreground: bool,
        attempted: impl FnOnce(),
    ) -> Result<(), ProtocolError> {
        let point = if units.iter().any(|unit| unit.is_mouse()) {
            Some(sink.cursor_pos().map_err(uncertain_if_posted)?)
        } else {
            None
        };
        post_input_on_sink(sink, point, point.is_some(), allow_no_foreground, |sink| {
            attempted();
            sink.send_raw(units)
        })?;
        count_events(units.iter().map(|unit| unit.events()).sum());
        Ok(())
    }

    fn count_events(events: u64) {
        INPUT_POLICY.with(|slot| {
            if let Some(policy) = slot.borrow_mut().as_mut() {
                policy.events += events;
            }
        })
    }

    fn posted_events() -> u64 {
        INPUT_POLICY.with(|slot| slot.borrow().as_ref().map_or(0, |policy| policy.events))
    }

    /// Whether the request deadline refused this post; any other failure ends the delivery.
    fn past_deadline(posted: Result<(), ProtocolError>) -> Result<bool, ProtocolError> {
        match posted {
            Ok(()) => Ok(false),
            Err(error) if error.code == ErrorCode::InputDeadlineExpired => Ok(true),
            Err(error) => Err(error),
        }
    }

    fn send(sink: &impl RawInputSink, units: &[RawUnit]) -> Result<(), ProtocolError> {
        send_mark_with(sink, units, false, || {})
    }

    fn send_mark(
        sink: &impl RawInputSink,
        units: &[RawUnit],
        attempted: impl FnOnce(),
    ) -> Result<(), ProtocolError> {
        send_mark_with(sink, units, false, attempted)
    }

    /// One click, for an action that goes on to type: a refused press ends it.
    fn click(sink: &impl RawInputSink, x: i32, y: i32, button: &str) -> Result<(), ProtocolError> {
        match click_times(sink, x, y, button, 1)? {
            (0, Some(PAST_DEADLINE)) => Err(crate::deadline::refusal()),
            (0, _) => Err(uncertain_if_posted(ProtocolError::new(
                LOST_POINT.1,
                ErrorCode::OccludedTarget,
            ))),
            _ => Ok(()),
        }
    }

    /// Press and release `count` times at one point, as one multi-click, returning
    /// the presses posted and why they may not all have joined: it stops before a
    /// press that could no longer join or would reach another window, or after one
    /// admission delayed too long.
    fn click_times(
        sink: &impl RawInputSink,
        x: i32,
        y: i32,
        button: &str,
        count: u64,
    ) -> Result<(u64, Option<Short>), ProtocolError> {
        move_cursor(sink, x, y)?;
        let button = match button {
            "right" => MouseButton::Right,
            "middle" => MouseButton::Middle,
            _ => MouseButton::Left,
        };
        let limits = sink.double_click();
        let mut pressed_at = None;
        for posted in 0..count {
            if pressed_at.is_some() {
                sink.pause_ms(CLICK_PACE_MS);
            }
            still_open(sink)?;
            // Where the next press would land: the point moved to, then the live pointer.
            let mut at = (x, y);
            if let Some(previous) = pressed_at {
                let (at_x, at_y) = sink.cursor_pos().map_err(uncertain_if_posted)?;
                if at_x.abs_diff(x) > limits.width.unsigned_abs() / 2
                    || at_y.abs_diff(y) > limits.height.unsigned_abs() / 2
                {
                    return Ok((posted, Some(STRAY_CLICK)));
                }
                if sink.ticks_ms().saturating_sub(previous) > limits.time_ms {
                    return Ok((posted, Some(LATE_CLICK)));
                }
                at = (at_x, at_y);
            }
            // Asked before every press: a popup can close between the move and the first.
            if let Some(lost) = lost_point(sink, at)? {
                return Ok((posted, Some(lost)));
            }
            let attempted = Cell::new(false);
            let mut late = false;
            let pressed = with_input_cleanup(
                || {
                    send_mark(sink, &[RawUnit::MouseDown(button)], || {
                        attempted.set(true);
                        // Read again here: admission ran since the check above.
                        let now = sink.ticks_ms();
                        late = pressed_at
                            .is_some_and(|previous| now.saturating_sub(previous) > limits.time_ms);
                        pressed_at = Some(now);
                    })
                },
                || {
                    if attempted.get() {
                        sink.send_raw(&[RawUnit::MouseUp(button)])
                    } else {
                        Ok(())
                    }
                },
            );
            if past_deadline(pressed)? {
                return Ok((posted, Some(PAST_DEADLINE)));
            }
            if late {
                return Ok((posted + 1, Some(LATE_CLICK)));
            }
        }
        Ok((count, None))
    }

    /// Hold the left button along `points`, returning the vertices posted and why it
    /// stopped before the last one.
    fn drag(
        sink: &impl RawInputSink,
        points: &[(i32, i32)],
    ) -> Result<(usize, Option<Short>), ProtocolError> {
        if points.len() < 2 {
            return Err(invalid("drag requires at least two points"));
        }
        // A drag targeted by its own path resolves that start twice.
        let points = match points {
            [first, second, rest @ ..] if first == second && !rest.is_empty() => &points[1..],
            _ => points,
        };
        move_cursor(sink, points[0].0, points[0].1)?;
        still_open(sink)?;
        if let Some(lost) = lost_point(sink, points[0])? {
            return Ok((0, Some(lost)));
        }
        let attempted = Cell::new(false);
        with_input_cleanup(
            || {
                if past_deadline(send_mark(
                    sink,
                    &[RawUnit::MouseDown(MouseButton::Left)],
                    || attempted.set(true),
                ))? {
                    return Ok((0, Some(PAST_DEADLINE)));
                }
                let started = sink.ticks_ms();
                let mut paused = 0;
                for (index, &(x, y)) in points.iter().enumerate().skip(1) {
                    // Share what is left among the remaining motions, so overshoot
                    // shortens every later pause instead of dropping the last ones.
                    let spent = sink.ticks_ms().saturating_sub(started).max(paused);
                    let pace = (DRAG_PACE_BUDGET_MS.saturating_sub(spent)
                        / (points.len() - index) as u64)
                        .min(DRAG_PACE_MS);
                    // Before the admission check, never between it and the post.
                    sink.pause_ms(pace);
                    paused += pace;
                    still_open(sink)?;
                    if let Some(lost) = lost_vertex(sink, (x, y))? {
                        return Ok((index, Some(lost)));
                    }
                    if past_deadline(move_cursor(sink, x, y))? {
                        return Ok((index, Some(PAST_DEADLINE)));
                    }
                }
                Ok((points.len(), None))
            },
            || {
                if attempted.get() {
                    sink.send_raw(&[RawUnit::MouseUp(MouseButton::Left)])
                } else {
                    Ok(())
                }
            },
        )
    }

    /// The wheel events of one axis: whole notches, then the remainder.
    fn wheel_events(data: i32) -> impl Iterator<Item = i32> {
        let notch = data.signum() * WHEEL_DELTA_UNITS as i32;
        (0..data.unsigned_abs().div_ceil(WHEEL_DELTA_UNITS as u32)).map(move |index| {
            let left = data - notch * index as i32;
            if left.abs() < notch.abs() {
                left
            } else {
                notch
            }
        })
    }

    /// What one pointer scroll posted: wheel data `(horizontal, vertical)`, the events
    /// carrying it and why it stopped before the last one.
    struct Wheeled {
        posted: (i32, i32),
        wanted: (i32, i32),
        events: u64,
        short: Option<Short>,
    }

    /// Post the wheel data at the point one notch per event, vertical axis first. Each
    /// event needs the target to still own the point; each later one also the pointer
    /// still there and an open helper. Only the request deadline limits the time.
    fn scroll(
        sink: &impl RawInputSink,
        x: i32,
        y: i32,
        dx: f64,
        dy: f64,
    ) -> Result<Wheeled, ProtocolError> {
        move_cursor(sink, x, y)?;
        let wanted = (wheel_data(dx), wheel_data(-dy));
        let mut done = Wheeled {
            posted: (0, 0),
            wanted,
            events: 0,
            short: None,
        };
        let vertical = wheel_events(wanted.1).map(|data| (true, data));
        let horizontal = wheel_events(wanted.0).map(|data| (false, data));
        for (is_vertical, data) in vertical.chain(horizontal) {
            if done.events > 0 {
                still_open(sink)?;
                if sink.cursor_pos().map_err(uncertain_if_posted)? != (x, y) {
                    done.short = Some(STRAY_SCROLL);
                    break;
                }
            }
            if let Some(lost) = lost_point(sink, (x, y))? {
                done.short = Some(lost);
                break;
            }
            let (unit, posted) = if is_vertical {
                (RawUnit::Wheel(data as u32), &mut done.posted.1)
            } else {
                (RawUnit::HWheel(data as u32), &mut done.posted.0)
            };
            if past_deadline(send(sink, &[unit]))? {
                done.short = Some(PAST_DEADLINE);
                break;
            }
            *posted += data;
            done.events += 1;
        }
        Ok(done)
    }

    fn send_text(sink: &impl RawInputSink, text: &str) -> Result<(), ProtocolError> {
        for unit in text.encode_utf16() {
            let attempted = Cell::new(false);
            with_input_cleanup(
                || send_mark(sink, &[RawUnit::UnicodeDown(unit)], || attempted.set(true)),
                || {
                    if attempted.get() {
                        sink.send_raw(&[RawUnit::UnicodeUp(unit)])
                    } else {
                        Ok(())
                    }
                },
            )?;
        }
        Ok(())
    }

    fn send_keys(sink: &impl RawInputSink, keys: &[Value]) -> Result<(), ProtocolError> {
        let names = keys.iter().filter_map(Value::as_str).collect::<Vec<_>>();
        if names.is_empty() {
            return Err(invalid("keypress requires at least one key"));
        }
        let target = bound_target()?;
        // Resolved whole before the first key-down, so a refusal posts nothing.
        let vks = chord_keys(&names, |unit| sink.layout_key(target.hwnd, unit))?;
        press_chord_with(sink, &vks, false)
    }

    /// The virtual keys that press `names` as one chord, in order. A character
    /// `layout` types only with Shift, Ctrl or Alt gets those keys ahead of it,
    /// unless the chord already holds them.
    fn chord_keys(
        names: &[&str],
        layout: impl Fn(u16) -> Result<i16, ProtocolError>,
    ) -> Result<Vec<u16>, ProtocolError> {
        let mut keys = Vec::new();
        for name in names {
            let (vk, state) = match vk_for(name) {
                Some(vk) => (vk, 0),
                None => layout_stroke(name, &layout)?
                    .ok_or_else(|| invalid(format!("Unsupported key '{name}'")))?,
            };
            for (bit, modifier) in LAYOUT_MODIFIERS {
                if state & bit != 0 && !keys.contains(&modifier) {
                    keys.push(modifier);
                }
            }
            keys.push(vk);
        }
        Ok(keys)
    }

    /// The shift-state bits of `VkKeyScanExW` and the key each one holds. AltGr
    /// is Ctrl with Alt.
    const LAYOUT_MODIFIERS: [(u8, u16); 3] =
        [(1, VK_SHIFT_CODE), (2, VK_CONTROL_CODE), (4, VK_MENU_CODE)];

    /// The virtual key and shift state `layout` types the single character `name`
    /// with; `None` when `name` is not one printable character, the layout has no
    /// key for it or the key needs a state no modifier key provides.
    fn layout_stroke(
        name: &str,
        layout: impl Fn(u16) -> Result<i16, ProtocolError>,
    ) -> Result<Option<(u16, u8)>, ProtocolError> {
        let mut units = name.encode_utf16();
        let (Some(unit), None) = (units.next(), units.next()) else {
            return Ok(None);
        };
        // A layout answers some control characters with a Ctrl chord.
        if name.chars().any(char::is_control) {
            return Ok(None);
        }
        let [vk, state] = layout(unit)?.to_le_bytes();
        let known = LAYOUT_MODIFIERS.iter().fold(0, |mask, (bit, _)| mask | bit);
        // -1, "no key", is 0xFF in both bytes.
        Ok((vk != 0xFF && state & !known == 0).then_some((u16::from(vk), state)))
    }

    fn hotkey(sink: &impl RawInputSink, mods: &[u16], key_vk: u16) -> Result<(), ProtocolError> {
        let keys = mods
            .iter()
            .copied()
            .chain(std::iter::once(key_vk))
            .collect::<Vec<_>>();
        press_chord_with(sink, &keys, false)
    }

    pub fn press_chord_with(
        sink: &impl RawInputSink,
        keys: &[u16],
        allow_no_foreground: bool,
    ) -> Result<(), ProtocolError> {
        let attempted = Cell::new(0);
        with_input_cleanup(
            || {
                for vk in keys {
                    send_mark_with(sink, &[RawUnit::KeyDown(*vk)], allow_no_foreground, || {
                        attempted.set(attempted.get() + 1)
                    })?;
                }
                Ok(())
            },
            || {
                let releases = keys[..attempted.get()]
                    .iter()
                    .rev()
                    .map(|vk| RawUnit::KeyUp(*vk))
                    .collect::<Vec<_>>();
                if releases.is_empty() {
                    Ok(())
                } else {
                    sink.send_raw(&releases)
                }
            },
        )
    }

    pub fn open_browser_location_with(
        sink: &impl RawInputSink,
        url: &str,
    ) -> Result<(), ProtocolError> {
        hotkey(sink, &[VK_CONTROL_CODE], VK_L_CODE)?;
        send_text(sink, url)?;
        press_chord_with(sink, &[VK_RETURN_CODE], false)
    }

    fn ok_posted(grounding: &str, evidence: Value) -> Result<Value, ProtocolError> {
        let mut response = ok("unknown", grounding, "hid")?;
        response["evidence"] = evidence;
        Ok(response)
    }

    /// Deliver one action. A request deadline that passes after input was posted is
    /// reported with the events posted; before any, it is a plain refusal.
    pub fn act_with_sink(
        sink: &impl RawInputSink,
        request: &ParsedActRequest,
        args: &Value,
        grounding: &str,
    ) -> Result<Value, ProtocolError> {
        let before = posted_events();
        match deliver_action(sink, request, args, grounding) {
            Err(error) if error.code == ErrorCode::InputDeadlineExpired => {
                match posted_events() - before {
                    0 => Err(error),
                    posted => Ok(stopped_early(
                        ok_posted(grounding, json!({}))?,
                        posted,
                        PAST_DEADLINE.0,
                        PAST_DEADLINE.1,
                    )),
                }
            }
            result => result,
        }
    }

    fn deliver_action(
        sink: &impl RawInputSink,
        request: &ParsedActRequest,
        args: &Value,
        grounding: &str,
    ) -> Result<Value, ProtocolError> {
        let point = args.get("resolvedPoint").and_then(point_value);
        match request.action.as_str() {
            "press" | "click" => {
                let (x, y) = point.ok_or_else(|| invalid("click requires resolvedPoint"))?;
                let count = request
                    .params
                    .get("clickCount")
                    .and_then(Value::as_u64)
                    .unwrap_or(1);
                let (posted, short) = click_times(
                    sink,
                    x,
                    y,
                    request
                        .params
                        .get("button")
                        .and_then(Value::as_str)
                        .unwrap_or("left"),
                    count,
                )?;
                let response = ok_posted(grounding, json!({ "postedClicks": posted }))?;
                Ok(match short {
                    None => response,
                    // One move, then a down and an up per press.
                    Some((code, message)) => stopped_early(response, 1 + 2 * posted, code, message),
                })
            }
            "moveMouse" => {
                let (x, y) = point.ok_or_else(|| invalid("moveMouse requires resolvedPoint"))?;
                move_cursor(sink, x, y)?;
                ok("unknown", "coordinates", "hid")
            }
            "drag" => {
                let path = args
                    .get("resolvedPath")
                    .and_then(Value::as_array)
                    .ok_or_else(|| invalid("drag requires resolvedPath"))?;
                let points = path
                    .iter()
                    .map(point_value_required)
                    .collect::<Result<Vec<_>, _>>()?;
                let (posted, short) = drag(sink, &points)?;
                let response = ok_posted("coordinates", json!({ "postedVertices": posted }))?;
                Ok(match short {
                    None => response,
                    // The vertices, then one down and one up; before the down, the move alone.
                    Some((code, message)) => {
                        let delivered = match posted {
                            0 => 1,
                            posted => posted as u64 + 2,
                        };
                        stopped_early(response, delivered, code, message)
                    }
                })
            }
            "scroll" => {
                let (x, y) = point.ok_or_else(|| invalid("scroll requires resolvedPoint"))?;
                let dy = request
                    .params
                    .get("scrollY")
                    .and_then(Value::as_f64)
                    .unwrap_or(0.0);
                let dx = request
                    .params
                    .get("scrollX")
                    .and_then(Value::as_f64)
                    .unwrap_or(0.0);
                let done = scroll(sink, x, y, dx, dy)?;
                let (horizontal, vertical) = done.posted;
                let response = ok_posted(
                    grounding,
                    json!({ "postedWheel": { "x": horizontal, "y": vertical } }),
                )?;
                Ok(match done.short {
                    None => response,
                    // The move, then each wheel event.
                    Some((code, message)) => {
                        let mut response = stopped_early(response, 1 + done.events, code, message);
                        for (field, pixels, posted, wanted) in [
                            ("unmovedScrollX", dx, horizontal, done.wanted.0),
                            ("unmovedScrollY", dy, vertical, done.wanted.1),
                        ] {
                            let left = (wanted - posted).unsigned_abs();
                            report_unmoved(
                                &mut response,
                                field,
                                unscrolled_pixels(pixels, left, wanted.unsigned_abs()),
                            );
                        }
                        response
                    }
                })
            }
            "typeText" => {
                send_text(
                    sink,
                    request
                        .params
                        .get("text")
                        .and_then(Value::as_str)
                        .unwrap_or(""),
                )?;
                ok("unknown", "coordinates", "hid")
            }
            "setText" => {
                if let Some((x, y)) = point {
                    click(sink, x, y, "left")?;
                }
                hotkey(sink, &[VK_CONTROL_CODE], VK_A_CODE)?;
                let text = request
                    .params
                    .get("text")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                send_text(sink, text)?;
                ok("unknown", grounding, "hid")
            }
            "keypress" => {
                let keys = request
                    .params
                    .get("keys")
                    .and_then(Value::as_array)
                    .ok_or_else(|| invalid("keypress requires keys"))?;
                send_keys(sink, keys)?;
                ok("unknown", "coordinates", "hid")
            }
            other => Err(ProtocolError::new(
                format!("Unsupported Windows action '{other}'"),
                ErrorCode::UnsupportedCommand,
            )),
        }
    }

    pub fn vk_for(name: &str) -> Option<u16> {
        match name.to_ascii_lowercase().as_str() {
            "enter" | "return" => Some(VK_RETURN_CODE),
            "escape" | "esc" => Some(VK_ESCAPE_CODE),
            "tab" => Some(VK_TAB_CODE),
            "backspace" => Some(VK_BACK_CODE),
            "delete" => Some(VK_DELETE_CODE),
            "space" => Some(VK_SPACE_CODE),
            "left" | "arrowleft" => Some(VK_LEFT_CODE),
            "right" | "arrowright" => Some(VK_RIGHT_CODE),
            "up" | "arrowup" => Some(VK_UP_CODE),
            "down" | "arrowdown" => Some(VK_DOWN_CODE),
            "home" => Some(VK_HOME_CODE),
            "end" => Some(VK_END_CODE),
            "pageup" => Some(VK_PRIOR_CODE),
            "pagedown" => Some(VK_NEXT_CODE),
            "ctrl" | "control" => Some(VK_CONTROL_CODE),
            "shift" => Some(VK_SHIFT_CODE),
            "alt" | "option" => Some(VK_MENU_CODE),
            "cmd" | "win" | "meta" => Some(VK_LWIN_CODE),
            // A letter or digit is its own virtual key on every layout, which keeps
            // shortcuts working where the layout does not type it. So are space,
            // backspace, tab, carriage return and escape, whose codes are their
            // virtual keys. Other printable characters need the layout.
            key if key.len() == 1
                && (key.as_bytes()[0].is_ascii_alphanumeric()
                    || matches!(key, " " | "\x08" | "\t" | "\r" | "\x1b")) =>
            {
                Some(u16::from(key.as_bytes()[0].to_ascii_uppercase()))
            }
            key if key.starts_with('f') => key[1..]
                .parse::<u16>()
                .ok()
                .filter(|n| (1..=24).contains(n))
                .map(|n| VK_F1_CODE + n - 1),
            _ => None,
        }
    }
}

#[cfg(windows)]
mod native {
    use super::delivery::*;
    use super::*;
    use windows::Win32::Foundation::{HWND, POINT};
    use windows::Win32::UI::Input::KeyboardAndMouse::*;
    use windows::Win32::UI::WindowsAndMessaging::{
        GetCursorPos, GetForegroundWindow, GetSystemMetrics, GetWindowThreadProcessId,
        WindowFromPoint, SM_CXDOUBLECLK, SM_CXVIRTUALSCREEN, SM_CYDOUBLECLK, SM_CYVIRTUALSCREEN,
        SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN,
    };

    const _: () = {
        assert!(VK_BACK_CODE == VK_BACK.0);
        assert!(VK_TAB_CODE == VK_TAB.0);
        assert!(VK_RETURN_CODE == VK_RETURN.0);
        assert!(VK_SHIFT_CODE == VK_SHIFT.0);
        assert!(VK_CONTROL_CODE == VK_CONTROL.0);
        assert!(VK_MENU_CODE == VK_MENU.0);
        assert!(VK_ESCAPE_CODE == VK_ESCAPE.0);
        assert!(VK_SPACE_CODE == VK_SPACE.0);
        assert!(VK_PRIOR_CODE == VK_PRIOR.0);
        assert!(VK_NEXT_CODE == VK_NEXT.0);
        assert!(VK_END_CODE == VK_END.0);
        assert!(VK_HOME_CODE == VK_HOME.0);
        assert!(VK_LEFT_CODE == VK_LEFT.0);
        assert!(VK_UP_CODE == VK_UP.0);
        assert!(VK_RIGHT_CODE == VK_RIGHT.0);
        assert!(VK_DOWN_CODE == VK_DOWN.0);
        assert!(VK_DELETE_CODE == VK_DELETE.0);
        assert!(VK_LWIN_CODE == VK_LWIN.0);
        assert!(VK_F1_CODE == VK_F1.0);
        assert!(VK_A_CODE == VK_A.0);
        assert!(VK_L_CODE == VK_L.0);
        assert!(
            crate::guard::GUI_MOVE_SIZE_FLAG
                == windows::Win32::UI::WindowsAndMessaging::GUI_INMOVESIZE.0
        );
    };

    struct Win32Sink;

    impl RawInputSink for Win32Sink {
        fn double_click(&self) -> DoubleClick {
            // SAFETY: plain Win32 queries with no pointer arguments.
            unsafe {
                DoubleClick {
                    time_ms: u64::from(GetDoubleClickTime()),
                    width: GetSystemMetrics(SM_CXDOUBLECLK),
                    height: GetSystemMetrics(SM_CYDOUBLECLK),
                }
            }
        }

        fn closed(&self) -> bool {
            INPUT_CLOSED.load(std::sync::atomic::Ordering::Acquire)
        }

        fn pause_ms(&self, milliseconds: u64) {
            std::thread::sleep(std::time::Duration::from_millis(milliseconds));
        }

        fn ticks_ms(&self) -> u64 {
            static EPOCH: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();
            u64::try_from(
                EPOCH
                    .get_or_init(std::time::Instant::now)
                    .elapsed()
                    .as_millis(),
            )
            .unwrap_or(u64::MAX)
        }

        fn read_instance(&self, hwnd: isize) -> Option<WindowInstance> {
            crate::window::window_instance(hwnd)
        }

        fn owners(
            &self,
            target: isize,
            point: Option<(i32, i32)>,
            current_pointer: bool,
            allow_no_foreground: bool,
        ) -> Vec<Option<String>> {
            unsafe {
                let foreground = GetForegroundWindow();
                let point_hwnd = point.map(|(x, y)| WindowFromPoint(POINT { x, y }));
                let mut owners = vec![crate::window::owner_executable(target)];
                if foreground_owner_required(allow_no_foreground, foreground.0 as isize) {
                    owners.push(crate::window::owner_executable(foreground.0 as isize));
                }
                if let Some(hwnd) = point_hwnd {
                    owners.push(crate::window::owner_executable(hwnd.0 as isize));
                }
                let mut current = POINT::default();
                if (current_pointer
                    && (GetCursorPos(&mut current).is_err()
                        || point != Some((current.x, current.y))))
                    || GetForegroundWindow() != foreground
                    || point
                        .zip(point_hwnd)
                        .is_some_and(|((x, y), hwnd)| WindowFromPoint(POINT { x, y }) != hwnd)
                {
                    owners.push(None);
                }
                owners
            }
        }

        fn point_owned(
            &self,
            hwnd: isize,
            instance: WindowInstance,
            (x, y): (i32, i32),
        ) -> Result<(), ProtocolError> {
            crate::window::ensure_point_owned(hwnd, instance, &json!({ "x": x, "y": y }))
        }

        fn foreground_owned(
            &self,
            hwnd: isize,
            instance: WindowInstance,
        ) -> Result<(), ProtocolError> {
            crate::window::ensure_foreground_owned(hwnd, instance)
        }

        fn in_move_size(&self, hwnd: isize) -> bool {
            crate::window::moving_or_sizing(hwnd)
        }

        fn cursor_pos(&self) -> Result<(i32, i32), ProtocolError> {
            let mut point = POINT::default();
            unsafe { GetCursorPos(&mut point) }
                .map(|()| (point.x, point.y))
                .map_err(|_| ProtocolError::new("Pointer owner unavailable", ErrorCode::AppBlocked))
        }

        fn layout_key(&self, hwnd: isize, unit: u16) -> Result<i16, ProtocolError> {
            let unreadable = || {
                ProtocolError::new(
                    "The keyboard layout of the focused window cannot be read",
                    ErrorCode::FocusNotAcquired,
                )
            };
            let focused = crate::window::focused_window(hwnd).ok_or_else(unreadable)?;
            // SAFETY: plain Win32 reads of a borrowed handle and its layout.
            unsafe {
                let thread = GetWindowThreadProcessId(HWND(focused.window as *mut _), None);
                // Thread 0 would name the helper's own layout.
                let layout = (thread != 0).then(|| GetKeyboardLayout(thread));
                let layout = layout
                    .filter(|hkl| !hkl.0.is_null())
                    .ok_or_else(unreadable)?;
                Ok(VkKeyScanExW(unit, layout))
            }
        }

        fn move_cursor_raw(&self, x: i32, y: i32) -> Result<(), ProtocolError> {
            // An injected move, not `SetCursorPos`: that warps the cursor without the
            // input event pointer-input targets such as Paint draw from.
            // SAFETY: plain Win32 queries with no pointer arguments.
            let (left, top, width, height) = unsafe {
                (
                    GetSystemMetrics(SM_XVIRTUALSCREEN),
                    GetSystemMetrics(SM_YVIRTUALSCREEN),
                    GetSystemMetrics(SM_CXVIRTUALSCREEN),
                    GetSystemMetrics(SM_CYVIRTUALSCREEN),
                )
            };
            let mut input = mouse(
                MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
                0,
            );
            input.Anonymous.mi.dx = absolute_coordinate(x - left, width);
            input.Anonymous.mi.dy = absolute_coordinate(y - top, height);
            self.post(&[input])
        }

        fn send_raw(&self, units: &[RawUnit]) -> Result<(), ProtocolError> {
            self.post(
                &units
                    .iter()
                    .copied()
                    .map(to_win32_input)
                    .collect::<Vec<_>>(),
            )
        }
    }

    impl Win32Sink {
        /// Inject `inputs`; the caller holds the physical-input lease.
        fn post(&self, inputs: &[INPUT]) -> Result<(), ProtocolError> {
            // SAFETY: the input array is valid and the caller holds the physical-input lease.
            let sent = unsafe { SendInput(inputs, std::mem::size_of::<INPUT>() as i32) };
            if sent == inputs.len() as u32 {
                Ok(())
            } else {
                Err(input_failed(format!(
                    "SendInput inserted {sent}/{} events",
                    inputs.len()
                )))
            }
        }
    }

    pub fn foreground_hint() -> Result<(), ProtocolError> {
        press_chord_with(&Win32Sink, &[VK_MENU_CODE], true)
    }

    pub fn open_browser_location(url: &str) -> Result<(), ProtocolError> {
        open_browser_location_with(&Win32Sink, url)
    }

    pub fn act(
        request: &ParsedActRequest,
        args: &Value,
        grounding: &str,
    ) -> Result<Value, ProtocolError> {
        act_with_sink(&Win32Sink, request, args, grounding)
    }

    fn to_win32_input(unit: RawUnit) -> INPUT {
        match unit {
            RawUnit::MouseDown(MouseButton::Left) => mouse(MOUSEEVENTF_LEFTDOWN, 0),
            RawUnit::MouseDown(MouseButton::Right) => mouse(MOUSEEVENTF_RIGHTDOWN, 0),
            RawUnit::MouseDown(MouseButton::Middle) => mouse(MOUSEEVENTF_MIDDLEDOWN, 0),
            RawUnit::MouseUp(MouseButton::Left) => mouse(MOUSEEVENTF_LEFTUP, 0),
            RawUnit::MouseUp(MouseButton::Right) => mouse(MOUSEEVENTF_RIGHTUP, 0),
            RawUnit::MouseUp(MouseButton::Middle) => mouse(MOUSEEVENTF_MIDDLEUP, 0),
            RawUnit::Wheel(data) => mouse(MOUSEEVENTF_WHEEL, data),
            RawUnit::HWheel(data) => mouse(MOUSEEVENTF_HWHEEL, data),
            RawUnit::KeyDown(vk) => key(VIRTUAL_KEY(vk), false),
            RawUnit::KeyUp(vk) => key(VIRTUAL_KEY(vk), true),
            RawUnit::UnicodeDown(ch) => unicode(ch, false),
            RawUnit::UnicodeUp(ch) => unicode(ch, true),
        }
    }

    fn mouse(flags: MOUSE_EVENT_FLAGS, data: u32) -> INPUT {
        INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT {
                    dwFlags: flags,
                    mouseData: data,
                    ..Default::default()
                },
            },
        }
    }

    fn key(vk: VIRTUAL_KEY, up: bool) -> INPUT {
        INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: vk,
                    dwFlags: if up {
                        KEYEVENTF_KEYUP
                    } else {
                        KEYBD_EVENT_FLAGS(0)
                    },
                    ..Default::default()
                },
            },
        }
    }

    fn unicode(ch: u16, up: bool) -> INPUT {
        INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wScan: ch,
                    dwFlags: KEYEVENTF_UNICODE
                        | if up {
                            KEYEVENTF_KEYUP
                        } else {
                            KEYBD_EVENT_FLAGS(0)
                        },
                    ..Default::default()
                },
            },
        }
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::delivery::*;
    use super::*;
    use crate::guard::{pointer_lands_on_window, DrawnPopup, PopupPlace};
    use std::collections::VecDeque;

    #[derive(Clone, Debug, PartialEq, Eq)]
    enum RecordedEvent {
        Move(i32, i32),
        Send(Vec<RawUnit>),
    }

    /// A point and the process of another window under it.
    type PointOwner = ((i32, i32), Option<String>);

    /// The point and current-pointer arguments of one admission.
    type Admission = (Option<(i32, i32)>, bool);

    struct ScriptedSink {
        instances: RefCell<VecDeque<Option<WindowInstance>>>,
        owners_list: RefCell<VecDeque<Vec<Option<String>>>>,
        cursor: RefCell<(i32, i32)>,
        events: std::rc::Rc<RefCell<Vec<RecordedEvent>>>,
        pauses: RefCell<Vec<u64>>,
        /// Successive clock reads; 0 once exhausted.
        ticks: RefCell<VecDeque<u64>>,
        /// Shutdown begins once this many events were recorded.
        closes_after: std::cell::Cell<Option<usize>>,
        /// Moves are accepted but the pointer stays put.
        swallow_moves: std::cell::Cell<bool>,
        /// Where the pointer lands after each send, when someone else moves it.
        pointer_after_send: std::cell::Cell<Option<(i32, i32)>>,
        admissions: RefCell<Vec<Admission>>,
        /// The focused window's layout cannot be read.
        layout_unreadable: std::cell::Cell<bool>,
        /// Points asked of `point_owned`.
        ownership: RefCell<Vec<(i32, i32)>>,
        /// Another window covers the point once this many events were recorded.
        covered_after: std::cell::Cell<Option<usize>>,
        /// Another window appears during this pause (counted from 1).
        covered_during_pause: std::cell::Cell<Option<usize>>,
        /// The target thread is moving its window once this many events were recorded.
        moving_after: std::cell::Cell<Option<usize>>,
        /// Another window takes the foreground once this many events were recorded.
        background_after: std::cell::Cell<Option<usize>>,
        /// The process of another window under this point, `None` when unreadable.
        other_owner_at: RefCell<Option<PointOwner>>,
        /// The popup the look drew, and the recorded events after which it is closed.
        popup: RefCell<Option<(DrawnPopup, usize)>>,
    }

    impl ScriptedSink {
        fn new(
            instances: impl IntoIterator<Item = Option<WindowInstance>>,
            owners_list: impl IntoIterator<Item = Vec<Option<String>>>,
        ) -> Self {
            Self {
                instances: RefCell::new(instances.into_iter().collect()),
                owners_list: RefCell::new(owners_list.into_iter().collect()),
                cursor: RefCell::new((0, 0)),
                events: Default::default(),
                pauses: RefCell::new(Vec::new()),
                ticks: RefCell::new(VecDeque::new()),
                pointer_after_send: std::cell::Cell::new(None),
                swallow_moves: std::cell::Cell::new(false),
                closes_after: std::cell::Cell::new(None),
                admissions: RefCell::new(Vec::new()),
                ownership: RefCell::new(Vec::new()),
                layout_unreadable: std::cell::Cell::new(false),
                covered_after: std::cell::Cell::new(None),
                covered_during_pause: std::cell::Cell::new(None),
                moving_after: std::cell::Cell::new(None),
                background_after: std::cell::Cell::new(None),
                other_owner_at: RefCell::new(None),
                popup: RefCell::new(None),
            }
        }

        fn events(&self) -> Vec<RecordedEvent> {
            self.events.borrow().clone()
        }
    }

    impl RawInputSink for ScriptedSink {
        fn read_instance(&self, _hwnd: isize) -> Option<WindowInstance> {
            self.instances
                .borrow_mut()
                .pop_front()
                .expect("unexpected read_instance call")
        }

        fn owners(
            &self,
            _hwnd: isize,
            point: Option<(i32, i32)>,
            current_pointer: bool,
            _allow_no_foreground: bool,
        ) -> Vec<Option<String>> {
            self.admissions.borrow_mut().push((point, current_pointer));
            if let Some((at, owner)) = self.other_owner_at.borrow().as_ref() {
                if point == Some(*at) {
                    return vec![Some("safe.exe".to_owned()), owner.clone()];
                }
            }
            self.owners_list
                .borrow_mut()
                .pop_front()
                .unwrap_or_else(|| vec![Some("safe.exe".to_owned())])
        }

        fn point_owned(
            &self,
            _hwnd: isize,
            _instance: WindowInstance,
            point: (i32, i32),
        ) -> Result<(), ProtocolError> {
            self.ownership.borrow_mut().push(point);
            if let Some((popup, closes_after)) = self.popup.borrow().as_ref() {
                let open = self.events.borrow().len() < *closes_after;
                // The bound target, handle 1, is what a closed popup leaves at the point.
                let at_point = if open { popup.place.hwnd } else { 1 };
                if !pointer_lands_on_window(1, at_point, point, std::slice::from_ref(popup), |_| {
                    open.then_some(popup.place)
                }) {
                    return Err(ProtocolError::new("closed", ErrorCode::OccludedTarget));
                }
            }
            if self
                .covered_after
                .get()
                .is_some_and(|count| self.events.borrow().len() >= count)
                || self
                    .covered_during_pause
                    .get()
                    .is_some_and(|pause| self.pauses.borrow().len() >= pause)
            {
                return Err(ProtocolError::new("covered", ErrorCode::OccludedTarget));
            }
            Ok(())
        }

        fn foreground_owned(
            &self,
            _hwnd: isize,
            _instance: WindowInstance,
        ) -> Result<(), ProtocolError> {
            if self
                .background_after
                .get()
                .is_some_and(|count| self.events.borrow().len() >= count)
            {
                return Err(ProtocolError::new("background", ErrorCode::OccludedTarget));
            }
            Ok(())
        }

        fn in_move_size(&self, hwnd: isize) -> bool {
            assert_eq!(hwnd, 1, "the bound target");
            self.moving_after
                .get()
                .is_some_and(|count| self.events.borrow().len() >= count)
        }

        fn cursor_pos(&self) -> Result<(i32, i32), ProtocolError> {
            Ok(*self.cursor.borrow())
        }

        /// A US layout for a few characters, plus AltGr, a state no key provides
        /// and no mapping at all.
        fn layout_key(&self, hwnd: isize, unit: u16) -> Result<i16, ProtocolError> {
            assert_eq!(hwnd, 1, "the bound target");
            if self.layout_unreadable.get() {
                return Err(ProtocolError::new("unread", ErrorCode::FocusNotAcquired));
            }
            Ok(match char::from_u32(u32::from(unit)) {
                Some('-') => 0x00BD,
                Some('=') => 0x00BB,
                Some('/') => 0x00BF,
                Some('!') => 0x0131,
                Some('?') => 0x01BF,
                Some('€') => 0x0635,
                Some('ﾟ') => 0x0832,
                // As a US layout answers Enter's line feed and Ctrl+C.
                Some('\n') => 0x020D,
                Some('\u{3}') => 0x0243,
                _ => -1,
            })
        }

        fn move_cursor_raw(&self, x: i32, y: i32) -> Result<(), ProtocolError> {
            if !self.swallow_moves.get() {
                *self.cursor.borrow_mut() = (x, y);
            }
            self.events.borrow_mut().push(RecordedEvent::Move(x, y));
            Ok(())
        }

        fn send_raw(&self, units: &[RawUnit]) -> Result<(), ProtocolError> {
            self.events
                .borrow_mut()
                .push(RecordedEvent::Send(units.to_vec()));
            if let Some(position) = self.pointer_after_send.get() {
                *self.cursor.borrow_mut() = position;
            }
            Ok(())
        }

        fn double_click(&self) -> DoubleClick {
            DoubleClick {
                time_ms: 500,
                width: 4,
                height: 6,
            }
        }

        fn ticks_ms(&self) -> u64 {
            self.ticks.borrow_mut().pop_front().unwrap_or(0)
        }

        fn closed(&self) -> bool {
            self.closes_after
                .get()
                .is_some_and(|count| self.events.borrow().len() >= count)
        }

        fn pause_ms(&self, milliseconds: u64) {
            self.pauses.borrow_mut().push(milliseconds);
        }
    }

    fn admitted() -> WindowInstance {
        WindowInstance {
            pid: 1,
            process_started: 10,
            token: 100,
        }
    }

    fn replaced() -> WindowInstance {
        WindowInstance {
            token: 101,
            ..admitted()
        }
    }

    #[test]
    fn effect_time_policy_refuses_missing_blocked_and_unknown_before_post() {
        use std::cell::Cell;
        let instance = admitted();
        for (args, owner) in [
            (json!({}), Some("safe.exe")),
            (json!({"blockedApps":[]}), Some("safe.exe")),
            (json!({"blockedApps":[1]}), Some("safe.exe")),
            (json!({"blockedApps":["Secret.EXE"]}), Some("secret.exe")),
            (json!({"blockedApps":["secret.exe"]}), None),
        ] {
            let posted = Cell::new(false);
            let sink = ScriptedSink::new(
                [Some(instance), Some(instance)],
                [vec![owner.map(str::to_owned)]],
            );
            let error = with_blocklist(&args, || {
                with_target(1, instance, || {
                    post_input_on_sink(&sink, None, false, false, |_| {
                        posted.set(true);
                        Ok(())
                    })
                })
            })
            .unwrap_err();
            assert_eq!(error.code, ErrorCode::AppBlocked);
            assert!(!error.outcome_uncertain());
            assert!(!posted.get());
        }
    }

    /// One admitted post through the real gate, for tests of code that posts a hint.
    pub(crate) fn post_once() -> Result<(), ProtocolError> {
        let instance = admitted();
        let sink = ScriptedSink::new([Some(instance); 3], [vec![Some("safe.exe".to_owned())]]);
        with_target(1, instance, || {
            post_input_on_sink(&sink, None, false, false, |_| Ok(()))
        })
    }

    #[test]
    fn a_request_has_posted_only_after_its_own_first_post() {
        assert!(!has_posted());
        with_blocklist(&json!({"blockedApps":["secret.exe"]}), || {
            assert!(!has_posted());
            post_once()?;
            assert!(has_posted());
            Ok(())
        })
        .unwrap();
        assert!(!has_posted());
    }

    #[test]
    fn a_refusal_after_a_post_names_the_step_that_posted() {
        let instance = admitted();
        let sink = ScriptedSink::new([Some(instance); 3], [vec![Some("safe.exe".to_owned())]]);
        let line = line!() + 2;
        let error = with_blocklist(&json!({"blockedApps":["secret.exe"]}), || {
            with_target(1, instance, || {
                post_input_on_sink(&sink, None, false, false, |_| Ok(()))
            })?;
            Err::<(), _>(ProtocolError::new("later", ErrorCode::InternalError))
        })
        .unwrap_err();
        assert!(error
            .exit_report("look")
            .ends_with(&format!("marked=input.rs:{line}")));
    }

    #[test]
    fn a_failed_post_delivery_read_names_the_post_or_else_the_observation() {
        let failed = || Err::<(), _>(ProtocolError::new("read", ErrorCode::InternalError));
        // A semantic mutation posts nothing: the observation is the step.
        let line = line!() + 1;
        let error = crate::guard::observe_after_delivery(failed).unwrap_err();
        assert!(error
            .exit_report("act")
            .ends_with(&format!("marked=input.rs:{line}")));

        let instance = admitted();
        let sink = ScriptedSink::new([Some(instance); 3], [vec![Some("safe.exe".to_owned())]]);
        let line = line!() + 2;
        let error = with_blocklist(&json!({"blockedApps":["secret.exe"]}), || {
            with_target(1, instance, || {
                post_input_on_sink(&sink, None, false, false, |_| Ok(()))
            })?;
            crate::guard::observe_after_delivery(failed)
        })
        .unwrap_err();
        assert!(error
            .exit_report("act")
            .ends_with(&format!("marked=input.rs:{line}")));
    }

    #[test]
    fn later_refusal_after_post_is_uncertain_and_never_posts_again() {
        let instance = admitted();
        let mut count = 0;
        let sink = ScriptedSink::new(
            [
                Some(instance),
                Some(instance),
                Some(instance),
                Some(instance),
            ],
            [
                vec![Some("safe.exe".to_owned())],
                vec![Some("SECRET.EXE".to_owned())],
            ],
        );
        let error = with_blocklist(&json!({"blockedApps":["secret.exe"]}), || {
            with_target(1, instance, || {
                post_input_on_sink(&sink, None, false, false, |_| {
                    count += 1;
                    Ok(())
                })?;
                post_input_on_sink(&sink, None, false, false, |_| {
                    count += 1;
                    Ok(())
                })
            })
        })
        .unwrap_err();
        assert_eq!(count, 1);
        assert_eq!(error.code, ErrorCode::AppBlocked);
        assert!(error.outcome_uncertain());
    }

    #[test]
    fn post_input_resamples_instance_before_owners_and_directly_before_posting() {
        let instance = admitted();
        let replacement = replaced();
        // 1) Replaced before owners() -> refuses as root_stale without querying owners or posting.
        {
            let sink = ScriptedSink::new([Some(replacement)], []);
            let mut posted = false;
            let error = with_blocklist(&json!({"blockedApps":["secret.exe"]}), || {
                with_target(1, instance, || {
                    post_input_on_sink(&sink, None, false, false, |_| {
                        posted = true;
                        Ok(())
                    })
                })
            })
            .unwrap_err();
            assert_eq!(error.code, ErrorCode::RootStale);
            assert!(!error.outcome_uncertain());
            assert!(!posted);
        }
        // 2) Replaced during owners() while owners() fails -> reports root_stale, not AppBlocked.
        {
            let sink = ScriptedSink::new(
                [Some(instance), Some(replacement)],
                [vec![Some("secret.exe".to_owned())]],
            );
            let mut posted = false;
            let error = with_blocklist(&json!({"blockedApps":["secret.exe"]}), || {
                with_target(1, instance, || {
                    post_input_on_sink(&sink, None, false, false, |_| {
                        posted = true;
                        Ok(())
                    })
                })
            })
            .unwrap_err();
            assert_eq!(error.code, ErrorCode::RootStale);
            assert!(!error.outcome_uncertain());
            assert!(!posted);
        }
        // 3) Same-exe replacement during owners() -> final resample directly before post catches it.
        {
            let sink = ScriptedSink::new(
                [Some(instance), Some(replacement)],
                [vec![Some("safe.exe".to_owned())]],
            );
            let mut posted = false;
            let error = with_blocklist(&json!({"blockedApps":["secret.exe"]}), || {
                with_target(1, instance, || {
                    post_input_on_sink(&sink, None, false, false, |_| {
                        posted = true;
                        Ok(())
                    })
                })
            })
            .unwrap_err();
            assert_eq!(error.code, ErrorCode::RootStale);
            assert!(!error.outcome_uncertain());
            assert!(!posted);
        }
    }

    fn run_act(sink: &ScriptedSink, args: &Value, grounding: &str) -> Result<Value, ProtocolError> {
        let parsed = parse_act_request(args).unwrap();
        with_blocklist(&json!({"blockedApps":["secret.exe"]}), || {
            with_target(1, admitted(), || {
                act_with_sink(sink, &parsed, args, grounding)
            })
        })
    }

    #[test]
    fn every_keyboard_unit_rechecks_focus_and_the_focused_owner() {
        let safe = || Ok(vec![Some("safe.exe".to_owned())]);
        let moved = || Err(ProtocolError::new("moved", ErrorCode::FocusNotAcquired));
        let hosted = || {
            Ok(vec![
                Some("safe.exe".to_owned()),
                Some("Secret.exe".to_owned()),
            ])
        };
        let unknown = || Ok(vec![None]);
        type Verdict = fn() -> Result<Vec<Option<String>>, ProtocolError>;
        let refusals: [(Verdict, ErrorCode); 3] = [
            (moved, ErrorCode::FocusNotAcquired),
            (hosted, ErrorCode::AppBlocked),
            (unknown, ErrorCode::AppBlocked),
        ];
        for (refusal, code) in refusals {
            // Refused on the first unit (nothing posted) and on the second (one posted).
            for admitted_units in [0, 1] {
                let sink = ScriptedSink::new(vec![Some(admitted()); 10], []);
                let seen = std::rc::Rc::new(std::cell::Cell::new(0));
                let posted = std::cell::Cell::new(0);
                let count = seen.clone();
                let error = with_blocklist(&json!({"blockedApps":["secret.exe"]}), || {
                    with_receiver(
                        move || {
                            count.set(count.get() + 1);
                            if count.get() > admitted_units {
                                refusal()
                            } else {
                                safe()
                            }
                        },
                        || {
                            with_target(1, admitted(), || {
                                for _ in 0..2 {
                                    post_input_on_sink(&sink, None, false, false, |_| {
                                        posted.set(posted.get() + 1);
                                        Ok(())
                                    })?;
                                }
                                Ok(())
                            })
                        },
                    )
                })
                .unwrap_err();
                assert_eq!(error.code, code);
                assert_eq!(posted.get(), admitted_units);
                assert_eq!(error.outcome_uncertain(), admitted_units > 0);
            }
        }
    }

    #[test]
    fn focused_owners_are_admitted_against_the_request_blocklist() {
        with_blocklist(&json!({"blockedApps":["secret.exe"]}), || {
            admit_focused(&[Some("safe.exe".to_owned())]).unwrap();
            for owners in [vec![Some("SECRET.exe".to_owned())], vec![None], vec![]] {
                assert_eq!(
                    admit_focused(&owners).unwrap_err().code,
                    ErrorCode::AppBlocked
                );
            }
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn raw_set_text_omits_unverified_value_evidence() {
        let args = json!({"lookId":"l","action":"setText","policy":"foreground","target":{"ref":"@e1"},"params":{"text":"s3cr3t"}});
        let sink = ScriptedSink::new(vec![Some(admitted()); 20], []);
        let result = run_act(&sink, &args, "coordinates").unwrap();
        assert_eq!(result["outcome"], "unknown");
        assert!(
            result.get("evidence").is_none(),
            "raw HID setText must not echo unverified or password text in evidence: {result}"
        );
    }

    #[test]
    fn raw_click_and_press_refuse_replacement_and_preserve_uncertainty() {
        for action in ["click", "press"] {
            let args = json!({"lookId":"l","action":action,"policy":"foreground","target":{"x":10,"y":20},"resolvedPoint":{"x":10,"y":20},"params":{"button":"right"}});
            // Replacement directly before the move -> non-uncertain root_stale, zero posts.
            let pre_move = ScriptedSink::new([Some(replaced())], []);
            let err = run_act(&pre_move, &args, "coordinates").unwrap_err();
            assert_eq!(err.code, ErrorCode::RootStale);
            assert!(!err.outcome_uncertain());
            assert!(pre_move.events().is_empty());

            // Replacement after the move, directly before MouseDown -> uncertain root_stale, no MouseUp.
            let pre_down =
                ScriptedSink::new([Some(admitted()), Some(admitted()), Some(replaced())], []);
            let err = run_act(&pre_down, &args, "coordinates").unwrap_err();
            assert_eq!(err.code, ErrorCode::RootStale);
            assert!(err.outcome_uncertain());
            assert_eq!(pre_down.events(), vec![RecordedEvent::Move(10, 20)]);

            // Valid click -> Move + MouseDown + MouseUp.
            let valid = ScriptedSink::new(std::iter::repeat_n(Some(admitted()), 4), []);
            run_act(&valid, &args, "coordinates").unwrap();
            assert_eq!(
                valid.events(),
                vec![
                    RecordedEvent::Move(10, 20),
                    RecordedEvent::Send(vec![RawUnit::MouseDown(MouseButton::Right)]),
                    RecordedEvent::Send(vec![RawUnit::MouseUp(MouseButton::Right)]),
                ]
            );
        }
    }

    #[test]
    fn raw_scroll_refuses_replacement_and_preserves_uncertainty() {
        let args = json!({"lookId":"l","action":"scroll","policy":"foreground","target":{"x":15,"y":25},"resolvedPoint":{"x":15,"y":25},"params":{"scrollX":100,"scrollY":200}});
        // Replacement before Move -> non-uncertain root_stale, zero posts.
        let pre_move = ScriptedSink::new([Some(replaced())], []);
        let err = run_act(&pre_move, &args, "coordinates").unwrap_err();
        assert_eq!(err.code, ErrorCode::RootStale);
        assert!(!err.outcome_uncertain());
        assert!(pre_move.events().is_empty());

        // Replacement before Wheel (after Move) -> uncertain root_stale, Wheel refused.
        let pre_wheel =
            ScriptedSink::new([Some(admitted()), Some(admitted()), Some(replaced())], []);
        let err = run_act(&pre_wheel, &args, "coordinates").unwrap_err();
        assert_eq!(err.code, ErrorCode::RootStale);
        assert!(err.outcome_uncertain());
        assert_eq!(pre_wheel.events(), vec![RecordedEvent::Move(15, 25)]);

        // Replacement between the two vertical notches and the HWheel -> uncertain
        // root_stale, HWheel refused.
        let pre_hwheel = ScriptedSink::new(
            [
                Some(admitted()),
                Some(admitted()),
                Some(admitted()),
                Some(admitted()),
                Some(admitted()),
                Some(admitted()),
                Some(replaced()),
            ],
            [],
        );
        let err = run_act(&pre_hwheel, &args, "coordinates").unwrap_err();
        assert_eq!(err.code, ErrorCode::RootStale);
        assert!(err.outcome_uncertain());
        assert_eq!(
            pre_hwheel.events(),
            vec![
                RecordedEvent::Move(15, 25),
                RecordedEvent::Send(vec![RawUnit::Wheel((-120i32) as u32)]),
                RecordedEvent::Send(vec![RawUnit::Wheel((-120i32) as u32)]),
            ]
        );
    }

    #[test]
    fn raw_drag_refuses_replacement_and_releases_held_button_on_cleanup() {
        let args = json!({"lookId":"l","action":"drag","policy":"foreground","target":{"x":1,"y":2},"resolvedPoint":{"x":1,"y":2},"resolvedPath":[{"x":1,"y":2},{"x":30,"y":40},{"x":50,"y":60}],"params":{"path":[{"x":30,"y":40},{"x":50,"y":60}]}});
        // Replacement before start move -> non-uncertain root_stale, no events.
        let pre_start = ScriptedSink::new([Some(replaced())], []);
        let err = run_act(&pre_start, &args, "coordinates").unwrap_err();
        assert_eq!(err.code, ErrorCode::RootStale);
        assert!(!err.outcome_uncertain());
        assert!(pre_start.events().is_empty());

        // Replacement after LEFTDOWN, directly before second vertex Move -> releases LEFTUP and preserves uncertainty.
        let mid_drag = ScriptedSink::new(
            [
                Some(admitted()),
                Some(admitted()),
                Some(admitted()),
                Some(admitted()),
                Some(replaced()),
            ],
            [],
        );
        let err = run_act(&mid_drag, &args, "coordinates").unwrap_err();
        assert_eq!(err.code, ErrorCode::RootStale);
        assert!(err.outcome_uncertain());
        assert_eq!(
            mid_drag.events(),
            vec![
                RecordedEvent::Move(1, 2),
                RecordedEvent::Send(vec![RawUnit::MouseDown(MouseButton::Left)]),
                RecordedEvent::Send(vec![RawUnit::MouseUp(MouseButton::Left)]),
            ]
        );
    }

    #[test]
    fn raw_type_keypress_and_set_text_refuse_replacement_and_release_held_modifiers() {
        // 1) typeText: replacement between char 0 and char 1 -> char 0 released, char 1 refused, uncertain.
        let type_args = json!({"lookId":"l","action":"typeText","policy":"foreground","target":{"ref":"@e1"},"params":{"text":"ab"}});
        let mid_type =
            ScriptedSink::new([Some(admitted()), Some(admitted()), Some(replaced())], []);
        let err = run_act(&mid_type, &type_args, "coordinates").unwrap_err();
        assert_eq!(err.code, ErrorCode::RootStale);
        assert!(err.outcome_uncertain());
        assert_eq!(
            mid_type.events(),
            vec![
                RecordedEvent::Send(vec![RawUnit::UnicodeDown(u16::from(b'a'))]),
                RecordedEvent::Send(vec![RawUnit::UnicodeUp(u16::from(b'a'))]),
            ]
        );

        // 2) keypress: replacement after Ctrl+Shift down and before C down -> releases Shift then Ctrl, uncertain.
        let key_args = json!({"lookId":"l","action":"keypress","policy":"foreground","target":{"ref":"@e1"},"params":{"keys":["ctrl","shift","c"]}});
        let mid_chord = ScriptedSink::new(
            [
                Some(admitted()),
                Some(admitted()),
                Some(admitted()),
                Some(admitted()),
                Some(replaced()),
            ],
            [],
        );
        let err = run_act(&mid_chord, &key_args, "coordinates").unwrap_err();
        assert_eq!(err.code, ErrorCode::RootStale);
        assert!(err.outcome_uncertain());
        assert_eq!(
            mid_chord.events(),
            vec![
                RecordedEvent::Send(vec![RawUnit::KeyDown(VK_CONTROL_CODE)]),
                RecordedEvent::Send(vec![RawUnit::KeyDown(VK_SHIFT_CODE)]),
                RecordedEvent::Send(vec![
                    RawUnit::KeyUp(VK_SHIFT_CODE),
                    RawUnit::KeyUp(VK_CONTROL_CODE),
                ]),
            ]
        );

        // 3) raw setText (post-focus, resolvedPoint=null): replacement between Ctrl down and A down -> releases Ctrl, uncertain.
        let set_text_args = json!({"lookId":"l","action":"setText","policy":"foreground","target":{"ref":"@e1"},"params":{"text":"hi"}});
        let mid_hotkey =
            ScriptedSink::new([Some(admitted()), Some(admitted()), Some(replaced())], []);
        let err = run_act(&mid_hotkey, &set_text_args, "description").unwrap_err();
        assert_eq!(err.code, ErrorCode::RootStale);
        assert!(err.outcome_uncertain());
        assert_eq!(
            mid_hotkey.events(),
            vec![
                RecordedEvent::Send(vec![RawUnit::KeyDown(VK_CONTROL_CODE)]),
                RecordedEvent::Send(vec![RawUnit::KeyUp(VK_CONTROL_CODE)]),
            ]
        );

        // 4) raw setText with resolvedPoint: replacement after click and before Ctrl+A -> uncertain, Ctrl not sent.
        let set_text_point_args = json!({"lookId":"l","action":"setText","policy":"foreground","target":{"ref":"@e1"},"resolvedPoint":{"x":5,"y":6},"params":{"text":"hi"}});
        let after_click = ScriptedSink::new(
            [
                Some(admitted()),
                Some(admitted()),
                Some(admitted()),
                Some(admitted()),
                Some(replaced()),
            ],
            [],
        );
        let err = run_act(&after_click, &set_text_point_args, "coordinates").unwrap_err();
        assert_eq!(err.code, ErrorCode::RootStale);
        assert!(err.outcome_uncertain());
        assert_eq!(
            after_click.events(),
            vec![
                RecordedEvent::Move(5, 6),
                RecordedEvent::Send(vec![RawUnit::MouseDown(MouseButton::Left)]),
                RecordedEvent::Send(vec![RawUnit::MouseUp(MouseButton::Left)]),
            ]
        );
    }

    fn keypress_args(keys: &[&str]) -> Value {
        json!({"lookId":"l","action":"keypress","policy":"foreground","target":{"ref":"@e1"},"params":{"keys":keys}})
    }

    #[test]
    fn keypress_presses_layout_characters_with_the_modifiers_the_layout_needs() {
        let shift = VK_SHIFT_CODE;
        let ctrl = VK_CONTROL_CODE;
        let alt = VK_MENU_CODE;
        for (keys, expected) in [
            (&["-"][..], vec![0xBD]),
            (&["="], vec![0xBB]),
            (&["!"], vec![shift, 0x31]),
            (&["?"], vec![shift, 0xBF]),
            (&["€"], vec![ctrl, alt, 0x35]),
            (&["ctrl", "/"], vec![ctrl, 0xBF]),
            (&["ctrl", "?"], vec![ctrl, shift, 0xBF]),
            // Already held: not pressed a second time.
            (&["shift", "!"], vec![shift, 0x31]),
            (&["ctrl", "€"], vec![ctrl, alt, 0x35]),
            // Letters, digits, space and named keys never ask the layout.
            (&["A"], vec![0x41]),
            (&["7"], vec![0x37]),
            (&[" "], vec![VK_SPACE_CODE]),
            (&["\r"], vec![VK_RETURN_CODE]),
            (&["\t"], vec![VK_TAB_CODE]),
            (&["\x08"], vec![VK_BACK_CODE]),
            (&["\x1b"], vec![VK_ESCAPE_CODE]),
            (&["f"], vec![0x46]),
            (&["f5"], vec![VK_F1_CODE + 4]),
        ] {
            let sink = steady_sink();
            run_act(&sink, &keypress_args(keys), "coordinates").unwrap();
            let downs = expected.iter().map(|vk| RawUnit::KeyDown(*vk));
            let ups = expected.iter().rev().map(|vk| RawUnit::KeyUp(*vk));
            let mut events = downs
                .map(|unit| RecordedEvent::Send(vec![unit]))
                .collect::<Vec<_>>();
            events.push(RecordedEvent::Send(ups.collect()));
            assert_eq!(sink.events(), events, "{keys:?}");
        }
    }

    #[test]
    fn keypress_without_a_key_on_the_layout_posts_nothing() {
        // No mapping, a state no key provides, two characters, and a character
        // outside one UTF-16 unit.
        for key in [
            "é", "ﾟ", "--", "😀", "f25", "\n", "\x7f", "\u{1}", "\u{3}", "\u{14}",
        ] {
            let sink = steady_sink();
            let error = run_act(&sink, &keypress_args(&["ctrl", key]), "coordinates").unwrap_err();
            assert_eq!(error.code, ErrorCode::InvalidRequest, "{key}");
            assert!(!error.outcome_uncertain());
            assert!(sink.events().is_empty());
        }
    }

    #[test]
    fn keypress_with_an_unreadable_layout_posts_nothing() {
        let sink = steady_sink();
        sink.layout_unreadable.set(true);
        let error = run_act(&sink, &keypress_args(&["ctrl", "-"]), "coordinates").unwrap_err();
        assert_eq!(error.code, ErrorCode::FocusNotAcquired);
        assert!(!error.outcome_uncertain());
        assert!(sink.events().is_empty());
        // Keys that need no layout are unaffected.
        run_act(&sink, &keypress_args(&["ctrl", "a"]), "coordinates").unwrap();
    }

    #[test]
    fn parses_discriminated_click_request() {
        let parsed = parse_act_request(&json!({"lookId":"look_1","action":"click","policy":"default","target":{"ref":"@e1"},"params":{"button":"left"}})).unwrap();
        assert_eq!(parsed.action, "click");
        assert_eq!(parsed.target, ActTarget::Ref("@e1".to_owned()));
    }

    #[test]
    fn non_foreground_policies_block_raw_input() {
        let parsed = parse_act_request(&json!({"lookId":"look_1","action":"typeText","policy":"ax_only","target":{"ref":"@e1"},"params":{"text":"x"}})).unwrap();
        let err = policy_allows_raw_input(&parsed).unwrap_err();
        assert_eq!(err.code, ErrorCode::CoordinateBlocked);
        let background = parse_act_request(&json!({"lookId":"look_1","action":"click","policy":"background","target":{"x":1,"y":1},"params":{}})).unwrap();
        assert_eq!(
            policy_allows_raw_input(&background).unwrap_err().code,
            ErrorCode::ForegroundRequired
        );
        let default_policy = parse_act_request(&json!({"lookId":"look_1","action":"click","policy":"default","target":{"x":1,"y":1},"params":{}})).unwrap();
        assert_eq!(
            policy_allows_raw_input(&default_policy).unwrap_err().code,
            ErrorCode::ForegroundRequired
        );
        let foreground = parse_act_request(&json!({"lookId":"look_1","action":"click","policy":"foreground","target":{"x":1,"y":1},"params":{}})).unwrap();
        assert!(policy_allows_raw_input(&foreground).is_ok());
    }

    #[test]
    fn raw_input_refusals_do_not_dispatch() {
        for policy in ["default", "background", "ax_only", "invalid"] {
            for action in [
                "click",
                "scroll",
                "setText",
                "typeText",
                "keypress",
                "drag",
                "moveMouse",
            ] {
                let expected = if policy == "ax_only" {
                    ErrorCode::CoordinateBlocked
                } else {
                    ErrorCode::ForegroundRequired
                };
                let args = json!({"lookId":"look_1","action":action,"policy":policy,
                    "target":{"x":1,"y":2},"resolvedPoint":{"x":1,"y":2},"params":{"text":"explicit text","keys":["enter"],"path":[{"x":0,"y":0}],"scrollY":1}});
                let mut delivered = false;
                let error = act_with(&args, |_, _, _| {
                    delivered = true;
                    Ok(json!({"outcome":"unknown"}))
                })
                .unwrap_err();
                assert!(!delivered, "refused input must not reach delivery");
                assert_eq!(error.code, expected, "{policy}/{action}");
            }
            // Raw keyboard/motion actions must also refuse without resolvedPoint.
            for action in ["typeText", "keypress", "drag", "moveMouse"] {
                let args = json!({"lookId":"look_1","action":action,"policy":policy,"target":{"ref":"@e1"}});
                assert!(
                    act_with(&args, |_, _, _| panic!("refused input reached delivery")).is_err()
                );
            }
        }
    }

    #[test]
    fn attaches_delta_source_and_delta() {
        let out = response_with_delta(
            json!({"outcome":"worked","performed":{}}),
            "snapshot",
            vec![json!({"change":"focused","kind":"window","pid":1})],
        );
        assert_eq!(out["performed"]["deltaSource"], "snapshot");
        assert_eq!(out["rootDelta"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn raw_coordinate_actions_reach_delivery_after_preflight() {
        let actions = ["click", "moveMouse", "scroll", "typeText", "keypress"];
        for action in actions {
            let params = match action {
                "typeText" => json!({"text":"abc"}),
                "keypress" => json!({"keys":["enter"]}),
                "scroll" => json!({"scrollY":1,"scrollX":0}),
                _ => json!({}),
            };
            let result = act_with(&json!({"lookId":"look_1","action":action,"policy":"foreground","target":{"x":1,"y":1},"params":params,"resolvedPoint":{"x":1,"y":1}}), |request, _, grounding| {
                assert_eq!(request.action, action);
                assert_eq!(grounding, "coordinates");
                Ok(json!({"outcome":"unknown"}))
            }).unwrap();
            assert_ne!(
                result["outcome"], "worked",
                "{action} must not report worked without verification"
            );
        }
    }

    #[test]
    fn foreground_hint_only_relaxes_absent_foreground_window() {
        let blocked = vec!["blocked.exe".to_owned()];
        assert!(foreground_owner_required(false, 0));
        assert!(foreground_owner_required(false, 42));
        assert!(!foreground_owner_required(true, 0));
        assert!(foreground_owner_required(true, 42));

        let mut owners = vec![Some("fixture.exe".to_owned())];
        if foreground_owner_required(true, 0) {
            owners.push(None);
        }
        assert!(admit_owners(Some(&blocked), &owners).is_ok());

        let blocked_fg = vec![
            Some("fixture.exe".to_owned()),
            Some("blocked.exe".to_owned()),
        ];
        assert!(admit_owners(Some(&blocked), &blocked_fg).is_err());

        let no_fg_normal = vec![Some("fixture.exe".to_owned()), None];
        assert!(foreground_owner_required(false, 0));
        assert!(admit_owners(Some(&blocked), &no_fg_normal).is_err());
    }

    fn pointer_args(action: &str, params: Value) -> Value {
        json!({"lookId":"l","action":action,"policy":"foreground","target":{"x":10,"y":20},"resolvedPoint":{"x":10,"y":20},"params":params})
    }

    fn press_events(button: MouseButton, count: usize) -> Vec<RecordedEvent> {
        let mut events = vec![RecordedEvent::Move(10, 20)];
        for _ in 0..count {
            events.push(RecordedEvent::Send(vec![RawUnit::MouseDown(button)]));
            events.push(RecordedEvent::Send(vec![RawUnit::MouseUp(button)]));
        }
        events
    }

    fn steady_sink() -> ScriptedSink {
        ScriptedSink::new(std::iter::repeat_n(Some(admitted()), 40), [])
    }

    #[test]
    fn click_count_posts_every_press_and_release_and_reports_them() {
        for (button, unit, count) in [
            ("left", MouseButton::Left, 1),
            ("left", MouseButton::Left, 2),
            ("middle", MouseButton::Middle, 3),
        ] {
            let args = pointer_args("click", json!({"button":button,"clickCount":count}));
            let sink = steady_sink();
            let result = run_act(&sink, &args, "coordinates").unwrap();
            assert_eq!(sink.events(), press_events(unit, count));
            assert_eq!(result["evidence"], json!({ "postedClicks": count }));
            // The move is admitted at its destination, each press at the pointer,
            // and every press is checked for ownership there.
            let mut admissions = vec![(Some((10, 20)), false)];
            admissions.extend((0..count).map(|_| (Some((10, 20)), true)));
            assert_eq!(*sink.admissions.borrow(), admissions);
            assert_eq!(*sink.ownership.borrow(), vec![(10, 20); count]);
            assert_eq!(*sink.pauses.borrow(), vec![100; count - 1]);
        }
        let sink = steady_sink();
        let result = run_act(&sink, &pointer_args("press", json!({})), "coordinates").unwrap();
        assert_eq!(result["evidence"], json!({ "postedClicks": 1 }));
    }

    #[test]
    fn click_count_outside_one_to_three_is_refused_before_input() {
        for count in [json!(0), json!(4), json!(1.5), json!("2"), Value::Null] {
            let args = pointer_args("click", json!({ "clickCount": count }));
            assert_eq!(
                parse_act_request(&args).unwrap_err().code,
                ErrorCode::InvalidRequest
            );
        }
    }

    #[test]
    fn later_click_outside_the_double_click_time_or_distance_is_not_posted() {
        let args = pointer_args("click", json!({"clickCount":3}));
        // The edge of both limits still joins the previous click.
        let sink = steady_sink();
        sink.ticks.borrow_mut().extend([0, 500, 500, 1_000, 1_000]);
        sink.pointer_after_send.set(Some((12, 23)));
        let result = run_act(&sink, &args, "coordinates").unwrap();
        assert!(result.get("error").is_none());
        assert_eq!(sink.events().len(), 7);

        for (ticks, pointer, presses, code) in [
            (vec![0, 501], None, 1, "input_deadline_expired"),
            // Admission ran past the limit: the late press is posted and reported.
            (vec![0, 500, 501], None, 2, "input_deadline_expired"),
            (vec![], Some((13, 20)), 1, "coordinate_blocked"),
            (vec![], Some((10, 16)), 1, "coordinate_blocked"),
        ] {
            let sink = steady_sink();
            sink.ticks.borrow_mut().extend(ticks);
            sink.pointer_after_send.set(pointer);
            let result = run_act(&sink, &args, "coordinates").unwrap();
            assert_eq!(
                result["evidence"],
                json!({ "postedClicks": presses, "deliveredUnits": 1 + 2 * presses })
            );
            assert_eq!(result["error"]["code"], code);
            assert_eq!(result["outcome"], "unknown");
            assert_eq!(sink.events(), press_events(MouseButton::Left, presses));
        }
    }

    #[test]
    fn shutdown_stops_before_the_next_press_or_vertex_and_releases() {
        let mut drag = pointer_args("drag", json!({}));
        drag["resolvedPath"] = json!([{"x":10,"y":20},{"x":30,"y":40},{"x":50,"y":20}]);
        let click = pointer_args("click", json!({"clickCount":2}));
        let down = RecordedEvent::Send(vec![RawUnit::MouseDown(MouseButton::Left)]);
        let up = RecordedEvent::Send(vec![RawUnit::MouseUp(MouseButton::Left)]);
        let start = RecordedEvent::Move(10, 20);
        for (args, closes_after, expected) in [
            (&click, 1, vec![start.clone()]),
            (&click, 2, vec![start.clone(), down.clone(), up.clone()]),
            (&drag, 1, vec![start.clone()]),
            (&drag, 2, vec![start.clone(), down.clone(), up.clone()]),
        ] {
            let sink = steady_sink();
            sink.closes_after.set(Some(closes_after));
            let error = run_act(&sink, args, "coordinates").unwrap_err();
            assert!(error.outcome_uncertain());
            assert!(error.message.contains("shutting down"), "{}", error.message);
            assert_eq!(sink.events(), expected);
        }
    }

    #[test]
    fn replacement_between_clicks_stops_with_the_button_released() {
        let args = pointer_args("click", json!({"clickCount":2}));
        let sink = ScriptedSink::new(
            std::iter::repeat_n(Some(admitted()), 4).chain([Some(replaced())]),
            [],
        );
        let error = run_act(&sink, &args, "coordinates").unwrap_err();
        assert_eq!(error.code, ErrorCode::RootStale);
        assert!(error.outcome_uncertain());
        assert_eq!(sink.events(), press_events(MouseButton::Left, 1));
    }

    /// `run_act` with a request deadline that passes once `posts` events were recorded.
    fn run_until(sink: &ScriptedSink, args: &Value, posts: usize) -> Result<Value, ProtocolError> {
        let events = sink.events.clone();
        crate::deadline::within(
            move || events.borrow().len() >= posts,
            || run_act(sink, args, "coordinates"),
        )
    }

    fn key_events(units: &[(RawUnit, RawUnit)]) -> Vec<RecordedEvent> {
        units
            .iter()
            .flat_map(|(down, up)| [*down, *up])
            .map(|unit| RecordedEvent::Send(vec![unit]))
            .collect()
    }

    #[test]
    fn a_deadline_before_the_first_post_is_a_plain_refusal_that_posts_nothing() {
        let mut drag = pointer_args("drag", json!({}));
        drag["resolvedPath"] = json!([{"x":10,"y":20},{"x":30,"y":40}]);
        for args in [
            pointer_args("typeText", json!({"text":"abc"})),
            pointer_args("keypress", json!({"keys":["ctrl","a"]})),
            pointer_args("setText", json!({"text":"abc"})),
            pointer_args("click", json!({})),
            pointer_args("moveMouse", json!({})),
            pointer_args("scroll", json!({"scrollY":300})),
            drag,
        ] {
            let sink = steady_sink();
            let error = run_until(&sink, &args, 0).unwrap_err();
            assert_eq!(error.code, ErrorCode::InputDeadlineExpired, "{args}");
            assert!(!error.outcome_uncertain(), "{args}");
            assert!(sink.events().is_empty(), "{args}");
        }
    }

    #[test]
    fn a_deadline_mid_typing_releases_and_reports_the_events_posted() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/windows-deadline-replies.json"
        ))
        .unwrap();
        let args = pointer_args("typeText", fixture["typeTextPartial"]["request"].clone());
        let sink = steady_sink();
        let reply = run_until(&sink, &args, 4).unwrap();
        assert_eq!(reply, fixture["typeTextPartial"]["reply"]);
        let unit = |unit| (RawUnit::UnicodeDown(unit), RawUnit::UnicodeUp(unit));
        assert_eq!(sink.events(), key_events(&[unit(97), unit(98)]));

        // A chord cut short releases the key it pressed.
        let sink = steady_sink();
        let reply = run_until(
            &sink,
            &pointer_args("keypress", json!({"keys":["ctrl","a"]})),
            1,
        )
        .unwrap();
        assert_eq!(reply["evidence"], json!({ "deliveredUnits": 2 }));
        assert_eq!(reply["error"]["code"], "input_deadline_expired");
        assert_eq!(
            sink.events(),
            key_events(&[(
                RawUnit::KeyDown(VK_CONTROL_CODE),
                RawUnit::KeyUp(VK_CONTROL_CODE)
            )])
        );

        // `setText`: refused at its click's press, then after the whole click.
        for (posts, delivered) in [(1, 1), (3, 3)] {
            let sink = steady_sink();
            let reply =
                run_until(&sink, &pointer_args("setText", json!({"text":"a"})), posts).unwrap();
            assert_eq!(reply["evidence"], json!({ "deliveredUnits": delivered }));
            assert_eq!(
                sink.events(),
                press_events(MouseButton::Left, (posts - 1) / 2)
            );
        }
    }

    #[test]
    fn a_deadline_mid_pointer_action_keeps_that_actions_partial_evidence() {
        for (posts, presses) in [(1, 0), (3, 1)] {
            let sink = steady_sink();
            let args = pointer_args("click", json!({"clickCount":2}));
            let reply = run_until(&sink, &args, posts).unwrap();
            assert_eq!(
                reply["evidence"],
                json!({ "postedClicks": presses, "deliveredUnits": 1 + 2 * presses })
            );
            assert_eq!(reply["error"]["code"], "input_deadline_expired");
            assert_eq!(sink.events(), press_events(MouseButton::Left, presses));
        }

        let mut drag = pointer_args("drag", json!({}));
        drag["resolvedPath"] = json!([{"x":10,"y":20},{"x":30,"y":40},{"x":50,"y":20}]);
        for (posts, vertices, delivered, events) in [(1, 0, 1, 1), (2, 1, 3, 3), (3, 2, 4, 4)] {
            let sink = steady_sink();
            let reply = run_until(&sink, &drag, posts).unwrap();
            assert_eq!(
                reply["evidence"],
                json!({ "postedVertices": vertices, "deliveredUnits": delivered })
            );
            assert_eq!(reply["error"]["code"], "input_deadline_expired");
            // A pressed button is released although the deadline passed.
            assert_eq!(sink.events().len(), events);
        }

        let sink = steady_sink();
        let args = pointer_args("scroll", json!({"scrollX":-200,"scrollY":450}));
        let reply = run_until(&sink, &args, 3).unwrap();
        assert_eq!(reply["error"]["code"], "input_deadline_expired");
        assert_eq!(
            reply["evidence"],
            json!({
                "postedWheel": { "x": 0, "y": -240 },
                "deliveredUnits": 3,
                "unmovedScrollX": -200,
                "unmovedScrollY": 250,
            })
        );
        assert_eq!(wheel_sent(&sink), (vec![-120, -120], vec![]));
    }

    #[test]
    fn a_deadline_refusal_stays_plain_after_an_earlier_actions_post() {
        let instance = admitted();
        let sink = steady_sink();
        let parsed = parse_act_request(&pointer_args("typeText", json!({"text":"a"}))).unwrap();
        let args = json!({});
        with_blocklist(&json!({"blockedApps":["secret.exe"]}), || {
            post_once().unwrap();
            let error = crate::deadline::within(
                || true,
                || with_target(1, instance, || act_with_sink(&sink, &parsed, &args, "ax")),
            )
            .unwrap_err();
            let error = uncertain_if_posted(error);
            assert_eq!(error.code, ErrorCode::InputDeadlineExpired);
            assert!(!error.outcome_uncertain());
            assert!(sink.events().is_empty());
            Ok(())
        })
        .unwrap();

        // A command with no partial reply ends uncertain, as for any refusal mid-input.
        let sink = steady_sink();
        let events = sink.events.clone();
        let error = crate::deadline::within(
            // Ctrl+L is three events: its two releases are one.
            move || events.borrow().len() >= 3,
            || {
                with_blocklist(&json!({"blockedApps":["secret.exe"]}), || {
                    with_target(1, instance, || {
                        open_browser_location_with(&sink, "https://example.com")
                    })
                })
            },
        )
        .unwrap_err();
        assert_eq!(error.code, ErrorCode::InputDeadlineExpired);
        assert!(error.outcome_uncertain());
        assert_eq!(sink.events().len(), 3);
    }

    /// The wheel data of each sent event, vertical then horizontal.
    fn wheel_sent(sink: &ScriptedSink) -> (Vec<i32>, Vec<i32>) {
        let (mut vertical, mut horizontal) = (Vec::new(), Vec::new());
        for event in sink.events() {
            match event {
                RecordedEvent::Send(units) => match units[..] {
                    [RawUnit::Wheel(data)] => {
                        assert!(horizontal.is_empty(), "the vertical axis goes first");
                        vertical.push(data as i32);
                    }
                    [RawUnit::HWheel(data)] => horizontal.push(data as i32),
                    _ => panic!("unexpected units {units:?}"),
                },
                RecordedEvent::Move(10, 20) => {}
                event => panic!("unexpected event {event:?}"),
            }
        }
        (vertical, horizontal)
    }

    #[test]
    fn scroll_converts_pixels_to_one_wheel_event_per_notch() {
        let hundred = |data| vec![data; 100];
        for (scroll_x, scroll_y, horizontal, vertical) in [
            (0.0, 100.0, vec![], vec![-120]),
            (0.0, 150.0, vec![], vec![-120, -60]),
            (-300.0, 0.0, vec![-120; 3], vec![]),
            (1.0, -3.0, vec![1], vec![4]),
            (50_000.0, -50_000.0, hundred(120), hundred(120)),
            (0.4, 0.0, vec![], vec![]),
        ] {
            let args = pointer_args("scroll", json!({"scrollX":scroll_x,"scrollY":scroll_y}));
            // Two reads per event and the move: 200 events at most.
            let sink = ScriptedSink::new(std::iter::repeat_n(Some(admitted()), 402), []);
            let result = run_act(&sink, &args, "coordinates").unwrap();
            assert_eq!(result["error"], Value::Null);
            assert_eq!(
                result["evidence"],
                json!({ "postedWheel": {
                    "x": horizontal.iter().sum::<i32>(),
                    "y": vertical.iter().sum::<i32>(),
                } })
            );
            assert_eq!(wheel_sent(&sink), (vertical, horizontal));
        }
    }

    #[test]
    fn a_scroll_stopped_between_notches_reports_what_it_posted_and_what_is_left() {
        type Stop = fn(&ScriptedSink);
        let stops: [(Stop, &str); 2] = [
            // The move and two notches are recorded, then another window covers the point.
            (|sink| sink.covered_after.set(Some(3)), "occluded_target"),
            (
                |sink| {
                    sink.pointer_after_send.set(Some((11, 20)));
                },
                "coordinate_blocked",
            ),
        ];
        for (stop, code) in stops {
            // A moved pointer is seen after the first notch, the others after the second.
            let notches: i32 = if code == "coordinate_blocked" { 1 } else { 2 };
            let args = pointer_args("scroll", json!({"scrollX":-200,"scrollY":450}));
            let sink = steady_sink();
            stop(&sink);
            let result = run_act(&sink, &args, "coordinates").unwrap();
            assert_eq!(result["outcome"], "unknown", "{code}");
            assert_eq!(result["error"]["code"], code);
            assert_eq!(
                result["evidence"],
                json!({
                    "postedWheel": { "x": 0, "y": -120 * notches },
                    "deliveredUnits": 1 + notches,
                    "unmovedScrollX": -200,
                    "unmovedScrollY": 450 - 100 * notches,
                }),
                "{code}"
            );
            assert_eq!(wheel_sent(&sink).0.len(), notches as usize);
        }
        // Stopped on the second axis: the first is whole and has nothing left.
        let args = pointer_args("scroll", json!({"scrollX":150,"scrollY":-100}));
        let sink = steady_sink();
        sink.covered_after.set(Some(3));
        let result = run_act(&sink, &args, "coordinates").unwrap();
        assert_eq!(
            result["evidence"],
            json!({
                "postedWheel": { "x": 120, "y": 120 },
                "deliveredUnits": 3,
                "unmovedScrollX": 50,
            })
        );
    }

    #[test]
    fn a_slow_pointer_scroll_has_no_time_limit_but_the_request_deadline() {
        let args = pointer_args("scroll", json!({"scrollX":10_000,"scrollY":10_000}));
        // One instance read per post: the move and 200 wheel events.
        let sink = ScriptedSink::new(std::iter::repeat_n(Some(admitted()), 600), []);
        // Ten seconds pass on the sink's clock between the first reads.
        sink.ticks.replace(VecDeque::from([0, 10_000, 20_000]));
        let result = run_act(&sink, &args, "coordinates").unwrap();
        assert!(result.get("error").is_none(), "{result}");
        let (vertical, horizontal) = wheel_sent(&sink);
        assert_eq!((vertical.len(), horizontal.len()), (100, 100));
    }

    /// The reply `tests/scroll-contract.test.ts` renders is the one this path builds.
    #[test]
    fn a_short_pointer_scroll_reply_is_the_one_the_result_text_is_tested_on() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/windows-scroll-replies.json"
        ))
        .unwrap();
        let args = pointer_args("scroll", fixture["pointerShortStop"]["request"].clone());
        let sink = steady_sink();
        sink.covered_after.set(Some(3));
        assert_eq!(
            run_act(&sink, &args, "coordinates").unwrap(),
            fixture["pointerShortStop"]["reply"]
        );
    }

    #[test]
    fn a_window_replaced_or_a_shutdown_mid_scroll_stays_uncertain() {
        let args = pointer_args("scroll", json!({"scrollY":300}));
        let sink = ScriptedSink::new(
            std::iter::repeat_n(Some(admitted()), 4).chain([Some(replaced())]),
            [],
        );
        let error = run_act(&sink, &args, "coordinates").unwrap_err();
        assert_eq!(error.code, ErrorCode::RootStale);
        assert!(error.outcome_uncertain());
        assert_eq!(wheel_sent(&sink).0, [-120]);

        let sink = steady_sink();
        sink.closes_after.set(Some(2));
        let error = run_act(&sink, &args, "coordinates").unwrap_err();
        assert!(error.outcome_uncertain());
        assert_eq!(wheel_sent(&sink).0, [-120]);
    }

    #[test]
    fn drag_posts_every_vertex_in_order_between_press_and_release() {
        let path = json!([{"x":10,"y":20},{"x":30,"y":40},{"x":50,"y":20},{"x":70,"y":40}]);
        let mut args = pointer_args("drag", json!({}));
        args["resolvedPath"] = path;
        let sink = steady_sink();
        let result = run_act(&sink, &args, "coordinates").unwrap();
        assert_eq!(
            sink.events(),
            vec![
                RecordedEvent::Move(10, 20),
                RecordedEvent::Send(vec![RawUnit::MouseDown(MouseButton::Left)]),
                RecordedEvent::Move(30, 40),
                RecordedEvent::Move(50, 20),
                RecordedEvent::Move(70, 40),
                RecordedEvent::Send(vec![RawUnit::MouseUp(MouseButton::Left)]),
            ]
        );
        assert_eq!(result["evidence"], json!({ "postedVertices": 4 }));
        assert_eq!(*sink.pauses.borrow(), [50, 50, 50]);
        assert_eq!(
            *sink.admissions.borrow(),
            [
                (Some((10, 20)), false),
                (Some((10, 20)), true),
                (Some((30, 40)), false),
                (Some((50, 20)), false),
                (Some((70, 40)), false),
            ]
        );
        assert_eq!(
            *sink.ownership.borrow(),
            [(10, 20), (30, 40), (50, 20), (70, 40)]
        );
    }

    #[test]
    fn a_later_press_that_would_reach_another_window_is_not_posted() {
        let args = pointer_args("click", json!({"clickCount":3}));
        // The first press opens a window; then the second one does.
        for (covered_after, presses) in [(2, 1), (4, 2)] {
            let sink = steady_sink();
            sink.covered_after.set(Some(covered_after));
            // Drift inside the rectangle is checked where the pointer now is.
            sink.pointer_after_send.set(Some((11, 21)));
            let result = run_act(&sink, &args, "coordinates").unwrap();
            assert_eq!(result["outcome"], "unknown");
            assert_eq!(result["error"]["code"], "occluded_target");
            assert_eq!(
                result["evidence"],
                json!({ "postedClicks": presses, "deliveredUnits": 1 + 2 * presses })
            );
            assert_eq!(sink.events(), press_events(MouseButton::Left, presses));
            assert_eq!(sink.ownership.borrow().last(), Some(&(11, 21)));
        }
    }

    /// A popup the look painted over the 100x100 pixels at the screen origin.
    fn painted_popup() -> DrawnPopup {
        DrawnPopup {
            place: PopupPlace {
                hwnd: 2,
                instance: admitted(),
                rect: (0, 0, 100, 100),
            },
            painted: vec![0xff; 100 * 100 / 8],
        }
    }

    #[test]
    fn a_popup_that_closes_under_a_gesture_takes_no_later_press_or_vertex() {
        let click = pointer_args("click", json!({"clickCount":2}));
        let mut drag = pointer_args("drag", json!({}));
        drag["resolvedPath"] = json!([{"x":10,"y":20},{"x":30,"y":40},{"x":50,"y":20}]);
        // The first press closes the popup, as choosing a flyout item does.
        let sink = steady_sink();
        sink.popup.replace(Some((painted_popup(), 3)));
        let result = run_act(&sink, &click, "coordinates").unwrap();
        assert_eq!(result["error"]["code"], "occluded_target");
        assert_eq!(
            result["evidence"],
            json!({ "postedClicks": 1, "deliveredUnits": 3 })
        );
        assert_eq!(sink.events(), press_events(MouseButton::Left, 1));
        let sink = steady_sink();
        sink.popup.replace(Some((painted_popup(), 2)));
        let result = run_act(&sink, &drag, "coordinates").unwrap();
        assert_eq!(result["error"]["code"], "occluded_target");
        assert_eq!(
            result["evidence"],
            json!({ "postedVertices": 1, "deliveredUnits": 3 })
        );
        // A popup that stays open takes the whole gesture.
        for (args, evidence) in [
            (&click, json!({ "postedClicks": 2 })),
            (&drag, json!({ "postedVertices": 3 })),
        ] {
            let sink = steady_sink();
            sink.popup.replace(Some((painted_popup(), usize::MAX)));
            let result = run_act(&sink, args, "coordinates").unwrap();
            assert_eq!(result["error"], Value::Null, "{result}");
            assert_eq!(result["evidence"]["postedClicks"], evidence["postedClicks"]);
            assert_eq!(
                result["evidence"]["postedVertices"],
                evidence["postedVertices"]
            );
        }
    }

    #[test]
    fn a_popup_that_closes_under_the_move_takes_no_press_or_wheel() {
        let click = pointer_args("click", json!({}));
        let mut drag = pointer_args("drag", json!({}));
        drag["resolvedPath"] = json!([{"x":10,"y":20},{"x":30,"y":40}]);
        let scroll = pointer_args("scroll", json!({"scrollX":100,"scrollY":200}));
        // The move is recorded; the popup is gone before anything else is posted.
        for (args, evidence) in [
            (&click, json!({ "postedClicks": 0, "deliveredUnits": 1 })),
            (&drag, json!({ "postedVertices": 0, "deliveredUnits": 1 })),
            (
                &scroll,
                json!({
                    "postedWheel": { "x": 0, "y": 0 },
                    "deliveredUnits": 1,
                    "unmovedScrollX": 100,
                    "unmovedScrollY": 200,
                }),
            ),
        ] {
            let sink = steady_sink();
            sink.popup.replace(Some((painted_popup(), 1)));
            let result = run_act(&sink, args, "coordinates").unwrap();
            assert_eq!(result["outcome"], "unknown");
            assert_eq!(result["error"]["code"], "occluded_target");
            assert_eq!(result["evidence"], evidence);
            assert_eq!(sink.events(), [RecordedEvent::Move(10, 20)]);
        }
        // The first wheel event closes it: the second notch is refused.
        let sink = steady_sink();
        sink.popup.replace(Some((painted_popup(), 2)));
        let result = run_act(&sink, &scroll, "coordinates").unwrap();
        assert_eq!(result["error"]["code"], "occluded_target");
        assert_eq!(
            result["evidence"],
            json!({
                "postedWheel": { "x": 0, "y": -120 },
                "deliveredUnits": 2,
                "unmovedScrollX": 100,
                "unmovedScrollY": 100,
            })
        );
        // `setText` by point types nothing after a refused click.
        let set_text = pointer_args("setText", json!({"text":"hi"}));
        let sink = steady_sink();
        sink.covered_after.set(Some(1));
        let error = run_act(&sink, &set_text, "coordinates").unwrap_err();
        assert_eq!(error.code, ErrorCode::OccludedTarget);
        assert!(error.outcome_uncertain());
        assert_eq!(sink.events(), [RecordedEvent::Move(10, 20)]);
    }

    #[test]
    fn a_window_appearing_during_the_pause_is_seen_before_the_next_post() {
        let click = pointer_args("click", json!({"clickCount":3}));
        let mut drag = pointer_args("drag", json!({}));
        drag["resolvedPath"] = json!([{"x":10,"y":20},{"x":30,"y":40},{"x":50,"y":20}]);
        for (args, pause, evidence) in [
            (&click, 1, json!({ "postedClicks": 1, "deliveredUnits": 3 })),
            (&click, 2, json!({ "postedClicks": 2, "deliveredUnits": 5 })),
            (
                &drag,
                1,
                json!({ "postedVertices": 1, "deliveredUnits": 3 }),
            ),
            (
                &drag,
                2,
                json!({ "postedVertices": 2, "deliveredUnits": 4 }),
            ),
        ] {
            let sink = steady_sink();
            sink.covered_during_pause.set(Some(pause));
            let result = run_act(&sink, args, "coordinates").unwrap();
            assert_eq!(result["evidence"], evidence);
        }
    }

    #[test]
    fn a_drag_vertex_in_another_window_is_not_posted_and_the_button_is_released() {
        let mut args = pointer_args("drag", json!({}));
        args["resolvedPath"] = json!([{"x":10,"y":20},{"x":30,"y":40},{"x":50,"y":20}]);
        let down = RecordedEvent::Send(vec![RawUnit::MouseDown(MouseButton::Left)]);
        let up = RecordedEvent::Send(vec![RawUnit::MouseUp(MouseButton::Left)]);
        for (covered_after, posted) in [(2, 1), (3, 2)] {
            let sink = steady_sink();
            sink.covered_after.set(Some(covered_after));
            let result = run_act(&sink, &args, "coordinates").unwrap();
            assert_eq!(result["outcome"], "unknown");
            assert_eq!(result["error"]["code"], "occluded_target");
            assert_eq!(
                result["evidence"],
                json!({ "postedVertices": posted, "deliveredUnits": posted + 2 })
            );
            let mut expected = vec![RecordedEvent::Move(10, 20), down.clone()];
            expected.extend((posted == 2).then_some(RecordedEvent::Move(30, 40)));
            expected.push(up.clone());
            assert_eq!(sink.events(), expected);
        }
    }

    #[test]
    fn a_drag_moving_its_own_window_posts_every_vertex_without_the_point_check() {
        let mut args = pointer_args("drag", json!({}));
        args["resolvedPath"] = json!([{"x":10,"y":20},{"x":30,"y":40},{"x":50,"y":20}]);
        let sink = steady_sink();
        // The window moved away after the first motion (the third event is the second).
        sink.moving_after.set(Some(3));
        sink.covered_after.set(Some(3));
        let result = run_act(&sink, &args, "coordinates").unwrap();
        assert_eq!(result["evidence"], json!({ "postedVertices": 3 }));
        assert_eq!(result.get("error"), None);
        assert_eq!(
            *sink.ownership.borrow(),
            [(10, 20), (30, 40)],
            "checked until it moved"
        );
    }

    #[test]
    fn a_moving_window_that_loses_the_foreground_or_instance_stops_the_drag() {
        let mut args = pointer_args("drag", json!({}));
        args["resolvedPath"] = json!([{"x":10,"y":20},{"x":30,"y":40},{"x":50,"y":20}]);
        let up = RecordedEvent::Send(vec![RawUnit::MouseUp(MouseButton::Left)]);
        let sink = steady_sink();
        sink.moving_after.set(Some(2));
        sink.background_after.set(Some(3));
        let result = run_act(&sink, &args, "coordinates").unwrap();
        assert_eq!(result["error"]["code"], "occluded_target");
        assert_eq!(
            result["evidence"],
            json!({ "postedVertices": 2, "deliveredUnits": 4 })
        );
        assert_eq!(sink.events().last(), Some(&up));

        // The window is replaced before the second vertex.
        let instances = std::iter::repeat_n(Some(admitted()), 5)
            .chain(std::iter::repeat_n(Some(replaced()), 10));
        let sink = ScriptedSink::new(instances, []);
        sink.moving_after.set(Some(0));
        let error = run_act(&sink, &args, "coordinates").unwrap_err();
        assert!(error.outcome_uncertain());
        assert_eq!(sink.events().last(), Some(&up));
        assert_eq!(sink.events().len(), 3, "start, press and release only");
    }

    #[test]
    fn a_moving_window_stops_before_a_vertex_over_a_blocked_or_unreadable_owner() {
        let mut args = pointer_args("drag", json!({}));
        args["resolvedPath"] = json!([{"x":10,"y":20},{"x":30,"y":40},{"x":50,"y":20}]);
        for owner in [Some("Secret.exe".to_owned()), None] {
            let sink = steady_sink();
            sink.moving_after.set(Some(2));
            *sink.other_owner_at.borrow_mut() = Some(((50, 20), owner));
            let result = run_act(&sink, &args, "coordinates").unwrap();
            assert_eq!(result["outcome"], "unknown");
            assert_eq!(result["error"]["code"], "occluded_target");
            assert_eq!(
                result["evidence"],
                json!({ "postedVertices": 2, "deliveredUnits": 4 })
            );
            assert_eq!(
                sink.events(),
                [
                    RecordedEvent::Move(10, 20),
                    RecordedEvent::Send(vec![RawUnit::MouseDown(MouseButton::Left)]),
                    RecordedEvent::Move(30, 40),
                    RecordedEvent::Send(vec![RawUnit::MouseUp(MouseButton::Left)]),
                ]
            );
        }
    }

    #[test]
    fn a_later_press_still_checks_the_window_at_the_point_while_moving() {
        let args = pointer_args("click", json!({ "clickCount": 2 }));
        let sink = steady_sink();
        sink.moving_after.set(Some(0));
        sink.covered_after.set(Some(2));
        let result = run_act(&sink, &args, "coordinates").unwrap();
        assert_eq!(result["error"]["code"], "occluded_target");
    }

    #[test]
    fn drag_posts_a_start_that_repeats_the_first_path_point_once() {
        let mut args = pointer_args("drag", json!({}));
        args["resolvedPath"] = json!([{"x":10,"y":20},{"x":10,"y":20},{"x":30,"y":40}]);
        let sink = steady_sink();
        let result = run_act(&sink, &args, "coordinates").unwrap();
        assert_eq!(result["evidence"], json!({ "postedVertices": 2 }));
        assert_eq!(sink.events().len(), 4);

        // A press that goes nowhere keeps its two vertices.
        args["resolvedPath"] = json!([{"x":10,"y":20},{"x":10,"y":20}]);
        let result = run_act(&steady_sink(), &args, "coordinates").unwrap();
        assert_eq!(result["evidence"], json!({ "postedVertices": 2 }));
    }

    #[test]
    fn drag_overshoot_shortens_every_later_pause() {
        let mut args = pointer_args("drag", json!({}));
        args["resolvedPath"] =
            json!([{"x":10,"y":20},{"x":30,"y":40},{"x":50,"y":20},{"x":70,"y":40}]);
        let sink = steady_sink();
        // The drag start, then one read per vertex.
        sink.ticks.borrow_mut().extend([0, 0, 920, 960]);
        run_act(&sink, &args, "coordinates").unwrap();
        assert_eq!(*sink.pauses.borrow(), [50, 40, 40]);
    }

    #[test]
    fn a_move_the_pointer_did_not_follow_is_uncertain_and_posts_nothing_more() {
        let sink = steady_sink();
        sink.swallow_moves.set(true);
        let error = run_act(&sink, &pointer_args("click", json!({})), "coordinates").unwrap_err();
        assert!(error.outcome_uncertain());
        assert_eq!(sink.events(), vec![RecordedEvent::Move(10, 20)]);
    }

    #[test]
    fn long_drag_keeps_its_pauses_within_the_budget() {
        for (vertices, first) in [(21, 50), (101, 10), (1_025, 0)] {
            let mut args = pointer_args("drag", json!({}));
            args["resolvedPath"] = (0..vertices).map(|x| json!({"x":x,"y":1})).collect();
            let sink = ScriptedSink::new(std::iter::repeat_n(Some(admitted()), 3_000), []);
            run_act(&sink, &args, "coordinates").unwrap();
            let pauses = sink.pauses.borrow();
            assert_eq!(pauses.len(), vertices - 1);
            assert_eq!(pauses[0], first);
            assert!(pauses.iter().sum::<u64>() <= 1_000);
            assert!(pauses.windows(2).all(|pair| pair[0] <= pair[1]));
            assert_eq!(sink.events().len(), vertices + 2);
        }
    }

    #[test]
    fn absolute_coordinates_name_the_exact_pixel() {
        for extent in [1, 800, 1_280, 2_560, 7_680] {
            for offset in 0..extent {
                let value = i64::from(absolute_coordinate(offset, extent));
                assert_eq!(value * i64::from(extent) / 65_536, i64::from(offset));
            }
        }
        assert_eq!(absolute_coordinate(5, 0), 327_680);
    }
}
