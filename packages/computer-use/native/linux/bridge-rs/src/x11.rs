//! X11/EWMH enrichment, capture, focus, and guarded XTEST physical input.
//!
//! Invariants: release held or durably owed inputs before journal I/O; validate the
//! locked destination before every publish or clear. Adversarial cases include refused
//! and rejected chord presses, stalled drag probes, stuck shutdown and reconnect, plus
//! valid or corrupt destination replacement before reservation, settlement or clear.
mod release_journal;

use self::release_journal::{random_hex_128, Binding, Journal};
use crate::atspi::{Rect, RootSnapshot};
use crate::{ErrorCode, ProtocolError};
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::cell::Cell;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock, PoisonError};
use std::time::{Duration, Instant};
use x11rb::connection::Connection;
use x11rb::errors::ReplyError;
use x11rb::protocol::xproto::{
    Atom, AtomEnum, ButtonIndex, ClientMessageData, ClientMessageEvent, ConnectionExt as _,
    Drawable, EventMask, GetImageReply, ImageFormat, ImageOrder, Keycode, MapState, PropMode,
    Window, BUTTON_PRESS_EVENT, BUTTON_RELEASE_EVENT, CLIENT_MESSAGE_EVENT, KEY_PRESS_EVENT,
    KEY_RELEASE_EVENT, MOTION_NOTIFY_EVENT,
};
use x11rb::protocol::{composite, xtest};
use x11rb::rust_connection::RustConnection;

const SERVER_ID_ATOM: &str = "_PI_COMPUTER_USE_SERVER_ID";
const MAX_CAPTURE_PIXELS: u64 = 64 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionKind {
    X11,
    Wayland,
    Headless,
}
impl SessionKind {
    pub fn detect() -> Self {
        let kind = std::env::var("XDG_SESSION_TYPE")
            .unwrap_or_default()
            .to_ascii_lowercase();
        if kind == "wayland" || (kind.is_empty() && std::env::var_os("WAYLAND_DISPLAY").is_some()) {
            Self::Wayland
        } else if kind == "x11" || std::env::var_os("DISPLAY").is_some() {
            Self::X11
        } else {
            Self::Headless
        }
    }
    pub fn as_str(self) -> &'static str {
        match self {
            Self::X11 => "x11",
            Self::Wayland => "wayland",
            Self::Headless => "headless",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PhysicalPolicy {
    AxOnly,
    Background,
    Default,
    Foreground,
}
impl PhysicalPolicy {
    pub fn parse(value: Option<&str>) -> Result<Self, ProtocolError> {
        match value.unwrap_or("default") {
            "ax_only" => Ok(Self::AxOnly),
            "background" => Ok(Self::Background),
            "default" => Ok(Self::Default),
            "foreground" => Ok(Self::Foreground),
            value => Err(invalid(format!("Unknown delivery policy '{value}'"))),
        }
    }
    /// Refuse strict headless (`ax_only`) with `foreground_required` before any physical
    /// target, geometry or session is resolved (#1298): the action needs foreground
    /// delivery, whatever this session could otherwise offer.
    pub fn refuse_strict_headless(self) -> Result<(), ProtocolError> {
        if self == Self::AxOnly {
            return Err(err(
                "ax_only policy forbids synthesized input and window focus",
                ErrorCode::ForegroundRequired,
            ));
        }
        Ok(())
    }
    /// Admit physical input under this policy in `session`; strict headless refuses first.
    pub fn require_physical(self, session: SessionKind) -> Result<(), ProtocolError> {
        self.refuse_strict_headless()?;
        if session == SessionKind::Headless {
            return Err(err(
                "Physical input is unavailable in a headless Linux session",
                ErrorCode::CoordinateBlocked,
            ));
        }
        if session != SessionKind::X11 {
            return Err(err(
                "XTEST is unavailable in native Wayland sessions; use AT-SPI",
                ErrorCode::CapabilityDeferred,
            ));
        }
        if self == Self::Background {
            return Err(err(
                "Background policy forbids global XTEST input",
                ErrorCode::ForegroundRequired,
            ));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct WindowInfo {
    pub id: u32,
    pub pid: u64,
    pub title: String,
    /// `WM_CLASS` (instance, class), app-supplied.
    pub wm_class: Option<(String, String)>,
    pub frame: Rect,
    pub focused: bool,
    pub minimized: bool,
    pub z_order: usize,
}
pub struct Capture {
    pub png_base64: String,
    pub width: u16,
    pub height: u16,
    pub source: &'static str,
    pub warnings: Vec<String>,
}
pub fn available() -> bool {
    SessionKind::detect() == SessionKind::X11 && connect().is_ok()
}

/// The X11 windows of this process's `DISPLAY`, via [`windows_on`].
pub fn list_display_windows() -> Result<Option<Vec<WindowInfo>>, ProtocolError> {
    windows_on(std::env::var_os("DISPLAY").as_deref(), list_windows)
}

/// The windows `list` reads from `display`. `Ok(None)` only when no X display is configured
/// (no X11 session and no XWayland): confirmed absence of `WM_CLASS` evidence. A configured
/// display whose listing fails is an error, never absence (#1300).
pub fn windows_on(
    display: Option<&std::ffi::OsStr>,
    list: impl FnOnce() -> Result<Vec<WindowInfo>, ProtocolError>,
) -> Result<Option<Vec<WindowInfo>>, ProtocolError> {
    match display {
        Some(display) if !display.is_empty() => list().map(Some),
        _ => Ok(None),
    }
}

pub fn list_windows() -> Result<Vec<WindowInfo>, ProtocolError> {
    let (conn, screen) = connect()?;
    windows_of(&conn, screen)
}

/// Every client window `conn` lists on `screen`. Each read here enumerates, pairs or
/// classifies a window, so one failed request (a dropped connection, an X11 error, e.g. a
/// window destroyed mid-listing) fails the whole listing, never a partial one: a window
/// skipped or a class dropped could admit a root its `WM_CLASS` blocks (#1311). Only a
/// successful reply without the property is absence, e.g. a window with no `WM_CLASS`.
fn windows_of(conn: &impl Connection, screen: usize) -> Result<Vec<WindowInfo>, ProtocolError> {
    let root = conn
        .setup()
        .roots
        .get(screen)
        .ok_or_else(|| err("X11 screen is missing", ErrorCode::CapabilityDeferred))?
        .root;
    let a = Atoms::new(conn)?;
    let active = property32(conn, root, a.active, AtomEnum::WINDOW.into())?
        .first()
        .copied();
    let mut windows = property32(conn, root, a.stacking, AtomEnum::WINDOW.into())?;
    if windows.is_empty() {
        windows = property32(conn, root, a.clients, AtomEnum::WINDOW.into())?;
    }
    if windows.is_empty() {
        windows = client_windows_from_tree(conn, root, a.wm_state)?;
    }
    let mut out = Vec::new();
    for (z_order, id) in windows.into_iter().rev().enumerate() {
        let g = conn.get_geometry(id).map_err(xerr)?.reply().map_err(xerr)?;
        let translated = conn
            .translate_coordinates(id, root, 0, 0)
            .map_err(xerr)?
            .reply()
            .map_err(xerr)?;
        let states = property32(conn, id, a.state, AtomEnum::ATOM.into())?;
        let class = conn
            .get_property(false, id, AtomEnum::WM_CLASS, AtomEnum::STRING, 0, 1024)
            .map_err(xerr)?
            .reply()
            .map_err(xerr)?;
        // A class the reply did not carry whole (another type, or past 4 KiB) is unread,
        // never absent.
        let whole = class.type_ == u32::from(AtomEnum::STRING)
            && class.format == 8
            && class.bytes_after == 0;
        if class.type_ != x11rb::NONE && !whole {
            return Err(err(
                format!("X11 WM_CLASS of window {id} is not a complete STRING"),
                ErrorCode::InternalError,
            ));
        }
        out.push(WindowInfo {
            id,
            pid: property32(conn, id, a.pid, AtomEnum::CARDINAL.into())?
                .first()
                .copied()
                .unwrap_or(0)
                .into(),
            title: title(conn, id, &a)?,
            wm_class: wm_class_property(class.format, class.bytes_after, &class.value),
            frame: Rect {
                x: i32::from(translated.dst_x),
                y: i32::from(translated.dst_y),
                width: i32::from(g.width),
                height: i32::from(g.height),
            },
            focused: active == Some(id),
            minimized: states.contains(&a.hidden),
            z_order,
        });
    }
    Ok(out)
}

const TREE_MAX_DEPTH: usize = 4;
const TREE_MAX_WINDOWS: usize = 512;
const WM_STATE_WITHDRAWN: u32 = 0;

/// Discover top-level ICCCM client windows by walking `query_tree` when an X server/WM
/// (such as Weston XWayland under WSLg) omits `_NET_CLIENT_LIST*`. Fails closed whenever
/// traversal exceeds the bounded window or depth budget so a partial client list can never
/// admit an unchecked blocked app.
fn client_windows_from_tree(
    conn: &impl Connection,
    root: Window,
    wm_state: Atom,
) -> Result<Vec<Window>, ProtocolError> {
    client_windows_from_tree_bounded(conn, root, wm_state, TREE_MAX_DEPTH, TREE_MAX_WINDOWS)
}

fn client_windows_from_tree_bounded(
    conn: &impl Connection,
    root: Window,
    wm_state: Atom,
    max_depth: usize,
    max_windows: usize,
) -> Result<Vec<Window>, ProtocolError> {
    let mut queue = std::collections::VecDeque::from([(root, 0usize)]);
    let mut visited = 0usize;
    let mut clients = Vec::new();
    while let Some((parent, depth)) = queue.pop_front() {
        let tree = conn
            .query_tree(parent)
            .map_err(xerr)?
            .reply()
            .map_err(xerr)?;
        if depth >= max_depth {
            if !tree.children.is_empty() {
                return Err(err(
                    "X11 window tree exceeded traversal depth limit",
                    ErrorCode::InternalError,
                ));
            }
            continue;
        }
        for child in tree.children {
            if visited >= max_windows {
                return Err(err(
                    "X11 window tree exceeded traversal window limit",
                    ErrorCode::InternalError,
                ));
            }
            visited += 1;
            let state = conn
                .get_property(false, child, wm_state, AtomEnum::ANY, 0, 2)
                .map_err(xerr)?
                .reply()
                .map_err(xerr)?;
            if state.type_ != x11rb::NONE {
                if state.value32().and_then(|mut values| values.next()) != Some(WM_STATE_WITHDRAWN)
                {
                    clients.push(child);
                }
            } else {
                queue.push_back((child, depth + 1));
            }
        }
    }
    Ok(clients)
}

/// Pair each root with its best-ranked X11 window of the same PID, title first, then
/// geometry; each window pairs once. Pairing is a heuristic, so `WM_CLASS` is copied only
/// when no other window of that PID ranks equally (#1300): a tie is no class evidence,
/// never proof that one sibling's class belongs to the root. Blocking is additive, so a tie
/// reports every tied window's class in `class_candidates` and any blocked one refuses it.
/// Returns each root's [`Pairing`]: a tie is `Ambiguous` even when no tied window has a class.
pub fn enrich_roots(roots: &mut [RootSnapshot], windows: &[WindowInfo]) -> Vec<Pairing> {
    let mut used = Vec::new();
    let mut pairings = Vec::with_capacity(roots.len());
    for root in roots {
        let rank = |w: &WindowInfo| {
            let title = if !root.name.is_empty()
                && (w.title.contains(&root.name) || root.name.contains(&w.title))
            {
                0
            } else {
                1_000_000
            };
            title + distance(root.frame.as_ref(), &w.frame)
        };
        let owned = || windows.iter().filter(|w| w.pid != 0 && w.pid == root.pid);
        let best = owned()
            .filter(|w| !used.contains(&w.id))
            .min_by_key(|w| rank(w));
        if let Some(w) = best {
            // A window already paired elsewhere still ties: that pairing was a choice too.
            let tied = owned()
                .filter(|other| rank(other) == rank(w))
                .collect::<Vec<_>>();
            let ambiguous = tied.len() > 1;
            root.class_candidates = if ambiguous {
                tied.iter()
                    .filter_map(|other| other.wm_class.clone())
                    .collect()
            } else {
                Vec::new()
            };
            used.push(w.id);
            root.x11_window = Some(w.id);
            root.frame = Some(w.frame.clone());
            root.is_focused = w.focused;
            root.is_minimized = w.minimized;
            root.z_order = Some(w.z_order);
            root.wm_class = if ambiguous { None } else { w.wm_class.clone() };
            if root.name.is_empty() {
                root.name.clone_from(&w.title);
            }
            pairings.push(if ambiguous {
                Pairing::Ambiguous
            } else {
                Pairing::Paired
            });
        } else {
            pairings.push(Pairing::Unpaired);
        }
    }
    pairings
}

/// How confidently [`enrich_roots`] paired a root with an X11 window, reported apart from
/// its class aliases: a tie of classless windows has no aliases but is no clean pairing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Pairing {
    /// One window ranked best; its `WM_CLASS`, if any, is the root's.
    Paired,
    /// Several windows ranked equally; none of their classes is attributed.
    Ambiguous,
    /// No window of the root's PID.
    Unpaired,
}

impl Pairing {
    /// The `metadata.x11Pairing` value.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Paired => "paired",
            Self::Ambiguous => "ambiguous",
            Self::Unpaired => "unpaired",
        }
    }
}
/// Parse a `WM_CLASS` property reply: only a complete 8-bit value, never a truncated or
/// differently formatted one.
pub fn wm_class_property(format: u8, bytes_after: u32, value: &[u8]) -> Option<(String, String)> {
    (format == 8 && bytes_after == 0)
        .then(|| parse_wm_class(value))
        .flatten()
}
/// Parse an ICCCM `WM_CLASS` value: two NUL-terminated Latin-1 strings, instance then class.
/// Anything else is unattributed rather than guessed.
pub fn parse_wm_class(value: &[u8]) -> Option<(String, String)> {
    let value = value.strip_suffix(&[0])?;
    let mut parts = value.split(|&byte| byte == 0);
    let latin1 = |bytes: &[u8]| {
        bytes
            .iter()
            .map(|&byte| char::from(byte))
            .collect::<String>()
    };
    let (instance, class) = (parts.next()?, parts.next()?);
    (parts.next().is_none() && !class.is_empty()).then(|| (latin1(instance), latin1(class)))
}
/// The L1 distance between two frames, each edge widened to `i64` before it is subtracted:
/// live AT-SPI extents are arbitrary `i32`s, and an `i32` difference could overflow and
/// rank a farther window first.
fn distance(a: Option<&Rect>, b: &Rect) -> i64 {
    a.map(|a| {
        [
            (a.x, b.x),
            (a.y, b.y),
            (a.width, b.width),
            (a.height, b.height),
        ]
        .into_iter()
        .map(|(a, b)| (i64::from(a) - i64::from(b)).abs())
        .fold(0, i64::saturating_add)
    })
    .unwrap_or(0)
}

/// Refuse with `input_deadline_expired` once `deadline` passed: the client stopped waiting
/// for the reply, so nothing may reach the desktop for it any more. `None` sets no deadline.
pub fn admit_before(deadline: Option<Instant>) -> Result<(), ProtocolError> {
    admit_by(deadline, Instant::now())
}

/// [`admit_before`] at `now`.
fn admit_by(deadline: Option<Instant>, now: Instant) -> Result<(), ProtocolError> {
    match deadline {
        Some(deadline) if now >= deadline => Err(err(
            "The request deadline passed; no further input was sent for it",
            ErrorCode::InputDeadlineExpired,
        )),
        _ => Ok(()),
    }
}

/// Ask the window manager to activate `window`, unless shutdown began or `deadline` passed
/// by the time the blocking preparation returned.
pub fn focus_window(
    window: Window,
    policy: PhysicalPolicy,
    deadline: Instant,
) -> Result<Value, ProtocolError> {
    policy.require_physical(SessionKind::detect())?;
    let state = InputState::shared();
    focus_with_journal(
        &state,
        || Input::open_journaled(window, Arc::clone(&state), false),
        Some(deadline),
        || {
            let (conn, screen) = connect()?;
            let root = conn.setup().roots[screen].root;
            let atom = intern(&conn, "_NET_ACTIVE_WINDOW")?;
            Ok((conn, root, atom))
        },
        |(conn, root, atom)| send_focus(&conn, root, window, atom, &state, Some(deadline)),
    )?;
    Ok(json!({"focused":true,"delivery":"ewmh","windowId":window}))
}

/// Hold the input journal guard through activation, refusing before preparation if it cannot be opened.
fn focus_with_journal<S: InputSink, P>(
    state: &InputState,
    open: impl FnOnce() -> Result<Input<S>, ProtocolError>,
    deadline: Option<Instant>,
    prepare: impl FnOnce() -> Result<P, ProtocolError>,
    send: impl FnOnce(P) -> Result<(), ProtocolError>,
) -> Result<(), ProtocolError> {
    let input = open()?;
    input.settle()?;
    input.check_journal_for_effect()?;
    activate_checked(
        state,
        deadline,
        prepare,
        || input.reprobe_journal_for_effect(),
        send,
    )
}

/// Run the blocking preparation for an EWMH activation request, e.g. X11 connection
/// setup and the atom lookup, then send it with `send` unless shutdown began or `deadline`
/// passed in the meantime: admission before `prepare` does not cover a request sent after it.
#[cfg(test)]
fn activate_unless_cancelled<P>(
    state: &InputState,
    deadline: Option<Instant>,
    prepare: impl FnOnce() -> Result<P, ProtocolError>,
    send: impl FnOnce(P) -> Result<(), ProtocolError>,
) -> Result<(), ProtocolError> {
    activate_checked(state, deadline, prepare, || Ok(()), send)
}

fn activate_checked<P>(
    state: &InputState,
    deadline: Option<Instant>,
    prepare: impl FnOnce() -> Result<P, ProtocolError>,
    check: impl FnOnce() -> Result<(), ProtocolError>,
    send: impl FnOnce(P) -> Result<(), ProtocolError>,
) -> Result<(), ProtocolError> {
    let prepared = prepare()?;
    check()?;
    if state.is_cancelled() {
        return Err(err(
            "Helper is shutting down; the focus request was not sent",
            ErrorCode::Cancelled,
        ));
    }
    admit_before(deadline)?;
    send(prepared)
}

/// Revalidate `target`, then send its activation unless shutdown began or `deadline` passed
/// while that blocked.
fn send_focus(
    c: &RustConnection,
    root: Window,
    target: Window,
    atom: Atom,
    state: &InputState,
    deadline: Option<Instant>,
) -> Result<(), ProtocolError> {
    validate_target(c, root, target)?;
    if state.is_cancelled() {
        return Err(err(
            "Helper is shutting down; the focus request was not sent",
            ErrorCode::Cancelled,
        ));
    }
    admit_before(deadline)?;
    send_active_window(c, root, target, atom)
}

/// Ask the window manager to activate `target` with `_NET_ACTIVE_WINDOW` (`atom`).
fn send_active_window(
    c: &RustConnection,
    root: Window,
    target: Window,
    atom: Atom,
) -> Result<(), ProtocolError> {
    let event = ClientMessageEvent {
        response_type: CLIENT_MESSAGE_EVENT,
        format: 32,
        sequence: 0,
        window: target,
        type_: atom,
        data: ClientMessageData::from([2, 0, 0, 0, 0]),
    };
    c.send_event(
        false,
        root,
        EventMask::SUBSTRUCTURE_REDIRECT | EventMask::SUBSTRUCTURE_NOTIFY,
        event,
    )
    .map_err(xerr)?
    .check()
    .map_err(xerr)?;
    c.flush().map_err(xerr)
}

pub fn capture_window(
    window: Window,
    max_dimension: Option<u32>,
) -> Result<Capture, ProtocolError> {
    let (conn, _) = connect()?;
    capture_with(&conn, window, max_dimension)
}

/// X11 round trips needed by the capture policy and encoder.
trait CaptureSource {
    fn dimensions(&self, window: Window) -> Result<(u16, u16), ProtocolError>;
    fn name_pixmap(&self, window: Window) -> Result<Option<Drawable>, ProtocolError>;
    fn read_image(
        &self,
        drawable: Drawable,
        width: u16,
        height: u16,
    ) -> Result<GetImageReply, ProtocolError>;
    fn release_pixmap(&self, pixmap: Drawable);
    fn image_order(&self) -> ImageOrder;
}

impl CaptureSource for RustConnection {
    fn dimensions(&self, window: Window) -> Result<(u16, u16), ProtocolError> {
        let g = self
            .get_geometry(window)
            .map_err(xerr)?
            .reply()
            .map_err(xerr)?;
        Ok((g.width, g.height))
    }

    fn name_pixmap(&self, window: Window) -> Result<Option<Drawable>, ProtocolError> {
        let pixmap = self.generate_id().map_err(xerr)?;
        Ok(composite::name_window_pixmap(self, window, pixmap)
            .ok()
            .and_then(|cookie| cookie.check().ok())
            .map(|()| pixmap))
    }

    fn read_image(
        &self,
        drawable: Drawable,
        width: u16,
        height: u16,
    ) -> Result<GetImageReply, ProtocolError> {
        self.get_image(
            ImageFormat::Z_PIXMAP,
            drawable,
            0,
            0,
            width,
            height,
            u32::MAX,
        )
        .map_err(xerr)?
        .reply()
        .map_err(|e| {
            err(
                format!("X11 GetImage failed: {e}"),
                ErrorCode::CaptureFailed,
            )
        })
    }

    fn release_pixmap(&self, pixmap: Drawable) {
        let _ = self.free_pixmap(pixmap);
    }

    fn image_order(&self) -> ImageOrder {
        self.setup().image_byte_order
    }
}

/// Choose the drawable and encode a bounded PNG without depending on a live display.
fn capture_with(
    backend: &impl CaptureSource,
    window: Window,
    max_dimension: Option<u32>,
) -> Result<Capture, ProtocolError> {
    let (width, height) = backend.dimensions(window)?;
    let pixels = u64::from(width) * u64::from(height);
    if pixels == 0 || pixels > MAX_CAPTURE_PIXELS {
        return Err(err(
            format!("Refusing X11 capture of {width}x{height} window (64MP limit)"),
            ErrorCode::CaptureFailed,
        ));
    }
    let pixmap = backend.name_pixmap(window)?;
    let (source, warnings) = if pixmap.is_some() {
        ("xcomposite", Vec::new())
    } else {
        (
            "get_image",
            vec![
                "XComposite unavailable; GetImage fallback may contain stale or obscured pixels"
                    .into(),
            ],
        )
    };
    let image = backend.read_image(pixmap.unwrap_or(window), width, height)?;
    if let Some(pixmap) = pixmap {
        backend.release_pixmap(pixmap);
    }
    let rgba = decode(
        &image.data,
        width,
        height,
        image.depth,
        backend.image_order(),
    )?;
    let (output_width, output_height) = scaled_dimensions(width, height, max_dimension);
    let rgba = resize_rgba(&rgba, width, height, output_width, output_height);
    let mut encoded = Vec::new();
    {
        let mut encoder =
            png::Encoder::new(&mut encoded, output_width.into(), output_height.into());
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder.write_header().map_err(capture_err)?;
        writer.write_image_data(&rgba).map_err(capture_err)?;
    }
    Ok(Capture {
        png_base64: base64::engine::general_purpose::STANDARD.encode(encoded),
        width: output_width,
        height: output_height,
        source,
        warnings,
    })
}
fn scaled_dimensions(width: u16, height: u16, max_dimension: Option<u32>) -> (u16, u16) {
    let largest = u32::from(width.max(height));
    let Some(limit) = max_dimension.filter(|limit| *limit > 0 && *limit < largest) else {
        return (width, height);
    };
    let scale = f64::from(limit) / f64::from(largest);
    (
        (f64::from(width) * scale).round().max(1.0) as u16,
        (f64::from(height) * scale).round().max(1.0) as u16,
    )
}

fn resize_rgba(
    source: &[u8],
    source_width: u16,
    source_height: u16,
    width: u16,
    height: u16,
) -> Vec<u8> {
    if (source_width, source_height) == (width, height) {
        return source.to_vec();
    }
    let mut output = vec![0; usize::from(width) * usize::from(height) * 4];
    for y in 0..height {
        let source_y = (u32::from(y) * u32::from(source_height) / u32::from(height)) as usize;
        for x in 0..width {
            let source_x = (u32::from(x) * u32::from(source_width) / u32::from(width)) as usize;
            let from = (source_y * usize::from(source_width) + source_x) * 4;
            let to = (usize::from(y) * usize::from(width) + usize::from(x)) * 4;
            output[to..to + 4].copy_from_slice(&source[from..from + 4]);
        }
    }
    output
}

fn decode(
    data: &[u8],
    w: u16,
    h: u16,
    depth: u8,
    order: ImageOrder,
) -> Result<Vec<u8>, ProtocolError> {
    let expected = usize::from(w) * usize::from(h) * 4;
    if !matches!(depth, 24 | 32) || data.len() < expected {
        return Err(err(
            format!(
                "Unsupported X11 image layout: depth {depth}, {} bytes",
                data.len()
            ),
            ErrorCode::CaptureFailed,
        ));
    }
    let mut out = Vec::with_capacity(expected);
    for p in data[..expected].as_chunks::<4>().0 {
        let (r, g, b) = if order == ImageOrder::LSB_FIRST {
            (p[2], p[1], p[0])
        } else {
            (p[1], p[2], p[3])
        };
        out.extend_from_slice(&[r, g, b, 255]);
    }
    Ok(out)
}

/// Why a post did not confirm.
#[derive(Debug, Clone)]
pub enum PostFailure {
    /// The server refused the request: it had no effect.
    Rejected(ProtocolError),
    /// The request may have reached the server, which may have executed it.
    Uncertain(ProtocolError),
}
impl PostFailure {
    fn into_error(self) -> ProtocolError {
        match self {
            Self::Rejected(error) | Self::Uncertain(error) => error,
        }
    }
}

/// Destination for physical input events, so sequencing runs headless in tests.
///
/// `admit` and `admit_point` recheck the live target immediately before an effect.
/// `post` emits one event without admission: owed releases go through it, so a
/// refused target can never strand a held key or button.
pub trait InputSink {
    /// Refuse unless the target window is still mapped and active.
    fn admit(&self) -> Result<(), ProtocolError>;
    /// Refuse unless the screen point hits the target or one of its descendants:
    /// `occluded_target` when another window covers it, `coordinate_blocked` when
    /// it lies outside the target.
    fn admit_point(&self, x: i32, y: i32) -> Result<(), ProtocolError>;
    /// Resolve a keysym to a keycode, or `None` when the keymap lacks it.
    fn keycode(&self, sym: u32) -> Result<Option<Keycode>, ProtocolError>;
    /// Whether the key (or, when `button`, the pointer button) `detail` is down now,
    /// whoever pressed it, or `None` when the state source cannot observe that input.
    fn is_down(&self, button: bool, detail: u8) -> Result<Option<bool>, ProtocolError>;
    /// Post one event unconditionally.
    fn post(&self, event: u8, detail: u8, x: i32, y: i32) -> Result<(), PostFailure>;
    /// The instant request deadlines are checked against: the clock, unless a test sink
    /// runs it ahead to expire a deadline at a scripted point.
    fn now(&self) -> Instant {
        Instant::now()
    }
}

/// The logical button core pointer state shows for physical button `detail` under the
/// pointer mapping `map` (`map[detail - 1]`), or `None` when it shows none: logical
/// buttons outside 1 to 5 (e.g. horizontal scroll 6 and 7), disabled (0) or unmapped.
pub fn observable_button(map: &[u8], detail: u8) -> Option<u8> {
    let logical = map.get(usize::from(detail).checked_sub(1)?).copied()?;
    (1..=5).contains(&logical).then_some(logical)
}

/// Live XTEST delivery pinned to one owning window.
pub struct XtestSink {
    conn: RustConnection,
    root: Window,
    target: Window,
    /// Interned once per connection: an atom is stable for the life of the server, and
    /// every admitted unit rechecks the target.
    atoms: NetAtoms,
}
impl XtestSink {
    fn new(conn: RustConnection, root: Window, target: Window) -> Result<Self, ProtocolError> {
        let atoms = NetAtoms::new(&conn)?;
        Ok(Self {
            conn,
            root,
            target,
            atoms,
        })
    }
}
impl InputSink for XtestSink {
    fn admit(&self) -> Result<(), ProtocolError> {
        validate_target_with(&self.conn, self.root, self.target, &self.atoms)?;
        if active_window_with(&self.conn, self.root, self.atoms.active)? != Some(self.target) {
            return Err(err(
                "Refusing XTEST delivery because the owning window is no longer active",
                ErrorCode::ForegroundRequired,
            ));
        }
        Ok(())
    }
    fn admit_point(&self, x: i32, y: i32) -> Result<(), ProtocolError> {
        let (x, y) = (clamp_i16(x), clamp_i16(y));
        let hit = self
            .conn
            .translate_coordinates(self.root, self.root, x, y)
            .map_err(xerr)?
            .reply()
            .map_err(xerr)?
            .child;
        if hit != 0 && windows_related(&self.conn, hit, self.target)? {
            return Ok(());
        }
        let local = self
            .conn
            .translate_coordinates(self.root, self.target, x, y)
            .map_err(xerr)?
            .reply()
            .map_err(xerr)?;
        let geometry = self
            .conn
            .get_geometry(self.target)
            .map_err(xerr)?
            .reply()
            .map_err(xerr)?;
        let inside = (0..i32::from(geometry.width)).contains(&i32::from(local.dst_x))
            && (0..i32::from(geometry.height)).contains(&i32::from(local.dst_y));
        Err(if inside {
            err(
                "Refusing XTEST pointer delivery because another window covers the target point",
                ErrorCode::OccludedTarget,
            )
        } else {
            err(
                "Refusing XTEST pointer delivery because the point is outside the owning window",
                ErrorCode::CoordinateBlocked,
            )
        })
    }
    fn keycode(&self, sym: u32) -> Result<Option<Keycode>, ProtocolError> {
        let setup = self.conn.setup();
        let min = setup.min_keycode;
        let count = setup.max_keycode - min + 1;
        let m = self
            .conn
            .get_keyboard_mapping(min, count)
            .map_err(xerr)?
            .reply()
            .map_err(xerr)?;
        Ok(m.keysyms
            .chunks(usize::from(m.keysyms_per_keycode))
            .position(|s| s.contains(&sym))
            .map(|i| min + i as u8))
    }
    fn is_down(&self, button: bool, detail: u8) -> Result<Option<bool>, ProtocolError> {
        if button {
            // XTEST posts physical buttons; core pointer state carries logical buttons 1
            // to 5 as mask bits 8 to 12. Map through the pointer mapping, and report any
            // button outside those five (e.g. horizontal scroll 6 and 7) as unobservable.
            let map = self
                .conn
                .get_pointer_mapping()
                .map_err(xerr)?
                .reply()
                .map_err(xerr)?
                .map;
            let Some(logical) = observable_button(&map, detail) else {
                return Ok(None);
            };
            let mask = self
                .conn
                .query_pointer(self.root)
                .map_err(xerr)?
                .reply()
                .map_err(xerr)?
                .mask;
            return Ok(Some(u16::from(mask) & (1 << (7 + logical)) != 0));
        }
        let keys = self
            .conn
            .query_keymap()
            .map_err(xerr)?
            .reply()
            .map_err(xerr)?
            .keys;
        Ok(Some(
            keys[usize::from(detail / 8)] & (1 << (detail % 8)) != 0,
        ))
    }
    fn post(&self, event: u8, detail: u8, x: i32, y: i32) -> Result<(), PostFailure> {
        // A send failure may follow a partial write; only an X11 error reply proves the
        // server refused the request. `check` flushes and waits for that answer.
        xtest::fake_input(
            &self.conn,
            event,
            detail,
            0,
            self.root,
            clamp_i16(x),
            clamp_i16(y),
            0,
        )
        .map_err(|e| PostFailure::Uncertain(xerr(e)))?
        .check()
        .map_err(|e| match e {
            ReplyError::X11Error(_) => PostFailure::Rejected(xerr(e)),
            ReplyError::ConnectionError(_) => PostFailure::Uncertain(xerr(e)),
        })
    }
}

/// A release still owed for a key or button this helper pressed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Owed {
    /// `KEY_RELEASE_EVENT` or `BUTTON_RELEASE_EVENT`.
    event: u8,
    detail: u8,
    /// A release or its preceding press is delivery-unknown. Never resend it
    /// blindly. An observed up state can settle an uncertain release, but not an
    /// uncertain press: the old connection might still have that press queued.
    ambiguous: bool,
}
impl Owed {
    fn valid(self) -> bool {
        match self.event {
            KEY_RELEASE_EVENT => self.detail >= 8,
            BUTTON_RELEASE_EVENT => self.detail != 0,
            _ => false,
        }
    }
    fn same_input(self, other: Self) -> bool {
        self.event == other.event && self.detail == other.detail
    }
    fn button(self) -> bool {
        self.event == BUTTON_RELEASE_EVENT
    }
    fn describe(self) -> String {
        if self.button() {
            format!("button {}", self.detail)
        } else {
            format!("keycode {}", self.detail)
        }
    }
    /// What stays owed after posting this release: nothing once confirmed, the same
    /// resendable release after a definite rejection, else a delivery-unknown one.
    fn after_post(self, result: &Result<(), PostFailure>) -> Option<Self> {
        match result {
            Ok(()) => None,
            Err(PostFailure::Rejected(_)) => Some(Self {
                ambiguous: false,
                ..self
            }),
            Err(PostFailure::Uncertain(_)) => Some(Self {
                ambiguous: true,
                ..self
            }),
        }
    }
    fn unknown(self) -> Self {
        Self {
            ambiguous: true,
            ..self
        }
    }
}

/// Inputs that may be held, under one lock: an exit snapshot and a cleanup handing a
/// failed release from `held` to `debt` exclude each other, so a snapshot never sees
/// the input in neither list.
#[derive(Debug, Default)]
struct Owing {
    /// Unconfirmed releases in press order; the newest is released first.
    debt: Vec<Owed>,
    /// Inputs a running action registered before submitting their press and has not
    /// confirmed released yet. An exit that cannot wait for that action names them.
    held: Vec<Owed>,
}
impl Owing {
    fn unhold(&mut self, owed: Owed) {
        if let Some(index) = self
            .held
            .iter()
            .rposition(|entry| entry.event == owed.event && entry.detail == owed.detail)
        {
            self.held.remove(index);
        }
    }
    /// Owed releases for an exit report: delivery-unknown ones say so.
    fn report(&self) -> Vec<String> {
        self.debt
            .iter()
            .map(|owed| {
                let name = owed.describe();
                if owed.ambiguous {
                    format!("{name} (delivery unknown, never resent)")
                } else {
                    name
                }
            })
            .collect()
    }
}

/// Helper-wide physical input state shared by every action: releases a cleanup
/// could not confirm, inputs a running action pressed, and the shutdown flag. It lives
/// in this process; a release it cannot confirm is also recorded in the on-disk journal,
/// which is what survives a restart.
#[derive(Debug, Default)]
pub struct InputState {
    owing: Mutex<Owing>,
    cancelled: AtomicBool,
    press_unconfirmed: AtomicBool,
    journal_failed: AtomicBool,
    journal_problem: Mutex<Option<String>>,
    // Kept across requests only while this helper still has debt or a failed write.
    journal: Mutex<Option<Journal>>,
}

fn journal_error(message: String) -> ProtocolError {
    err(message, ErrorCode::InputUnsafe)
}
impl InputState {
    /// The process-wide state live delivery uses.
    pub fn shared() -> Arc<Self> {
        static SHARED: OnceLock<Arc<InputState>> = OnceLock::new();
        Arc::clone(SHARED.get_or_init(Arc::default))
    }
    /// Stop admitting physical input, for shutdown. Owed releases still run.
    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
    }
    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }
    /// Keys and buttons whose release is unconfirmed, e.g. `keycode 37`.
    pub fn unconfirmed_releases(&self) -> Vec<String> {
        self.owing()
            .debt
            .iter()
            .map(|owed| owed.describe())
            .collect()
    }
    /// Refuse while a release is unconfirmed.
    fn refusal(&self) -> Option<ProtocolError> {
        let unconfirmed = self.unconfirmed_releases();
        (!unconfirmed.is_empty()).then(|| {
            err(
                format!(
                    "Refusing physical input: the release of {} is unconfirmed",
                    unconfirmed.join(", ")
                ),
                ErrorCode::InputUnsafe,
            )
        })
    }
    /// A failure before owed releases could be consulted, e.g. on reconnect, still
    /// names them: the caller must learn the input may be held, not only the cause.
    fn with_owed(&self, error: ProtocolError) -> ProtocolError {
        match self.refusal() {
            Some(refusal) => err(
                format!(
                    "{}; they could not be settled: {}",
                    refusal.message, error.message
                ),
                ErrorCode::InputUnsafe,
            ),
            None => error,
        }
    }
    /// What an exit that cannot wait for running actions must name: owed releases, as
    /// in the exit report, then inputs a running action may hold. One snapshot.
    pub fn possibly_held(&self) -> Vec<String> {
        self.possibly_held_with(|| {})
    }
    /// [`Self::possibly_held`] with `between` run after the owed releases are read and
    /// before the held inputs are, inside the same lock.
    fn possibly_held_with(&self, between: impl FnOnce()) -> Vec<String> {
        let owing = self.owing();
        let mut names = owing.report();
        between();
        names.extend(
            owing
                .held
                .iter()
                .map(|owed| format!("{} (held by a running action)", owed.describe())),
        );
        names
    }
    /// Register `owed` as possibly held, before its press is submitted.
    fn hold(&self, owed: Owed) {
        self.owing().held.push(owed);
    }
    /// Its release is confirmed, or its press was rejected.
    fn unhold(&self, owed: Owed) {
        self.owing().unhold(owed);
    }
    /// A cleanup's result, in one step: `unconfirmed` joins the debt and `released`
    /// leaves the held list, so an exit sees each input in one of them.
    fn hand_over(&self, unconfirmed: Vec<Owed>, released: Vec<Owed>) {
        let mut owing = self.owing();
        owing.debt.extend(unconfirmed);
        for owed in released {
            owing.unhold(owed);
        }
    }
    /// Owed releases for an exit report: delivery-unknown ones say so.
    fn exit_report(&self) -> Vec<String> {
        self.owing().report()
    }
    /// The one transition for an owed release in the debt: replace the entry for the
    /// same input with `left`, or remove it when `left` is `None`.
    fn resolve(&self, owed: Owed, left: Option<Owed>) {
        let mut owing = self.owing();
        let debt = &mut owing.debt;
        let same = |entry: &Owed| entry.event == owed.event && entry.detail == owed.detail;
        if let Some(index) = debt.iter().rposition(same) {
            match left {
                Some(left) => debt[index] = left,
                None => {
                    debt.remove(index);
                }
            }
        }
    }

    /// Report unresolved releases and journal problems to the client on shutdown.
    pub fn report_exit(&self, held: Vec<String>, mut report: impl FnMut(String)) -> i32 {
        const EXIT_RELEASE_DEBT: i32 = 3;
        let journal_problem = self.exit_journal_problem();
        if let Some(problem) = &journal_problem {
            report(format!(
                "linux-bridge: unresolved release journal: {problem}"
            ));
        }
        if held.is_empty() {
            return if journal_problem.is_some() {
                EXIT_RELEASE_DEBT
            } else {
                0
            };
        }
        report(format!(
        "linux-bridge: exiting with the release of {} unconfirmed; it may still be held. Release it by hand, then restart Pi.",
        held.join(", ")
    ));
        report("linux-bridge: if a fresh helper still refuses, check its journal recovery instructions before removing any record.".into());
        EXIT_RELEASE_DEBT
    }

    fn open_fresh_journal(&self, home: &std::path::Path) -> Result<Journal, ProtocolError> {
        let journal = Journal::open_reporting(home, |cause| {
            self.set_journal_problem(Some(cause.to_owned()));
        })
        // Lock contention or unreadable records do not name in-memory debt (e.g., if a
        // concurrent `focusWindow` holds the journal outside `journal_slot()`).
        .map_err(|cause| self.with_owed(journal_error(cause)))?;
        journal.require_fresh().map_err(|cause| {
            self.set_journal_problem(Some(cause.clone()));
            journal_error(cause)
        })?;
        if !self.journal_failed.load(Ordering::SeqCst) {
            self.set_journal_problem(None);
        }
        Ok(journal)
    }

    /// An unresolved journal refusal or write failure, independent of held inputs.
    pub fn exit_journal_problem(&self) -> Option<String> {
        self.journal_problem
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }
    fn set_journal_problem(&self, problem: Option<String>) {
        *self
            .journal_problem
            .lock()
            .unwrap_or_else(PoisonError::into_inner) = problem;
    }
    /// Refuse a new effect if the locked journal cannot safely publish.
    fn admit_journal(&self, journal: Option<&Journal>) -> Result<(), ProtocolError> {
        if self.journal_failed.load(Ordering::SeqCst) {
            return Err(journal_error(
                self.exit_journal_problem()
                    .unwrap_or_else(|| "Journal update failed".into()),
            ));
        }
        if let Some(journal) = journal {
            if let Err(cause) = journal.probe_writable() {
                let message = if journal.releases().is_empty() {
                    cause
                } else {
                    journal.recovery(&cause)
                };
                self.journal_failed.store(true, Ordering::SeqCst);
                self.set_journal_problem(Some(message.clone()));
                return Err(journal_error(message));
            }
        }
        Ok(())
    }
    fn journal_slot(&self) -> std::sync::MutexGuard<'_, Option<Journal>> {
        self.journal.lock().unwrap_or_else(PoisonError::into_inner)
    }
    fn owing(&self) -> std::sync::MutexGuard<'_, Owing> {
        // Plain data: a panic elsewhere cannot leave it inconsistent.
        self.owing.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// Before the helper exits, try to settle owed releases on a fresh X11 connection
/// with no target window, waiting at most `limit`. Returns what stays owed, named for
/// stderr. See [`settle_for_exit`].
pub fn exit_settlement(state: Arc<InputState>, limit: Duration) -> Vec<String> {
    let started = std::time::Instant::now();
    run_exit_settlement(
        state,
        move |worker| {
            if SessionKind::detect() == SessionKind::X11 {
                if let Ok(mut input) = Input::open_journaled(0, worker, true) {
                    input.exit_limit = Some((started, limit));
                    let _ = input.settle();
                }
            }
        },
        |finished| {
            let _ = finished.recv_timeout(limit);
        },
    )
}

/// Settle owed releases through [`Input::settle`] on a sink from `open`, waiting at
/// most `limit`. A release submitted when the wait ends was already marked
/// delivery-unknown by `settle`, so it is reported and kept that way, never resendable.
pub fn settle_for_exit<S, F>(state: Arc<InputState>, open: F, limit: Duration) -> Vec<String>
where
    S: InputSink + 'static,
    F: FnOnce() -> Result<S, ProtocolError> + Send + 'static,
{
    settle_for_exit_with(state, open, |finished| {
        let _ = finished.recv_timeout(limit);
    })
}

/// [`settle_for_exit`] with the wait for the settlement thread left to `wait`, which
/// gets the channel that thread signals when it is done.
fn settle_for_exit_with<S, F>(
    state: Arc<InputState>,
    open: F,
    wait: impl FnOnce(&std::sync::mpsc::Receiver<()>),
) -> Vec<String>
where
    S: InputSink + 'static,
    F: FnOnce() -> Result<S, ProtocolError> + Send + 'static,
{
    run_exit_settlement(
        state,
        move |worker| {
            if let Ok(sink) = open() {
                let _ = Input::with_state(sink, worker).settle();
            }
        },
        wait,
    )
}

fn run_exit_settlement(
    state: Arc<InputState>,
    settle: impl FnOnce(Arc<InputState>) + Send + 'static,
    wait: impl FnOnce(&std::sync::mpsc::Receiver<()>),
) -> Vec<String> {
    if state.owing().debt.is_empty() {
        return Vec::new();
    }
    let (done, finished) = std::sync::mpsc::channel();
    let worker = Arc::clone(&state);
    std::thread::spawn(move || {
        let _ = catch_unwind(AssertUnwindSafe(|| settle(worker)));
        let _ = done.send(());
    });
    wait(&finished);
    state.exit_report()
}

/// Check `policy` against `session`, then open the input connection with `open`. A
/// failure while releases are owed, e.g. a lost display or a failed XTEST negotiation
/// on reconnect, is `input_unsafe` naming them: the caller must learn the input may
/// still be held, not only the cause. `ErrorCode::InputUnsafe` is passed through
/// unwrapped because `open_journaled` already attaches owed-release or recovery text.
fn open_physical<T>(
    policy: PhysicalPolicy,
    session: SessionKind,
    state: &InputState,
    open: impl FnOnce() -> Result<T, ProtocolError>,
) -> Result<T, ProtocolError> {
    policy
        .require_physical(session)
        .and_then(|()| open())
        .map_err(|error| {
            // `open_journaled` already wraps `InputUnsafe` with debt or journal recovery text.
            if error.code == ErrorCode::InputUnsafe {
                error
            } else {
                state.with_owed(error)
            }
        })
}

/// Guarded physical input. Every event is admitted against the live target first,
/// and every key or button pressed is owed a release on every exit path.
pub struct Input<S: InputSink = XtestSink> {
    sink: S,
    state: Arc<InputState>,
    journal: std::cell::RefCell<Option<(Journal, Binding)>>,
    exit_limit: Option<(std::time::Instant, Duration)>,
    cleanup_error: std::cell::RefCell<Option<ProtocolError>>,
    /// No press, motion or activation is submitted from this instant on; releases are.
    deadline: Option<Instant>,
    delivered: Cell<usize>,
    uncertain: Cell<bool>,
    /// The locked directory was probed writable for this action. Each publish then
    /// validates its destination and stages a record anyway, so a probe per unit adds
    /// only fsyncs.
    probed: Cell<bool>,
}
impl Input<XtestSink> {
    /// Connect and settle earlier unconfirmed releases before focusing the target, so
    /// a release reaches the window its press did when nothing has changed since. Nothing
    /// but owed releases is submitted from `deadline` on.
    pub fn connect(
        policy: PhysicalPolicy,
        target: Window,
        deadline: Instant,
    ) -> Result<Self, ProtocolError> {
        let state = InputState::shared();
        let input = open_physical(policy, SessionKind::detect(), &state, || {
            Self::open_journaled(target, Arc::clone(&state), false)
        })?
        .with_deadline(deadline);
        let root = input.sink.root;
        input.settle()?;
        input.check_journal_for_effect()?;
        validate_target(&input.sink.conn, root, target)?;
        prepare_focus(
            &input.sink.conn,
            root,
            target,
            policy,
            &input.state,
            input.deadline,
            || input.reprobe_journal_for_effect(),
        )?;
        Ok(input)
    }

    fn open_journaled(
        target: Window,
        state: Arc<InputState>,
        exiting: bool,
    ) -> Result<Self, ProtocolError> {
        let previous = state.journal_slot().take();
        let continuing = previous.is_some();
        let journal = match previous {
            Some(journal) => journal,
            None if exiting => {
                return Err(state.with_owed(journal_error(
                    "No bound X11 release-debt journal to settle at exit".into(),
                )))
            }
            None => {
                let home = std::env::var_os("HOME").ok_or_else(|| {
                    state.with_owed(journal_error(
                        "No HOME for the X11 release-debt journal".to_owned(),
                    ))
                })?;
                state.open_fresh_journal(std::path::Path::new(&home))?
            }
        };
        let opened = (|| {
            // Wrap `connect_xtest`/`live_binding` inside the closure so `admit_journal`'s
            // own `journal.recovery(...)` output is never nested a second time.
            let (conn, root, binding) = initialize_journaled(&state, &journal, exiting, || {
                connect_xtest()
                    .and_then(|(conn, root)| {
                        live_binding(&conn).map(|binding| (conn, root, binding))
                    })
                    .map_err(|error| wrap_open_error(&state, &journal, error))
            })?;
            journal
                .bind_for_reconnect(&binding)
                .map_err(journal_error)?;
            let sink = XtestSink::new(conn, root, if exiting { root } else { target })
                .map_err(|error| wrap_open_error(&state, &journal, error))?;
            Ok::<_, ProtocolError>((sink, binding))
        })();
        let (sink, binding) = match opened {
            Ok(opened) => opened,
            Err(error) => {
                if continuing {
                    *state.journal_slot() = Some(journal);
                }
                return Err(error);
            }
        };
        let input = Self::with_state(sink, state);
        *input.journal.borrow_mut() = Some((journal, binding));
        // `initialize_journaled` probed the slot before the first X server mutation.
        input.probed.set(!exiting);
        Ok(input)
    }
}
/// Wrap a connection or sink-construction error so owed releases stay visible even
/// on callers like `focus_window` that do not go through `open_physical`.
fn wrap_open_error(state: &InputState, journal: &Journal, error: ProtocolError) -> ProtocolError {
    if journal.releases().is_empty() {
        state.with_owed(error)
    } else {
        journal_error(journal.recovery(&error.message))
    }
}
/// Check writability before the first X server binding mutation; exit settlement is exempt.
fn initialize_journaled<T>(
    state: &InputState,
    journal: &Journal,
    exiting: bool,
    initialize: impl FnOnce() -> Result<T, ProtocolError>,
) -> Result<T, ProtocolError> {
    if !exiting {
        state.admit_journal(Some(journal))?;
    }
    initialize()
}
impl<S: InputSink> Drop for Input<S> {
    fn drop(&mut self) {
        if let Some((journal, _)) = self.journal.get_mut().take() {
            if !journal.releases().is_empty() || !self.state.owing().debt.is_empty() {
                *self.state.journal_slot() = Some(journal);
            }
        }
    }
}
impl<S: InputSink> Input<S> {
    /// Input with its own state, for one-off and test use.
    pub fn with_sink(sink: S) -> Self {
        Self::with_state(sink, Arc::default())
    }
    pub fn with_state(sink: S, state: Arc<InputState>) -> Self {
        Self {
            sink,
            state,
            journal: std::cell::RefCell::new(None),
            exit_limit: None,
            cleanup_error: std::cell::RefCell::new(None),
            deadline: None,
            delivered: Cell::new(0),
            uncertain: Cell::new(false),
            probed: Cell::new(false),
        }
    }
    /// Store the full snapshot outside the state mutex so shutdown can still report
    /// held inputs if the filesystem stalls.
    fn journal_update_pending(&self) {
        if self.state.journal_failed.load(Ordering::SeqCst) {
            return;
        }
        if let Some((journal, _)) = self.journal.borrow().as_ref() {
            if !journal.releases().is_empty() {
                self.state.set_journal_problem(Some(
                    journal.recovery("A journal update has not been confirmed."),
                ));
            }
        }
    }
    /// Make removal visible to shutdown only after its durable record is marked pending.
    fn update_owing(&self, update: impl FnOnce(&InputState)) -> Result<(), ProtocolError> {
        self.journal_update_pending();
        update(&self.state);
        self.sync_journal()
    }
    fn sync_journal(&self) -> Result<(), ProtocolError> {
        if self.state.journal_failed.load(Ordering::SeqCst) {
            return Err(journal_error(
                self.state
                    .exit_journal_problem()
                    .unwrap_or_else(|| "Journal update failed".into()),
            ));
        }
        let mut active = self.journal.borrow_mut();
        let Some((journal, binding)) = active.as_mut() else {
            return Ok(());
        };
        let releases = {
            let owing = self.state.owing();
            owing
                .debt
                .iter()
                .chain(&owing.held)
                .copied()
                .map(Owed::unknown)
                .collect::<Vec<_>>()
        };
        let result = journal.sync(binding, releases).map_err(|cause| {
            if journal.releases().is_empty() {
                journal_error(cause)
            } else {
                journal_error(journal.recovery(&cause))
            }
        });
        if let Err(error) = &result {
            self.state.journal_failed.store(true, Ordering::SeqCst);
            self.state.set_journal_problem(Some(error.message.clone()));
        } else if !self.state.journal_failed.load(Ordering::SeqCst) {
            self.state.set_journal_problem(None);
        }
        result
    }
    /// Ensure a durable non-replayable entry exists before submitting a release.
    fn release_record_is_ready(&self, owed: Owed) -> bool {
        self.journal.borrow().as_ref().is_none_or(|(journal, _)| {
            journal
                .releases()
                .iter()
                .any(|entry| entry.same_input(owed) && entry.ambiguous)
        })
    }
    fn mark_held_unknown(&self, owed: Owed) {
        if let Some(entry) = self
            .state
            .owing()
            .held
            .iter_mut()
            .rfind(|entry| entry.same_input(owed))
        {
            *entry = owed.unknown();
        }
    }
    /// Attach journal failures raised during cleanup without losing the action error.
    pub fn with_cleanup_error(
        &self,
        result: Result<(), ProtocolError>,
    ) -> Result<(), ProtocolError> {
        let Some(cleanup) = self.cleanup_error.borrow_mut().take() else {
            return result;
        };
        match result {
            Ok(()) => Err(cleanup),
            Err(mut error) => {
                error.message.push_str("; cleanup: ");
                error.message.push_str(&cleanup.message);
                Err(error)
            }
        }
    }
    /// Submit no press or motion from `deadline` on. Owed releases still go out.
    pub fn with_deadline(mut self, deadline: Instant) -> Self {
        self.deadline = Some(deadline);
        self
    }
    pub fn sink(&self) -> &S {
        &self.sink
    }
    pub fn state(&self) -> &InputState {
        &self.state
    }
    /// Events confirmed posted so far, including owed releases. Admission is per
    /// event, so a stop leaves every earlier event delivered and no later one.
    pub fn delivered_units(&self) -> usize {
        self.delivered.get()
    }
    /// Whether a post may have executed without confirmation, e.g. a lost reply.
    pub fn delivery_uncertain(&self) -> bool {
        self.uncertain.get()
    }
    /// Retry the releases an earlier cleanup could not confirm, newest first, and
    /// refuse with `input_unsafe` while any stays unconfirmed. An input already up is
    /// settled without posting. An ambiguous release is never resent: another client
    /// may hold that input now. These posts belong to the earlier action and are not
    /// counted.
    pub fn settle(&self) -> Result<(), ProtocolError> {
        if self.state.press_unconfirmed.load(Ordering::SeqCst) {
            if let Some((journal, _)) = self.journal.borrow().as_ref() {
                return Err(journal_error(journal.recovery("The original connection may still have a press queued. Manual recovery required.")));
            }
            return Err(journal_error("An X11 press remains unconfirmed".into()));
        }
        let pending = self.state.owing().debt.clone();
        if pending.is_empty() {
            if self
                .journal
                .borrow()
                .as_ref()
                .is_some_and(|(journal, _)| !journal.releases().is_empty())
            {
                self.sync_journal()?;
            }
            return Ok(());
        }
        // Legacy records may not yet be non-replayable. Only update them before the
        // loop when no already-safe release could be stranded by that write.
        if !pending.is_empty()
            && pending
                .iter()
                .all(|owed| !self.release_record_is_ready(*owed))
        {
            self.sync_journal()?;
        }
        let mut failure = None;
        let mut ready = Vec::new();
        for owed in pending.into_iter().rev() {
            if self.release_record_is_ready(owed) {
                ready.push(owed);
            } else {
                failure.get_or_insert_with(|| {
                    journal_error("Release lacks a durable non-replayable record".into())
                });
            }
        }
        self.journal_update_pending();
        for owed in ready {
            let left = match catch_unwind(AssertUnwindSafe(|| self.settle_one(owed)))
                // A panic mid-post leaves its delivery unknown.
                .unwrap_or(Ok(Some(owed.unknown())))
            {
                Ok(left) => left,
                Err(error) => {
                    failure.get_or_insert(error);
                    continue;
                }
            };
            self.state.resolve(owed, left);
        }
        if let Err(error) = self.sync_journal() {
            failure.get_or_insert(error);
        }
        if let Some(error) = failure {
            return Err(error);
        }
        let names = self.state.unconfirmed_releases();
        if names.is_empty() {
            return Ok(());
        }
        if let Some((journal, _)) = self.journal.borrow().as_ref() {
            return Err(journal_error(
                journal.recovery("Release delivery could not be confirmed."),
            ));
        }
        Err(err(
            format!(
                "Refusing physical input: the release of {} is unconfirmed and it may still be held. Release it, then retry.",
                names.join(", ")
            ),
            ErrorCode::InputUnsafe,
        ))
    }
    /// Settle one owed release; returns it again while it stays owed.
    fn settle_one(&self, owed: Owed) -> Result<Option<Owed>, ProtocolError> {
        Ok(match self.sink.is_down(owed.button(), owed.detail) {
            Ok(Some(false)) => None,
            // Down, or unobservable: only a confirmed release post settles it.
            Ok(Some(true) | None) if !owed.ambiguous => {
                // Delivery-unknown in the shared debt from submission on: a caller that
                // stops waiting now, e.g. an exit, must never see it as resendable.
                self.state.resolve(owed, Some(owed.unknown()));
                if self
                    .exit_limit
                    .is_some_and(|(start, limit)| start.elapsed() >= limit)
                {
                    return Ok(Some(owed.unknown()));
                }
                let left = owed.after_post(&self.sink.post(owed.event, owed.detail, 0, 0));
                // Don't restore resend eligibility during exit settlement: the
                // exit waiter may have timed out before the post returned.
                if self.exit_limit.is_some() {
                    left.map(Owed::unknown)
                } else {
                    left
                }
            }
            Ok(Some(true) | None) | Err(_) => Some(owed),
        })
    }
    /// Pointer actions check their point up front, then recheck it before the motion
    /// and before every button press: a point can become covered while the same
    /// window stays active.
    pub fn move_pointer(&self, x: i32, y: i32) -> Result<(), ProtocolError> {
        self.fake_at(MOTION_NOTIFY_EVENT, 0, x, y)
    }
    pub fn click(&self, x: i32, y: i32, button: &str, count: u64) -> Result<(), ProtocolError> {
        let b = button_detail(button)?;
        self.preflight_point(x, y)?;
        self.fake_at(MOTION_NOTIFY_EVENT, 0, x, y)?;
        let mut held = Held::new(self);
        for _ in 0..count.clamp(1, 3) {
            held.tap_at(b, (x, y))?;
        }
        Ok(())
    }
    /// Scroll by `dx`/`dy` pixels, positive right and down, as one press per wheel click.
    /// Returns the wheel data posted, 120 per click, positive right and up.
    pub fn scroll(&self, x: i32, y: i32, dx: f64, dy: f64) -> Result<(i32, i32), ProtocolError> {
        let (right, down) = (wheel_clicks(dx), wheel_clicks(dy));
        self.preflight_point(x, y)?;
        self.fake_at(MOTION_NOTIFY_EVENT, 0, x, y)?;
        let mut held = Held::new(self);
        for _ in 0..down.unsigned_abs() {
            held.tap_at(if down < 0 { 4 } else { 5 }, (x, y))?;
        }
        for _ in 0..right.unsigned_abs() {
            held.tap_at(if right < 0 { 6 } else { 7 }, (x, y))?;
        }
        Ok((right * WHEEL_DATA_PER_CLICK, -down * WHEEL_DATA_PER_CLICK))
    }
    /// Validate the whole path up front, then recheck the start before the motion and
    /// the press, and each destination before its motion.
    pub fn drag(&self, path: &[(i32, i32)], button: &str) -> Result<(), ProtocolError> {
        if path.len() < 2 {
            return Err(invalid("drag requires at least two points"));
        }
        let b = button_detail(button)?;
        for &(x, y) in path {
            self.preflight_point(x, y)?;
        }
        self.fake_at(MOTION_NOTIFY_EVENT, 0, path[0].0, path[0].1)?;
        let mut held = Held::new(self);
        held.press_at(b, path[0])?;
        for &(x, y) in &path[1..] {
            self.fake_at(MOTION_NOTIFY_EVENT, 0, x, y)?;
        }
        held.release()
    }
    pub fn type_text(&self, text: &str) -> Result<(), ProtocolError> {
        // Reject unsupported characters before the first post, not midway through.
        let keys = text
            .chars()
            .map(|ch| {
                char_keysym(ch)
                    .ok_or_else(|| invalid(format!("Unsupported XTEST character {ch:?}")))
            })
            .collect::<Result<Vec<_>, _>>()?;
        let mut held = Held::new(self);
        for (sym, shift) in keys {
            if shift {
                held.press(
                    KEY_PRESS_EVENT,
                    KEY_RELEASE_EVENT,
                    self.key_code(SHIFT_KEYSYM)?,
                )?;
            }
            if shift {
                held.press(KEY_PRESS_EVENT, KEY_RELEASE_EVENT, self.key_code(sym)?)?;
                held.release_all()?;
            } else {
                held.tap(KEY_PRESS_EVENT, KEY_RELEASE_EVENT, self.key_code(sym)?)?;
            }
        }
        Ok(())
    }
    pub fn keypress(&self, names: &[&str]) -> Result<(), ProtocolError> {
        if names.is_empty() {
            return Err(invalid("keypress requires keys"));
        }
        let syms = names
            .iter()
            .map(|n| named_keysym(n).ok_or_else(|| invalid(format!("Unsupported key '{n}'"))))
            .collect::<Result<Vec<_>, _>>()?;
        if (1..syms.len()).any(|i| syms[..i].contains(&syms[i])) {
            return Err(invalid("keypress repeats a key within one chord"));
        }
        let mut held = Held::new(self);
        for &s in &syms {
            held.press(KEY_PRESS_EVENT, KEY_RELEASE_EVENT, self.key_code(s)?)?;
        }
        held.release_all()
    }
    /// Refuse new effects after a journal failure, or if the locked slot cannot stage a
    /// record. The slot is probed once per action, not per unit.
    fn check_journal_for_effect(&self) -> Result<(), ProtocolError> {
        let journal = self.journal.borrow();
        let journal = journal.as_ref().map(|(journal, _)| journal);
        if self.probed.get() {
            return self.state.admit_journal(None);
        }
        self.state.admit_journal(journal)?;
        self.probed.set(journal.is_some());
        Ok(())
    }
    /// Probe the slot again, e.g. after a blocking preparation that ran between the open
    /// and a one-off activation: one more probe per action, never per unit.
    fn reprobe_journal_for_effect(&self) -> Result<(), ProtocolError> {
        self.probed.set(false);
        self.check_journal_for_effect()
    }
    /// Refuse after a journal failure without any filesystem work: for an effect that
    /// owes no release and so changes no record, e.g. a pointer motion.
    fn check_journal_failure(&self) -> Result<(), ProtocolError> {
        self.state.admit_journal(None)
    }
    /// Refuse once shutdown began, or while an earlier release is unconfirmed, then
    /// recheck the live target. Runs before every unit.
    fn admit(&self) -> Result<(), ProtocolError> {
        self.check_journal_for_effect()?;
        self.admit_without_journal()
    }
    /// Check target and shutdown without probing the filesystem for an owed release.
    fn admit_without_journal(&self) -> Result<(), ProtocolError> {
        if self.state.is_cancelled() {
            return Err(err(
                "Helper is shutting down; physical input stopped",
                ErrorCode::Cancelled,
            ));
        }
        if let Some(refusal) = self.state.refusal() {
            return Err(refusal);
        }
        self.sink.admit()
    }
    fn preflight_point(&self, x: i32, y: i32) -> Result<(), ProtocolError> {
        self.admit()?;
        self.sink.admit_point(x, y)
    }
    /// Refuse once the request deadline passed, by the sink's clock.
    fn admit_deadline(&self) -> Result<(), ProtocolError> {
        admit_by(self.deadline, self.sink.now())
    }
    fn key_code(&self, sym: u32) -> Result<Keycode, ProtocolError> {
        self.sink
            .keycode(sym)?
            .ok_or_else(|| invalid(format!("No keycode for keysym 0x{sym:x}")))
    }
    /// Admit the target and the point, then post one event unless the deadline passed
    /// during those blocking reads.
    fn fake_at(&self, event: u8, detail: u8, x: i32, y: i32) -> Result<(), ProtocolError> {
        self.check_journal_failure()?;
        self.admit_without_journal()?;
        self.sink.admit_point(x, y)?;
        if self.state.is_cancelled() {
            return Err(err(
                "Helper is shutting down; physical input stopped",
                ErrorCode::Cancelled,
            ));
        }
        self.admit_deadline()?;
        self.post(event, detail, x, y)
    }
    fn post(&self, event: u8, detail: u8, x: i32, y: i32) -> Result<(), ProtocolError> {
        self.post_checked(event, detail, x, y)
            .map_err(PostFailure::into_error)
    }
    /// Post one event without admission and account for it: a confirmed post counts,
    /// an unconfirmed one marks delivery uncertain.
    fn post_checked(&self, event: u8, detail: u8, x: i32, y: i32) -> Result<(), PostFailure> {
        let result = self.sink.post(event, detail, x, y);
        match &result {
            Ok(()) => self.delivered.set(self.delivered.get() + 1),
            Err(PostFailure::Uncertain(_)) => self.uncertain.set(true),
            Err(PostFailure::Rejected(_)) => {}
        }
        result
    }
    /// Release `owed` during cleanup. Returns it again when the release stays
    /// unconfirmed. An ambiguous release is settled by observing the input up, never
    /// resent.
    fn release_owed(&self, owed: Owed) -> Option<Owed> {
        if owed.ambiguous {
            return match self.sink.is_down(owed.button(), owed.detail) {
                Ok(Some(false)) => None,
                Ok(Some(true) | None) | Err(_) => Some(owed),
            };
        }
        if !self.release_record_is_ready(owed) {
            *self.cleanup_error.borrow_mut() = Some(journal_error(
                "Release lacks a durable non-replayable record".into(),
            ));
            return Some(owed);
        }
        // Another held release may sync the full snapshot before hand_over runs.
        self.mark_held_unknown(owed);
        owed.after_post(&self.post_checked(owed.event, owed.detail, 0, 0))
    }
}

/// Screen pixels one wheel click stands for.
const PIXELS_PER_WHEEL_CLICK: f64 = 100.0;
/// The most pixels one scroll axis takes: 100 clicks.
const MAX_SCROLL_PIXELS: f64 = 10_000.0;
/// `WHEEL_DELTA`, the unit `evidence.postedWheel` shares with the Windows helper.
const WHEEL_DATA_PER_CLICK: i32 = 120;

/// Signed wheel clicks for a scroll delta in pixels: clamped, rounded to nearest with halves
/// away from zero, and at least one for a nonzero delta. A non-finite delta is zero.
fn wheel_clicks(pixels: f64) -> i32 {
    if !pixels.is_finite() || pixels == 0.0 {
        return 0;
    }
    let clicks = (pixels.abs().min(MAX_SCROLL_PIXELS) / PIXELS_PER_WHEEL_CLICK)
        .round()
        .max(1.0);
    clicks.copysign(pixels) as i32
}

const SHIFT_KEYSYM: u32 = 0xffe1;

/// Keys and buttons pressed and not yet released. Dropping it attempts every owed
/// release, newest first, without admission, each isolated by `catch_unwind` so a
/// panicking release cannot skip the rest. Releases it cannot confirm become
/// helper-wide debt that blocks further physical input until a later request
/// confirms them. Nothing runs under `panic = "abort"` or `SIGKILL`.
struct Held<'a, S: InputSink> {
    input: &'a Input<S>,
    owed: Vec<Owed>,
}
impl<'a, S: InputSink> Held<'a, S> {
    fn new(input: &'a Input<S>) -> Self {
        Self {
            input,
            owed: Vec::new(),
        }
    }
    /// Refuse an input that is already down, since its release would end another
    /// client's hold, then admit and press. An input whose state cannot be observed is
    /// pressed. A rejected press is not owed; an uncertain one is, because the server
    /// may have executed it.
    fn press(&mut self, press: u8, release: u8, detail: u8) -> Result<(), ProtocolError> {
        let input = self.input;
        self.press_admitted(press, release, detail, || input.admit_without_journal())
    }
    /// Press pointer button `detail`, admitting the target and `point` at effect.
    fn press_at(&mut self, detail: u8, (x, y): (i32, i32)) -> Result<(), ProtocolError> {
        let input = self.input;
        self.press_admitted(BUTTON_PRESS_EVENT, BUTTON_RELEASE_EVENT, detail, || {
            input.admit_without_journal()?;
            input.sink.admit_point(x, y)
        })
    }
    fn press_admitted(
        &mut self,
        press: u8,
        release: u8,
        detail: u8,
        admit: impl Fn() -> Result<(), ProtocolError>,
    ) -> Result<(), ProtocolError> {
        let owed = Owed {
            event: release,
            detail,
            ambiguous: false,
        };
        // Target, shutdown and deadline: all that can change while blocked on a read or
        // on the disk. Neither check touches the journal directory.
        let admit_effect = || {
            admit()?;
            if self.input.state.is_cancelled() {
                return Err(err(
                    "Helper is shutting down; physical input stopped",
                    ErrorCode::Cancelled,
                ));
            }
            self.input.admit_deadline()
        };
        self.input.check_journal_for_effect()?;
        if self
            .input
            .sink
            .is_down(release == BUTTON_RELEASE_EVENT, detail)?
            == Some(true)
        {
            return Err(journal_error(format!(
                "Refusing to press {}: it is already held",
                owed.describe()
            )));
        }
        admit_effect()?;
        self.input.state.hold(owed);
        if let Err(error) = self.input.sync_journal() {
            self.input.state.unhold(owed);
            return Err(error);
        }
        // Re-admit after the disk write, which may have blocked across shutdown or
        // a focus or occlusion change. No press has run if this check fails. The
        // publish just validated its destination and staged a record, so the
        // directory needs no second probe.
        if self.input.journal.borrow().is_some() {
            if let Err(error) = admit_effect() {
                self.input.update_owing(|state| state.unhold(owed))?;
                return Err(error);
            }
        }
        self.owed.push(owed);
        // A lost ack can mean the request is still queued on this connection.
        // Do not settle on a different connection, even if it reports the input up.
        let journaled = self.input.journal.borrow().is_some();
        if journaled {
            self.input
                .state
                .press_unconfirmed
                .store(true, Ordering::SeqCst);
        }
        let result = self.input.post_checked(press, detail, 0, 0);
        if journaled && !matches!(result, Err(PostFailure::Uncertain(_))) {
            self.input
                .state
                .press_unconfirmed
                .store(false, Ordering::SeqCst);
        }
        match result {
            Err(PostFailure::Rejected(error)) => {
                self.owed.pop();
                self.input.update_owing(|state| state.unhold(owed))?;
                Err(error)
            }
            result => result.map_err(PostFailure::into_error),
        }
    }
    /// Admit and release the newest owed input; a no-op when nothing is held. Sequences
    /// release in reverse press order, so the newest is always the one to release. It
    /// stays owed until the post confirms, and is ambiguous from submission until the
    /// sink definitely rejects it.
    fn release(&mut self) -> Result<(), ProtocolError> {
        self.input.journal_update_pending();
        self.release_one()?;
        self.input.sync_journal()
    }
    /// Submit all owed releases before persisting the resulting snapshot.
    fn release_all(&mut self) -> Result<(), ProtocolError> {
        self.input.journal_update_pending();
        while !self.owed.is_empty() {
            self.release_one()?;
        }
        self.input.sync_journal()
    }
    /// Submit one release and update in-memory state; callers persist after the batch.
    fn release_one(&mut self) -> Result<(), ProtocolError> {
        let Some(&owed) = self.owed.last() else {
            return Ok(());
        };
        // An owed release is cleanup, not a new effect: never run a blocking write probe here.
        self.input.admit_without_journal()?;
        if !self.input.release_record_is_ready(owed) {
            return Err(journal_error(
                "Release lacks a durable non-replayable record".into(),
            ));
        }
        if self.input.journal.borrow().is_some() {
            self.input.admit_without_journal()?;
        }
        // Ambiguous from submission on: a panic inside the sink must not leave it
        // looking unsent, or cleanup would release it a second time.
        if let Some(last) = self.owed.last_mut() {
            last.ambiguous = true;
        }
        self.input.mark_held_unknown(owed);
        match self.input.post_checked(owed.event, owed.detail, 0, 0) {
            Ok(()) => {
                self.owed.pop();
                self.input.state.unhold(owed);
                Ok(())
            }
            Err(PostFailure::Rejected(error)) => {
                // A definite rejection had no effect: the release may be sent again.
                if let Some(last) = self.owed.last_mut() {
                    last.ambiguous = false;
                }
                Err(error)
            }
            Err(PostFailure::Uncertain(error)) => Err(error),
        }
    }
    fn tap(&mut self, press: u8, release: u8, detail: u8) -> Result<(), ProtocolError> {
        self.press(press, release, detail)?;
        self.release()
    }
    fn tap_at(&mut self, detail: u8, point: (i32, i32)) -> Result<(), ProtocolError> {
        self.press_at(detail, point)?;
        self.release()
    }
}
impl<S: InputSink> Drop for Held<'_, S> {
    fn drop(&mut self) {
        let mut unconfirmed = Vec::new();
        let mut released = Vec::new();
        let mut press_unconfirmed = self.input.state.press_unconfirmed.load(Ordering::SeqCst);
        while let Some(owed) = self.owed.pop() {
            let input = self.input;
            let left = if std::mem::take(&mut press_unconfirmed) {
                // The most recent press may still be queued. Preserve its debt.
                Some(owed.unknown())
            } else {
                catch_unwind(AssertUnwindSafe(|| input.release_owed(owed)))
                    // A panic mid-post leaves its delivery unknown.
                    .unwrap_or(Some(owed.unknown()))
            };
            unconfirmed.extend(left);
            released.push(owed);
        }
        unconfirmed.reverse();
        if let Err(error) = self
            .input
            .update_owing(|state| state.hand_over(unconfirmed, released))
        {
            self.input.cleanup_error.borrow_mut().get_or_insert(error);
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FocusPlan {
    Confirm,
    ActivateAndConfirm,
}

fn focus_plan(policy: PhysicalPolicy, active: bool) -> Result<FocusPlan, ProtocolError> {
    match policy {
        PhysicalPolicy::Foreground => Ok(FocusPlan::ActivateAndConfirm),
        PhysicalPolicy::Default if active => Ok(FocusPlan::Confirm),
        PhysicalPolicy::Default => Err(err(
            "Default policy requires the owning X11 window to already be active",
            ErrorCode::ForegroundRequired,
        )),
        PhysicalPolicy::AxOnly | PhysicalPolicy::Background => {
            policy.require_physical(SessionKind::X11)?;
            unreachable!()
        }
    }
}
fn prepare_focus(
    c: &RustConnection,
    root: Window,
    target: Window,
    policy: PhysicalPolicy,
    state: &InputState,
    deadline: Option<Instant>,
    check: impl FnOnce() -> Result<(), ProtocolError>,
) -> Result<(), ProtocolError> {
    let plan = focus_plan(policy, active_window(c, root)? == Some(target))?;
    if plan == FocusPlan::ActivateAndConfirm {
        request_active_window(c, root, target, state, deadline, check)?;
    }
    for _ in 0..20 {
        if active_window(c, root)? == Some(target) {
            return Ok(());
        }
        if plan == FocusPlan::Confirm {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    Err(err(
        "Window manager did not activate the owning X11 window; refusing XTEST delivery",
        ErrorCode::ForegroundRequired,
    ))
}
fn validate_target(c: &RustConnection, root: Window, target: Window) -> Result<(), ProtocolError> {
    validate_target_with(c, root, target, &NetAtoms::new(c)?)
}
fn validate_target_with(
    c: &RustConnection,
    root: Window,
    target: Window,
    atoms: &NetAtoms,
) -> Result<(), ProtocolError> {
    if target == 0 || target == root {
        return Err(err(
            "XTEST requires a specific owning X11 window",
            ErrorCode::CoordinateBlocked,
        ));
    }
    let attributes = c
        .get_window_attributes(target)
        .map_err(xerr)?
        .reply()
        .map_err(|_| {
            err(
                "Owning X11 window no longer exists",
                ErrorCode::TargetNotFound,
            )
        })?;
    let geometry = c.get_geometry(target).map_err(xerr)?.reply().map_err(|_| {
        err(
            "Owning X11 window has no usable geometry",
            ErrorCode::CoordinateBlocked,
        )
    })?;
    if attributes.map_state != MapState::VIEWABLE
        || geometry.width == 0
        || geometry.height == 0
        || property32(c, target, atoms.state, AtomEnum::ATOM.into())?.contains(&atoms.hidden)
    {
        return Err(err(
            "Owning X11 window is not mapped and visible",
            ErrorCode::CoordinateBlocked,
        ));
    }
    Ok(())
}
fn active_window(c: &RustConnection, root: Window) -> Result<Option<Window>, ProtocolError> {
    active_window_with(c, root, intern(c, "_NET_ACTIVE_WINDOW")?)
}
fn active_window_with(
    c: &RustConnection,
    root: Window,
    atom: Atom,
) -> Result<Option<Window>, ProtocolError> {
    Ok(property32(c, root, atom, AtomEnum::WINDOW.into())?
        .first()
        .copied())
}
fn request_active_window(
    c: &RustConnection,
    root: Window,
    target: Window,
    state: &InputState,
    deadline: Option<Instant>,
    check: impl FnOnce() -> Result<(), ProtocolError>,
) -> Result<(), ProtocolError> {
    activate_checked(
        state,
        deadline,
        || intern(c, "_NET_ACTIVE_WINDOW"),
        check,
        |atom| send_focus(c, root, target, atom, state, deadline),
    )
}
fn windows_related(c: &RustConnection, hit: Window, target: Window) -> Result<bool, ProtocolError> {
    fn ancestors(c: &RustConnection, mut w: Window) -> Result<Vec<Window>, ProtocolError> {
        let mut out = vec![w];
        for _ in 0..64 {
            let tree = c.query_tree(w).map_err(xerr)?.reply().map_err(xerr)?;
            if tree.parent == 0 || tree.parent == w {
                break;
            }
            w = tree.parent;
            out.push(w);
        }
        Ok(out)
    }
    Ok(ancestors(c, hit)?.contains(&target) || ancestors(c, target)?.contains(&hit))
}
fn clamp_i16(value: i32) -> i16 {
    value.clamp(i16::MIN.into(), i16::MAX.into()) as i16
}

fn button_detail(b: &str) -> Result<u8, ProtocolError> {
    match b {
        "left" => Ok(ButtonIndex::M1.into()),
        "middle" => Ok(ButtonIndex::M2.into()),
        "right" => Ok(ButtonIndex::M3.into()),
        _ => Err(invalid(format!("Unsupported mouse button '{b}'"))),
    }
}
fn char_keysym(c: char) -> Option<(u32, bool)> {
    if c == '\n' {
        return Some((0xff0d, false));
    }
    if c == '\t' {
        return Some((0xff09, false));
    }
    if c == ' ' || c.is_ascii_lowercase() || c.is_ascii_digit() {
        return Some((c as u32, false));
    }
    if c.is_ascii_uppercase() {
        return Some((c.to_ascii_lowercase() as u32, true));
    }
    let shifted = "~!@#$%^&*()_+{}|:\"<>?";
    let base = "`1234567890-=[]\\;',./";
    shifted
        .chars()
        .position(|v| v == c)
        .and_then(|i| base.chars().nth(i))
        .map(|v| (v as u32, true))
}
fn named_keysym(n: &str) -> Option<u32> {
    match n.to_ascii_lowercase().as_str() {
        "enter" | "return" => Some(0xff0d),
        "tab" => Some(0xff09),
        "escape" | "esc" => Some(0xff1b),
        "backspace" => Some(0xff08),
        "delete" => Some(0xffff),
        "space" => Some(0x20),
        "left" => Some(0xff51),
        "up" => Some(0xff52),
        "right" => Some(0xff53),
        "down" => Some(0xff54),
        "home" => Some(0xff50),
        "end" => Some(0xff57),
        "pageup" => Some(0xff55),
        "pagedown" => Some(0xff56),
        "ctrl" | "control" => Some(0xffe3),
        "shift" => Some(0xffe1),
        "alt" | "option" => Some(0xffe9),
        "meta" | "super" | "cmd" | "command" => Some(0xffeb),
        v if v.len() == 1 => v.chars().next().map(|c| c as u32),
        v if v.starts_with('f') => v[1..]
            .parse::<u32>()
            .ok()
            .filter(|n| (1..=35).contains(n))
            .map(|n| 0xffbd + n),
        _ => None,
    }
}

struct Atoms {
    clients: Atom,
    stacking: Atom,
    active: Atom,
    pid: Atom,
    name: Atom,
    state: Atom,
    hidden: Atom,
    utf8: Atom,
    wm_state: Atom,
}
impl Atoms {
    fn new(c: &impl Connection) -> Result<Self, ProtocolError> {
        Ok(Self {
            clients: intern(c, "_NET_CLIENT_LIST")?,
            stacking: intern(c, "_NET_CLIENT_LIST_STACKING")?,
            active: intern(c, "_NET_ACTIVE_WINDOW")?,
            pid: intern(c, "_NET_WM_PID")?,
            name: intern(c, "_NET_WM_NAME")?,
            state: intern(c, "_NET_WM_STATE")?,
            hidden: intern(c, "_NET_WM_STATE_HIDDEN")?,
            utf8: intern(c, "UTF8_STRING")?,
            wm_state: intern(c, "WM_STATE")?,
        })
    }
}
/// The atoms a target recheck reads, interned once per XTEST connection.
struct NetAtoms {
    active: Atom,
    state: Atom,
    hidden: Atom,
}
impl NetAtoms {
    fn new(c: &impl Connection) -> Result<Self, ProtocolError> {
        Ok(Self {
            active: intern(c, "_NET_ACTIVE_WINDOW")?,
            state: intern(c, "_NET_WM_STATE")?,
            hidden: intern(c, "_NET_WM_STATE_HIDDEN")?,
        })
    }
}
/// Connect and negotiate XTEST, returning the connection and its root window.
fn connect_xtest() -> Result<(RustConnection, Window), ProtocolError> {
    let (conn, screen) = connect()?;
    let root = conn.setup().roots[screen].root;
    xtest::get_version(&conn, 2, 2)
        .map_err(xerr)?
        .reply()
        .map_err(|e| {
            err(
                format!("XTEST unavailable: {e}"),
                ErrorCode::CapabilityDeferred,
            )
        })?;
    Ok((conn, root))
}
fn live_binding(conn: &RustConnection) -> Result<Binding, ProtocolError> {
    Ok(Binding {
        server_id: server_id_of(conn)?,
        session_id: std::env::var("XDG_SESSION_ID")
            .ok()
            .filter(|id| !id.is_empty() && id.chars().all(|ch| ch.is_ascii_graphic())),
        boot_id: release_journal::read_boot_id_from(std::path::Path::new("/proc"))
            .map_err(journal_error)?,
    })
}

/// Read or initialize the per-X-server-instance token on screen 0's root window.
fn server_id_of(conn: &RustConnection) -> Result<String, ProtocolError> {
    let root0 = conn
        .setup()
        .roots
        .first()
        .ok_or_else(|| err("X11 screen 0 is missing", ErrorCode::CapabilityDeferred))?
        .root;
    let atom = intern(conn, SERVER_ID_ATOM)?;
    let utf8 = intern(conn, "UTF8_STRING")?;
    if let Some(existing) = read_server_id(conn, root0, atom, utf8)? {
        return Ok(existing);
    }
    // Only grab during first initialization. Different home directories do not
    // share the filesystem lock but must agree on the server token.
    conn.grab_server().map_err(xerr)?.check().map_err(xerr)?;
    let result = (|| {
        if let Some(existing) = read_server_id(conn, root0, atom, utf8)? {
            return Ok(existing);
        }
        let fresh = random_hex_128();
        conn.change_property(
            PropMode::REPLACE,
            root0,
            atom,
            utf8,
            8,
            fresh.len() as u32,
            fresh.as_bytes(),
        )
        .map_err(xerr)?
        .check()
        .map_err(xerr)?;
        Ok(fresh)
    })();
    conn.ungrab_server().map_err(xerr)?.check().map_err(xerr)?;
    result
}
fn read_server_id(
    conn: &impl Connection,
    root0: Window,
    atom: Atom,
    utf8: Atom,
) -> Result<Option<String>, ProtocolError> {
    let reply = conn
        .get_property(false, root0, atom, utf8, 0, 64)
        .map_err(xerr)?
        .reply()
        .map_err(xerr)?;
    if reply.type_ == x11rb::NONE {
        return Ok(None);
    }
    if reply.type_ != utf8 || reply.format != 8 || reply.bytes_after != 0 {
        return Err(err(
            "X11 _PI_COMPUTER_USE_SERVER_ID on root window is malformed",
            ErrorCode::InternalError,
        ));
    }
    let id = std::str::from_utf8(&reply.value)
        .ok()
        .filter(|text| {
            !text.is_empty() && text.len() <= 128 && text.chars().all(|ch| ch.is_ascii_graphic())
        })
        .ok_or_else(|| {
            err(
                "X11 _PI_COMPUTER_USE_SERVER_ID on root window is invalid",
                ErrorCode::InternalError,
            )
        })?;
    Ok(Some(id.to_owned()))
}
fn connect() -> Result<(RustConnection, usize), ProtocolError> {
    x11rb::connect(None).map_err(|e| {
        err(
            format!("X11 unavailable: {e}"),
            ErrorCode::CapabilityDeferred,
        )
    })
}
fn intern(c: &impl Connection, n: &str) -> Result<Atom, ProtocolError> {
    c.intern_atom(false, n.as_bytes())
        .map_err(xerr)?
        .reply()
        .map(|r| r.atom)
        .map_err(xerr)
}
/// A 32-bit property's values; empty only when the window lacks it (a reply of type `None`).
/// A failed request, or a present value of another type or format or not read whole, is an
/// error, never an empty value: e.g. an unreadable `_NET_WM_PID` read as absent would leave
/// its window unpaired and its root admitted on its executable alone (#1311).
fn property32(c: &impl Connection, w: Window, p: Atom, t: Atom) -> Result<Vec<u32>, ProtocolError> {
    let reply = c
        .get_property(false, w, p, t, 0, u32::MAX)
        .map_err(xerr)?
        .reply()
        .map_err(xerr)?;
    if reply.type_ == x11rb::NONE {
        return Ok(Vec::new());
    }
    let unread = || {
        err(
            format!("X11 property {p} of window {w} is not a complete 32-bit value of type {t}"),
            ErrorCode::InternalError,
        )
    };
    if reply.type_ != t || reply.bytes_after != 0 {
        return Err(unread());
    }
    reply.value32().map(Iterator::collect).ok_or_else(unread)
}
/// `_NET_WM_NAME`, else `WM_NAME`; empty when the window has neither. A failed request is
/// an error: the title ranks the window's pairing.
fn title(c: &impl Connection, w: Window, a: &Atoms) -> Result<String, ProtocolError> {
    let utf = c
        .get_property(false, w, a.name, a.utf8, 0, 4096)
        .map_err(xerr)?
        .reply()
        .map_err(xerr)?;
    if let Some(utf) = String::from_utf8(utf.value).ok().filter(|t| !t.is_empty()) {
        return Ok(utf);
    }
    let name = c
        .get_property(false, w, AtomEnum::WM_NAME, AtomEnum::STRING, 0, 4096)
        .map_err(xerr)?
        .reply()
        .map_err(xerr)?;
    Ok(String::from_utf8_lossy(&name.value).into_owned())
}
fn err(m: impl Into<String>, code: ErrorCode) -> ProtocolError {
    ProtocolError::new(m, code)
}
fn invalid(m: impl Into<String>) -> ProtocolError {
    err(m, ErrorCode::InvalidRequest)
}
fn xerr(e: impl std::fmt::Display) -> ProtocolError {
    err(format!("X11 request failed: {e}"), ErrorCode::InternalError)
}
fn capture_err(e: impl std::fmt::Display) -> ProtocolError {
    err(
        format!("PNG encoding failed: {e}"),
        ErrorCode::CaptureFailed,
    )
}

#[cfg(test)]
mod tests {
    use super::release_journal::private_home;
    use super::*;
    use crate::testing::RecordingSink;
    use std::cell::RefCell;
    use std::io::Cursor;

    #[derive(Debug, PartialEq)]
    enum CaptureCall {
        Dimensions(Window),
        NamePixmap(Window),
        ReadImage(Drawable, u16, u16),
        ReleasePixmap(Drawable),
    }

    struct CaptureFixture {
        calls: RefCell<Vec<CaptureCall>>,
        size: (u16, u16),
        pixmap: Option<Drawable>,
        order: ImageOrder,
        image: GetImageReply,
    }

    impl CaptureSource for CaptureFixture {
        fn dimensions(&self, window: Window) -> Result<(u16, u16), ProtocolError> {
            self.calls
                .borrow_mut()
                .push(CaptureCall::Dimensions(window));
            Ok(self.size)
        }

        fn name_pixmap(&self, window: Window) -> Result<Option<Drawable>, ProtocolError> {
            self.calls
                .borrow_mut()
                .push(CaptureCall::NamePixmap(window));
            Ok(self.pixmap)
        }

        fn read_image(
            &self,
            drawable: Drawable,
            w: u16,
            h: u16,
        ) -> Result<GetImageReply, ProtocolError> {
            self.calls
                .borrow_mut()
                .push(CaptureCall::ReadImage(drawable, w, h));
            Ok(self.image.clone())
        }

        fn release_pixmap(&self, pixmap: Drawable) {
            self.calls
                .borrow_mut()
                .push(CaptureCall::ReleasePixmap(pixmap));
        }

        fn image_order(&self) -> ImageOrder {
            self.order
        }
    }

    #[test]
    fn capture_selects_drawable_and_encodes_the_requested_pixels() {
        use CaptureCall::{Dimensions, NamePixmap, ReadImage, ReleasePixmap};
        for (pixmap, order, data) in [
            (
                Some(32),
                ImageOrder::LSB_FIRST,
                vec![30, 20, 10, 0, 60, 50, 40, 0],
            ),
            (
                None,
                ImageOrder::MSB_FIRST,
                vec![0, 10, 20, 30, 0, 40, 50, 60],
            ),
        ] {
            let fixture = CaptureFixture {
                calls: RefCell::default(),
                size: (2, 1),
                pixmap,
                order,
                image: GetImageReply {
                    depth: 24,
                    sequence: 0,
                    visual: 0,
                    data,
                },
            };
            let capture = capture_with(&fixture, 17, Some(1)).unwrap();
            let mut calls = vec![
                Dimensions(17),
                NamePixmap(17),
                ReadImage(pixmap.unwrap_or(17), 2, 1),
            ];
            if let Some(drawable) = pixmap {
                calls.push(ReleasePixmap(drawable));
                assert_eq!(capture.source, "xcomposite");
                assert!(capture.warnings.is_empty());
            } else {
                assert_eq!(capture.source, "get_image");
                assert_eq!(capture.warnings, ["XComposite unavailable; GetImage fallback may contain stale or obscured pixels"]);
            }
            assert_eq!(fixture.calls.into_inner(), calls);
            assert_eq!((capture.width, capture.height), (1, 1));
            let encoded = base64::engine::general_purpose::STANDARD
                .decode(capture.png_base64)
                .unwrap();
            let mut png = png::Decoder::new(Cursor::new(encoded)).read_info().unwrap();
            let mut rgba = vec![0; png.output_buffer_size()];
            let output = png.next_frame(&mut rgba).unwrap();
            assert_eq!((output.width, output.height), (1, 1));
            assert_eq!(output.color_type, png::ColorType::Rgba);
            assert_eq!(rgba, [10, 20, 30, 255]);
        }

        for size in [(0, 64), (8193, 8192)] {
            let fixture = CaptureFixture {
                calls: RefCell::default(),
                size,
                pixmap: None,
                order: ImageOrder::LSB_FIRST,
                image: GetImageReply {
                    depth: 24,
                    sequence: 0,
                    visual: 0,
                    data: vec![],
                },
            };
            let error = capture_with(&fixture, 17, Some(1)).err().unwrap();
            assert_eq!(error.code, ErrorCode::CaptureFailed);
            assert!(error.message.contains("64MP limit"));
            assert_eq!(fixture.calls.into_inner(), [Dimensions(17)]);
        }
    }
    #[test]
    fn policy_guards() {
        // Strict headless is `foreground_required` in every session kind (#1298).
        for session in [
            SessionKind::X11,
            SessionKind::Wayland,
            SessionKind::Headless,
        ] {
            let error = PhysicalPolicy::AxOnly
                .require_physical(session)
                .unwrap_err();
            assert_eq!(error.code, ErrorCode::ForegroundRequired, "{session:?}");
            assert!(error.message.starts_with("ax_only"), "{}", error.message);
        }
        // Outside strict headless the session decides first.
        for policy in [PhysicalPolicy::Default, PhysicalPolicy::Background] {
            assert_eq!(
                policy
                    .require_physical(SessionKind::Wayland)
                    .unwrap_err()
                    .code,
                ErrorCode::CapabilityDeferred
            );
            assert_eq!(
                policy
                    .require_physical(SessionKind::Headless)
                    .unwrap_err()
                    .code,
                ErrorCode::CoordinateBlocked
            );
        }
        assert_eq!(
            PhysicalPolicy::Background
                .require_physical(SessionKind::X11)
                .unwrap_err()
                .code,
            ErrorCode::ForegroundRequired
        );
        assert!(PhysicalPolicy::Foreground
            .require_physical(SessionKind::X11)
            .is_ok());
        assert!(PhysicalPolicy::Default
            .require_physical(SessionKind::X11)
            .is_ok());
    }
    #[test]
    fn focus_does_not_send_after_shutdown() {
        // Shutdown begins while the atom lookup blocks: the request is never sent.
        let state = InputState::default();
        let sent = Cell::new(false);
        let result = activate_unless_cancelled(
            &state,
            None,
            || {
                state.cancel();
                Ok(())
            },
            |()| {
                sent.set(true);
                Ok(())
            },
        );
        assert_eq!(result.unwrap_err().code, ErrorCode::Cancelled);
        assert!(!sent.get(), "no _NET_ACTIVE_WINDOW after shutdown began");

        // Otherwise it is sent, and a failed preparation sends nothing.
        let state = InputState::default();
        activate_unless_cancelled(
            &state,
            None,
            || Ok(()),
            |()| {
                sent.set(true);
                Ok(())
            },
        )
        .unwrap();
        assert!(sent.replace(false));
        let failed = activate_unless_cancelled(
            &state,
            None,
            || Err::<(), _>(err("no atom", ErrorCode::InternalError)),
            |()| {
                sent.set(true);
                Ok(())
            },
        );
        assert_eq!(failed.unwrap_err().code, ErrorCode::InternalError);
        assert!(!sent.get());
    }

    #[test]
    fn focus_rechecks_shutdown_after_blocking_journal_probe() {
        let state = InputState::default();
        let sent = Cell::new(false);
        let result = activate_checked(
            &state,
            None,
            || Ok(()),
            || {
                state.cancel();
                Ok(())
            },
            |()| {
                sent.set(true);
                Ok(())
            },
        );
        assert_eq!(result.unwrap_err().code, ErrorCode::Cancelled);
        assert!(!sent.get());
    }

    #[test]
    fn focus_does_not_send_once_the_preparation_outlasts_the_deadline() {
        // The atom lookup blocks past the deadline: the request is never sent (#1341).
        let state = InputState::default();
        let sent = Cell::new(false);
        let deadline = Instant::now() + Duration::from_millis(20);
        let result = activate_unless_cancelled(
            &state,
            Some(deadline),
            || {
                std::thread::sleep(deadline.saturating_duration_since(Instant::now()));
                Ok(())
            },
            |()| {
                sent.set(true);
                Ok(())
            },
        );
        assert_eq!(result.unwrap_err().code, ErrorCode::InputDeadlineExpired);
        assert!(!sent.get(), "no _NET_ACTIVE_WINDOW past the deadline");
        // Before the deadline it is sent.
        activate_unless_cancelled(
            &state,
            Some(Instant::now() + Duration::from_secs(60)),
            || Ok(()),
            |()| {
                sent.set(true);
                Ok(())
            },
        )
        .unwrap();
        assert!(sent.get());
    }

    #[test]
    fn focus_policy_is_deterministic() {
        assert_eq!(
            focus_plan(PhysicalPolicy::Foreground, false).unwrap(),
            FocusPlan::ActivateAndConfirm
        );
        assert_eq!(
            focus_plan(PhysicalPolicy::Foreground, true).unwrap(),
            FocusPlan::ActivateAndConfirm
        );
        assert_eq!(
            focus_plan(PhysicalPolicy::Default, true).unwrap(),
            FocusPlan::Confirm
        );
        assert_eq!(
            focus_plan(PhysicalPolicy::Default, false).unwrap_err().code,
            ErrorCode::ForegroundRequired
        );
        assert_eq!(
            focus_plan(PhysicalPolicy::Background, true)
                .unwrap_err()
                .code,
            ErrorCode::ForegroundRequired
        );
    }
    #[test]
    fn coordinate_clamping_is_deterministic() {
        assert_eq!(clamp_i16(i32::MIN), i16::MIN);
        assert_eq!(clamp_i16(i32::MAX), i16::MAX);
        assert_eq!(clamp_i16(42), 42);
    }
    #[test]
    fn geometry_is_deterministic() {
        let a = Rect {
            x: 1,
            y: 2,
            width: 3,
            height: 4,
        };
        assert_eq!(distance(Some(&a), &a), 0);
        assert_eq!(distance(Some(&a), &Rect { x: 6, ..a.clone() }), 5);
    }
    #[test]
    fn key_protocol() {
        assert_eq!(named_keysym("Control"), Some(0xffe3));
        assert_eq!(named_keysym("F12"), Some(0xffc9));
        assert_eq!(char_keysym('A'), Some(('a' as u32, true)));
        assert_eq!(char_keysym('!'), Some(('1' as u32, true)));
        assert_eq!(char_keysym('é'), None);
    }
    #[test]
    fn bounded_capture_dimensions_preserve_aspect_ratio() {
        assert_eq!(scaled_dimensions(1920, 1080, Some(1000)), (1000, 563));
        assert_eq!(scaled_dimensions(800, 600, Some(1000)), (800, 600));
        assert_eq!(scaled_dimensions(1, 4000, Some(100)), (1, 100));
        assert_eq!(scaled_dimensions(4000, 1, Some(100)), (100, 1));
    }
    #[test]
    fn rgba_resize_is_bounded_and_deterministic() {
        let source = vec![1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16];
        assert_eq!(resize_rgba(&source, 2, 2, 1, 1), vec![1, 2, 3, 4]);
        assert_eq!(resize_rgba(&source, 2, 2, 2, 2), source);
    }
    /// `(kind, detail, admitted)` per recorded event, keycodes in first-use order from 8.
    fn trace(input: &Input<RecordingSink>) -> Vec<(&'static str, u8, bool)> {
        input
            .sink()
            .events()
            .iter()
            .map(|e| {
                let kind = match e.event {
                    KEY_PRESS_EVENT => "key+",
                    KEY_RELEASE_EVENT => "key-",
                    BUTTON_PRESS_EVENT => "button+",
                    BUTTON_RELEASE_EVENT => "button-",
                    _ => "move",
                };
                (kind, e.detail, e.admitted)
            })
            .collect()
    }

    #[test]
    fn completed_input_admits_every_event_and_counts_it() {
        let input = Input::with_sink(RecordingSink::default());
        input.click(5, 6, "left", 2).unwrap();
        assert_eq!(
            trace(&input),
            [
                ("move", 0, true),
                ("button+", 1, true),
                ("button-", 1, true),
                ("button+", 1, true),
                ("button-", 1, true),
            ]
        );
        assert_eq!(
            (input.sink().events()[0].x, input.sink().events()[0].y),
            (5, 6)
        );
        assert_eq!(input.delivered_units(), 5);
        let input = Input::with_sink(RecordingSink::default());
        input.type_text("aA").unwrap();
        input.keypress(&["control", "a"]).unwrap();
        input.move_pointer(1, 2).unwrap();
        assert_eq!(
            trace(&input),
            [
                ("key+", 8, true),
                ("key-", 8, true),
                ("key+", 9, true),
                ("key+", 8, true),
                ("key-", 8, true),
                ("key-", 9, true),
                ("key+", 10, true),
                ("key+", 8, true),
                ("key-", 8, true),
                ("key-", 10, true),
                ("move", 0, true),
            ]
        );
    }

    #[test]
    fn refusal_after_a_press_releases_owed_input_without_admission() {
        // Drag: three point preflights, the start motion and the press are admitted.
        let input = Input::with_sink(RecordingSink::default().refuse_admission_after(5));
        let error = input.drag(&[(1, 1), (2, 2), (3, 3)], "right").unwrap_err();
        assert_eq!(error.code, ErrorCode::ForegroundRequired);
        assert_eq!(
            trace(&input),
            [
                ("move", 0, true),
                ("button+", 3, true),
                ("button-", 3, false)
            ]
        );
        assert_eq!(input.delivered_units(), 3);

        // Chord refused before its third key: both held modifiers release, newest first.
        let input = Input::with_sink(RecordingSink::default().refuse_admission_after(2));
        let error = input.keypress(&["control", "shift", "a"]).unwrap_err();
        assert_eq!(error.code, ErrorCode::ForegroundRequired);
        assert_eq!(
            trace(&input),
            [
                ("key+", 8, true),
                ("key+", 9, true),
                ("key-", 9, false),
                ("key-", 8, false),
            ]
        );

        // Chord refused while releasing: each key is released exactly once.
        let input = Input::with_sink(RecordingSink::default().refuse_admission_after(3));
        input.keypress(&["control", "a"]).unwrap_err();
        assert_eq!(
            trace(&input),
            [
                ("key+", 8, true),
                ("key+", 9, true),
                ("key-", 9, true),
                ("key-", 8, false),
            ]
        );

        // Typing refused after shift: shift releases and the shifted key never posts.
        let input = Input::with_sink(RecordingSink::default().refuse_admission_after(3));
        input.type_text("aB").unwrap_err();
        assert_eq!(
            trace(&input),
            [
                ("key+", 8, true),
                ("key-", 8, true),
                ("key+", 9, true),
                ("key-", 9, false),
            ]
        );
        assert_eq!(input.delivered_units(), 4);

        // Scroll refused on the second notch release.
        let input = Input::with_sink(RecordingSink::default().refuse_admission_after(5));
        input.scroll(0, 0, 0.0, 300.0).unwrap_err();
        assert_eq!(
            trace(&input),
            [
                ("move", 0, true),
                ("button+", 5, true),
                ("button-", 5, true),
                ("button+", 5, true),
                ("button-", 5, false),
            ]
        );
    }

    #[test]
    fn failed_posts_and_missing_keys_still_release_held_input() {
        // The server rejects the second press: it is not owed, only control releases.
        let input = Input::with_sink(RecordingSink::default().fail_post(1));
        let error = input.keypress(&["control", "a"]).unwrap_err();
        assert_eq!(error.code, ErrorCode::InternalError);
        assert_eq!(trace(&input), [("key+", 8, true), ("key-", 8, false)]);
        assert_eq!(input.delivered_units(), 2);
        assert!(!input.delivery_uncertain());
        assert!(input.state().unconfirmed_releases().is_empty());

        // The release post is rejected: it stays owed and is retried once on unwind.
        let input = Input::with_sink(RecordingSink::default().fail_post(2));
        input.keypress(&["control", "a"]).unwrap_err();
        assert_eq!(
            trace(&input),
            [
                ("key+", 8, true),
                ("key+", 9, true),
                ("key-", 9, false),
                ("key-", 8, false),
            ]
        );
        assert!(input.state().unconfirmed_releases().is_empty());

        // A key missing from the keymap mid-chord releases the keys already down.
        let input = Input::with_sink(RecordingSink::default().unmapped('a' as u32));
        let error = input.keypress(&["control", "a"]).unwrap_err();
        assert_eq!(error.code, ErrorCode::InvalidRequest);
        assert_eq!(trace(&input), [("key+", 8, true), ("key-", 8, false)]);
    }

    #[test]
    fn an_unconfirmed_cleanup_becomes_debt_that_blocks_input_until_settled() {
        // The action is refused while control is held, and its cleanup release fails.
        let state = Arc::new(InputState::default());
        let sink = RecordingSink::default()
            .refuse_admission_after(1)
            .fail_post(1);
        let input = Input::with_state(sink, Arc::clone(&state));
        let error = input.keypress(&["control", "a"]).unwrap_err();
        assert_eq!(error.code, ErrorCode::ForegroundRequired);
        assert_eq!(trace(&input), [("key+", 8, true)]);
        assert_eq!(state.unconfirmed_releases(), ["keycode 8"]);

        // Every later unit is refused, naming the held key, before anything posts.
        let next = Input::with_state(RecordingSink::default(), Arc::clone(&state));
        let error = next.type_text("b").unwrap_err();
        assert_eq!(error.code, ErrorCode::InputUnsafe);
        assert!(error.message.contains("keycode 8"), "{}", error.message);
        assert!(next.sink().events().is_empty());

        // A retry whose release fails again keeps the debt and refuses.
        let retry = Input::with_state(
            RecordingSink::default().held(false, 8).fail_post(0),
            Arc::clone(&state),
        );
        assert_eq!(retry.settle().unwrap_err().code, ErrorCode::InputUnsafe);
        assert_eq!(state.unconfirmed_releases(), ["keycode 8"]);

        // A failed state query proves nothing either.
        let blind = Input::with_state(RecordingSink::default().query_fails(), Arc::clone(&state));
        assert_eq!(blind.settle().unwrap_err().code, ErrorCode::InputUnsafe);
        assert!(blind.sink().events().is_empty());

        // A confirmed release clears it, and is not counted against the new action.
        let settled =
            Input::with_state(RecordingSink::default().held(false, 8), Arc::clone(&state));
        settled.settle().unwrap();
        assert_eq!(trace(&settled), [("key-", 8, false)]);
        assert_eq!(settled.delivered_units(), 0);
        assert!(state.unconfirmed_releases().is_empty());
        settled.type_text("b").unwrap();

        // An input already up settles without posting.
        state.owing().debt.push(Owed {
            event: BUTTON_RELEASE_EVENT,
            detail: 1,
            ambiguous: false,
        });
        let up = Input::with_state(RecordingSink::default(), Arc::clone(&state));
        up.settle().unwrap();
        assert!(up.sink().events().is_empty());
    }

    #[test]
    fn reconnect_failure_names_unconfirmed_releases() {
        let negotiation = || {
            Err::<(), _>(err(
                "XTEST unavailable: extension missing",
                ErrorCode::CapabilityDeferred,
            ))
        };
        // Nothing owed: the cause is reported as it is.
        let clean = Arc::new(InputState::default());
        let error = open_physical(
            PhysicalPolicy::Default,
            SessionKind::X11,
            &clean,
            negotiation,
        )
        .unwrap_err();
        assert_eq!(error.code, ErrorCode::CapabilityDeferred);

        // Owed releases turn the same failure into `input_unsafe` naming them.
        let state = owing(37);
        for open in [negotiation as fn() -> Result<(), ProtocolError>, || {
            Err(err(
                "X11 unavailable: no display",
                ErrorCode::CapabilityDeferred,
            ))
        }] {
            let error =
                open_physical(PhysicalPolicy::Default, SessionKind::X11, &state, open).unwrap_err();
            assert_eq!(error.code, ErrorCode::InputUnsafe);
            assert!(error.message.contains("keycode 37"), "{}", error.message);
            assert!(
                error.message.contains("could not be settled: X"),
                "{}",
                error.message
            );
        }
        // A session that lost X11 altogether says so too.
        let error = open_physical(
            PhysicalPolicy::Default,
            SessionKind::Wayland,
            &state,
            || Ok(()),
        )
        .unwrap_err();
        assert_eq!(error.code, ErrorCode::InputUnsafe);
        assert!(error.message.contains("keycode 37"), "{}", error.message);
        // An `InputUnsafe` error already carrying recovery text is not wrapped a second time.
        let already = err(
            "Refusing physical input: keycode 37",
            ErrorCode::InputUnsafe,
        );
        let passthrough = open_physical(PhysicalPolicy::Default, SessionKind::X11, &state, || {
            Err::<(), _>(already.clone())
        })
        .unwrap_err();
        assert_eq!(passthrough.message, already.message);
        // A connection that opens is handed back for settlement.
        assert_eq!(
            open_physical(PhysicalPolicy::Default, SessionKind::X11, &state, || Ok(5)).unwrap(),
            5
        );
    }

    /// A sink that records, at every post, what an exit would name as possibly held.
    struct Watching {
        inner: RecordingSink,
        state: Arc<InputState>,
        seen: RefCell<Vec<Vec<String>>>,
    }
    impl InputSink for Watching {
        fn admit(&self) -> Result<(), ProtocolError> {
            self.inner.admit()
        }
        fn admit_point(&self, x: i32, y: i32) -> Result<(), ProtocolError> {
            self.inner.admit_point(x, y)
        }
        fn keycode(&self, sym: u32) -> Result<Option<Keycode>, ProtocolError> {
            self.inner.keycode(sym)
        }
        fn is_down(&self, button: bool, detail: u8) -> Result<Option<bool>, ProtocolError> {
            self.inner.is_down(button, detail)
        }
        fn post(&self, event: u8, detail: u8, x: i32, y: i32) -> Result<(), PostFailure> {
            self.seen.borrow_mut().push(self.state.possibly_held());
            self.inner.post(event, detail, x, y)
        }
    }

    fn watching(inner: RecordingSink) -> Input<Watching> {
        let state = Arc::new(InputState::default());
        let sink = Watching {
            inner,
            state: Arc::clone(&state),
            seen: RefCell::default(),
        };
        Input::with_state(sink, state)
    }

    #[test]
    fn a_press_is_visible_to_an_exit_before_it_is_submitted() {
        let input = watching(RecordingSink::default());
        input.type_text("A").unwrap();
        let held = "keycode 8 (held by a running action)";
        let both = vec![
            held.to_owned(),
            "keycode 9 (held by a running action)".to_owned(),
        ];
        // Shift press, `a` press, `a` release, shift release.
        assert_eq!(
            *input.sink().seen.borrow(),
            [
                vec![held.to_owned()],
                both.clone(),
                both,
                vec![held.to_owned()]
            ]
        );
        assert!(
            input.state().possibly_held().is_empty(),
            "all confirmed released"
        );

        // A rejected press is not held; an uncertain one stays named until cleanup
        // hands it to the debt.
        let input = watching(RecordingSink::default().fail_post(0));
        assert!(input.type_text("A").is_err());
        assert!(input.state().possibly_held().is_empty());
        let input = watching(RecordingSink::default().lose_ack(0, true).fail_post(1));
        assert!(input.type_text("A").is_err());
        assert_eq!(input.state().possibly_held(), ["keycode 8"]);
    }

    #[test]
    fn exit_snapshot_during_debt_transfer() {
        // A cleanup hands a failed release from the held list to the debt while an
        // exit snapshot is between its reads: the snapshot still names the input. The
        // window gives a racing transfer time to run; one lock keeps it out.
        let state = Arc::new(InputState::default());
        let owed = Owed {
            event: KEY_RELEASE_EVENT,
            detail: 8,
            ambiguous: false,
        };
        state.hold(owed);
        let (done, transferred) = std::sync::mpsc::channel();
        let cleanup = Arc::clone(&state);
        let mut worker = None;
        let snapshot = state.possibly_held_with(|| {
            worker = Some(std::thread::spawn(move || {
                cleanup.hand_over(vec![owed], vec![owed]);
                let _ = done.send(());
            }));
            let _ = transferred.recv_timeout(Duration::from_millis(300));
        });
        assert_eq!(snapshot, ["keycode 8 (held by a running action)"]);
        worker.expect("spawned").join().expect("transfer");
        assert_eq!(state.possibly_held(), ["keycode 8"]);
    }

    /// Create, map and mark `target` active on bare Xvfb (which has no window manager).
    /// Checked requests are round trips so visibility precedes XTEST input.
    fn create_live_target(conn: &RustConnection, root: Window) -> Window {
        use x11rb::protocol::xproto::{CreateWindowAux, WindowClass};
        use x11rb::wrapper::ConnectionExt as _;
        let target = conn.generate_id().unwrap();
        conn.create_window(
            0,
            target,
            root,
            0,
            0,
            64,
            64,
            0,
            WindowClass::INPUT_OUTPUT,
            0,
            &CreateWindowAux::new(),
        )
        .unwrap()
        .check()
        .expect("create fixture window");
        conn.map_window(target)
            .unwrap()
            .check()
            .expect("map fixture window");
        let active = intern(conn, "_NET_ACTIVE_WINDOW").unwrap();
        conn.change_property32(PropMode::REPLACE, root, active, AtomEnum::WINDOW, &[target])
            .unwrap()
            .check()
            .expect("set fixture active window");
        target
    }

    #[test]
    #[ignore = "requires the isolated live X11 fixture"]
    fn live_x11_journal() {
        assert_eq!(
            std::env::var_os("PI_CU_LIVE_JOURNAL").as_deref(),
            Some(std::ffi::OsStr::new("1")),
            "requires the isolated live X11 fixture"
        );
        let home = std::path::PathBuf::from(std::env::var_os("HOME").unwrap());
        let (conn, root) = connect_xtest().expect("connect to live XTEST server");
        let atom = intern(&conn, SERVER_ID_ATOM).unwrap();
        let utf8 = intern(&conn, "UTF8_STRING").unwrap();
        assert_eq!(
            read_server_id(&conn, root, atom, utf8).unwrap(),
            None,
            "fresh Xvfb must not have a server token"
        );
        let binding = live_binding(&conn).expect("initialize root-window server token");
        assert_eq!(
            read_server_id(&conn, root, atom, utf8).unwrap(),
            Some(binding.server_id.clone())
        );
        let (reconnected, _) = connect_xtest().expect("reconnect to live XTEST server");
        assert_eq!(
            live_binding(&reconnected).unwrap(),
            binding,
            "reconnect must read the same root token"
        );

        let target = create_live_target(&reconnected, root);

        let state = Arc::new(InputState::default());
        let journal = state.open_fresh_journal(&home).unwrap();
        let sink = XtestSink::new(conn, root, target).unwrap();
        let input = Input::with_state(sink, Arc::clone(&state));
        *input.journal.borrow_mut() = Some((journal, binding.clone()));
        let key = input
            .sink
            .keycode(u32::from(b'a'))
            .unwrap()
            .expect("Xvfb keymap must contain a");
        let mut held = Held::new(&input);
        held.press(KEY_PRESS_EVENT, KEY_RELEASE_EVENT, key)
            .expect("admit, journal and post real XTEST press");
        assert_eq!(input.sink.is_down(false, key).unwrap(), Some(true));
        let path = home.join(".pi-computer-use-input/release-debt.json");
        assert!(path.is_file(), "press must persist a debt record");
        held.release().expect("post and persist real XTEST release");
        assert_eq!(input.sink.is_down(false, key).unwrap(), Some(false));
        assert!(
            !path.exists(),
            "confirmed release must clear the debt record"
        );
        drop(held);
        drop(input);

        let mut journal = Journal::open(&home).unwrap();
        let owed = Owed {
            event: KEY_RELEASE_EVENT,
            detail: key,
            ambiguous: true,
        };
        journal.sync(&binding, vec![owed]).unwrap();
        let retained = std::fs::read(&path).unwrap();
        let reconnect_state = Arc::new(InputState::default());
        *reconnect_state.journal_slot() = Some(journal);
        let resumed = Input::open_journaled(target, Arc::clone(&reconnect_state), false)
            .expect("same live server and session must bind on reconnect");
        drop(resumed);
        let journal = reconnect_state
            .journal_slot()
            .take()
            .expect("reconnect must retain debt");
        let mut other = binding.clone();
        other.server_id = "another-server".into();
        assert!(
            journal.bind_for_reconnect(&other).is_err(),
            "reconnect must reject a different server"
        );
        drop(journal);
        let restarted = InputState::default();
        let error = restarted.open_fresh_journal(&home).unwrap_err();
        assert_eq!(error.code, ErrorCode::InputUnsafe);
        assert!(error.message.contains("Manual recovery required"));
        assert_eq!(
            std::fs::read(&path).unwrap(),
            retained,
            "restart must retain debt"
        );
        let error = focus_window(
            target,
            PhysicalPolicy::Foreground,
            Instant::now() + Duration::from_secs(10),
        )
        .unwrap_err();
        assert_eq!(error.code, ErrorCode::InputUnsafe);
        assert_eq!(
            std::fs::read(&path).unwrap(),
            retained,
            "focus refusal must retain debt"
        );
    }

    #[test]
    #[ignore = "requires the isolated live X11 fixture"]
    fn live_x11_drag_and_recovery() {
        assert_eq!(
            std::env::var_os("PI_CU_LIVE_JOURNAL").as_deref(),
            Some(std::ffi::OsStr::new("1")),
            "requires the isolated live X11 fixture"
        );
        let home = std::path::PathBuf::from(std::env::var_os("HOME").unwrap());
        let path = home.join(".pi-computer-use-input/release-debt.json");
        let (setup_conn, root) = connect_xtest().expect("connect to live XTEST server");
        let binding = live_binding(&setup_conn).expect("read or initialize server token");
        let target = create_live_target(&setup_conn, root);
        let active = intern(&setup_conn, "_NET_ACTIVE_WINDOW").unwrap();

        // 1. Real XTEST drag: button press persists debt, release clears it.
        let state = Arc::new(InputState::default());
        let journal = state.open_fresh_journal(&home).unwrap();
        let (drag_conn, _) = connect_xtest().expect("connect drag XTEST session");
        let drag_input = Input::with_state(XtestSink::new(drag_conn, root, target).unwrap(), state);
        *drag_input.journal.borrow_mut() = Some((journal, binding.clone()));
        drag_input
            .drag(&[(16, 16), (32, 32), (48, 48)], "left")
            .expect("real XTEST drag must succeed");
        assert_eq!(drag_input.delivered_units(), 5);
        assert_eq!(drag_input.sink.is_down(true, 1).unwrap(), Some(false));
        assert!(!path.exists(), "completed drag must clear debt");

        // Manual button press verifies on-disk record while held and cleanup after unmap.
        let mut held = Held::new(&drag_input);
        held.press_at(1, (16, 16)).expect("press button 1 on Xvfb");
        assert_eq!(drag_input.sink.is_down(true, 1).unwrap(), Some(true));
        let persisted: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(persisted["releases"][0]["event"], BUTTON_RELEASE_EVENT);
        assert_eq!(persisted["releases"][0]["detail"], 1);
        assert_eq!(persisted["releases"][0]["ambiguous"], true);
        setup_conn
            .unmap_window(target)
            .unwrap()
            .check()
            .expect("unmap fixture window mid-drag");
        let refused = drag_input.move_pointer(40, 40).unwrap_err();
        assert_eq!(refused.code, ErrorCode::CoordinateBlocked);
        drop(held);
        assert_eq!(
            drag_input.sink.is_down(true, 1).unwrap(),
            Some(false),
            "mid-drag refusal cleanup must release button 1 on Xvfb"
        );
        assert!(!path.exists(), "mid-drag cleanup must clear debt");
        drop(drag_input);

        // Restore mapped active window for reconnect recovery cases.
        use x11rb::wrapper::ConnectionExt as _;
        setup_conn
            .map_window(target)
            .unwrap()
            .check()
            .expect("remap fixture window");
        setup_conn
            .change_property32(PropMode::REPLACE, root, active, AtomEnum::WINDOW, &[target])
            .unwrap()
            .check()
            .expect("restore fixture active window");

        let probe_sink = XtestSink::new(connect_xtest().unwrap().0, root, target).unwrap();
        let key_a = probe_sink
            .keycode(u32::from(b'a'))
            .unwrap()
            .expect("Xvfb keymap must contain a");
        let key_b = probe_sink
            .keycode(u32::from(b'b'))
            .unwrap()
            .expect("Xvfb keymap must contain b");
        // Best-effort cleanup so a failing assertion never leaves a synthetic key held on Xvfb.
        struct LiveKeyGuard<'a>(&'a RustConnection, Window, u8, u8);
        impl Drop for LiveKeyGuard<'_> {
            fn drop(&mut self) {
                let _ = xtest::fake_input(self.0, KEY_RELEASE_EVENT, self.2, 0, self.1, 0, 0, 0);
                let _ = xtest::fake_input(self.0, KEY_RELEASE_EVENT, self.3, 0, self.1, 0, 0, 0);
                let _ = self.0.flush();
            }
        }
        let _guard = LiveKeyGuard(&setup_conn, root, key_a, key_b);

        // 2. Reconnect release-first recovery for a known-press rejected release (`ambiguous: false`).
        xtest::fake_input(&setup_conn, KEY_PRESS_EVENT, key_a, 0, root, 0, 0, 0)
            .unwrap()
            .check()
            .expect("press key a on Xvfb");
        assert_eq!(probe_sink.is_down(false, key_a).unwrap(), Some(true));
        let mut journal = Journal::open(&home).unwrap();
        let rejected_owed = Owed {
            event: KEY_RELEASE_EVENT,
            detail: key_a,
            ambiguous: false,
        };
        journal
            .sync(&binding, vec![rejected_owed.unknown()])
            .unwrap();
        let reconnect_state = Arc::new(InputState::default());
        reconnect_state.owing().debt.push(rejected_owed);
        *reconnect_state.journal_slot() = Some(journal);
        let resumed = Input::open_journaled(target, Arc::clone(&reconnect_state), false)
            .expect("same live server and session must bind on reconnect");
        // Before settlement, unsafe further input is refused without touching key b.
        let blocked = Held::new(&resumed)
            .press(KEY_PRESS_EVENT, KEY_RELEASE_EVENT, key_b)
            .unwrap_err();
        assert_eq!(blocked.code, ErrorCode::InputUnsafe);
        assert_eq!(probe_sink.is_down(false, key_b).unwrap(), Some(false));
        resumed
            .settle()
            .expect("rejected release must settle on reconnect");
        assert_eq!(
            probe_sink.is_down(false, key_a).unwrap(),
            Some(false),
            "reconnect settle must release key a on live Xvfb"
        );
        assert_eq!(resumed.delivered_units(), 0);
        assert!(!path.exists(), "settled debt must clear journal");
        let mut after = Held::new(&resumed);
        after
            .tap(KEY_PRESS_EVENT, KEY_RELEASE_EVENT, key_b)
            .expect("subsequent input succeeds after release-first settlement");
        drop(after);
        drop(resumed);

        // 3. Reconnect with a delivery-unknown release while Xvfb still holds key a down:
        // never resend, refuse further input, retain debt, then settle once manually released.
        xtest::fake_input(&setup_conn, KEY_PRESS_EVENT, key_a, 0, root, 0, 0, 0)
            .unwrap()
            .check()
            .expect("press key a again on Xvfb");
        assert_eq!(probe_sink.is_down(false, key_a).unwrap(), Some(true));
        let mut journal = Journal::open(&home).unwrap();
        let unknown_release = Owed {
            event: KEY_RELEASE_EVENT,
            detail: key_a,
            ambiguous: true,
        };
        journal.sync(&binding, vec![unknown_release]).unwrap();
        let retained = std::fs::read(&path).unwrap();
        let reconnect_state = Arc::new(InputState::default());
        reconnect_state.owing().debt.push(unknown_release);
        *reconnect_state.journal_slot() = Some(journal);
        let resumed = Input::open_journaled(target, Arc::clone(&reconnect_state), false)
            .expect("same live server and session must bind on reconnect");
        let error = resumed.settle().unwrap_err();
        assert_eq!(error.code, ErrorCode::InputUnsafe);
        assert!(error.message.contains(&format!("keycode {key_a}")));
        assert_eq!(
            probe_sink.is_down(false, key_a).unwrap(),
            Some(true),
            "delivery-unknown release must not be resent"
        );
        assert_eq!(
            resumed.move_pointer(24, 24).unwrap_err().code,
            ErrorCode::InputUnsafe
        );
        assert_eq!(
            Held::new(&resumed)
                .press(KEY_PRESS_EVENT, KEY_RELEASE_EVENT, key_b)
                .unwrap_err()
                .code,
            ErrorCode::InputUnsafe
        );
        assert_eq!(std::fs::read(&path).unwrap(), retained);
        // Simulate manual release on the original desktop; next settle observes up and clears.
        xtest::fake_input(&setup_conn, KEY_RELEASE_EVENT, key_a, 0, root, 0, 0, 0)
            .unwrap()
            .check()
            .expect("manually release key a on Xvfb");
        assert_eq!(probe_sink.is_down(false, key_a).unwrap(), Some(false));
        resumed
            .settle()
            .expect("observed up settles delivery-unknown release");
        assert!(!path.exists());
        drop(resumed);

        // 4. Reconnect with a delivery-unknown press while Xvfb reports key a UP:
        // a fresh connection's release or up observation cannot prove the old press drained.
        assert_eq!(probe_sink.is_down(false, key_a).unwrap(), Some(false));
        let mut journal = Journal::open(&home).unwrap();
        journal.sync(&binding, vec![unknown_release]).unwrap();
        let retained = std::fs::read(&path).unwrap();
        let reconnect_state = Arc::new(InputState::default());
        reconnect_state.owing().debt.push(unknown_release);
        reconnect_state
            .press_unconfirmed
            .store(true, Ordering::SeqCst);
        *reconnect_state.journal_slot() = Some(journal);
        let resumed = Input::open_journaled(target, Arc::clone(&reconnect_state), false)
            .expect("same live server and session must bind on reconnect");
        let error = resumed.settle().unwrap_err();
        assert_eq!(error.code, ErrorCode::InputUnsafe);
        assert!(error.message.contains("queued"));
        assert!(error.message.contains("Manual recovery required"));
        assert_eq!(
            resumed.move_pointer(24, 24).unwrap_err().code,
            ErrorCode::InputUnsafe
        );
        assert_eq!(std::fs::read(&path).unwrap(), retained);
    }

    pub(super) fn journal_fixture() -> (tempfile::TempDir, Binding, Journal) {
        let home = private_home();
        let binding = Binding {
            server_id: "test-server".into(),
            session_id: Some("test-session".into()),
            boot_id: "test-boot".into(),
        };
        let journal = Journal::open(home.path()).unwrap();
        (home, binding, journal)
    }

    #[test]
    fn contended_slot_exits_cleanly_but_malformed_record_exits_unsafe() {
        use std::os::unix::fs::PermissionsExt;
        let (home, _, journal) = journal_fixture();
        let state = InputState::default();
        assert!(state.open_fresh_journal(home.path()).is_err());
        assert_eq!(
            state.report_exit(state.possibly_held(), |_| panic!("unexpected exit report")),
            0
        );
        drop(journal);
        let path = home.path().join(".pi-computer-use-input/release-debt.json");
        std::fs::write(&path, b"{").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        let refusal = state.open_fresh_journal(home.path()).unwrap_err();
        assert!(refusal.message.contains("verify they stay up"));
        let mut lines = Vec::new();
        assert_eq!(
            state.report_exit(state.possibly_held(), |line| lines.push(line)),
            3
        );
        assert!(lines[0].contains(&refusal.message));
        assert_eq!(lines[0].matches("Refusing physical input:").count(), 1);
    }

    #[test]
    fn journal_preserves_record_replaced_before_settle() {
        use std::os::unix::fs::PermissionsExt;
        let (home, binding, journal) = journal_fixture();
        let input = Input::with_sink(RecordingSink::default());
        *input.journal.borrow_mut() = Some((journal, binding));
        input.check_journal_for_effect().unwrap();
        let path = home.path().join(".pi-computer-use-input/release-debt.json");
        let (other_home, other_binding, mut other) = journal_fixture();
        other
            .sync(
                &other_binding,
                vec![Owed {
                    event: KEY_RELEASE_EVENT,
                    detail: 37,
                    ambiguous: true,
                }],
            )
            .unwrap();
        let bytes = std::fs::read(
            other_home
                .path()
                .join(".pi-computer-use-input/release-debt.json"),
        )
        .unwrap();
        std::fs::write(&path, &bytes).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        input.settle().unwrap();
        assert_eq!(
            Held::new(&input)
                .press(KEY_PRESS_EVENT, KEY_RELEASE_EVENT, 37)
                .unwrap_err()
                .code,
            ErrorCode::InputUnsafe
        );
        assert!(trace(&input).is_empty());
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
    }

    #[test]
    fn reservation_preserves_replacement_at_sync_hook() {
        use std::os::unix::fs::PermissionsExt;
        let (other_home, other_binding, mut other) = journal_fixture();
        other
            .sync(
                &other_binding,
                vec![Owed {
                    event: KEY_RELEASE_EVENT,
                    detail: 37,
                    ambiguous: true,
                }],
            )
            .unwrap();
        let valid = std::fs::read(
            other_home
                .path()
                .join(".pi-computer-use-input/release-debt.json"),
        )
        .unwrap();
        for bytes in [valid, b"{broken".to_vec()] {
            let (home, binding, journal) = journal_fixture();
            let path = home.path().join(".pi-computer-use-input/release-debt.json");
            let input = Input::with_sink(RecordingSink::default());
            *input.journal.borrow_mut() = Some((journal, binding));
            let dest = path.clone();
            let replacement = bytes.clone();
            release_journal::SYNC_HOOK.with(|hook| {
                *hook.borrow_mut() = Some(Box::new(move || {
                    std::fs::write(&dest, &replacement).unwrap();
                    std::fs::set_permissions(&dest, std::fs::Permissions::from_mode(0o600))
                        .unwrap();
                }))
            });
            let result = Held::new(&input).press(KEY_PRESS_EVENT, KEY_RELEASE_EVENT, 38);
            release_journal::SYNC_HOOK.with(|hook| *hook.borrow_mut() = None);
            assert_eq!(result.unwrap_err().code, ErrorCode::InputUnsafe);
            assert!(trace(&input).is_empty());
            assert_eq!(std::fs::read(&path).unwrap(), bytes);
        }
    }

    #[test]
    fn empty_settlement_does_not_sync_or_clear() {
        let (_home, binding, journal) = journal_fixture();
        let input = Input::with_sink(RecordingSink::default());
        *input.journal.borrow_mut() = Some((journal, binding));
        release_journal::SYNC_HOOK.with(|hook| {
            *hook.borrow_mut() = Some(Box::new(|| panic!("empty settlement wrote the journal")))
        });
        let result = std::panic::catch_unwind(AssertUnwindSafe(|| input.settle()));
        release_journal::SYNC_HOOK.with(|hook| *hook.borrow_mut() = None);
        result.unwrap().unwrap();
    }

    #[test]
    fn journal_failure_remains_sticky_after_reopen() {
        use std::os::unix::fs::PermissionsExt;
        let (home, binding, journal) = journal_fixture();
        let state = Arc::new(InputState::default());
        let input = Input::with_state(RecordingSink::default(), Arc::clone(&state));
        *input.journal.borrow_mut() = Some((journal, binding));
        let dir = home.path().join(".pi-computer-use-input");
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o500)).unwrap();
        state.hold(Owed {
            event: KEY_RELEASE_EVENT,
            detail: 37,
            ambiguous: false,
        });
        assert!(input.sync_journal().is_err());
        state.unhold(Owed {
            event: KEY_RELEASE_EVENT,
            detail: 37,
            ambiguous: false,
        });
        drop(input);
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        let journal = state.open_fresh_journal(home.path()).unwrap();
        let input = Input::with_state(RecordingSink::default(), Arc::clone(&state));
        *input.journal.borrow_mut() = Some((
            journal,
            Binding {
                server_id: "test-server".into(),
                session_id: Some("test-session".into()),
                boot_id: "test-boot".into(),
            },
        ));
        let sent = Cell::new(false);
        let result = focus_with_journal(
            &state,
            || Ok(input),
            None,
            || Ok(()),
            |()| {
                sent.set(true);
                Ok(())
            },
        );
        assert_eq!(result.unwrap_err().code, ErrorCode::InputUnsafe);
        assert!(!sent.get());
        assert_eq!(state.report_exit(vec![], |_| {}), 3);
    }

    #[test]
    fn record_size_limit_refuses_press_and_focus() {
        release_journal::PROBE_WRITE_LIMIT.with(|limit| limit.set(Some(5)));
        let (_home, binding, journal) = journal_fixture();
        let input = Input::with_sink(RecordingSink::default());
        *input.journal.borrow_mut() = Some((journal, binding));
        // A motion owes no release and changes no record, so it needs no probe.
        let motion = Held::new(&input).press(KEY_PRESS_EVENT, KEY_RELEASE_EVENT, 37);
        let events = trace(&input);
        let (_other_home, binding, journal) = journal_fixture();
        let focus = Input::with_sink(RecordingSink::default());
        *focus.journal.borrow_mut() = Some((journal, binding));
        let state = Arc::clone(&focus.state);
        let sent = Cell::new(false);
        let activation = focus_with_journal(
            &state,
            || Ok(focus),
            None,
            || Ok(()),
            |()| {
                sent.set(true);
                Ok(())
            },
        );
        release_journal::PROBE_WRITE_LIMIT.with(|limit| limit.set(None));
        assert_eq!(motion.unwrap_err().code, ErrorCode::InputUnsafe);
        assert!(events.is_empty());
        assert_eq!(activation.unwrap_err().code, ErrorCode::InputUnsafe);
        assert!(!sent.get());
    }

    #[test]
    fn unwritable_journal_refuses_press_and_focus() {
        use std::os::unix::fs::PermissionsExt;
        let (home, binding, journal) = journal_fixture();
        let input = Input::with_sink(RecordingSink::default());
        *input.journal.borrow_mut() = Some((journal, binding));
        let dir = home.path().join(".pi-computer-use-input");
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o500)).unwrap();
        assert_eq!(
            Held::new(&input)
                .press(KEY_PRESS_EVENT, KEY_RELEASE_EVENT, 37)
                .unwrap_err()
                .code,
            ErrorCode::InputUnsafe
        );
        assert!(trace(&input).is_empty());
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        let (focus_home, binding, journal) = journal_fixture();
        let input = Input::with_sink(RecordingSink::default());
        *input.journal.borrow_mut() = Some((journal, binding));
        let dir = focus_home.path().join(".pi-computer-use-input");
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o500)).unwrap();
        let sent = Cell::new(false);
        let state = Arc::clone(&input.state);
        let result = focus_with_journal(
            &state,
            || Ok(input),
            None,
            || Ok(()),
            |()| {
                sent.set(true);
                Ok(())
            },
        );
        assert_eq!(result.unwrap_err().code, ErrorCode::InputUnsafe);
        assert!(!sent.get());
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
    }

    /// Invalidate the target or replace the journal destination during X11 preparation.
    struct ChangingTarget {
        inner: RecordingSink,
        path: std::path::PathBuf,
        stale: std::rc::Rc<Cell<bool>>,
        replace: bool,
    }
    impl InputSink for ChangingTarget {
        fn admit(&self) -> Result<(), ProtocolError> {
            if self.stale.get() {
                return Err(err("stale test target", ErrorCode::TargetNotFound));
            }
            self.inner.admit()
        }
        fn admit_point(&self, x: i32, y: i32) -> Result<(), ProtocolError> {
            if self.replace && !self.path.exists() {
                std::fs::create_dir(&self.path).unwrap();
            }
            self.inner.admit_point(x, y)
        }
        fn keycode(&self, sym: u32) -> Result<Option<Keycode>, ProtocolError> {
            self.inner.keycode(sym)
        }
        fn is_down(&self, button: bool, detail: u8) -> Result<Option<bool>, ProtocolError> {
            self.inner.is_down(button, detail)
        }
        fn post(&self, event: u8, detail: u8, x: i32, y: i32) -> Result<(), PostFailure> {
            self.inner.post(event, detail, x, y)
        }
    }

    /// Run `run` with every journal probe and publish counted: `(probes, publishes)`.
    fn count_io(run: impl FnOnce()) -> (usize, usize) {
        let probes = std::rc::Rc::new(Cell::new(0));
        let syncs = std::rc::Rc::new(Cell::new(0));
        let (p, s) = (probes.clone(), syncs.clone());
        release_journal::PROBE_HOOK
            .with(|hook| *hook.borrow_mut() = Some(Box::new(move || p.set(p.get() + 1))));
        release_journal::SYNC_HOOK
            .with(|hook| *hook.borrow_mut() = Some(Box::new(move || s.set(s.get() + 1))));
        run();
        release_journal::PROBE_HOOK.with(|hook| *hook.borrow_mut() = None);
        release_journal::SYNC_HOOK.with(|hook| *hook.borrow_mut() = None);
        (probes.get(), syncs.get())
    }

    fn journaled_input() -> (tempfile::TempDir, Input<RecordingSink>) {
        let (home, binding, journal) = journal_fixture();
        let input = Input::with_sink(RecordingSink::default())
            .with_deadline(Instant::now() + Duration::from_secs(60));
        *input.journal.borrow_mut() = Some((journal, binding));
        (home, input)
    }

    #[test]
    fn typing_probes_once_and_publishes_twice_per_character() {
        let (_home, input) = journaled_input();
        let (probes, syncs) = count_io(|| input.type_text(&"a".repeat(100)).unwrap());
        assert_eq!(input.sink.events().len(), 200);
        assert!(probes <= 1, "{probes} probes for 100 characters");
        // Hold and release per character, plus the final clear.
        assert!(syncs <= 201, "{syncs} publishes for 100 characters");
    }

    #[test]
    fn drag_probes_once_and_motions_owe_nothing() {
        let (_home, input) = journaled_input();
        let path = (0..20).map(|i| (i, i)).collect::<Vec<_>>();
        let (probes, syncs) = count_io(|| input.drag(&path, "left").unwrap());
        assert!(probes <= 1, "{probes} probes for a drag");
        // Hold, ambiguous release, clear: none per motion.
        assert!(syncs <= 3, "{syncs} publishes for a drag");
    }

    #[test]
    fn lone_motion_changes_no_record_so_it_probes_and_publishes_nothing() {
        let (_home, input) = journaled_input();
        let (probes, syncs) = count_io(|| input.move_pointer(5, 6).unwrap());
        assert_eq!((probes, syncs), (0, 0));
        assert_eq!(input.sink.events().len(), 1);
    }

    #[test]
    fn a_failed_journal_still_refuses_a_lone_motion() {
        let (_home, input) = journaled_input();
        input.state.journal_failed.store(true, Ordering::SeqCst);
        assert_eq!(
            input.move_pointer(5, 6).unwrap_err().code,
            ErrorCode::InputUnsafe
        );
        assert!(input.sink.events().is_empty());
    }

    #[test]
    fn shutdown_during_a_publish_does_no_probe_work_and_bounds_cleanup() {
        let state = Arc::new(InputState::default());
        let (home, binding, journal) = journal_fixture();
        let _home = home;
        let input = Input::with_state(RecordingSink::default(), Arc::clone(&state))
            .with_deadline(Instant::now() + Duration::from_secs(60));
        *input.journal.borrow_mut() = Some((journal, binding));
        let publishes = std::rc::Rc::new(Cell::new(0));
        let probes_after = std::rc::Rc::new(Cell::new(0));
        let (n, s) = (publishes.clone(), state.clone());
        release_journal::SYNC_HOOK.with(|hook| {
            *hook.borrow_mut() = Some(Box::new(move || {
                n.set(n.get() + 1);
                // SIGTERM lands while the third publish is in flight.
                if n.get() == 3 {
                    s.cancel();
                }
            }))
        });
        let (after, s) = (probes_after.clone(), state.clone());
        release_journal::PROBE_HOOK.with(|hook| {
            *hook.borrow_mut() = Some(Box::new(move || {
                if s.is_cancelled() {
                    after.set(after.get() + 1);
                }
            }))
        });
        let result = input.type_text(&"a".repeat(100));
        release_journal::PROBE_HOOK.with(|hook| *hook.borrow_mut() = None);
        release_journal::SYNC_HOOK.with(|hook| *hook.borrow_mut() = None);
        assert_eq!(result.unwrap_err().code, ErrorCode::Cancelled);
        assert_eq!(probes_after.get(), 0);
        // The first character completed; the second press was never posted.
        let events = input.sink.events();
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].event, KEY_PRESS_EVENT);
        assert_eq!(events[1].event, KEY_RELEASE_EVENT);
        // Only the two release-debt cleanup publishes may follow cancellation.
        assert_eq!(publishes.get(), 5);
        assert!(state.owing().debt.is_empty() && state.owing().held.is_empty());
    }

    #[test]
    fn motion_without_a_record_change_does_not_probe_but_target_is_rechecked() {
        let (home, binding, journal) = journal_fixture();
        let stale = std::rc::Rc::new(Cell::new(false));
        let sink = ChangingTarget {
            inner: RecordingSink::default(),
            path: home.path().join("unused"),
            stale: stale.clone(),
            replace: false,
        };
        let input = Input::with_sink(sink).with_deadline(Instant::now() + Duration::from_secs(60));
        *input.journal.borrow_mut() = Some((journal, binding));
        stale.set(true);
        let result = input.move_pointer(5, 6);
        assert_eq!(result.unwrap_err().code, ErrorCode::TargetNotFound);
        assert!(input.sink.inner.events().is_empty());
    }

    #[test]
    fn target_change_during_the_hold_publish_stops_before_the_press() {
        let (home, binding, journal) = journal_fixture();
        let stale = std::rc::Rc::new(Cell::new(false));
        let sink = ChangingTarget {
            inner: RecordingSink::default(),
            path: home.path().join("unused"),
            stale: stale.clone(),
            replace: false,
        };
        let input = Input::with_sink(sink).with_deadline(Instant::now() + Duration::from_secs(60));
        *input.journal.borrow_mut() = Some((journal, binding));
        release_journal::SYNC_HOOK
            .with(|hook| *hook.borrow_mut() = Some(Box::new(move || stale.set(true))));
        let result = Held::new(&input).press(KEY_PRESS_EVENT, KEY_RELEASE_EVENT, 37);
        release_journal::SYNC_HOOK.with(|hook| *hook.borrow_mut() = None);
        assert_eq!(result.unwrap_err().code, ErrorCode::TargetNotFound);
        assert!(input.sink.inner.events().is_empty());
    }

    #[test]
    fn binding_initialization_waits_for_writable_journal() {
        use std::os::unix::fs::PermissionsExt;
        let (home, _, journal) = journal_fixture();
        let dir = home.path().join(".pi-computer-use-input");
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o500)).unwrap();
        let state = InputState::default();
        let touched = Cell::new(false);
        let result = initialize_journaled(&state, &journal, false, || {
            touched.set(true);
            Ok(())
        });
        assert_eq!(result.unwrap_err().code, ErrorCode::InputUnsafe);
        assert!(!touched.get());
        let exit_state = InputState::default();
        initialize_journaled(&exit_state, &journal, true, || {
            touched.set(true);
            Ok(())
        })
        .unwrap();
        assert!(touched.get());
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
    }

    #[test]
    fn replaced_destination_refuses_focus_and_press() {
        {
            let (home, binding, journal) = journal_fixture();
            let path = home.path().join(".pi-computer-use-input/release-debt.json");
            let sink = ChangingTarget {
                inner: RecordingSink::default(),
                path,
                stale: std::rc::Rc::new(Cell::new(false)),
                replace: true,
            };
            let input = Input::with_sink(sink);
            *input.journal.borrow_mut() = Some((journal, binding));
            let result = Held::new(&input).press_at(1, (5, 6));
            assert_eq!(result.unwrap_err().code, ErrorCode::InputUnsafe);
            assert!(input.sink.inner.events().is_empty());
        }
        let (home, binding, journal) = journal_fixture();
        let path = home.path().join(".pi-computer-use-input/release-debt.json");
        let input = Input::with_sink(RecordingSink::default());
        *input.journal.borrow_mut() = Some((journal, binding));
        let state = Arc::clone(&input.state);
        let sent = Cell::new(false);
        let result = focus_with_journal(
            &state,
            || Ok(input),
            None,
            || {
                std::fs::create_dir(&path).unwrap();
                Ok(())
            },
            |()| {
                sent.set(true);
                Ok(())
            },
        );
        assert_eq!(result.unwrap_err().code, ErrorCode::InputUnsafe);
        assert!(!sent.get());
    }

    #[test]
    fn focus_rechecks_writability_after_preparation() {
        use std::os::unix::fs::PermissionsExt;
        let (home, binding, journal) = journal_fixture();
        let input = Input::with_sink(RecordingSink::default());
        *input.journal.borrow_mut() = Some((journal, binding));
        let state = Arc::clone(&input.state);
        let dir = home.path().join(".pi-computer-use-input");
        let sent = Cell::new(false);
        let result = focus_with_journal(
            &state,
            || Ok(input),
            None,
            || {
                std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o500)).unwrap();
                Ok(())
            },
            |()| {
                sent.set(true);
                Ok(())
            },
        );
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(result.unwrap_err().code, ErrorCode::InputUnsafe);
        assert!(!sent.get());
    }

    #[test]
    fn focus_window_uses_journal_guard() {
        let source = include_str!("x11.rs");
        let implementation = source
            .split("pub fn focus_window(")
            .nth(1)
            .unwrap()
            .split("fn focus_with_journal")
            .next()
            .unwrap();
        assert!(implementation.contains("focus_with_journal("));
        assert!(implementation.contains("Input::open_journaled("));
    }

    #[test]
    fn focus_refuses_persisted_debt_without_activation() {
        let (home, binding, mut journal) = journal_fixture();
        journal
            .sync(
                &binding,
                vec![Owed {
                    event: KEY_RELEASE_EVENT,
                    detail: 37,
                    ambiguous: true,
                }],
            )
            .unwrap();
        drop(journal);
        let state = Arc::new(InputState::default());
        let sent = Cell::new(false);
        let error = focus_with_journal(
            &state,
            || {
                state.open_fresh_journal(home.path()).map(|journal| {
                    let input = Input::with_state(RecordingSink::default(), Arc::clone(&state));
                    *input.journal.borrow_mut() = Some((journal, binding));
                    input
                })
            },
            None,
            || Ok(()),
            |()| {
                sent.set(true);
                Ok(())
            },
        )
        .unwrap_err();
        assert_eq!(error.code, ErrorCode::InputUnsafe);
        assert!(!sent.get());
    }

    #[test]
    fn inaccessible_journal_exits_unsafe() {
        use std::os::unix::fs::PermissionsExt;
        let (home, binding, mut journal) = journal_fixture();
        journal
            .sync(
                &binding,
                vec![Owed {
                    event: KEY_RELEASE_EVENT,
                    detail: 37,
                    ambiguous: true,
                }],
            )
            .unwrap();
        drop(journal);
        let path = home.path().join(".pi-computer-use-input");
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        let state = InputState::default();
        assert!(state.open_fresh_journal(home.path()).is_err());
        assert_eq!(state.report_exit(state.possibly_held(), |_| {}), 3);
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
        std::fs::set_permissions(path.join("lock"), std::fs::Permissions::from_mode(0o644))
            .unwrap();
        let state = InputState::default();
        assert!(state.open_fresh_journal(home.path()).is_err());
        assert_eq!(state.report_exit(state.possibly_held(), |_| {}), 3);
    }

    #[test]
    fn owed_release_batch_does_not_wait_for_journal_update() {
        let (posts, observed) = std::sync::mpsc::channel();
        let (entered, waiting) = std::sync::mpsc::channel();
        let (resume, blocked) = std::sync::mpsc::channel();
        let worker = std::thread::spawn(move || {
            let (_home, binding, journal) = journal_fixture();
            let input = Input::with_sink(RecordingSink::default().announce_posts(posts));
            *input.journal.borrow_mut() = Some((journal, binding));
            let mut held = Held::new(&input);
            held.press(KEY_PRESS_EVENT, KEY_RELEASE_EVENT, 37).unwrap();
            held.press(KEY_PRESS_EVENT, KEY_RELEASE_EVENT, 38).unwrap();
            let first = Cell::new(true);
            release_journal::SYNC_HOOK.with(|hook| {
                *hook.borrow_mut() = Some(Box::new(move || {
                    if first.replace(false) {
                        let _ = entered.send(());
                        let _ = blocked.recv();
                    }
                }))
            });
            let result = held.release_all();
            release_journal::SYNC_HOOK.with(|hook| *hook.borrow_mut() = None);
            result.unwrap();
            trace(&input)
        });
        assert_eq!(observed.recv_timeout(Duration::from_secs(5)).unwrap(), 0);
        assert_eq!(observed.recv_timeout(Duration::from_secs(5)).unwrap(), 1);
        let first = observed.recv_timeout(Duration::from_secs(2));
        let second = observed.recv_timeout(Duration::from_secs(2));
        let _ = waiting.recv_timeout(Duration::from_secs(2));
        let _ = resume.send(());
        let events = worker.join().unwrap();
        assert_eq!((first.unwrap(), second.unwrap()), (2, 3));
        assert_eq!(&events[2..], [("key-", 38, true), ("key-", 37, true)]);
    }

    #[test]
    fn durably_recorded_release_does_not_wait_for_write_probe() {
        let (done, finished) = std::sync::mpsc::channel();
        let (unblock, blocked) = std::sync::mpsc::channel();
        let worker = std::thread::spawn(move || {
            let (_home, binding, journal) = journal_fixture();
            let input = Input::with_sink(RecordingSink::default());
            *input.journal.borrow_mut() = Some((journal, binding));
            let mut held = Held::new(&input);
            held.press(KEY_PRESS_EVENT, KEY_RELEASE_EVENT, 37).unwrap();
            release_journal::PROBE_HOOK.with(|hook| {
                *hook.borrow_mut() = Some(Box::new(move || {
                    let _ = blocked.recv();
                }));
            });
            let result = held.release();
            done.send((result.is_ok(), trace(&input))).unwrap();
            release_journal::PROBE_HOOK.with(|hook| *hook.borrow_mut() = None);
        });
        let result = finished.recv_timeout(Duration::from_secs(2));
        let _ = unblock.send(());
        worker.join().unwrap();
        let (ok, events) = result.expect("owed release waited for journal probe");
        assert!(ok);
        assert_eq!(
            events
                .iter()
                .filter(|(kind, detail, _)| *kind == "key-" && *detail == 37)
                .count(),
            1
        );
    }

    #[test]
    fn journal_failure_after_press_still_releases() {
        use std::os::unix::fs::PermissionsExt;
        let (home, binding, journal) = journal_fixture();
        let input = Input::with_sink(RecordingSink::default());
        *input.journal.borrow_mut() = Some((journal, binding));
        let mut held = Held::new(&input);
        held.press(KEY_PRESS_EVENT, KEY_RELEASE_EVENT, 37).unwrap();
        let dir = home.path().join(".pi-computer-use-input");
        let record = dir.join("release-debt.json");
        let before: Value = serde_json::from_slice(&std::fs::read(&record).unwrap()).unwrap();
        assert_eq!(before["releases"][0]["ambiguous"], true);
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o500)).unwrap();
        assert!(held.release().is_err());
        drop(held);
        let events = trace(&input);
        assert_eq!(
            events
                .iter()
                .filter(|(kind, detail, _)| *kind == "key-" && *detail == 37)
                .count(),
            1
        );
        assert!(input.state.exit_journal_problem().is_some());
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert!(record.exists());
        let mut next = Held::new(&input);
        assert!(next.press(KEY_PRESS_EVENT, KEY_RELEASE_EVENT, 38).is_err());
        assert_eq!(
            trace(&input)
                .iter()
                .filter(|(kind, detail, _)| *kind == "key+" && *detail == 38)
                .count(),
            0
        );
    }

    #[test]
    fn last_release_stays_reportable_until_clear_completes() {
        let (_home, binding, mut journal) = journal_fixture();
        let state = owing(37);
        let owed = state.owing().debt[0];
        journal.sync(&binding, vec![owed]).unwrap();
        let input = Input::with_state(RecordingSink::default(), state.clone());
        *input.journal.borrow_mut() = Some((journal, binding));
        input
            .update_owing(|state| {
                state.resolve(owed, None);
                assert!(state.possibly_held().is_empty());
                let mut lines = Vec::new();
                assert_eq!(
                    state.report_exit(state.possibly_held(), |line| lines.push(line)),
                    3
                );
                assert!(lines[0].contains("keycode 37"));
            })
            .unwrap();
        assert_eq!(
            state.report_exit(state.possibly_held(), |_| panic!("unexpected exit report")),
            0
        );
    }

    #[test]
    fn journal_survives_helper_killed_during_press() {
        const CHILD_HOME: &str = "PI_TEST_RELEASE_JOURNAL_CHILD_HOME";
        let (posts, posting) = std::sync::mpsc::channel();
        if let Some(home) = std::env::var_os(CHILD_HOME) {
            let journal = Journal::open(std::path::Path::new(&home)).unwrap();
            let sink = RecordingSink::default().announce_posts(posts);
            let (_resume, blocked) = std::sync::mpsc::channel();
            let input = Input::with_sink(sink.hold_posts_until(blocked));
            *input.journal.borrow_mut() = Some((
                journal,
                Binding {
                    server_id: "test-server".into(),
                    session_id: Some("test-session".into()),
                    boot_id: "test-boot".into(),
                },
            ));
            std::thread::spawn(move || {
                posting.recv().unwrap();
                println!("press reached sink");
            });
            Held::new(&input)
                .press(KEY_PRESS_EVENT, KEY_RELEASE_EVENT, 37)
                .unwrap();
            unreachable!("parent must kill the child while the press is blocked");
        }
        use std::io::BufRead;
        use std::process::{Command, Stdio};
        let (home, binding, journal) = journal_fixture();
        drop(journal);
        let mut child = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "x11::tests::journal_survives_helper_killed_during_press",
                "--nocapture",
            ])
            .env(CHILD_HOME, home.path())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let stdout = child.stdout.take().unwrap();
        let (ready, wait) = std::sync::mpsc::channel();
        let reader = std::thread::spawn(move || {
            if std::io::BufReader::new(stdout)
                .lines()
                .map_while(Result::ok)
                .any(|line| line == "press reached sink")
            {
                let _ = ready.send(());
            }
        });
        let entered = wait.recv_timeout(Duration::from_secs(10));
        let locked = Journal::open(home.path()).is_err();
        child.kill().unwrap();
        assert!(!child.wait().unwrap().success());
        reader.join().unwrap();
        entered.unwrap();
        assert!(locked, "the live helper holds the cross-process lock");
        let recovered = Journal::open(home.path()).unwrap();
        let error = recovered.require_fresh().unwrap_err();
        assert!(
            error.contains("keycode 37") && error.contains("remove only"),
            "{error}"
        );
        recovered.bind(&binding).unwrap();
        assert_eq!(recovered.releases().len(), 1);
    }

    #[test]
    fn journal_stores_unknown_before_exit_release_submission() {
        let (home, binding, mut journal) = journal_fixture();
        let state = owing(8);
        journal.sync(&binding, state.owing().debt.clone()).unwrap();
        let (posts, posting) = std::sync::mpsc::channel();
        let (resume, blocked) = std::sync::mpsc::channel();
        let (done, finished) = std::sync::mpsc::channel();
        let left = run_exit_settlement(
            Arc::clone(&state),
            move |worker| {
                let input = Input::with_state(
                    RecordingSink::default()
                        .held(false, 8)
                        .announce_posts(posts)
                        .hold_posts_until(blocked)
                        .lose_ack(0, false),
                    worker,
                );
                *input.journal.borrow_mut() = Some((journal, binding));
                assert_eq!(input.settle().unwrap_err().code, ErrorCode::InputUnsafe);
                drop(input);
                done.send(()).unwrap();
            },
            |_| {
                posting.recv_timeout(Duration::from_secs(10)).unwrap();
            },
        );
        assert!(left[0].contains("delivery unknown"));
        let bytes =
            std::fs::read(home.path().join(".pi-computer-use-input/release-debt.json")).unwrap();
        assert!(
            serde_json::from_slice::<Value>(&bytes).unwrap()["releases"][0]["ambiguous"]
                .as_bool()
                .unwrap()
        );
        resume.send(()).unwrap();
        finished.recv_timeout(Duration::from_secs(10)).unwrap();
    }

    #[test]
    fn exit_settlement_continues_after_journal_failure() {
        use std::os::unix::fs::PermissionsExt;
        let (home, binding, mut journal) = journal_fixture();
        let state = owing(8);
        let other = Owed {
            event: KEY_RELEASE_EVENT,
            detail: 9,
            ambiguous: false,
        };
        state.owing().debt.push(other);
        journal
            .sync(
                &binding,
                state
                    .owing()
                    .debt
                    .iter()
                    .copied()
                    .map(Owed::unknown)
                    .collect(),
            )
            .unwrap();
        let input = Input::with_state(
            RecordingSink::default().held(false, 8).held(false, 9),
            Arc::clone(&state),
        );
        *input.journal.borrow_mut() = Some((journal, binding));
        let dir = home.path().join(".pi-computer-use-input");
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o500)).unwrap();
        assert!(input.settle().is_err());
        assert_eq!(trace(&input), [("key-", 9, false), ("key-", 8, false)]);
        assert_eq!(state.report_exit(vec![], |_| {}), 3);
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
    }

    #[test]
    fn journaled_live_settlement_retries_a_definitely_rejected_release() {
        let (_home, binding, mut journal) = journal_fixture();
        let state = Arc::new(InputState::default());
        let owed = Owed {
            event: BUTTON_RELEASE_EVENT,
            detail: 6,
            ambiguous: false,
        };
        state.owing().debt.push(owed);
        journal.sync(&binding, vec![owed]).unwrap();
        let input = Input::with_state(RecordingSink::default().fail_post(0), state);
        *input.journal.borrow_mut() = Some((journal, binding));
        assert_eq!(input.settle().unwrap_err().code, ErrorCode::InputUnsafe);
        assert_eq!(input.state.owing().debt, [owed]);
        input.settle().unwrap();
        assert!(input.state.owing().debt.is_empty());
        assert_eq!(input.sink().events().len(), 1);
    }

    #[test]
    fn journal_keeps_unconfirmed_press_debt_when_reconnect_reports_up() {
        let (_home, binding, journal) = journal_fixture();
        let state = Arc::new(InputState::default());
        let input = Input::with_state(
            RecordingSink::default().lose_ack(0, false),
            Arc::clone(&state),
        );
        *input.journal.borrow_mut() = Some((journal, binding.clone()));
        assert!(Held::new(&input)
            .press(KEY_PRESS_EVENT, KEY_RELEASE_EVENT, 37)
            .is_err());
        assert!(input.sink().events().is_empty());
        drop(input);
        let journal = state.journal_slot().take().unwrap();
        let reconnect = Input::with_state(RecordingSink::default(), state);
        *reconnect.journal.borrow_mut() = Some((journal, binding));
        let error = reconnect.settle().unwrap_err();
        assert_eq!(error.code, ErrorCode::InputUnsafe);
        assert!(error.message.contains("keycode 37") && error.message.contains("queued"));
        assert!(reconnect.sink().events().is_empty());
        assert_eq!(
            reconnect
                .journal
                .borrow()
                .as_ref()
                .unwrap()
                .0
                .releases()
                .len(),
            1
        );
    }

    #[test]
    fn journaled_drag_press_uncertain_refuses_reconnect_when_up() {
        let (home, binding, journal) = journal_fixture();
        let path = home.path().join(".pi-computer-use-input/release-debt.json");
        let state = Arc::new(InputState::default());
        let input = Input::with_state(
            // Drag attempts: 0 = initial move, 1 = button 1 press (ack lost, not applied).
            RecordingSink::default().lose_ack(1, false),
            Arc::clone(&state),
        );
        *input.journal.borrow_mut() = Some((journal, binding.clone()));
        let error = input.drag(&[(1, 1), (5, 5)], "left").unwrap_err();
        assert_eq!(error.code, ErrorCode::InternalError);
        // Initial move completed; no button-down or button-up applied.
        assert_eq!(trace(&input), [("move", 0, true)]);
        let persisted: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(persisted["releases"][0]["event"], BUTTON_RELEASE_EVENT);
        assert_eq!(persisted["releases"][0]["detail"], 1);
        assert_eq!(persisted["releases"][0]["ambiguous"], true);
        let retained = std::fs::read(&path).unwrap();
        drop(input);

        let journal = state.journal_slot().take().unwrap();
        let reconnect = Input::with_state(RecordingSink::default(), Arc::clone(&state));
        *reconnect.journal.borrow_mut() = Some((journal, binding));
        let error = reconnect.settle().unwrap_err();
        assert_eq!(error.code, ErrorCode::InputUnsafe);
        assert!(error.message.contains("button 1") && error.message.contains("queued"));
        assert!(reconnect.sink().events().is_empty());
        assert_eq!(
            reconnect.move_pointer(2, 2).unwrap_err().code,
            ErrorCode::InputUnsafe
        );
        assert_eq!(
            reconnect.drag(&[(1, 1), (2, 2)], "left").unwrap_err().code,
            ErrorCode::InputUnsafe
        );
        assert_eq!(std::fs::read(&path).unwrap(), retained);
    }

    #[test]
    fn journaled_drag_motion_failure_and_release_outcomes() {
        // 1. Motion ack lost after button down: release posts without admission and clears debt.
        let (home, binding, journal) = journal_fixture();
        let path = home.path().join(".pi-computer-use-input/release-debt.json");
        let input = Input::with_sink(RecordingSink::default().lose_ack(2, true));
        *input.journal.borrow_mut() = Some((journal, binding));
        assert!(input.drag(&[(1, 1), (2, 2), (3, 3)], "left").is_err());
        assert_eq!(
            trace(&input),
            [
                ("move", 0, true),
                ("button+", 1, true),
                ("move", 0, true),
                ("button-", 1, false),
            ]
        );
        assert!(!path.exists());

        // 2. Deadline expires during drag motion: button releases, no later motion posts.
        let (home, binding, journal) = journal_fixture();
        let path = home.path().join(".pi-computer-use-input/release-debt.json");
        let input = Input::with_sink(RecordingSink::scripted(&json!({"expirePosts": [2]})))
            .with_deadline(Instant::now() + Duration::from_secs(3600));
        *input.journal.borrow_mut() = Some((journal, binding));
        let error = input.drag(&[(1, 1), (2, 2), (3, 3)], "left").unwrap_err();
        assert_eq!(error.code, ErrorCode::InputDeadlineExpired);
        // The release follows the refused motion's target check, so only `(kind, detail)` matters.
        let posts = trace(&input)
            .into_iter()
            .map(|(kind, detail, _)| (kind, detail))
            .collect::<Vec<_>>();
        assert_eq!(
            posts,
            [("move", 0), ("button+", 1), ("move", 0), ("button-", 1)]
        );
        assert!(!path.exists());

        // 3. Motion fails and the cleanup release (attempt 3) is definitely rejected:
        // button 1 stays retryable in memory and ambiguous on disk; reconnect retries first.
        let (home, binding, journal) = journal_fixture();
        let path = home.path().join(".pi-computer-use-input/release-debt.json");
        let state = Arc::new(InputState::default());
        let input = Input::with_state(
            RecordingSink::default().lose_ack(2, false).fail_post(3),
            Arc::clone(&state),
        );
        *input.journal.borrow_mut() = Some((journal, binding.clone()));
        assert!(input.drag(&[(1, 1), (2, 2)], "left").is_err());
        assert_eq!(trace(&input), [("move", 0, true), ("button+", 1, true)]);
        let owed = state.owing().debt.clone();
        assert_eq!(
            owed,
            [Owed {
                event: BUTTON_RELEASE_EVENT,
                detail: 1,
                ambiguous: false,
            }]
        );
        let persisted: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(persisted["releases"][0]["ambiguous"], true);
        drop(input);
        let journal = state.journal_slot().take().unwrap();
        let reconnect =
            Input::with_state(RecordingSink::default().held(true, 1), Arc::clone(&state));
        *reconnect.journal.borrow_mut() = Some((journal, binding));
        assert_eq!(
            reconnect.move_pointer(2, 2).unwrap_err().code,
            ErrorCode::InputUnsafe
        );
        reconnect.settle().unwrap();
        assert_eq!(trace(&reconnect), [("button-", 1, false)]);
        assert_eq!(reconnect.delivered_units(), 0);
        assert!(!path.exists());
        reconnect.move_pointer(2, 2).unwrap();

        // 4. Drag release ack lost while button remains down: reconnect never resends.
        let (home, binding, journal) = journal_fixture();
        let path = home.path().join(".pi-computer-use-input/release-debt.json");
        let state = Arc::new(InputState::default());
        let input = Input::with_state(
            RecordingSink::default().lose_ack(3, false),
            Arc::clone(&state),
        );
        *input.journal.borrow_mut() = Some((journal, binding.clone()));
        assert!(input.drag(&[(1, 1), (2, 2)], "left").is_err());
        assert_eq!(
            trace(&input),
            [("move", 0, true), ("button+", 1, true), ("move", 0, true)]
        );
        let retained = std::fs::read(&path).unwrap();
        drop(input);
        let journal = state.journal_slot().take().unwrap();
        let reconnect =
            Input::with_state(RecordingSink::default().held(true, 1), Arc::clone(&state));
        *reconnect.journal.borrow_mut() = Some((journal, binding));
        let error = reconnect.settle().unwrap_err();
        assert_eq!(error.code, ErrorCode::InputUnsafe);
        assert!(reconnect.sink().events().is_empty());
        assert_eq!(
            reconnect.move_pointer(2, 2).unwrap_err().code,
            ErrorCode::InputUnsafe
        );
        assert_eq!(std::fs::read(&path).unwrap(), retained);
    }

    #[test]
    fn chord_uncertain_second_press_keeps_debt_and_blocks_reconnect() {
        let (home, binding, journal) = journal_fixture();
        let path = home.path().join(".pi-computer-use-input/release-debt.json");
        let state = Arc::new(InputState::default());
        let input = Input::with_state(
            RecordingSink::default().lose_ack(1, false),
            Arc::clone(&state),
        );
        *input.journal.borrow_mut() = Some((journal, binding.clone()));
        assert!(input.keypress(&["control", "a"]).is_err());
        // Control (keycode 8) was confirmed before `a` (keycode 9) lost its ack, so cleanup
        // releases control without posting a release for `a`.
        assert_eq!(trace(&input), [("key+", 8, true), ("key-", 8, false)]);
        assert_eq!(state.unconfirmed_releases(), ["keycode 9"]);
        let persisted: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(persisted["releases"].as_array().unwrap().len(), 1);
        assert_eq!(persisted["releases"][0]["detail"], 9);
        assert_eq!(persisted["releases"][0]["ambiguous"], true);
        drop(input);

        let journal = state.journal_slot().take().unwrap();
        let reconnect = Input::with_state(RecordingSink::default(), Arc::clone(&state));
        *reconnect.journal.borrow_mut() = Some((journal, binding));
        let error = reconnect.settle().unwrap_err();
        assert_eq!(error.code, ErrorCode::InputUnsafe);
        assert!(error.message.contains("keycode 9") && error.message.contains("queued"));
        assert!(reconnect.sink().events().is_empty());
    }

    #[test]
    fn settle_orders_releases_newest_first_and_retains_remaining_debt() {
        let (home, binding, mut journal) = journal_fixture();
        let path = home.path().join(".pi-computer-use-input/release-debt.json");
        let state = Arc::new(InputState::default());
        let first = Owed {
            event: BUTTON_RELEASE_EVENT,
            detail: 1,
            ambiguous: false,
        };
        let second = Owed {
            event: KEY_RELEASE_EVENT,
            detail: 37,
            ambiguous: false,
        };
        state.owing().debt.extend([first, second]);
        journal
            .sync(&binding, vec![first.unknown(), second.unknown()])
            .unwrap();
        // Attempt 0 settles `keycode 37` first; attempt 1 (`button 1`) is rejected.
        let sink = RecordingSink::default()
            .held(true, 1)
            .held(false, 37)
            .fail_post(1);
        let input = Input::with_state(sink, Arc::clone(&state));
        *input.journal.borrow_mut() = Some((journal, binding));
        let error = input.settle().unwrap_err();
        assert_eq!(error.code, ErrorCode::InputUnsafe);
        assert!(error.message.contains("button 1"));
        assert!(!error.message.contains("keycode 37"));
        assert_eq!(trace(&input), [("key-", 37, false)]);
        assert_eq!(state.owing().debt, [first]);
        let persisted: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(persisted["releases"].as_array().unwrap().len(), 1);
        assert_eq!(persisted["releases"][0]["detail"], 1);
    }

    #[test]
    fn wrap_open_error_preserves_debt_and_recovery_context() {
        let (_home, binding, mut journal) = journal_fixture();
        let debt_state = owing(37);
        let raw = err("atom lookup failed", ErrorCode::InternalError);
        let wrapped = wrap_open_error(&debt_state, &journal, raw);
        assert_eq!(wrapped.code, ErrorCode::InputUnsafe);
        assert!(wrapped.message.contains("keycode 37"));
        assert!(wrapped.message.contains("could not be settled"));

        journal
            .sync(
                &binding,
                vec![Owed {
                    event: BUTTON_RELEASE_EVENT,
                    detail: 1,
                    ambiguous: true,
                }],
            )
            .unwrap();
        let clean_state = InputState::default();
        let wrapped = wrap_open_error(
            &clean_state,
            &journal,
            err("atom lookup failed", ErrorCode::InternalError),
        );
        assert_eq!(wrapped.code, ErrorCode::InputUnsafe);
        assert!(wrapped.message.contains("button 1"));
        assert!(wrapped.message.contains("remove only"));

        // Contended `open_fresh_journal` with in-memory debt still names the owed key.
        let (_contended_home, _contended_binding, held_journal) = journal_fixture();
        let contended_state = owing(37);
        let contended_error = contended_state
            .open_fresh_journal(_contended_home.path())
            .unwrap_err();
        assert_eq!(contended_error.code, ErrorCode::InputUnsafe);
        assert!(contended_error.message.contains("keycode 37"));
        assert!(contended_error
            .message
            .contains("cannot acquire release-debt lock"));
        drop(held_journal);
    }

    #[test]
    fn journal_write_failure_refuses_press_without_posting() {
        let (home, binding, journal) = journal_fixture();
        // The destination cannot be replaced by rename. Staging and rename are real.
        std::fs::create_dir(home.path().join(".pi-computer-use-input/release-debt.json")).unwrap();
        let input = Input::with_sink(RecordingSink::default());
        *input.journal.borrow_mut() = Some((journal, binding));
        let error = Held::new(&input)
            .press(KEY_PRESS_EVENT, KEY_RELEASE_EVENT, 37)
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::InputUnsafe);
        assert!(error.message.contains("not a regular file"));
        assert!(input.sink().events().is_empty());
        assert!(input.state().possibly_held().is_empty());
    }

    fn owing(detail: u8) -> Arc<InputState> {
        let state = Arc::new(InputState::default());
        state.owing().debt.push(Owed {
            event: KEY_RELEASE_EVENT,
            detail,
            ambiguous: false,
        });
        state
    }

    #[test]
    fn exit_settlement_that_times_out_keeps_the_release_delivery_unknown() {
        // The release is submitted, then the exit stops waiting before it confirms: the
        // wait ends when the sink signals the post began, not after an elapsed time. The
        // post stays open until the test releases it, after the snapshot.
        let state = owing(8);
        let (posts, posting) = std::sync::mpsc::channel();
        let (release, held_open) = std::sync::mpsc::channel();
        let left = settle_for_exit_with(
            Arc::clone(&state),
            move || {
                Ok(RecordingSink::default()
                    .held(false, 8)
                    .announce_posts(posts)
                    .hold_posts_until(held_open))
            },
            |_| {
                assert_eq!(posting.recv_timeout(Duration::from_secs(10)), Ok(0));
            },
        );
        assert_eq!(left, ["keycode 8 (delivery unknown, never resent)"]);
        assert!(
            state.owing().debt[0].ambiguous,
            "never resendable in-process"
        );
        let later = Input::with_state(RecordingSink::default().held(false, 8), state);
        assert_eq!(later.settle().unwrap_err().code, ErrorCode::InputUnsafe);
        assert!(later.sink().events().is_empty(), "never resent");
        release.send(()).expect("the held post is still waiting");

        // One that confirms in time is settled.
        let state = owing(8);
        let left = settle_for_exit(
            Arc::clone(&state),
            || Ok(RecordingSink::default().held(false, 8)),
            Duration::from_secs(5),
        );
        assert!(left.is_empty(), "{left:?}");
        assert!(state.unconfirmed_releases().is_empty());

        // No connection: nothing was submitted, so it stays a plain owed release.
        let state = owing(9);
        let left = settle_for_exit(
            Arc::clone(&state),
            || Err::<RecordingSink, _>(err("no display", ErrorCode::CapabilityDeferred)),
            Duration::from_secs(5),
        );
        assert_eq!(left, ["keycode 9"]);
        assert!(!state.owing().debt[0].ambiguous);

        // Nothing owed: no attempt.
        let left = settle_for_exit(
            Arc::new(InputState::default()),
            || -> Result<RecordingSink, ProtocolError> { panic!("must not connect") },
            Duration::from_secs(5),
        );
        assert!(left.is_empty());
    }

    #[test]
    fn first_post_ack_lost_is_uncertain_and_owed() {
        // The press is applied but its acknowledgment is lost, and cleanup is rejected.
        let state = Arc::new(InputState::default());
        let sink = RecordingSink::default().lose_ack(0, true).fail_post(1);
        let input = Input::with_state(sink, Arc::clone(&state));
        input.keypress(&["control"]).unwrap_err();
        assert_eq!(trace(&input), [("key+", 8, true)]);
        assert_eq!(input.delivered_units(), 0);
        assert!(input.delivery_uncertain());
        assert_eq!(state.unconfirmed_releases(), ["keycode 8"]);

        // The press was never confirmed, yet the next request releases it first.
        let next = Input::with_state(RecordingSink::default().held(false, 8), Arc::clone(&state));
        next.settle().unwrap();
        assert_eq!(trace(&next), [("key-", 8, false)]);
    }

    #[test]
    fn an_ambiguous_release_is_never_resent_blindly() {
        // The release was applied but unacknowledged: cleanup sees control up and stops.
        let input = Input::with_sink(RecordingSink::default().lose_ack(1, true));
        input.keypress(&["control"]).unwrap_err();
        assert_eq!(trace(&input), [("key+", 8, true), ("key-", 8, true)]);
        assert!(input.delivery_uncertain());
        assert!(input.state().unconfirmed_releases().is_empty());

        // Not applied: control is still down, but it may belong to another client now.
        let state = Arc::new(InputState::default());
        let sink = RecordingSink::default().lose_ack(1, false);
        let input = Input::with_state(sink, Arc::clone(&state));
        input.keypress(&["control"]).unwrap_err();
        assert_eq!(trace(&input), [("key+", 8, true)]);
        assert_eq!(state.unconfirmed_releases(), ["keycode 8"]);
        let held = Input::with_state(RecordingSink::default().held(false, 8), Arc::clone(&state));
        assert_eq!(held.settle().unwrap_err().code, ErrorCode::InputUnsafe);
        assert!(held.sink().events().is_empty(), "never resent");
        let up = Input::with_state(RecordingSink::default(), Arc::clone(&state));
        up.settle().unwrap();
        assert!(state.unconfirmed_releases().is_empty());

        // A failed query during cleanup keeps an ambiguous release owed.
        let input = Input::with_sink(RecordingSink::default().query_fails());
        let mut held = Held::new(&input);
        held.owed.push(Owed {
            event: KEY_RELEASE_EVENT,
            detail: 9,
            ambiguous: true,
        });
        drop(held);
        assert_eq!(input.state().unconfirmed_releases(), ["keycode 9"]);
        assert!(input.sink().events().is_empty());
    }

    #[test]
    fn a_panic_with_input_held_still_releases_every_owed_input() {
        // The second press panics with control down: both are released on unwind.
        let input = Input::with_sink(RecordingSink::default().panic_post(1));
        let outcome = catch_unwind(AssertUnwindSafe(|| input.keypress(&["control", "a"])));
        assert!(outcome.is_err());
        assert_eq!(
            trace(&input),
            [("key+", 8, true), ("key-", 9, false), ("key-", 8, false)]
        );

        // A panic inside one cleanup release does not skip the next.
        let input = Input::with_sink(
            RecordingSink::default()
                .refuse_admission_after(2)
                .panic_post(2),
        );
        let error = input.keypress(&["control", "shift", "a"]).unwrap_err();
        assert_eq!(error.code, ErrorCode::ForegroundRequired);
        assert_eq!(
            trace(&input),
            [("key+", 8, true), ("key+", 9, true), ("key-", 8, false)]
        );
        assert_eq!(input.state().unconfirmed_releases(), ["keycode 9"]);
    }

    #[test]
    fn unobservable_buttons_never_settle_debt_by_query() {
        // Horizontal scroll buttons have no core pointer state: the momentary press and
        // release still run, since no state can prove another client holds them.
        let input = Input::with_sink(RecordingSink::default().held(true, 7));
        input.scroll(0, 0, 1.0, 0.0).unwrap();
        assert_eq!(
            trace(&input),
            [
                ("move", 0, true),
                ("button+", 7, true),
                ("button-", 7, true)
            ]
        );

        // A release whose delivery is unknown is never settled by a query that cannot see it.
        let state = Arc::new(InputState::default());
        let sink = RecordingSink::default().lose_ack(2, true);
        let input = Input::with_state(sink, Arc::clone(&state));
        input.scroll(0, 0, 1.0, 0.0).unwrap_err();
        assert_eq!(state.unconfirmed_releases(), ["button 7"]);
        let later = Input::with_state(RecordingSink::default(), Arc::clone(&state));
        assert_eq!(later.settle().unwrap_err().code, ErrorCode::InputUnsafe);
        assert!(later.sink().events().is_empty(), "never resent");
        assert_eq!(state.unconfirmed_releases(), ["button 7"]);

        // An owed release that was never submitted settles only by a confirmed post.
        let state = Arc::new(InputState::default());
        state.owing().debt.push(Owed {
            event: BUTTON_RELEASE_EVENT,
            detail: 6,
            ambiguous: false,
        });
        let settled = Input::with_state(RecordingSink::default(), Arc::clone(&state));
        settled.settle().unwrap();
        assert_eq!(trace(&settled), [("button-", 6, false)]);
        assert!(state.unconfirmed_releases().is_empty());
    }

    #[test]
    fn observability_follows_the_pointer_mapping() {
        assert_eq!(observable_button(&[1, 2, 3, 4, 5, 6, 7], 5), Some(5));
        assert_eq!(observable_button(&[1, 2, 3, 4, 5, 6, 7], 7), None);
        assert_eq!(observable_button(&[3, 2, 1], 1), Some(3), "left-handed");
        assert_eq!(observable_button(&[1, 0, 3], 2), None, "disabled");
        assert_eq!(observable_button(&[1, 2, 3], 4), None, "unmapped");
        assert_eq!(observable_button(&[1, 2, 3], 0), None, "no button 0");

        // Physical 7 maps to logical 5 and physical 5 to logical 7.
        let swapped = [1, 2, 3, 4, 7, 6, 5];
        // Physical 7 is observable here, so a hold by another client refuses the press.
        let input = Input::with_sink(
            RecordingSink::default()
                .pointer_mapping(&swapped)
                .held(true, 7),
        );
        let error = input.scroll(0, 0, 1.0, 0.0).unwrap_err();
        assert_eq!(error.code, ErrorCode::InputUnsafe, "{}", error.message);
        assert_eq!(trace(&input), [("move", 0, true)]);
        // Physical 5 is not: its momentary press runs although another client holds it.
        let input = Input::with_sink(
            RecordingSink::default()
                .pointer_mapping(&swapped)
                .held(true, 5),
        );
        input.scroll(0, 0, 0.0, 1.0).unwrap();
        assert_eq!(
            trace(&input),
            [
                ("move", 0, true),
                ("button+", 5, true),
                ("button-", 5, true)
            ]
        );
        // And a delivery-unknown release of it is never settled by a query.
        let state = Arc::new(InputState::default());
        state.owing().debt.push(Owed {
            event: BUTTON_RELEASE_EVENT,
            detail: 5,
            ambiguous: true,
        });
        let later = Input::with_state(
            RecordingSink::default().pointer_mapping(&swapped),
            Arc::clone(&state),
        );
        assert_eq!(later.settle().unwrap_err().code, ErrorCode::InputUnsafe);
        assert_eq!(state.unconfirmed_releases(), ["button 5"]);
    }

    #[test]
    fn panic_after_normal_release_is_not_resent() {
        // The release reached the server, then the post panicked: delivery is unknown,
        // so cleanup observes control up instead of releasing it a second time.
        let input = Input::with_sink(RecordingSink::default().panic_after_post(1));
        let outcome = catch_unwind(AssertUnwindSafe(|| input.keypress(&["control"])));
        assert!(outcome.is_err());
        assert_eq!(trace(&input), [("key+", 8, true), ("key-", 8, true)]);
        assert!(input.state().unconfirmed_releases().is_empty());

        // The record turns ambiguous before the sink runs, so a panic cannot leave it
        // looking unsent.
        let input = Input::with_sink(RecordingSink::default().panic_after_post(1));
        let mut held = Held::new(&input);
        held.press(KEY_PRESS_EVENT, KEY_RELEASE_EVENT, 8).unwrap();
        let outcome = catch_unwind(AssertUnwindSafe(|| {
            let _ = held.release();
        }));
        assert!(outcome.is_err());
        assert_eq!(held.owed.len(), 1);
        assert!(held.owed[0].ambiguous, "marked before the sink ran");
    }

    #[test]
    fn cancellation_stops_before_the_next_unit_and_releases() {
        let state = Arc::new(InputState::default());
        let sink = RecordingSink::default().cancel_after(1, Arc::clone(&state));
        let input = Input::with_state(sink, Arc::clone(&state));
        let error = input.keypress(&["control", "a"]).unwrap_err();
        assert_eq!(error.code, ErrorCode::Cancelled);
        assert_eq!(trace(&input), [("key+", 8, true), ("key-", 8, false)]);
        assert!(state.unconfirmed_releases().is_empty());
        let later = Input::with_state(RecordingSink::default(), state);
        assert_eq!(
            later.move_pointer(1, 1).unwrap_err().code,
            ErrorCode::Cancelled
        );
        assert!(later.sink().events().is_empty());
    }

    #[test]
    fn nothing_is_submitted_once_the_deadline_passed() {
        // Already past: every pointer and keyboard action refuses before its first post.
        let input = Input::with_sink(RecordingSink::default()).with_deadline(Instant::now());
        let refused = [
            input.move_pointer(1, 1),
            input.click(1, 1, "left", 1),
            input.keypress(&["a"]),
            input.type_text("a"),
            input.drag(&[(1, 1), (2, 2)], "left"),
        ];
        for result in refused {
            assert_eq!(result.unwrap_err().code, ErrorCode::InputDeadlineExpired);
        }
        assert!(input.sink().events().is_empty());
        assert_eq!(input.delivered_units(), 0);
    }

    #[test]
    fn a_deadline_passing_in_the_target_checks_stops_before_the_post() {
        // The first target check blocks until the deadline passed, as a stalled X server
        // reply would: the motion it admitted and the press it admitted are never posted.
        for press in [false, true] {
            let deadline = Instant::now() + Duration::from_millis(20);
            let sink = RecordingSink::default().stall_admissions_until(0, deadline);
            let input = Input::with_sink(sink).with_deadline(deadline);
            let result = if press {
                input.keypress(&["a"])
            } else {
                input.move_pointer(1, 1)
            };
            assert_eq!(
                result.unwrap_err().code,
                ErrorCode::InputDeadlineExpired,
                "press {press}"
            );
            assert!(input.sink().events().is_empty(), "press {press}");
            assert!(input.state().possibly_held().is_empty(), "press {press}");
        }
    }

    #[test]
    fn a_deadline_after_a_press_still_sends_its_release() {
        // Shift is pressed in time; the deadline passes in the target check before `a`,
        // scripted at that admission rather than raced against the clock. `a` is never
        // pressed, and the release shift is owed still goes out (#1341).
        let sink = RecordingSink::default().expire_at_admission(1);
        let input =
            Input::with_sink(sink).with_deadline(Instant::now() + Duration::from_secs(3600));
        let error = input.type_text("A").unwrap_err();
        assert_eq!(error.code, ErrorCode::InputDeadlineExpired);
        // The release follows the refused press's target check, so the recording marks it
        // admitted; only the posts matter here.
        let posts = trace(&input)
            .into_iter()
            .map(|(kind, detail, _)| (kind, detail))
            .collect::<Vec<_>>();
        assert_eq!(posts, [("key+", 8), ("key-", 8)]);
        assert!(input.sink().held_inputs().is_empty());
        assert!(input.state().unconfirmed_releases().is_empty());
    }

    #[test]
    fn drag_rechecks_each_destination_at_effect() {
        // Three prevalidated points, then the third is covered after the first motion.
        let input = Input::with_sink(RecordingSink::default().cover_points_after(6));
        let error = input.drag(&[(1, 1), (2, 2), (3, 3)], "left").unwrap_err();
        assert_eq!(error.code, ErrorCode::OccludedTarget);
        assert_eq!(
            trace(&input),
            [
                ("move", 0, true),
                ("button+", 1, true),
                ("move", 0, true),
                ("button-", 1, false),
            ]
        );
        assert_eq!(input.sink().events()[2].x, 2);
    }

    #[test]
    fn drag_rechecks_start_before_press() {
        // The start is covered after the whole-path preflight: nothing posts.
        let input = Input::with_sink(RecordingSink::default().cover_points_after(3));
        let error = input.drag(&[(1, 1), (2, 2), (3, 3)], "left").unwrap_err();
        assert_eq!(error.code, ErrorCode::OccludedTarget);
        assert!(input.sink().events().is_empty());

        // Covered after the start motion: the button never goes down.
        let input = Input::with_sink(RecordingSink::default().cover_points_after(3));
        input.drag(&[(1, 1), (2, 2)], "left").unwrap_err();
        assert_eq!(trace(&input), [("move", 0, true)]);

        // Clicks and scrolls recheck their point before each press too.
        let input = Input::with_sink(RecordingSink::default().cover_points_after(2));
        input.click(1, 1, "left", 1).unwrap_err();
        assert_eq!(trace(&input), [("move", 0, true)]);
        let input = Input::with_sink(RecordingSink::default().cover_points_after(3));
        input.scroll(1, 1, 0.0, 300.0).unwrap_err();
        assert_eq!(
            trace(&input),
            [
                ("move", 0, true),
                ("button+", 5, true),
                ("button-", 5, true)
            ]
        );
    }

    #[test]
    fn scroll_reads_pixels_as_wheel_clicks() {
        for (pixels, clicks) in [
            (0.0, 0),
            (-0.0, 0),
            (1.0, 1),
            (-1.0, -1),
            (149.0, 1),
            (150.0, 2),
            (-150.0, -2),
            (10_000.0, 100),
            (50_000.0, 100),
            (-50_000.0, -100),
            (1e300, 100),
            (-1e300, -100),
            (f64::NAN, 0),
            (f64::INFINITY, 0),
            (f64::NEG_INFINITY, 0),
        ] {
            assert_eq!(wheel_clicks(pixels), clicks, "{pixels}");
        }
    }

    #[test]
    fn scroll_posts_the_buttons_and_reports_the_wheel_data() {
        // Positive deltas are right and down; wheel data is positive right and up.
        for (dx, dy, buttons, wheel) in [
            (200.0, 300.0, [5, 5, 5, 7, 7], (240, -360)),
            (-200.0, -300.0, [4, 4, 4, 6, 6], (-240, 360)),
        ] {
            let input = Input::with_sink(RecordingSink::default());
            assert_eq!(input.scroll(1, 1, dx, dy).unwrap(), wheel);
            let pressed = trace(&input)
                .into_iter()
                .filter(|(kind, ..)| *kind == "button+")
                .map(|(_, button, _)| button)
                .collect::<Vec<_>>();
            assert_eq!(pressed, buttons);
        }
    }

    #[test]
    fn input_already_held_by_another_client_is_refused() {
        let input = Input::with_sink(RecordingSink::default().held(false, 8));
        let error = input.keypress(&["control"]).unwrap_err();
        assert_eq!(error.code, ErrorCode::InputUnsafe);
        assert!(error.message.contains("keycode 8"), "{}", error.message);
        assert!(input.sink().events().is_empty());

        let input = Input::with_sink(RecordingSink::default().held(true, 1));
        assert_eq!(
            input.click(1, 1, "left", 1).unwrap_err().code,
            ErrorCode::InputUnsafe
        );
        assert_eq!(trace(&input), [("move", 0, true)]);

        let input = Input::with_sink(RecordingSink::default().query_fails());
        assert_eq!(
            input.keypress(&["control"]).unwrap_err().code,
            ErrorCode::InternalError
        );
        assert!(input.sink().events().is_empty());
    }

    #[test]
    fn rejected_input_posts_nothing() {
        let input = Input::with_sink(RecordingSink::default());
        assert_eq!(
            input.type_text("a\u{e9}").unwrap_err().code,
            ErrorCode::InvalidRequest
        );
        assert_eq!(
            input.keypress(&["control", "nope"]).unwrap_err().code,
            ErrorCode::InvalidRequest
        );
        assert_eq!(
            input.keypress(&[]).unwrap_err().code,
            ErrorCode::InvalidRequest
        );
        assert_eq!(
            input.keypress(&["control", "Ctrl"]).unwrap_err().code,
            ErrorCode::InvalidRequest
        );
        assert_eq!(
            input.drag(&[(1, 1)], "left").unwrap_err().code,
            ErrorCode::InvalidRequest
        );
        assert_eq!(
            input.click(1, 1, "fourth", 1).unwrap_err().code,
            ErrorCode::InvalidRequest
        );
        let blocked = Input::with_sink(RecordingSink::default().refuse_points());
        assert_eq!(
            blocked.click(1, 1, "left", 1).unwrap_err().code,
            ErrorCode::CoordinateBlocked
        );
        assert_eq!(
            blocked.drag(&[(1, 1), (2, 2)], "left").unwrap_err().code,
            ErrorCode::CoordinateBlocked
        );
        assert_eq!(
            blocked.scroll(1, 1, 1.0, 0.0).unwrap_err().code,
            ErrorCode::CoordinateBlocked
        );
        assert_eq!(
            blocked.move_pointer(1, 1).unwrap_err().code,
            ErrorCode::CoordinateBlocked
        );
        assert!(input.sink().events().is_empty() && blocked.sink().events().is_empty());
        assert_eq!(input.delivered_units() + blocked.delivered_units(), 0);
    }

    #[test]
    fn decode_limits() {
        assert_eq!(
            decode(&[1, 2, 3, 0], 1, 1, 24, ImageOrder::LSB_FIRST).unwrap(),
            vec![3, 2, 1, 255]
        );
        assert!(decode(&[0; 2], 1, 1, 16, ImageOrder::LSB_FIRST).is_err());
    }

    #[test]
    fn session_kind_policy_keysyms_and_cleanup_error_helpers() {
        assert_eq!(SessionKind::X11.as_str(), "x11");
        assert_eq!(SessionKind::Wayland.as_str(), "wayland");
        assert_eq!(SessionKind::Headless.as_str(), "headless");

        assert_eq!(
            PhysicalPolicy::parse(None).unwrap(),
            PhysicalPolicy::Default
        );
        assert_eq!(
            PhysicalPolicy::parse(Some("default")).unwrap(),
            PhysicalPolicy::Default
        );
        assert_eq!(
            PhysicalPolicy::parse(Some("background")).unwrap(),
            PhysicalPolicy::Background
        );
        assert_eq!(
            PhysicalPolicy::parse(Some("foreground")).unwrap(),
            PhysicalPolicy::Foreground
        );
        assert_eq!(
            PhysicalPolicy::parse(Some("ax_only")).unwrap(),
            PhysicalPolicy::AxOnly
        );
        assert_eq!(
            PhysicalPolicy::parse(Some("invalid")).unwrap_err().code,
            ErrorCode::InvalidRequest
        );

        assert_eq!(named_keysym("escape"), Some(0xff1b));
        assert_eq!(named_keysym("backspace"), Some(0xff08));
        assert_eq!(named_keysym("delete"), Some(0xffff));
        assert_eq!(named_keysym("space"), Some(0x20));
        assert_eq!(named_keysym("left"), Some(0xff51));
        assert_eq!(named_keysym("up"), Some(0xff52));
        assert_eq!(named_keysym("right"), Some(0xff53));
        assert_eq!(named_keysym("down"), Some(0xff54));
        assert_eq!(named_keysym("home"), Some(0xff50));
        assert_eq!(named_keysym("end"), Some(0xff57));
        assert_eq!(named_keysym("pageup"), Some(0xff55));
        assert_eq!(named_keysym("pagedown"), Some(0xff56));
        assert_eq!(named_keysym("shift"), Some(0xffe1));
        assert_eq!(named_keysym("option"), Some(0xffe9));
        assert_eq!(named_keysym("cmd"), Some(0xffeb));
        assert_eq!(named_keysym("a"), Some(u32::from(b'a')));
        assert_eq!(named_keysym("f0"), None);
        assert_eq!(named_keysym("f36"), None);
        assert_eq!(named_keysym("unknown"), None);

        let input = Input::with_state(
            crate::testing::RecordingSink::default(),
            Arc::new(InputState::default()),
        );
        assert!(input.with_cleanup_error(Ok(())).is_ok());
        input
            .cleanup_error
            .replace(Some(err("journal write failed", ErrorCode::InputUnsafe)));
        let only_cleanup = input.with_cleanup_error(Ok(())).unwrap_err();
        assert_eq!(only_cleanup.code, ErrorCode::InputUnsafe);
        assert_eq!(only_cleanup.message, "journal write failed");

        input
            .cleanup_error
            .replace(Some(err("journal clear failed", ErrorCode::InputUnsafe)));
        let combined = input
            .with_cleanup_error(Err(err("action failed", ErrorCode::CoordinateBlocked)))
            .unwrap_err();
        assert_eq!(combined.code, ErrorCode::CoordinateBlocked);
        assert_eq!(
            combined.message,
            "action failed; cleanup: journal clear failed"
        );
    }
}

/// `windows_of` against a scripted X server on a socket pair: real x11rb wire traffic, with
/// a dropped connection or an X11 error injected at one named request.
#[cfg(test)]
mod wire_tests {
    use super::*;
    use std::collections::HashMap;
    use std::io::{Read, Write};
    use std::os::unix::net::UnixStream;
    use x11rb::protocol::xproto::{BackingStore, Screen, Setup};
    use x11rb::rust_connection::DefaultStream;
    use x11rb::x11_utils::Serialize;

    const ROOT: Window = 0x100;

    /// How the server answers the faulted request.
    #[derive(Debug, Clone, Copy, PartialEq)]
    enum Fault {
        /// Close the connection instead of replying.
        Disconnect,
        /// Reply with `BadWindow`, keeping the connection.
        Error,
    }

    /// A client window; `None` properties are genuinely absent (a successful empty reply).
    struct Fake {
        id: Window,
        pid: u32,
        net_name: Option<&'static str>,
        name: Option<&'static str>,
        /// `WM_CLASS` as its type and value.
        class: Option<(Atom, Vec<u8>)>,
    }

    fn windows(class: Option<(Atom, Vec<u8>)>) -> Vec<Fake> {
        vec![
            Fake {
                id: 0x401,
                pid: 42,
                net_name: Some("Vault"),
                name: None,
                class: Some((31, b"keepassxc\0KeePassXC\0".to_vec())),
            },
            // No `_NET_WM_NAME`, and `class` as `WM_CLASS`: `None` is absent, not failed.
            Fake {
                id: 0x402,
                pid: 43,
                net_name: None,
                name: Some("Editor"),
                class,
            },
        ]
    }

    fn setup() -> Vec<u8> {
        let mut setup = Setup {
            status: 1,
            protocol_major_version: 11,
            protocol_minor_version: 0,
            length: 0,
            release_number: 0,
            resource_id_base: 0x0400_0000,
            resource_id_mask: 0x001f_ffff,
            motion_buffer_size: 0,
            maximum_request_length: u16::MAX,
            image_byte_order: ImageOrder::LSB_FIRST,
            bitmap_format_bit_order: ImageOrder::LSB_FIRST,
            bitmap_format_scanline_unit: 32,
            bitmap_format_scanline_pad: 32,
            min_keycode: 8,
            max_keycode: 255,
            vendor: b"fixture".to_vec(),
            pixmap_formats: Vec::new(),
            roots: vec![Screen {
                root: ROOT,
                default_colormap: 0,
                white_pixel: 0,
                black_pixel: 0,
                current_input_masks: EventMask::NO_EVENT,
                width_in_pixels: 1920,
                height_in_pixels: 1080,
                width_in_millimeters: 500,
                height_in_millimeters: 300,
                min_installed_maps: 1,
                max_installed_maps: 1,
                root_visual: 0,
                backing_stores: BackingStore::NOT_USEFUL,
                save_unders: false,
                root_depth: 24,
                allowed_depths: Vec::new(),
            }],
        };
        setup.length = u16::try_from((setup.serialize().len() - 8).div_ceil(4)).unwrap();
        setup.serialize()
    }

    /// A reply packet: `body` fills bytes 8..32, `extra` follows, padded to 4 bytes.
    fn reply(seq: u16, data: u8, body: &[u8], extra: &[u8]) -> Vec<u8> {
        let padded = extra.len().div_ceil(4) * 4;
        let mut out = vec![1, data];
        out.extend(seq.to_ne_bytes());
        out.extend(u32::try_from(padded / 4).unwrap().to_ne_bytes());
        out.extend(body);
        out.resize(32, 0);
        out.extend(extra);
        out.resize(32 + padded, 0);
        out
    }

    /// A `GetProperty` reply to a request for type `wanted` (0: any) of at most `longs`
    /// 32-bit units, as X11 answers: `None` is a missing property, another type than
    /// `wanted` carries no value, and a longer value is cut short with `bytes_after` set.
    fn property(seq: u16, wanted: Atom, longs: u32, value: Option<(Atom, u8, Vec<u8>)>) -> Vec<u8> {
        raw(
            seq,
            wanted,
            longs,
            value.map(|(kind, format, bytes)| (kind, format, bytes, 0)),
        )
    }

    /// A property value as type, format, bytes, and extra `bytes_after` the server claims it
    /// left unread: a reply no conforming request of `u32::MAX` units gets.
    type Raw = (Atom, u8, Vec<u8>, u32);

    /// [`property`] with `value`'s extra `bytes_after` added.
    fn raw(seq: u16, wanted: Atom, longs: u32, value: Option<Raw>) -> Vec<u8> {
        let (kind, format, bytes, after) = value.unwrap_or((0, 0, Vec::new(), 0));
        let max = if wanted != 0 && wanted != kind {
            0
        } else {
            usize::try_from(longs).unwrap().saturating_mul(4)
        };
        let sent = &bytes[..bytes.len().min(max)];
        let units = if format == 0 {
            0
        } else {
            sent.len() / usize::from(format / 8)
        };
        let mut body = kind.to_ne_bytes().to_vec();
        body.extend((u32::try_from(bytes.len() - sent.len()).unwrap() + after).to_ne_bytes());
        body.extend(u32::try_from(units).unwrap().to_ne_bytes());
        reply(seq, format, &body, sent)
    }

    fn words(values: &[u32]) -> Vec<u8> {
        values.iter().flat_map(|v| v.to_ne_bytes()).collect()
    }

    /// Serve `fakes` on `stream` until the client hangs up, answering a property labelled in
    /// `overrides` with its value on every window, and the first request labelled `fault.0`
    /// with `fault.1`. Returns each request's label.
    fn serve(
        stream: UnixStream,
        fakes: Vec<Fake>,
        overrides: Vec<(&'static str, Option<Raw>)>,
        fault: Option<(&'static str, Fault)>,
    ) -> Vec<String> {
        serve_with_tree(stream, fakes, HashMap::new(), overrides, fault)
    }

    fn serve_with_tree(
        mut stream: UnixStream,
        fakes: Vec<Fake>,
        tree_children: HashMap<Window, Vec<Window>>,
        overrides: Vec<(&'static str, Option<Raw>)>,
        fault: Option<(&'static str, Fault)>,
    ) -> Vec<String> {
        let mut request = [0u8; 12];
        stream.read_exact(&mut request).unwrap();
        stream.write_all(&setup()).unwrap();
        let mut atoms = HashMap::<Atom, String>::new();
        let mut labels = Vec::new();
        let mut fault = fault;
        for seq in 1u16.. {
            let mut header = [0u8; 4];
            if stream.read_exact(&mut header).is_err() {
                break;
            }
            let length = usize::from(u16::from_ne_bytes([header[2], header[3]])) * 4;
            let mut body = vec![0u8; length - 4];
            stream.read_exact(&mut body).unwrap();
            let full = [header.to_vec(), body].concat();
            let word = |at: usize| u32::from_ne_bytes(full[at..at + 4].try_into().unwrap());
            let label = match full[0] {
                16 => "intern".to_owned(),
                20 => match word(8) {
                    67 => "WM_CLASS".to_owned(),
                    39 => "WM_NAME".to_owned(),
                    atom => atoms.get(&atom).cloned().unwrap_or_default(),
                },
                14 => "geometry".to_owned(),
                15 => "query_tree".to_owned(),
                40 => "translate".to_owned(),
                3 => "attributes".to_owned(),
                opcode => format!("unexpected opcode {opcode}"),
            };
            labels.push(label.clone());
            match fault {
                Some((at, how)) if at == label => {
                    fault = None;
                    if how == Fault::Disconnect {
                        break;
                    }
                    let mut error = vec![0, 3];
                    error.extend(seq.to_ne_bytes());
                    error.extend(word(4).to_ne_bytes());
                    error.extend([0, 0, full[0]]);
                    error.resize(32, 0);
                    stream.write_all(&error).unwrap();
                    continue;
                }
                _ => {}
            }
            let window = word(4);
            let fake = fakes.iter().find(|fake| fake.id == window);
            let text = |text: Option<&str>| text.map(|t| (31, 8, t.as_bytes().to_vec()));
            let answer = |value| property(seq, word(12), word(20), value);
            let overridden = overrides.iter().find(|(at, _)| *at == label);
            let packet = match (full[0], label.as_str()) {
                (20, _) if overridden.is_some() => {
                    raw(seq, word(12), word(20), overridden.unwrap().1.clone())
                }
                (16, _) => {
                    let len = usize::from(u16::from_ne_bytes([full[4], full[5]]));
                    let name = String::from_utf8(full[8..8 + len].to_vec()).unwrap();
                    let atom = 0x200 + u32::try_from(atoms.len()).unwrap();
                    atoms.insert(atom, name);
                    reply(seq, 0, &atom.to_ne_bytes(), &[])
                }
                (14, _) => reply(
                    seq,
                    24,
                    &[
                        ROOT.to_ne_bytes().as_slice(),
                        &words(&[0, 100 | (80 << 16), 0]),
                    ]
                    .concat(),
                    &[],
                ),
                (15, _) => {
                    let children = tree_children.get(&window).cloned().unwrap_or_default();
                    let child_count = u16::try_from(children.len()).unwrap();
                    let mut body = Vec::with_capacity(10);
                    body.extend(ROOT.to_ne_bytes());
                    body.extend(0u32.to_ne_bytes());
                    body.extend(child_count.to_ne_bytes());
                    reply(seq, 0, &body, &words(&children))
                }
                (40, _) => reply(
                    seq,
                    1,
                    &[0u32.to_ne_bytes(), (10u32 | (20 << 16)).to_ne_bytes()].concat(),
                    &[],
                ),
                // `GetWindowAttributes`: a viewable window (`map_state` at byte 26).
                (3, _) => {
                    let mut body = [0u8; 24];
                    body[18] = 2;
                    reply(seq, 0, &body, &[0; 12])
                }
                (_, "_NET_ACTIVE_WINDOW") => answer(Some((33, 32, words(&[0x401])))),
                (_, "_NET_CLIENT_LIST_STACKING" | "_NET_CLIENT_LIST") => {
                    let ids = fakes.iter().map(|fake| fake.id).collect::<Vec<_>>();
                    answer(Some((33, 32, words(&ids))))
                }
                (_, "WM_STATE") => {
                    let wm_state_atom = atoms
                        .iter()
                        .find(|(_, name)| *name == "WM_STATE")
                        .map(|(&atom, _)| atom)
                        .unwrap_or(0x208);
                    answer(fake.map(|_| (wm_state_atom, 32, words(&[1, 0]))))
                }
                (_, "_NET_WM_PID") => answer(fake.map(|fake| (6, 32, words(&[fake.pid])))),
                (_, "_NET_WM_NAME") => {
                    let utf8 = atoms.iter().find(|(_, name)| *name == "UTF8_STRING");
                    let name = text(fake.and_then(|fake| fake.net_name));
                    answer(
                        name.zip(utf8)
                            .map(|((_, format, name), (&utf8, _))| (utf8, format, name)),
                    )
                }
                (_, "WM_NAME") => answer(text(fake.and_then(|fake| fake.name))),
                (_, "WM_CLASS") => answer(
                    fake.and_then(|fake| fake.class.clone())
                        .map(|(kind, class)| (kind, 8, class)),
                ),
                // `_NET_WM_STATE` and anything unscripted: absent.
                _ => answer(None),
            };
            stream.write_all(&packet).unwrap();
        }
        labels
    }

    /// `windows_of` over a fresh scripted server, and the requests it made.
    fn listing(
        fault: Option<(&'static str, Fault)>,
    ) -> (Result<Vec<WindowInfo>, ProtocolError>, Vec<String>) {
        scripted(None, Vec::new(), fault)
    }

    /// [`listing`] with `class` as the second window's `WM_CLASS`.
    fn classed(
        class: Option<(Atom, Vec<u8>)>,
        fault: Option<(&'static str, Fault)>,
    ) -> (Result<Vec<WindowInfo>, ProtocolError>, Vec<String>) {
        scripted(class, Vec::new(), fault)
    }

    /// [`classed`] with `overrides` answering the properties they label.
    fn scripted(
        class: Option<(Atom, Vec<u8>)>,
        overrides: Vec<(&'static str, Option<Raw>)>,
        fault: Option<(&'static str, Fault)>,
    ) -> (Result<Vec<WindowInfo>, ProtocolError>, Vec<String>) {
        let (client, server) = UnixStream::pair().unwrap();
        let served = std::thread::spawn(move || serve(server, windows(class), overrides, fault));
        let (stream, _) = DefaultStream::from_unix_stream(client).unwrap();
        let listed = RustConnection::connect_to_stream(stream, 0)
            .map_err(xerr)
            .and_then(|conn| windows_of(&conn, 0));
        (listed, served.join().unwrap())
    }

    #[test]
    fn admitting_the_target_interns_its_atoms_once_per_connection() {
        let (client, server) = UnixStream::pair().unwrap();
        let served = std::thread::spawn(move || serve(server, windows(None), Vec::new(), None));
        let (stream, _) = DefaultStream::from_unix_stream(client).unwrap();
        let conn = RustConnection::connect_to_stream(stream, 0).unwrap();
        let sink = XtestSink::new(conn, ROOT, 0x401).unwrap();
        for _ in 0..5 {
            sink.admit().unwrap();
        }
        drop(sink);
        let labels = served.join().unwrap();
        assert_eq!(labels.iter().filter(|l| *l == "intern").count(), 3);
        assert!(!labels.iter().any(|l| l.starts_with("unexpected")));
    }

    #[test]
    fn complete_listing_reads_class_and_keeps_an_absent_class_absent() {
        let (listed, labels) = listing(None);
        let listed = listed.unwrap();
        assert!(
            !labels.iter().any(|l| l.starts_with("unexpected")),
            "{labels:?}"
        );
        let by_id = |id| listed.iter().find(|w| w.id == id).unwrap();
        let vault = by_id(0x401);
        assert_eq!(
            vault.wm_class,
            Some(("keepassxc".to_owned(), "KeePassXC".to_owned()))
        );
        assert_eq!(
            (vault.pid, vault.title.as_str(), vault.focused),
            (42, "Vault", true)
        );
        assert_eq!(
            vault.frame,
            Rect {
                x: 10,
                y: 20,
                width: 100,
                height: 80
            }
        );
        // A successful reply without `WM_CLASS` is absence: the window still lists.
        let editor = by_id(0x402);
        assert_eq!(editor.wm_class, None);
        assert_eq!((editor.pid, editor.title.as_str()), (43, "Editor"));
    }

    #[test]
    fn disconnect_after_atoms_fails_the_listing() {
        let (listed, labels) = listing(Some(("_NET_ACTIVE_WINDOW", Fault::Disconnect)));
        assert_eq!(labels.iter().filter(|l| *l == "intern").count(), 9);
        let error = listed.unwrap_err();
        assert_eq!(error.code, ErrorCode::InternalError);
    }

    #[test]
    fn any_failed_read_fails_the_whole_listing() {
        for at in [
            "intern",
            "_NET_ACTIVE_WINDOW",
            "_NET_CLIENT_LIST_STACKING",
            "geometry",
            "translate",
            "_NET_WM_STATE",
            "WM_CLASS",
            "_NET_WM_PID",
            "_NET_WM_NAME",
            "WM_NAME",
        ] {
            for how in [Fault::Disconnect, Fault::Error] {
                let (listed, labels) = listing(Some((at, how)));
                assert!(labels.iter().any(|l| l == at), "{at} never requested");
                assert!(listed.is_err(), "{at} {how:?} still listed {listed:?}");
            }
        }
    }

    #[test]
    fn a_class_read_incompletely_fails_the_listing() {
        // A `UTF8_STRING` class, and one past the 4 KiB read: unread, never absent.
        let long = [b"vault\0".as_slice(), &[b'K'; 4096], b"\0"].concat();
        // `UTF8_STRING` is the eighth atom `Atoms::new` interns.
        for class in [(0x200 + 7, b"vault\0Vault\0".to_vec()), (31, long)] {
            let (listed, _) = classed(Some(class.clone()), None);
            assert!(listed.is_err(), "{class:?} listed {listed:?}");
        }
        // A whole but malformed class is read, and attributes nothing.
        let (listed, _) = classed(Some((31, b"Vault".to_vec())), None);
        assert_eq!(
            listed
                .unwrap()
                .iter()
                .find(|w| w.id == 0x402)
                .unwrap()
                .wm_class,
            None
        );
    }

    #[test]
    fn malformed_pid_refuses_listing() {
        // A present `_NET_WM_PID` of another type, another format, or not read whole is
        // unread, never absent: as absent its window would pair with no root (#1311).
        for (case, pid) in [
            ("wrong type", (31, 32, words(&[43]), 0)),
            // Another type with an empty value: only the type tells it from absence.
            ("wrong type, empty", (31, 32, Vec::new(), 0)),
            ("wrong format", (6, 16, 43u16.to_ne_bytes().to_vec(), 0)),
            ("truncated", (6, 32, words(&[43]), 4)),
        ] {
            let (listed, labels) = scripted(None, vec![("_NET_WM_PID", Some(pid))], None);
            assert!(
                labels.iter().any(|l| l == "_NET_WM_PID"),
                "{case}: {labels:?}"
            );
            let error = listed.expect_err(case);
            assert_eq!(error.code, ErrorCode::InternalError, "{case}");
        }
        // A genuinely missing `_NET_WM_PID` stays absent by design: the windows still list,
        // pairing with no root, so a root of their process stays `unpaired`.
        let (listed, _) = scripted(None, vec![("_NET_WM_PID", None)], None);
        let listed = listed.unwrap();
        assert_eq!(listed.len(), 2);
        assert!(listed.iter().all(|w| w.pid == 0), "{listed:?}");
    }

    #[test]
    fn client_list_fallback_lists_and_fails_closed() {
        // No `_NET_CLIENT_LIST_STACKING`: the listing falls back to `_NET_CLIENT_LIST`.
        let absent = || vec![("_NET_CLIENT_LIST_STACKING", None)];
        let (listed, labels) = scripted(None, absent(), None);
        assert!(labels.iter().any(|l| l == "_NET_CLIENT_LIST"), "{labels:?}");
        let mut ids = listed.unwrap().iter().map(|w| w.id).collect::<Vec<_>>();
        ids.sort_unstable();
        assert_eq!(ids, [0x401, 0x402]);
        for how in [Fault::Disconnect, Fault::Error] {
            let (listed, labels) = scripted(None, absent(), Some(("_NET_CLIENT_LIST", how)));
            assert!(labels.iter().any(|l| l == "_NET_CLIENT_LIST"), "{labels:?}");
            assert!(listed.is_err(), "fallback {how:?} still listed {listed:?}");
        }
    }

    #[test]
    fn query_tree_fallback_lists_wm_state_clients_and_fails_closed() {
        let absent_lists = || {
            vec![
                ("_NET_CLIENT_LIST_STACKING", None),
                ("_NET_CLIENT_LIST", None),
            ]
        };
        // Reparented WM frame `0x300` (no `WM_STATE`) wraps client `0x401` (which also has an
        // unmapped child `0x500` that must not be descended into), alongside direct client `0x402`
        // and container `0x301` (no `WM_STATE`).
        let tree = HashMap::from([
            (ROOT, vec![0x300, 0x402, 0x301]),
            (0x300, vec![0x401]),
            (0x401, vec![0x500]),
        ]);
        let (client, server) = UnixStream::pair().unwrap();
        let tree_clone = tree.clone();
        let served = std::thread::spawn(move || {
            serve_with_tree(server, windows(None), tree_clone, absent_lists(), None)
        });
        let (stream, _) = DefaultStream::from_unix_stream(client).unwrap();
        let listed = RustConnection::connect_to_stream(stream, 0)
            .map_err(xerr)
            .and_then(|conn| windows_of(&conn, 0))
            .unwrap();
        let labels = served.join().unwrap();
        assert!(labels.iter().any(|l| l == "query_tree"), "{labels:?}");
        assert!(labels.iter().any(|l| l == "WM_STATE"), "{labels:?}");
        assert_eq!(
            listed.iter().map(|w| w.id).collect::<Vec<_>>(),
            vec![0x401, 0x402]
        );
        let vault = listed.iter().find(|w| w.id == 0x401).unwrap();
        assert_eq!(
            vault.wm_class,
            Some(("keepassxc".to_owned(), "KeePassXC".to_owned()))
        );
        assert_eq!(
            (vault.pid, vault.title.as_str(), vault.focused),
            (42, "Vault", true)
        );

        for at in ["query_tree", "WM_STATE"] {
            for how in [Fault::Disconnect, Fault::Error] {
                let (client, server) = UnixStream::pair().unwrap();
                let tree_clone = tree.clone();
                let served = std::thread::spawn(move || {
                    serve_with_tree(
                        server,
                        windows(None),
                        tree_clone,
                        absent_lists(),
                        Some((at, how)),
                    )
                });
                let (stream, _) = DefaultStream::from_unix_stream(client).unwrap();
                let listed = RustConnection::connect_to_stream(stream, 0)
                    .map_err(xerr)
                    .and_then(|conn| windows_of(&conn, 0));
                let labels = served.join().unwrap();
                assert!(labels.iter().any(|l| l == at), "{at} never requested");
                assert!(listed.is_err(), "{at} {how:?} still listed {listed:?}");
            }
        }
    }

    #[test]
    fn query_tree_fallback_respects_depth_and_window_bounds() {
        let tree = HashMap::from([
            (ROOT, vec![0x300, 0x402]),
            (0x300, vec![0x301]),
            (0x301, vec![0x401]),
        ]);
        // Max depth 2 stops at `0x301`, which still has child `0x401` -> fail closed.
        let (client, server) = UnixStream::pair().unwrap();
        let tree_depth = tree.clone();
        let served = std::thread::spawn(move || {
            serve_with_tree(server, windows(None), tree_depth, Vec::new(), None)
        });
        let (stream, _) = DefaultStream::from_unix_stream(client).unwrap();
        let conn = RustConnection::connect_to_stream(stream, 0).unwrap();
        let wm_state = intern(&conn, "WM_STATE").unwrap();
        let limited_depth = client_windows_from_tree_bounded(&conn, ROOT, wm_state, 2, 32);
        drop(conn);
        served.join().unwrap();
        assert_eq!(limited_depth.unwrap_err().code, ErrorCode::InternalError);

        // An empty leaf container at max_depth has no unexamined descendants -> succeeds.
        let leaf_tree = HashMap::from([(ROOT, vec![0x300, 0x402]), (0x300, vec![0x301])]);
        let (client, server) = UnixStream::pair().unwrap();
        let served = std::thread::spawn(move || {
            serve_with_tree(server, windows(None), leaf_tree, Vec::new(), None)
        });
        let (stream, _) = DefaultStream::from_unix_stream(client).unwrap();
        let conn = RustConnection::connect_to_stream(stream, 0).unwrap();
        let wm_state = intern(&conn, "WM_STATE").unwrap();
        let leaf_listed = client_windows_from_tree_bounded(&conn, ROOT, wm_state, 2, 32).unwrap();
        drop(conn);
        served.join().unwrap();
        assert_eq!(leaf_listed, vec![0x402]);

        // Max windows 1 stops before inspecting `0x402` -> fail closed.
        let (client, server) = UnixStream::pair().unwrap();
        let served = std::thread::spawn(move || {
            serve_with_tree(server, windows(None), tree, Vec::new(), None)
        });
        let (stream, _) = DefaultStream::from_unix_stream(client).unwrap();
        let conn = RustConnection::connect_to_stream(stream, 0).unwrap();
        let wm_state = intern(&conn, "WM_STATE").unwrap();
        let limited_count = client_windows_from_tree_bounded(&conn, ROOT, wm_state, 4, 1);
        drop(conn);
        served.join().unwrap();
        assert_eq!(limited_count.unwrap_err().code, ErrorCode::InternalError);

        // WithdrawnState (0) windows are omitted rather than listed.
        let withdrawn_tree = HashMap::from([(ROOT, vec![0x402])]);
        let (client, server) = UnixStream::pair().unwrap();
        let served = std::thread::spawn(move || {
            serve_with_tree(
                server,
                windows(None),
                withdrawn_tree,
                vec![("WM_STATE", Some((6, 32, words(&[0, 0]), 0)))],
                None,
            )
        });
        let (stream, _) = DefaultStream::from_unix_stream(client).unwrap();
        let conn = RustConnection::connect_to_stream(stream, 0).unwrap();
        let wm_state = intern(&conn, "WM_STATE").unwrap();
        let withdrawn_listed =
            client_windows_from_tree_bounded(&conn, ROOT, wm_state, 4, 32).unwrap();
        drop(conn);
        served.join().unwrap();
        assert!(withdrawn_listed.is_empty());
    }

    /// Minimal X11 server speaking XTEST `QueryExtension`, `GetVersion`, `FakeInput`,
    /// `GetInputFocus` (used by `check()`), `QueryPointer`, and `QueryKeymap` over a socket pair.
    fn serve_xtest(
        mut stream: UnixStream,
        fake_fault: Option<Fault>,
        key_down: Option<u8>,
    ) -> Vec<u8> {
        let mut request = [0u8; 12];
        stream.read_exact(&mut request).unwrap();
        stream.write_all(&setup()).unwrap();
        let mut seen_fake_events = Vec::new();
        let mut fake_fault = fake_fault;
        const XTEST_OPCODE: u8 = 132;
        for seq in 1u16.. {
            let mut header = [0u8; 4];
            if stream.read_exact(&mut header).is_err() {
                break;
            }
            let length = usize::from(u16::from_ne_bytes([header[2], header[3]])) * 4;
            let mut body = vec![0u8; length - 4];
            stream.read_exact(&mut body).unwrap();
            let full = [header.to_vec(), body].concat();
            let packet = match full[0] {
                // InternAtom (called by `XtestSink::new` for `NetAtoms`).
                16 => reply(seq, 0, &0x200u32.to_ne_bytes(), &[]),
                // QueryExtension for XTEST.
                98 => reply(seq, 0, &[1, XTEST_OPCODE, 0, 0], &[]),
                // XTEST extension requests: minor 0 = GetVersion, minor 2 = FakeInput (void).
                XTEST_OPCODE if full[1] == 0 => reply(seq, 2, &2u16.to_ne_bytes(), &[]),
                XTEST_OPCODE if full[1] == 2 => {
                    seen_fake_events.push(full[4]);
                    match fake_fault.take() {
                        Some(Fault::Disconnect) => break,
                        Some(Fault::Error) => {
                            let mut error = vec![0, 2]; // BadValue
                            error.extend(seq.to_ne_bytes());
                            error.extend(0u32.to_ne_bytes());
                            error.extend(2u16.to_ne_bytes());
                            error.push(XTEST_OPCODE);
                            error.resize(32, 0);
                            stream.write_all(&error).unwrap();
                        }
                        None => {}
                    }
                    continue;
                }
                // GetInputFocus (sent by x11rb's `VoidCookie::check`).
                43 => reply(seq, 0, &ROOT.to_ne_bytes(), &[]),
                // GetPointerMapping: identity map for buttons 1..=5.
                117 => reply(seq, 5, &[], &[1, 2, 3, 4, 5, 0, 0, 0]),
                // QueryPointer: `mask` sits at bytes 24..26 (always 0 in these cases).
                38 => reply(seq, 1, &[0; 24], &[]),
                // QueryKeymap: 32-byte key state vector at bytes 8..40.
                44 => {
                    let mut keys = [0u8; 32];
                    if let Some(detail) = key_down {
                        keys[usize::from(detail / 8)] |= 1 << (detail % 8);
                    }
                    reply(seq, 0, &keys[..24], &keys[24..])
                }
                opcode => panic!("unexpected X11 opcode {opcode}"),
            };
            if stream.write_all(&packet).is_err() {
                break;
            }
        }
        seen_fake_events
    }

    #[test]
    fn xtest_post_classifies_error_and_disconnect_and_blocks_reconnect() {
        // 1. X11 BadValue error on FakeInput -> Rejected via `Held::press_admitted` (no debt,
        // `press_unconfirmed` cleared).
        let (home1, binding1, journal1) = super::tests::journal_fixture();
        let path1 = home1
            .path()
            .join(".pi-computer-use-input/release-debt.json");
        let (client, server) = UnixStream::pair().unwrap();
        let served = std::thread::spawn(move || serve_xtest(server, Some(Fault::Error), None));
        let (stream, _) = DefaultStream::from_unix_stream(client).unwrap();
        let conn = RustConnection::connect_to_stream(stream, 0).unwrap();
        let sink = XtestSink::new(conn, ROOT, 0x401).unwrap();
        let state1 = Arc::new(InputState::default());
        let input1 = Input::with_state(sink, Arc::clone(&state1));
        *input1.journal.borrow_mut() = Some((journal1, binding1));
        let mut held1 = Held::new(&input1);
        let error1 = held1
            .press_admitted(BUTTON_PRESS_EVENT, BUTTON_RELEASE_EVENT, 1, || Ok(()))
            .unwrap_err();
        assert_eq!(error1.code, ErrorCode::InternalError);
        drop(held1);
        drop(input1);
        assert_eq!(served.join().unwrap(), [BUTTON_PRESS_EVENT]);
        assert!(!state1.press_unconfirmed.load(Ordering::SeqCst));
        assert!(state1.unconfirmed_releases().is_empty());
        assert!(!path1.exists());

        // 2. Server disconnect after FakeInput ButtonPress -> Uncertain, press_unconfirmed stays
        // true, Held::drop posts no release, and fresh connection reporting button UP still refuses.
        let (home, binding, journal) = super::tests::journal_fixture();
        let path = home.path().join(".pi-computer-use-input/release-debt.json");
        let (client, server) = UnixStream::pair().unwrap();
        let served = std::thread::spawn(move || serve_xtest(server, Some(Fault::Disconnect), None));
        let (stream, _) = DefaultStream::from_unix_stream(client).unwrap();
        let conn = RustConnection::connect_to_stream(stream, 0).unwrap();
        let sink = XtestSink::new(conn, ROOT, 0x401).unwrap();
        let state = Arc::new(InputState::default());
        let input = Input::with_state(sink, Arc::clone(&state));
        *input.journal.borrow_mut() = Some((journal, binding.clone()));
        let mut held = Held::new(&input);
        let error2 = held
            .press_admitted(BUTTON_PRESS_EVENT, BUTTON_RELEASE_EVENT, 1, || Ok(()))
            .unwrap_err();
        assert_eq!(error2.code, ErrorCode::InternalError);
        drop(held);
        drop(input);
        assert_eq!(served.join().unwrap(), [BUTTON_PRESS_EVENT]);
        assert!(state.press_unconfirmed.load(Ordering::SeqCst));
        assert!(path.is_file());
        let retained = std::fs::read(&path).unwrap();

        let (client2, server2) = UnixStream::pair().unwrap();
        let served2 = std::thread::spawn(move || serve_xtest(server2, None, None));
        let (stream2, _) = DefaultStream::from_unix_stream(client2).unwrap();
        let conn2 = RustConnection::connect_to_stream(stream2, 0).unwrap();
        let sink2 = XtestSink::new(conn2, ROOT, 0x401).unwrap();
        assert_eq!(sink2.is_down(true, 1).unwrap(), Some(false));
        let journal = state.journal_slot().take().unwrap();
        let reconnect = Input::with_state(sink2, Arc::clone(&state));
        *reconnect.journal.borrow_mut() = Some((journal, binding.clone()));
        let error = reconnect.settle().unwrap_err();
        assert_eq!(error.code, ErrorCode::InputUnsafe);
        assert!(error.message.contains("queued"));
        drop(reconnect);
        assert!(served2.join().unwrap().is_empty());
        assert_eq!(std::fs::read(&path).unwrap(), retained);

        // 3. Server disconnect after KeyRelease -> Uncertain via `Held::drop`; carrying that
        // exact state and journal into a fresh connection seeing key 37 down refuses without resend.
        let (home3, binding3, mut journal3) = super::tests::journal_fixture();
        let path3 = home3
            .path()
            .join(".pi-computer-use-input/release-debt.json");
        let held_key = Owed {
            event: KEY_RELEASE_EVENT,
            detail: 37,
            ambiguous: false,
        };
        let state3 = Arc::new(InputState::default());
        state3.hold(held_key);
        journal3.sync(&binding3, vec![held_key.unknown()]).unwrap();
        let (client3, server3) = UnixStream::pair().unwrap();
        let served3 =
            std::thread::spawn(move || serve_xtest(server3, Some(Fault::Disconnect), Some(37)));
        let (stream3, _) = DefaultStream::from_unix_stream(client3).unwrap();
        let conn3 = RustConnection::connect_to_stream(stream3, 0).unwrap();
        let sink3 = XtestSink::new(conn3, ROOT, 0x401).unwrap();
        let input3 = Input::with_state(sink3, Arc::clone(&state3));
        *input3.journal.borrow_mut() = Some((journal3, binding3.clone()));
        let mut held3 = Held::new(&input3);
        held3.owed.push(held_key);
        drop(held3);
        drop(input3);
        assert_eq!(served3.join().unwrap(), [KEY_RELEASE_EVENT]);
        assert!(path3.is_file());
        let retained3 = std::fs::read(&path3).unwrap();
        let persisted3: Value = serde_json::from_slice(&retained3).unwrap();
        assert_eq!(persisted3["releases"][0]["detail"], 37);
        assert_eq!(persisted3["releases"][0]["ambiguous"], true);
        let journal3 = state3.journal_slot().take().unwrap();
        let (client4, server4) = UnixStream::pair().unwrap();
        let served4 = std::thread::spawn(move || serve_xtest(server4, None, Some(37)));
        let (stream4, _) = DefaultStream::from_unix_stream(client4).unwrap();
        let conn4 = RustConnection::connect_to_stream(stream4, 0).unwrap();
        let sink4 = XtestSink::new(conn4, ROOT, 0x401).unwrap();
        let reconnect4 = Input::with_state(sink4, state3);
        *reconnect4.journal.borrow_mut() = Some((journal3, binding3));
        assert_eq!(
            reconnect4.settle().unwrap_err().code,
            ErrorCode::InputUnsafe
        );
        drop(reconnect4);
        assert!(served4.join().unwrap().is_empty());
        assert_eq!(std::fs::read(&path3).unwrap(), retained3);

        // 4. `XtestSink::new` returns Err when atom interning disconnects.
        let (client5, server5) = UnixStream::pair().unwrap();
        let served5 = std::thread::spawn(move || {
            serve(
                server5,
                Vec::new(),
                Vec::new(),
                Some(("intern", Fault::Disconnect)),
            )
        });
        let (stream5, _) = DefaultStream::from_unix_stream(client5).unwrap();
        let conn5 = RustConnection::connect_to_stream(stream5, 0).unwrap();
        assert!(XtestSink::new(conn5, ROOT, 0x401).is_err());
        served5.join().unwrap();
    }
}
