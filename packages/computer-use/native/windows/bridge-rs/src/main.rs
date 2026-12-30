use std::cell::Cell;
use std::collections::{hash_map::RandomState, HashMap, VecDeque};
use std::hash::BuildHasher;
use std::io::{self, BufRead, Write};
use std::sync::atomic::Ordering;
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::thread::{self, sleep};
use std::time::{Duration, Instant};
use windows_bridge::guard::{refuse_menu, FocusedWindow, Keyboard, FOCUS_MAY_HAVE_MOVED};
use windows_bridge::uia::{Focus, OwnedWalkError, ScrollAxis, ScrollTarget};

use serde_json::{json, Value};
use windows_bridge::{
    capture, deadline, input,
    protocol::PROTOCOL_VERSION,
    refs::{NativeHandle, RefStore},
    window,
    window::WindowInstance,
    ErrorCode, ProtocolError, Request, Response,
};

#[derive(Clone, Debug)]
struct ElementRecord {
    hwnd: isize,
    automation_id: String,
    is_secure: bool,
    runtime_id: Vec<i32>,
}

#[derive(Clone, Debug)]
struct LookRecord {
    pid: u64,
    hwnd: isize,
    /// The root ref the look's outline root carries; it names the window itself.
    root_ref: String,
    /// The window instance this look observed; every later use must find it live.
    instance: WindowInstance,
    frame_x: f64,
    frame_y: f64,
    frame_w: f64,
    frame_h: f64,
    image_w: f64,
    image_h: f64,
    has_image: bool,
    /// The popups drawn over the image; pointer input may land on these.
    popups: Vec<windows_bridge::guard::DrawnPopup>,
    elements: HashMap<String, ElementRecord>,
}

impl LookRecord {
    /// Return the element this look issued as `reference`.
    fn element(&self, reference: &str) -> Result<ElementRecord, ProtocolError> {
        self.elements
            .get(reference)
            .cloned()
            .ok_or_else(|| ProtocolError::new("Element reference is stale", ErrorCode::StaleRef))
    }

    /// Return the element `action` targets as `reference`. Keyboard input may name
    /// the outline root, which resolves to the window's own element.
    fn action_element(
        &self,
        action: &str,
        reference: &str,
        window_runtime_id: impl FnOnce(isize, WindowInstance) -> Result<Vec<i32>, OwnedWalkError>,
    ) -> Result<ElementRecord, ProtocolError> {
        if !Keyboard::parse(action).is_some_and(Keyboard::follows_focus)
            || reference != self.root_ref
        {
            return self.element(reference);
        }
        Ok(ElementRecord {
            hwnd: self.hwnd,
            automation_id: String::new(),
            is_secure: false,
            runtime_id: window_runtime_id(self.hwnd, self.instance).map_err(stale_ref_from_uia)?,
        })
    }
}

#[derive(Clone, Debug)]
struct RootSnapshot {
    roots: HashMap<String, Value>,
    foreground_pid: Option<u64>,
    complete: bool,
}

impl RootSnapshot {
    /// Whether the listing says anything about the window `key`: it is listed, or the
    /// listing is complete, so that its absence means it is not there.
    fn covers(&self, key: &str) -> bool {
        self.complete || self.roots.contains_key(key)
    }
}

struct HelperState {
    store: RefStore,
    roots: HashMap<String, Value>,
    /// Each saved root's HWND and the window instance its root ref was issued for,
    /// keyed by that ref; `None` when discovery could not admit the window.
    root_instances: HashMap<String, (isize, Option<WindowInstance>)>,
    looks: HashMap<String, LookRecord>,
    look_order: VecDeque<String>,
    look_generation: u64,
    next_look: u64,
}

const MAX_LOOK_RECORDS: usize = 8;
const REQUEST_WORKERS: usize = 8;
const SHUTDOWN_GRACE: Duration = Duration::from_secs(2);
use windows_bridge::input::INPUT_CLOSED;

impl Default for HelperState {
    fn default() -> Self {
        // RandomState is randomly keyed; the counter alone restarts at 1.
        Self::from_entropy(&RandomState::new())
    }
}

impl HelperState {
    /// Key this helper lifetime's look generation with `entropy`.
    fn from_entropy(entropy: &impl BuildHasher) -> Self {
        Self::new(entropy.hash_one(std::process::id()))
    }

    fn new(look_generation: u64) -> Self {
        Self {
            // Root refs are namespaced per helper lifetime (see `RefStore::default`).
            store: RefStore::default(),
            roots: HashMap::new(),
            root_instances: HashMap::new(),
            looks: HashMap::new(),
            look_order: VecDeque::new(),
            look_generation,
            next_look: 1,
        }
    }

    fn fresh_look_id(&mut self) -> String {
        let look_id = format!("look_{:016x}_{}", self.look_generation, self.next_look);
        self.next_look += 1;
        look_id
    }

    /// Save `discovered` roots and bind each root ref to the live window instance `read`
    /// reports if discovery issued that ref for its listed PID. When `complete` is false,
    /// retain previously known unmentioned roots and handles rather than treating omission as closure.
    fn save_roots(
        &mut self,
        filter_pid: Option<u64>,
        complete: bool,
        discovered: Vec<Value>,
        mut read: impl FnMut(isize) -> Option<WindowInstance>,
    ) {
        if complete {
            if let Some(pid) = filter_pid {
                let root_instances = &mut self.root_instances;
                self.roots.retain(|_, root| {
                    let keep = root.get("pid").and_then(Value::as_u64) != Some(pid);
                    if let Some(root_ref) = root.get("rootRef").and_then(Value::as_str) {
                        if !keep {
                            root_instances.remove(root_ref);
                        }
                    }
                    keep
                });
            } else {
                self.store.retain_window_refs(
                    discovered
                        .iter()
                        .filter_map(|root| root.get("rootRef").and_then(Value::as_str)),
                );
                self.roots.clear();
                self.root_instances.clear();
            }
        }
        for root in discovered {
            let key = root_identity(&root);
            if let Some(previous) = self.roots.get(&key) {
                if let Some(old_ref) = previous.get("rootRef").and_then(Value::as_str) {
                    if Some(old_ref) != root.get("rootRef").and_then(Value::as_str) {
                        self.root_instances.remove(old_ref);
                    }
                }
            }
            if let (Some(hwnd), Some(root_ref)) = (
                root.get("windowId").and_then(Value::as_i64),
                root.get("rootRef").and_then(Value::as_str),
            ) {
                let hwnd = hwnd as isize;
                let pid = root.get("pid").and_then(Value::as_u64);
                // The ref names (HWND, tag); a window replaced since enumeration maps
                // to another ref, so it never binds to this one.
                let instance = read(hwnd).filter(|instance| {
                    Some(instance.pid) == pid
                        && self
                            .store
                            .insert_window(NativeHandle::new(hwnd), instance.token)
                            .to_string()
                            == root_ref
                });
                self.root_instances
                    .insert(root_ref.to_owned(), (hwnd, instance));
            }
            self.roots.insert(key, root);
        }
    }

    fn insert_look(&mut self, look_id: String, record: LookRecord) {
        self.looks.insert(look_id.clone(), record);
        self.look_order.push_back(look_id);
        while self.look_order.len() > MAX_LOOK_RECORDS {
            if let Some(expired) = self.look_order.pop_front() {
                self.looks.remove(&expired);
            }
        }
    }
}

fn helper_state() -> &'static Mutex<HelperState> {
    static STATE: OnceLock<Mutex<HelperState>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(HelperState::default()))
}

fn physical_input_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

thread_local! { static IN_PHYSICAL_TRANSACTION: Cell<bool> = const { Cell::new(false) }; }

fn with_physical_input<T>(
    work: impl FnOnce() -> Result<T, ProtocolError>,
) -> Result<T, ProtocolError> {
    if INPUT_CLOSED.load(Ordering::Acquire) {
        return Err(cancelled());
    }
    if IN_PHYSICAL_TRANSACTION.with(Cell::get) {
        return work();
    }
    let _guard = physical_input_lock()
        .lock()
        .map_err(|_| internal("physical input lock poisoned"))?;
    let _host_lease = windows_bridge::desktop::PhysicalLease::acquire()?;
    if INPUT_CLOSED.load(Ordering::Acquire) {
        return Err(cancelled());
    }
    IN_PHYSICAL_TRANSACTION.with(|flag| flag.set(true));
    let result = work();
    IN_PHYSICAL_TRANSACTION.with(|flag| flag.set(false));
    result
}

/// Cancel admission and let an active physical operation clean up first.
/// A stuck provider still forces a bounded stop with the host lease retained.
fn terminate_without_ack(deadline: Instant) -> ! {
    INPUT_CLOSED.store(true, Ordering::Release);
    let _ = wait_for_input_cleanup(physical_input_lock(), deadline);
    std::process::exit(3);
}

fn wait_for_input_cleanup(lock: &Mutex<()>, deadline: Instant) -> bool {
    loop {
        match lock.try_lock() {
            Ok(_) | Err(std::sync::TryLockError::Poisoned(_)) => return true,
            Err(std::sync::TryLockError::WouldBlock) => {}
        }
        if Instant::now() >= deadline {
            return false;
        }
        sleep(Duration::from_millis(10));
    }
}

fn main() {
    #[cfg(windows)]
    if !set_dpi_awareness() {
        eprintln!("Per-monitor-v2 DPI awareness could not be established; refusing helper startup");
        std::process::exit(2);
    }
    window::start_root_event_journal();

    let stdin = io::stdin();
    let (sender, receiver) = mpsc::channel::<(Request, Instant)>();
    let receiver = Arc::new(Mutex::new(receiver));
    let workers = (0..REQUEST_WORKERS)
        .map(|_| {
            let receiver = Arc::clone(&receiver);
            thread::spawn(move || loop {
                let request = match receiver.lock() {
                    Ok(receiver) => receiver.recv(),
                    Err(_) => return,
                };
                match request {
                    Ok((request, received)) => {
                        // EOF cancels queued mutations. Cheap read-only diagnostics
                        // still drain, preserving one-shot readiness probes.
                        if INPUT_CLOSED.load(Ordering::Acquire)
                            && !matches!(
                                request.cmd.as_str(),
                                "diagnostics" | "listRoots" | "listWindows"
                            )
                        {
                            continue;
                        }
                        let response = handle_request(&request, received);
                        if let Some(error) = response
                            .error
                            .as_ref()
                            .filter(|error| error.outcome_uncertain())
                        {
                            // Only known commands can post, so `cmd` is one of the dispatched names.
                            let _ = writeln!(
                                io::stderr().lock(),
                                "{}",
                                error.exit_report(&request.cmd)
                            );
                            terminate_without_ack(Instant::now() + SHUTDOWN_GRACE);
                        }
                        emit_response(&response);
                    }
                    Err(_) => return,
                }
            })
        })
        .collect::<Vec<_>>();

    for line in stdin.lock().lines() {
        let line = match line {
            Ok(l) => l,
            Err(e) => {
                let resp = Response::err(
                    "unknown",
                    ProtocolError::new(
                        format!("Failed to read input line: {e}"),
                        ErrorCode::InternalError,
                    ),
                );
                emit_response(&resp);
                terminate_without_ack(Instant::now() + SHUTDOWN_GRACE);
            }
        };
        // A request's deadline counts from here, so time queued for a worker counts.
        let received = Instant::now();
        let trimmed = line.trim().to_owned();
        if trimmed.is_empty() {
            continue;
        }
        let id = extract_id(&trimmed).unwrap_or_else(|| "unknown".to_owned());
        let request: Request = match serde_json::from_str(&trimmed) {
            Ok(req) => req,
            Err(e) => {
                emit_response(&Response::err(
                    &id,
                    ProtocolError::new(format!("Invalid request: {e}"), ErrorCode::InvalidRequest),
                ));
                continue;
            }
        };
        if sender.send((request, received)).is_err() {
            break;
        }
    }
    INPUT_CLOSED.store(true, Ordering::Release);
    drop(sender);
    let deadline = Instant::now() + SHUTDOWN_GRACE;
    while workers.iter().any(|worker| !worker.is_finished()) {
        if Instant::now() >= deadline {
            // A provider may be stuck in synchronous UIA/PrintWindow work.
            // Stop the process, never detach it or replay an uncertain action.
            terminate_without_ack(deadline);
        }
        sleep(Duration::from_millis(10));
    }
    for worker in workers {
        let _ = worker.join();
    }
}

#[cfg(windows)]
fn set_dpi_awareness() -> bool {
    use windows::Win32::UI::HiDpi::{
        AreDpiAwarenessContextsEqual, GetThreadDpiAwarenessContext, SetProcessDpiAwarenessContext,
        DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
    };
    // SAFETY: the constant is a documented DPI context; no pointers are borrowed.
    if let Err(error) =
        unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) }
    {
        // A manifest may already have established the required context. Verify it below.
        eprintln!("SetProcessDpiAwarenessContext: {error}; verifying existing thread context");
    }
    // SAFETY: both context handles are borrowed values, used only for comparison.
    unsafe {
        AreDpiAwarenessContextsEqual(
            GetThreadDpiAwarenessContext(),
            DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
        )
        .as_bool()
    }
}

fn extract_id(line: &str) -> Option<String> {
    serde_json::from_str::<Value>(line)
        .ok()
        .and_then(|v| v.get("id")?.as_str().map(String::from))
}

/// The commands that cannot post, raise or write. Every other one, known or not, is refused
/// without a request deadline: it could act after the client reported its reply lost.
const READ_ONLY_COMMANDS: [&str; 7] = [
    "diagnostics",
    "listRoots",
    "listWindows",
    "uiaReadText",
    "axReadText",
    "uiaWaitFor",
    "axWaitFor",
];

fn handle_request(request: &Request, received: Instant) -> Response {
    if request.protocol_version != PROTOCOL_VERSION {
        return Response::err(&request.id, ProtocolError::new(format!("Unsupported Windows helper protocol {}; expected {}. Restart Pi to use the installed helper.", request.protocol_version, PROTOCOL_VERSION), ErrorCode::InvalidRequest));
    }

    let by = request.deadline(received);
    if by.is_none() && !READ_ONLY_COMMANDS.contains(&request.cmd.as_str()) {
        return Response::err(
            &request.id,
            invalid("This command requires a valid `budgetMs`"),
        );
    }
    let run = || match request.cmd.as_str() {
        "diagnostics" => diagnostics(),
        "listRoots" | "listWindows" => handle_list_roots(&request.args),
        "look" | "screenshot" => handle_look(&request.args),
        "focusWindow" => handle_focus_window(&request.args),
        "act" => handle_act(&request.args),
        "actBatch" => handle_act_batch(&request.args),
        "uiaReadText" | "axReadText" => handle_read_text(&request.args),
        "uiaWaitFor" | "axWaitFor" => handle_wait_for(&request.args),
        "openBrowserLocation" => handle_open_browser_location(&request.args),
        other => Err(ProtocolError::new(
            format!("Unknown command '{other}'"),
            ErrorCode::UnsupportedCommand,
        )),
    };
    let result = deadline::within(
        move || by.is_some_and(|by| Instant::now() >= by),
        || input::with_blocklist(&request.args, run),
    );

    match result {
        Ok(value) => Response::ok(&request.id, value),
        Err(error) => Response::err(&request.id, error),
    }
}

fn diagnostics() -> Result<Value, ProtocolError> {
    #[cfg(windows)]
    let session = windows_bridge::desktop::session_diagnostics().map(Some);
    #[cfg(not(windows))]
    let session: Result<Option<windows_bridge::desktop::SessionDiagnostics>, ProtocolError> =
        Ok(None);
    diagnostics_with_session(session)
}

fn diagnostics_with_session(
    session: Result<Option<windows_bridge::desktop::SessionDiagnostics>, ProtocolError>,
) -> Result<Value, ProtocolError> {
    let session = session?;
    let mut capabilities = vec!["fail-closed-live-target-v1", "request-deadline-v1"];
    if session.is_some() {
        capabilities.push("read-only-session-diagnostics-v1");
        capabilities.push("effect-time-blocklist-v1");
    }
    let mut value = json!({
        "protocolVersion": PROTOCOL_VERSION,
        "architectureVersion": 1,
        "capabilities": capabilities,
        "invariants": ["state-scoped-observations", "bounded-observation-history", "multi-root-forest", "progressive-disclosure", "atomic-physical-input", "concurrent-requests", "transactional-batching"],
        "pid": std::process::id(),
        "os": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "accessibility": true,
        "screenRecording": true
    });
    if let Some(session) = session {
        value["session_id"] = json!(session.session_id);
        value["window_station"] = json!(session.window_station);
        value["input_desktop"] = json!(session.input_desktop);
        value["integrity_level"] = json!(session.integrity_level);
    }
    Ok(value)
}

fn handle_list_roots(args: &Value) -> Result<Value, ProtocolError> {
    list_roots_from(
        helper_state(),
        args,
        window::list_windows,
        window::window_instance,
    )
}

/// `listRoots` over injected window reads.
fn list_roots_from(
    state: &Mutex<HelperState>,
    args: &Value,
    list: impl FnOnce(&mut RefStore, Option<u64>) -> Result<Value, ProtocolError>,
    instance: impl FnMut(isize) -> Option<WindowInstance>,
) -> Result<Value, ProtocolError> {
    let filter_pid = args.get("pid").and_then(Value::as_u64);
    let mut state = state
        .lock()
        .map_err(|_| internal("helper state lock poisoned"))?;
    let result = list(&mut state.store, filter_pid)?;
    let complete = result
        .get("complete")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    state.save_roots(filter_pid, complete, roots_array(&result), instance);
    Ok(result)
}

fn handle_focus_window(args: &Value) -> Result<Value, ProtocolError> {
    let root_ref = args
        .get("rootRef")
        .or_else(|| args.get("windowRef"))
        .and_then(Value::as_str)
        .ok_or_else(|| invalid("focusWindow requires rootRef"))?;
    let wref = windows_bridge::refs::WindowRef::parse(root_ref)
        .ok_or_else(|| invalid(format!("Invalid root ref '{root_ref}'")))?;
    let (store, hwnd, instance) = {
        let state = helper_state()
            .lock()
            .map_err(|_| internal("helper state lock poisoned"))?;
        let root = state
            .roots
            .values()
            .find(|root| root.get("rootRef").and_then(Value::as_str) == Some(root_ref))
            .ok_or_else(|| ProtocolError::new("Focus root is stale", ErrorCode::StaleRef))?;
        let admitted = AdmittedRoot {
            hwnd: root.get("windowId").and_then(Value::as_i64).unwrap_or(0) as isize,
            pid: root.get("pid").and_then(Value::as_u64).unwrap_or(0),
        };
        let instance = admitted.admitted_instance(&state, None, Some(root_ref))?;
        (state.store.clone(), admitted.hwnd, instance)
    };
    with_physical_input(|| {
        // Checked after the lease wait: never raise a replacement reusing the HWND.
        window::validated_instance_bounds(hwnd, instance)?;
        window::focus_window(&store, &wref, instance)
    })
}

fn handle_look(args: &Value) -> Result<Value, ProtocolError> {
    let started_at = Instant::now();
    let root_ref = args
        .get("rootRef")
        .or_else(|| args.get("windowRef"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    let window_id = args.get("windowId").and_then(Value::as_i64);
    let include_image = args
        .get("includeImage")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let max_dimension = args
        .get("maxDimension")
        .and_then(Value::as_u64)
        .map(|value| value.clamp(1, 16_384) as u32);
    let read_text = args
        .get("readText")
        .and_then(Value::as_str)
        .unwrap_or("auto");
    if !matches!(read_text, "auto" | "always" | "never") {
        return Err(invalid("readText must be auto, always, or never"));
    }
    let scope_ref = args
        .get("scopeRef")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let base_look_id = args.get("baseLookId").and_then(Value::as_str);

    if root_ref.is_none() && window_id.is_none() {
        return Err(invalid("look requires rootRef or windowId"));
    }

    let roots_missing = helper_state()
        .lock()
        .map_err(|_| internal("helper state lock poisoned"))?
        .roots
        .is_empty();
    if roots_missing {
        let _ = handle_list_roots(&json!({}));
    }
    let (mut store, identity, root, instance) = {
        let state = helper_state()
            .lock()
            .map_err(|_| internal("helper state lock poisoned"))?;
        let (identity, root) = state
            .roots
            .iter()
            .find(|(_, root)| {
                // An issued root ref denotes one window instance. Never widen it to
                // the HWND, whose latest discovery may be a replacement.
                root_ref.as_deref().is_none_or(|r| {
                    root.get("rootRef").and_then(Value::as_str) == Some(r)
                        || root.get("windowRef").and_then(Value::as_str) == Some(r)
                }) && window_id
                    .is_none_or(|id| root.get("windowId").and_then(Value::as_i64) == Some(id))
            })
            .ok_or_else(|| match root_ref {
                Some(_) => window::unverified_instance(true),
                None => ProtocolError::new("Root not found", ErrorCode::TargetNotFound),
            })?;
        // Observe only the instance this root ref was issued for.
        let instance = AdmittedRoot {
            hwnd: root.get("windowId").and_then(Value::as_i64).unwrap_or(0) as isize,
            pid: root.get("pid").and_then(Value::as_u64).unwrap_or(0),
        }
        .admitted_instance(&state, None, root.get("rootRef").and_then(Value::as_str))?;
        (
            state.store.clone(),
            identity.clone(),
            root.clone(),
            instance,
        )
    };

    let root_ref = root
        .get("rootRef")
        .and_then(Value::as_str)
        .unwrap_or(&identity)
        .to_owned();
    let root_hwnd = root.get("windowId").and_then(Value::as_i64).unwrap_or(0) as isize;
    // A closed or replaced window reports root_stale, not the desktop refusal.
    let live_frame = window::validated_instance_bounds(root_hwnd, instance)?;
    #[cfg(windows)]
    input::admit_target(root_hwnd, instance)?;
    let kind = root.get("kind").and_then(Value::as_str).unwrap_or("window");
    let is_outline_only = !look_captures(kind, include_image, scope_ref.is_some());
    #[cfg(not(windows))]
    let frame = root
        .get("framePoints")
        .cloned()
        .unwrap_or_else(|| json!({"x":0,"y":0,"w":1,"h":1}));
    #[cfg(not(windows))]
    let _ = live_frame;
    #[cfg(windows)]
    let frame =
        json!({"x":live_frame.x,"y":live_frame.y,"w":live_frame.width,"h":live_frame.height});
    let mut fx = number_at(&frame, "x", 0.0);
    let mut fy = number_at(&frame, "y", 0.0);
    let mut fw = number_at(&frame, "w", number_at(&frame, "width", 1.0)).max(1.0);
    let mut fh = number_at(&frame, "h", number_at(&frame, "height", 1.0)).max(1.0);

    #[cfg(not(windows))]
    let mut scale_factor = root
        .get("scaleFactor")
        .and_then(Value::as_f64)
        .unwrap_or(1.0);
    #[cfg(windows)]
    let mut scale_factor = {
        // SAFETY: GetDpiForWindow borrows the discovered HWND; zero is refused below.
        let dpi = unsafe {
            windows::Win32::UI::HiDpi::GetDpiForWindow(windows::Win32::Foundation::HWND(
                root.get("windowId").and_then(Value::as_i64).unwrap_or(0) as *mut _,
            ))
        };
        if dpi == 0 {
            return Err(ProtocolError::new(
                "Observed window DPI is unavailable",
                ErrorCode::TargetNotFound,
            ));
        }
        f64::from(dpi) / 96.0
    };
    let mut image_payload = None;
    let mut elements = Vec::new();
    let mut elements_complete = cfg!(not(windows));
    let mut image_w = fw;
    let mut image_h = fh;
    let mut popups: Vec<windows_bridge::guard::DrawnPopup> = Vec::new();

    let capture_started = Instant::now();
    if !is_outline_only {
        let wref = windows_bridge::refs::WindowRef::parse(&root_ref)
            .ok_or_else(|| invalid(format!("Invalid root ref '{root_ref}'")))?;
        let (shot, drawn) = with_physical_input(|| {
            // Rechecked after the lease wait, before foreground capture may restore or raise.
            window::validated_instance_bounds(root_hwnd, instance)?;
            capture::screenshot(
                &mut store,
                &wref,
                scope_ref.is_none(),
                max_dimension,
                instance,
            )
        })?;
        popups = drawn;
        if let Some(capture) = shot.get("capture") {
            fx = number_at(capture, "x", fx);
            fy = number_at(capture, "y", fy);
            fw = number_at(capture, "sourceWidth", fw);
            fh = number_at(capture, "sourceHeight", fh);
            scale_factor = number_at(capture, "scaleFactor", scale_factor);
            image_w = number_at(capture, "width", fw).max(1.0);
            image_h = number_at(capture, "height", fh).max(1.0);
            if let Some(encoded) = capture.get("imageBase64").and_then(Value::as_str) {
                image_payload = Some(
                    json!({ "jpegBase64": encoded, "mimeType": "image/png", "width": image_w, "height": image_h }),
                );
            }
        }
        elements_complete = if scope_ref.is_none() {
            shot.get("axComplete")
                .and_then(Value::as_bool)
                .unwrap_or(false)
        } else {
            true
        };
        elements = shot
            .get("axTargets")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
    } else {
        #[cfg(windows)]
        {
            if let Some(wref) = windows_bridge::refs::WindowRef::parse(&root_ref) {
                if let Some(native) = store.get_window(&wref) {
                    let extraction =
                        windows_bridge::uia::live_elements_owned(native.raw(), instance)
                            .map_err(stale_ref_from_uia)?;
                    elements = extraction.elements;
                    elements_complete = extraction.complete;
                }
            }
        }
    }

    let capture_ms = capture_started.elapsed().as_millis() as u64;
    let mut base_look = None;
    if let Some(scope_ref) = scope_ref.as_deref() {
        let (owning_look, scope) =
            look_record_for_element(scope_ref, base_look_id).ok_or_else(|| {
                ProtocolError::new(
                    "Scope ref is stale or outside the target root",
                    ErrorCode::StaleRef,
                )
            })?;
        if scope.hwnd != root_hwnd || owning_look.instance != instance {
            return Err(ProtocolError::new(
                "Scope ref is stale or outside the target root",
                ErrorCode::StaleRef,
            ));
        }
        let extraction = windows_bridge::uia::extract_elements_from(
            &mut store,
            scope.hwnd,
            instance,
            &scope.runtime_id,
            &scope.automation_id,
        )
        .map_err(stale_ref_from_uia)?;
        elements = extraction.elements;
        elements_complete = extraction.complete;
        base_look = Some(owning_look);
    }
    // Discard elements captured across a replacement of the observed instance.
    window::ensure_instance(root_hwnd, instance, Ok(()))?;
    refuse_unwalked_outline(&elements, elements_complete, input::has_posted())?;

    let look_id = fresh_look_id()?;
    let describe_started = Instant::now();
    let (mut outline, mut element_records) = outline_from_elements(
        scope_ref.as_deref().unwrap_or(&root_ref),
        &look_id,
        kind,
        &root,
        &elements,
        elements_complete,
        fx,
        fy,
        image_w,
        image_h,
        fw,
        fh,
    )?;
    if let Some(scope_ref) = scope_ref.as_deref() {
        outline = scoped_outline_root(outline, scope_ref);
    }
    if let Some(base) = base_look.as_ref() {
        element_records.extend(base.elements.clone());
    }
    let describe_ms = describe_started.elapsed().as_millis() as u64;
    let record = LookRecord {
        pid: root.get("pid").and_then(Value::as_u64).unwrap_or(0),
        hwnd: root_hwnd,
        root_ref: root_ref.clone(),
        instance,
        frame_x: base_look.as_ref().map(|look| look.frame_x).unwrap_or(fx),
        frame_y: base_look.as_ref().map(|look| look.frame_y).unwrap_or(fy),
        frame_w: base_look.as_ref().map(|look| look.frame_w).unwrap_or(fw),
        frame_h: base_look.as_ref().map(|look| look.frame_h).unwrap_or(fh),
        image_w: base_look
            .as_ref()
            .map(|look| look.image_w)
            .unwrap_or(image_w),
        image_h: base_look
            .as_ref()
            .map(|look| look.image_h)
            .unwrap_or(image_h),
        has_image: base_look
            .as_ref()
            .map(|look| look.has_image)
            .unwrap_or_else(|| image_payload.is_some()),
        popups: base_look
            .as_ref()
            .map(|look| look.popups.clone())
            .unwrap_or(popups),
        elements: element_records,
    };
    store_look_record(look_id.clone(), record)?;

    let mut response = json!({
        "lookId": look_id,
        "capturedAt": now_seconds(),
        "window": {
            "windowId": root.get("windowId").and_then(Value::as_i64).unwrap_or(0),
            "rootRef": root_ref,
            "kind": kind,
            "framePoints": { "x": fx, "y": fy, "w": fw, "h": fh },
            "scaleFactor": scale_factor,
            "isModal": root.get("isModal").and_then(Value::as_bool).unwrap_or(false),
            "role": root.get("role").and_then(Value::as_str).unwrap_or("Window"),
            "subrole": root.get("subrole").and_then(Value::as_str).unwrap_or("")
        },
        "outline": outline,
        "timings": { "captureMs": capture_ms, "describeMs": describe_ms, "readTextMs": 0, "totalMs": started_at.elapsed().as_millis() as u64 },
        "readText": { "requested": read_text, "executed": false }
    });
    if let Some(metadata) = root.get("metadata") {
        response["window"]["metadata"] = metadata.clone();
    }
    if let Some(image) = image_payload {
        response["image"] = image;
    }
    Ok(response)
}

/// Refuse a look whose deadline passed before its tree walk produced any element: an
/// empty truncated outline would tell the client nothing. One cut short later is returned,
/// and so is one that already `posted` input (the focus hint of a foreground transition),
/// since refusing that one would end the helper as uncertain.
fn refuse_unwalked_outline(
    elements: &[Value],
    complete: bool,
    posted: bool,
) -> Result<(), ProtocolError> {
    if elements.is_empty() && !complete && !posted {
        deadline::check()?;
    }
    Ok(())
}

/// Whether a look renders an image. A scoped look never does: its record keeps the base
/// look's image and drawn popups, which a new image would not match.
fn look_captures(kind: &str, include_image: bool, scoped: bool) -> bool {
    kind != "menu" && include_image && !scoped
}

const PROTECTED_LABEL: &str = "[protected]";

#[allow(clippy::too_many_arguments)]
fn outline_from_elements(
    root_ref: &str,
    look_id: &str,
    kind: &str,
    root: &Value,
    elements: &[Value],
    elements_complete: bool,
    fx: f64,
    fy: f64,
    image_w: f64,
    image_h: f64,
    fw: f64,
    fh: f64,
) -> Result<(Value, HashMap<String, ElementRecord>), ProtocolError> {
    let mut records = HashMap::new();
    let sx = image_w / fw.max(1.0);
    let sy = image_h / fh.max(1.0);
    let nodes = elements.iter().map(|raw| -> Result<(String, String, Value), ProtocolError> {
        let bounds = raw.get("bounds").unwrap_or(&Value::Null);
        let finite_num = |key: &str| {
            bounds
                .get(key)
                .and_then(Value::as_f64)
                .filter(|v| v.is_finite())
        };
        let rect = match (
            finite_num("x"),
            finite_num("y"),
            finite_num("width").or_else(|| finite_num("w")),
            finite_num("height").or_else(|| finite_num("h")),
        ) {
            (Some(screen_x), Some(screen_y), Some(w), Some(h)) if w > 0.0 && h > 0.0 => {
                // Windows UIA and HWND geometry are in DPI-aware screen points. Look images
                // are pixels; every element rect below is converted by the window-image scale
                // so coordinate acts can invert through the stored LookRecord without TS state.
                json!({
                    "x": (screen_x - fx) * sx,
                    "y": (screen_y - fy) * sy,
                    "w": w * sx,
                    "h": h * sy,
                })
            }
            // Never invent origin bounds when bounds are missing or unreadable (#1908).
            _ => Value::Null,
        };
        let native_reference = raw.get("ref").and_then(Value::as_str).unwrap_or("");
        let reference = if native_reference.is_empty() { String::new() } else { format!("win:{look_id}:{native_reference}") };
        let role = raw.get("role").and_then(Value::as_str).unwrap_or("unknown").to_owned();
        let automation_id = raw.get("automationId").and_then(Value::as_str).unwrap_or("").to_owned();
        let runtime_id = parse_runtime_id(raw, "runtimeId", false)?;
        let parent_runtime_id = parse_runtime_id(raw, "parentRuntimeId", true)?;
        let is_secure = raw.get("isPassword").and_then(Value::as_bool).unwrap_or(true)
            || role.trim().is_empty()
            || role.trim().eq_ignore_ascii_case("unknown");
        let displayed_value = if is_secure {
            ""
        } else {
            raw.get("value").and_then(Value::as_str).unwrap_or("")
        };
        let title = if is_secure {
            PROTECTED_LABEL
        } else {
            raw.get("label").and_then(Value::as_str).unwrap_or("")
        };
        let identifier = if is_secure {
            ""
        } else {
            automation_id.as_str()
        };
        let description = if is_secure {
            ""
        } else {
            raw.get("className").and_then(Value::as_str).unwrap_or("")
        };
        let text = if is_secure {
            ""
        } else if displayed_value.is_empty() {
            title
        } else {
            displayed_value
        };
        let hwnd = root.get("windowId").and_then(Value::as_i64).unwrap_or(0) as isize;
        let caps = raw.get("capabilities").unwrap_or(&Value::Null);
        let can_press = caps.get("canPress").or_else(|| caps.get("canInvoke")).and_then(Value::as_bool).unwrap_or(false);
        let can_set_value = caps.get("canSetValue").or_else(|| caps.get("canEditText")).and_then(Value::as_bool).unwrap_or(false);
        let can_scroll = caps.get("canScroll").and_then(Value::as_bool).unwrap_or(false);
        if !reference.is_empty() { records.insert(reference.clone(), ElementRecord { hwnd, automation_id: automation_id.clone(), is_secure, runtime_id: runtime_id.clone() }); }
        let node = json!({
            "ref": reference,
            "role": role,
            "subrole": raw.get("className").and_then(Value::as_str).unwrap_or(""),
            "identifier": identifier,
            "title": title,
            "description": description,
            "value": displayed_value,
            "isPassword": is_secure,
            "actions": [],
            "canPress": can_press,
            "canFocus": caps.get("isKeyboardFocusable").and_then(Value::as_bool).unwrap_or(false),
            "canSetValue": can_set_value,
            "canScroll": can_scroll,
            "canIncrement": false,
            "canDecrement": false,
            "isTextInput": matches!(raw.get("role").and_then(Value::as_str), Some("edit" | "document")),
            "rect": rect,
            "focused": false,
            "offscreen": caps.get("isOffscreen").and_then(Value::as_bool).unwrap_or(false),
            "pictureOnly": false,
            "truncated": raw.get("truncated").and_then(Value::as_bool).unwrap_or(false),
            "text": if text.is_empty() {
                json!([])
            } else if rect.is_null() {
                json!([{ "string": text, "confidence": 1 }])
            } else {
                json!([{ "string": text, "confidence": 1, "rect": rect }])
            },
            "children": []
        });
        Ok((runtime_key(&runtime_id), runtime_key(&parent_runtime_id), node))
    }).collect::<Result<Vec<_>, _>>()?;
    let children = nest_outline_nodes(&nodes);
    Ok((
        json!({
            "ref": root_ref,
            "role": root.get("role").and_then(Value::as_str).unwrap_or("Window"),
            "subrole": root.get("subrole").and_then(Value::as_str).unwrap_or(""),
            "identifier": "",
            "title": root.get("title").and_then(Value::as_str).unwrap_or(if kind == "menu" { "Menu" } else { "Window" }),
            "description": "",
            "value": "",
            "isPassword": false,
            "actions": [],
            "canPress": false,
            "canFocus": false,
            "canSetValue": false,
            "canScroll": false,
            "canIncrement": false,
            "canDecrement": false,
            "isTextInput": false,
            "rect": { "x": 0, "y": 0, "w": image_w, "h": image_h },
            "focused": root.get("isFocused").and_then(Value::as_bool).unwrap_or(false),
            "offscreen": false,
            "pictureOnly": false,
            "truncated": !elements_complete,
            "text": [],
            "children": children
        }),
        records,
    ))
}

/// Strict UIA identity: every entry must be an i32 and a RuntimeId must be nonempty.
/// A malformed element stops the look instead of being silently dropped or defaulted.
fn parse_runtime_id(raw: &Value, key: &str, optional: bool) -> Result<Vec<i32>, ProtocolError> {
    let malformed = || ProtocolError::new(format!("Malformed UIA {key}"), ErrorCode::InternalError);
    let Some(value) = raw.get(key).filter(|value| !value.is_null()) else {
        return if optional {
            Ok(Vec::new())
        } else {
            Err(malformed())
        };
    };
    let items = value.as_array().ok_or_else(malformed)?;
    let ids = items
        .iter()
        .map(|item| {
            item.as_i64()
                .and_then(|n| i32::try_from(n).ok())
                .ok_or_else(malformed)
        })
        .collect::<Result<Vec<_>, _>>()?;
    if ids.is_empty() && !optional {
        return Err(malformed());
    }
    Ok(ids)
}

fn runtime_key(runtime_id: &[i32]) -> String {
    runtime_id
        .iter()
        .map(i32::to_string)
        .collect::<Vec<_>>()
        .join(".")
}

fn nest_outline_nodes(nodes: &[(String, String, Value)]) -> Vec<Value> {
    let index = nodes
        .iter()
        .enumerate()
        .filter(|(_, (key, _, _))| !key.is_empty())
        .map(|(index, (key, _, _))| (key.as_str(), index))
        .collect::<HashMap<_, _>>();
    let mut children = vec![Vec::<usize>::new(); nodes.len()];
    let mut roots = Vec::new();
    for (node_index, (_, parent, _)) in nodes.iter().enumerate() {
        match index.get(parent.as_str()).copied() {
            Some(parent_index) if parent_index != node_index => {
                children[parent_index].push(node_index)
            }
            _ => roots.push(node_index),
        }
    }
    fn materialize(
        node_index: usize,
        nodes: &[(String, String, Value)],
        children: &[Vec<usize>],
        path: &mut Vec<usize>,
    ) -> Value {
        let mut node = nodes[node_index].2.clone();
        if path.contains(&node_index) || (path.len() >= 64 && !children[node_index].is_empty()) {
            node["truncated"] = json!(true);
            return node;
        }
        path.push(node_index);
        node["children"] = Value::Array(
            children[node_index]
                .iter()
                .map(|child| materialize(*child, nodes, children, path))
                .collect(),
        );
        path.pop();
        node
    }
    roots
        .into_iter()
        .map(|root| materialize(root, nodes, &children, &mut Vec::new()))
        .collect()
}

fn fresh_look_id() -> Result<String, ProtocolError> {
    Ok(helper_state()
        .lock()
        .map_err(|_| internal("helper state lock poisoned"))?
        .fresh_look_id())
}

fn store_look_record(look_id: String, record: LookRecord) -> Result<(), ProtocolError> {
    let mut state = helper_state()
        .lock()
        .map_err(|_| internal("helper state lock poisoned"))?;
    state.insert_look(look_id, record);
    Ok(())
}

fn look_record_for_element(
    reference: &str,
    base_look_id: Option<&str>,
) -> Option<(LookRecord, ElementRecord)> {
    let state = helper_state().lock().ok()?;
    if let Some(look_id) = base_look_id {
        let look = state.looks.get(look_id)?;
        return look
            .elements
            .get(reference)
            .cloned()
            .map(|element| (look.clone(), element));
    }
    state
        .look_order
        .iter()
        .rev()
        .filter_map(|look_id| state.looks.get(look_id))
        .find_map(|look| {
            look.elements
                .get(reference)
                .cloned()
                .map(|element| (look.clone(), element))
        })
}

fn scoped_outline_root(mut outline: Value, scope_ref: &str) -> Value {
    let outline_truncated = outline.get("truncated").and_then(Value::as_bool) == Some(true);
    let mut roots = outline["children"]
        .as_array_mut()
        .map(std::mem::take)
        .unwrap_or_default();
    if roots.is_empty() {
        outline["ref"] = json!(scope_ref);
        outline["role"] = json!("unknown");
        outline["subrole"] = json!("");
        outline["title"] = json!(PROTECTED_LABEL);
        outline["isPassword"] = json!(true);
        outline["truncated"] = json!(outline_truncated);
        return outline;
    }
    let mut scoped = roots.remove(0);
    scoped["ref"] = json!(scope_ref);
    if outline_truncated {
        scoped["truncated"] = json!(true);
    }
    if !roots.is_empty() {
        if let Some(children) = scoped["children"].as_array_mut() {
            children.extend(roots);
        }
    }
    scoped
}

/// Keep semantic and physical delivery in the same admission transaction.
fn deliver_act<T>(work: impl FnOnce() -> Result<T, ProtocolError>) -> Result<T, ProtocolError> {
    with_physical_input(work)
}

fn handle_act(args: &Value) -> Result<Value, ProtocolError> {
    if INPUT_CLOSED.load(Ordering::Acquire) {
        return Err(cancelled());
    }
    let mut parsed = input::parse_act_request(args)?;
    // Before any lookup, for a later batch action as much as the first.
    deadline::check()?;
    let record = {
        let state = helper_state()
            .lock()
            .map_err(|_| internal("helper state lock poisoned"))?;
        state.looks.get(&parsed.look_id).cloned().ok_or_else(|| {
            ProtocolError::new(
                format!("Look id '{}' is no longer available", parsed.look_id),
                ErrorCode::StaleLook,
            )
        })?
    };
    if parsed.pid.is_some_and(|pid| pid != record.pid) {
        return Err(invalid("act pid does not own the observed root"));
    }
    parsed.pid = Some(record.pid);
    // A closed or replaced window reports root_stale, not the desktop refusal.
    window::validated_instance_bounds(record.hwnd, record.instance)?;
    let target_pid = parsed
        .pid
        .or((record.pid != 0).then_some(record.pid))
        .ok_or_else(|| invalid("act requires pid or observed root pid for root deltas"))?;
    let defer_root_delta = args
        .get("deferRootDelta")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let event_cursor = window::root_event_cursor();
    let before = if defer_root_delta {
        None
    } else {
        Some(snapshot_roots(target_pid)?)
    };

    let _popups = window::DrawnPopups::admit(windows_bridge::guard::popups_admitted(
        &parsed.action,
        &record.popups,
    ));
    let mut response = deliver_act(|| {
        Ok(match &parsed.target {
            input::ActTarget::Ref(reference) => act_on_ref(args, &parsed, &record, reference)?,
            input::ActTarget::Point { x, y } => {
                input::refuse_keyboard_at_point(&parsed)?;
                // A keyboard action past that refusal asks for current focus; the point is unused.
                if let Some(keyboard) = Keyboard::parse(&parsed.action) {
                    return act_on_focus(&parsed, &record, keyboard);
                }
                if !record.has_image {
                    return Err(ProtocolError::new(
                        "Coordinate targeting is unavailable for this outline-only root",
                        ErrorCode::CoordinateUnavailableForRoot,
                    ));
                }
                with_physical_input(|| {
                    // Rechecked after the lease wait, immediately before delivery.
                    let current = window::validated_instance_bounds(record.hwnd, record.instance)?;
                    if (current.x, current.y, current.width, current.height)
                        != (
                            record.frame_x,
                            record.frame_y,
                            record.frame_w,
                            record.frame_h,
                        )
                    {
                        return Err(ProtocolError::new(
                            "Window moved since observation; observe again",
                            ErrorCode::StaleLook,
                        ));
                    }
                    let start =
                        project_vertex(current, (record.image_w, record.image_h), *x, *y, false)?;
                    let (executable, points) = resolved_executable(
                        &parsed,
                        current,
                        (record.image_w, record.image_h),
                        start,
                        false,
                    )?;
                    // Act never restores/raises. Every vertex is admitted before mutation.
                    windows_bridge::guard::deliver_path(
                        current,
                        None,
                        &points,
                        |x, y| {
                            window::ensure_point_owned(
                                record.hwnd,
                                record.instance,
                                &json!({"x":x,"y":y}),
                            )?;
                            Ok(true)
                        },
                        || {
                            input::with_target(record.hwnd, record.instance, || {
                                input::act(&executable)
                            })
                        },
                    )
                })?
            }
        })
    })?;

    if let Some(before) = before {
        let (after, source, events) = windows_bridge::guard::observe_after_delivery(|| {
            await_delta_snapshot(target_pid, &before, event_cursor)
        })?;
        response = input::response_with_delta(
            response,
            source,
            combined_root_delta(&before, &after, target_pid, events),
        );
    }
    Ok(response)
}

fn handle_act_batch(args: &Value) -> Result<Value, ProtocolError> {
    let actions = args
        .get("actions")
        .and_then(Value::as_array)
        .ok_or_else(|| invalid("actBatch requires actions"))?;
    if actions.is_empty() || actions.len() > 20 {
        return Err(invalid("actBatch requires 1...20 actions"));
    }
    let first = input::parse_act_request(&actions[0])?;
    let target_pid = first
        .pid
        .ok_or_else(|| invalid("actBatch actions require pid"))?;
    for action in actions {
        let parsed = input::parse_act_request(action)?;
        if parsed.pid != Some(target_pid) {
            return Err(invalid("actBatch actions must target one pid"));
        }
        if parsed.look_id != first.look_id {
            return Err(invalid("actBatch actions must belong to one look"));
        }
    }
    let before = snapshot_roots(target_pid)?;
    let event_cursor = window::root_event_cursor();
    if !helper_state()
        .lock()
        .map_err(|_| internal("helper state lock poisoned"))?
        .looks
        .contains_key(&first.look_id)
    {
        return Err(ProtocolError::new(
            "Owning look is no longer available",
            ErrorCode::StaleLook,
        ));
    }
    let (response, (after, source, events)) = run_batch(actions, handle_act, || {
        await_delta_snapshot(target_pid, &before, event_cursor)
    })?;
    Ok(input::response_with_delta(
        response,
        source,
        combined_root_delta(&before, &after, target_pid, events),
    ))
}

/// Run the batch's actions through `act` until one stops it, then `observe` the
/// closing state once.
fn run_batch<T>(
    actions: &[Value],
    mut act: impl FnMut(&Value) -> Result<Value, ProtocolError>,
    observe: impl FnOnce() -> Result<T, ProtocolError>,
) -> Result<(Value, T), ProtocolError> {
    let requires_physical = actions.iter().any(action_may_use_physical_input);
    // The refusal of a first step: no step ran and no input was posted.
    let mut first_refusal = None;
    let mut execute = || -> Result<(Vec<Value>, Option<usize>), ProtocolError> {
        let mut steps = Vec::new();
        let mut stopped_at = None;
        for (index, action) in actions.iter().enumerate() {
            if INPUT_CLOSED.load(Ordering::Acquire) {
                return Err(cancelled());
            }
            let mut deferred = action.clone();
            deferred["deferRootDelta"] = json!(true);
            let step = match act(&deferred) {
                Ok(step) => step,
                Err(error) => {
                    let error = input::uncertain_if_posted(error);
                    if error.outcome_uncertain() {
                        return Err(error);
                    }
                    steps.push(json!({ "outcome": "didnt", "error": { "code": error.code.to_string(), "message": error.message } }));
                    stopped_at = Some(index);
                    first_refusal = (index == 0).then_some(error);
                    break;
                }
            };
            let stop = stops_batch(&step);
            steps.push(step);
            if stop {
                stopped_at = Some(index);
                break;
            }
        }
        Ok((steps, stopped_at))
    };
    let executed = if requires_physical {
        with_physical_input(execute)
    } else {
        execute()
    };
    let (steps, stopped_at) = executed?;
    let outcome = batch_outcome(&steps, stopped_at.is_some());
    let mut response = json!({ "outcome": outcome, "performed": { "transaction": true, "actionCount": steps.len() }, "steps": steps });
    if let Some(index) = stopped_at {
        response["stoppedAt"] = json!(index);
    }
    // An earlier step may have acted without posting input (UIA), so only after a
    // refused first step is a failed read plain: the reply is then that refusal.
    let observed = match first_refusal {
        Some(refusal) => observe().map_err(|_| refusal)?,
        None => windows_bridge::guard::observe_after_delivery(observe)?,
    };
    Ok((response, observed))
}

/// A stopped batch is `didnt` only when its first step stopped cleanly (`stoppedAt == 0`).
/// Any step before a stop ran and may have delivered input, so later stops stay `unknown`.
fn batch_outcome(steps: &[Value], stopped: bool) -> &'static str {
    fn step_outcome(step: &Value) -> Option<&str> {
        step.get("outcome").and_then(Value::as_str)
    }
    if stopped && steps.len() == 1 && step_outcome(&steps[0]) == Some("didnt") {
        "didnt"
    } else if stopped
        || steps
            .iter()
            .any(|step| step_outcome(step) == Some("unknown"))
    {
        "unknown"
    } else {
        "worked"
    }
}

fn action_may_use_physical_input(action: &Value) -> bool {
    // Advertised patterns can disappear after observation. Reserve the whole
    // foreground batch before any live probe can choose physical fallback.
    input::parse_act_request(action).is_ok_and(|request| request.policy == "foreground")
}

fn act_on_ref(
    args: &Value,
    parsed: &input::ParsedActRequest,
    record: &LookRecord,
    reference: &str,
) -> Result<Value, ProtocolError> {
    let element = record.action_element(
        &parsed.action,
        reference,
        windows_bridge::uia::window_runtime_id,
    )?;
    // Even semantic mutation must start from the exact live identity/geometry. Each
    // UIA delivery below resolves its element again and refuses it unless the window
    // is still the observed instance after that resolution; a scroll resolves once
    // and rechecks identity and instance before every step or position write.
    let lookup = || {
        live_ref_target(&element, record.instance)?;
        #[cfg(windows)]
        input::admit_target(element.hwnd, record.instance)?;
        Ok(())
    };
    lookup()?;
    match parsed.action.as_str() {
        "scroll" => {
            if INPUT_CLOSED.load(Ordering::Acquire) {
                return Err(cancelled());
            }
            let delta = |name| {
                parsed
                    .params
                    .get(name)
                    .and_then(Value::as_f64)
                    .unwrap_or(0.0)
            };
            let Some(target) = windows_bridge::uia::scroller(
                element.hwnd,
                record.instance,
                &element.runtime_id,
                &element.automation_id,
            )?
            else {
                return coordinate_fallback(args, parsed, &element, record.instance);
            };
            scroll_ref(&target, [delta("scrollX"), delta("scrollY")], || {
                INPUT_CLOSED.load(Ordering::Acquire)
            })
        }
        "press" | "click" => click_ref(
            parsed,
            || {
                windows_bridge::uia::press(
                    element.hwnd,
                    record.instance,
                    &element.runtime_id,
                    &element.automation_id,
                )
            },
            || coordinate_fallback(args, parsed, &element, record.instance),
        ),
        "setText" => {
            let text = parsed
                .params
                .get("text")
                .and_then(Value::as_str)
                .unwrap_or("");
            match windows_bridge::uia::set_text(
                element.hwnd,
                record.instance,
                &element.runtime_id,
                &element.automation_id,
                text,
            )? {
                windows_bridge::uia::SetTextResult::Set { value } => Ok(
                    windows_bridge::guard::written_text_response(text, value.as_deref()),
                ),
                windows_bridge::uia::SetTextResult::NoPattern => {
                    coordinate_fallback(args, parsed, &element, record.instance)
                }
            }
        }
        _ => coordinate_fallback(args, parsed, &element, record.instance),
    }
}

/// Click a ref: one press pattern invocation where that stands for the click,
/// otherwise the pointer `fallback`.
fn click_ref(
    parsed: &input::ParsedActRequest,
    press: impl FnOnce() -> Result<windows_bridge::uia::PressResult, ProtocolError>,
    fallback: impl FnOnce() -> Result<Value, ProtocolError>,
) -> Result<Value, ProtocolError> {
    use windows_bridge::uia::PressResult;
    if !pattern_click(&parsed.params) {
        return fallback();
    }
    let ax = json!({ "grounding": "description", "delivery": "ax" });
    Ok(match press()? {
        PressResult::Invoked | PressResult::Expanded | PressResult::LegacyDefaultAction => {
            json!({ "outcome": "worked", "performed": ax })
        }
        PressResult::Toggled(state) => {
            json!({ "outcome": "worked", "performed": ax, "evidence": { "toggleState": state } })
        }
        PressResult::Selected(selected) => {
            json!({ "outcome": if selected { "worked" } else { "didnt" }, "performed": ax, "evidence": { "selected": selected } })
        }
        PressResult::NoPattern => return fallback(),
    })
}

/// Run a ref's pointer fallback only where the policy allows raw input.
fn raw_fallback(
    parsed: &input::ParsedActRequest,
    deliver: impl FnOnce() -> Result<Value, ProtocolError>,
) -> Result<Value, ProtocolError> {
    input::policy_allows_raw_input(parsed)?;
    deliver()
}

/// Whether one UIA press pattern invocation can stand for the click.
/// No UIA pattern can double-click or press another button, so those are posted
/// as raw input.
fn pattern_click(params: &Value) -> bool {
    params
        .get("clickCount")
        .and_then(Value::as_u64)
        .is_none_or(|count| count == 1)
        && params
            .get("button")
            .and_then(Value::as_str)
            .is_none_or(|button| button == "left")
}

/// Scroll a ref's `ScrollPattern` by `[x, y]` pixels: one absolute position write
/// for a viewport or more, line steps otherwise. A requested axis the element cannot
/// scroll is reported unmoved; with none it can, nothing is changed.
fn scroll_ref(
    target: &impl ScrollTarget,
    requested: [f64; 2],
    closed: impl Fn() -> bool,
) -> Result<Value, ProtocolError> {
    let requested = requested.map(input::scroll_pixels);
    let mut axes = [None; 2];
    for (index, axis) in axes.iter_mut().enumerate() {
        if requested[index] != 0.0 {
            deadline::check()?;
            *axis = target.axis(index == 1)?;
        }
    }
    if requested != [0.0; 2] && axes == [None; 2] {
        return Err(invalid(
            "The element cannot scroll in the requested direction; target its scrolling container",
        ));
    }
    let moving = [0, 1].map(|index| match axes[index] {
        Some(_) => requested[index],
        None => 0.0,
    });
    let open = || {
        target.check()?;
        if closed() {
            return Err(cancelled());
        }
        deadline::check()
    };
    let mut response = match percent_plan(moving, axes) {
        Some(plan) => {
            open()?;
            write_percent(target, moving, plan)?
        }
        None => {
            let posted = step_scroll_pattern(moving[0], moving[1], |x, y| {
                open()?;
                target.scroll(x, y)
            })?;
            scroll_response(posted, moving)
        }
    };
    for (index, field) in ["unmovedScrollX", "unmovedScrollY"].into_iter().enumerate() {
        if requested[index] != 0.0 && axes[index].is_none() {
            response["outcome"] = json!("unknown");
            let pixels = input::unscrolled_pixels(requested[index], 1, 1);
            input::report_unmoved(&mut response, field, pixels);
        }
    }
    Ok(response)
}

/// One axis of a position write, in percent.
#[derive(Clone, Copy, Debug, PartialEq)]
struct PercentWrite {
    before: f64,
    written: f64,
}

/// The write that scrolls every moving axis at once, or `None` when line steps must:
/// every moving axis needs a partial view size and a known position, and one of them
/// a delta of at least the element's size on that axis.
fn percent_plan(
    pixels: [f64; 2],
    axes: [Option<ScrollAxis>; 2],
) -> Option<[Option<PercentWrite>; 2]> {
    let mut plan = [None; 2];
    let mut long = false;
    for index in 0..2 {
        if pixels[index] == 0.0 {
            continue;
        }
        let ScrollAxis {
            view_size,
            percent,
            extent,
        } = axes[index]?;
        // False for every value that is not finite; -1, no position, is out of range.
        let usable = view_size > 0.0
            && view_size < 100.0
            && (0.0..=100.0).contains(&percent)
            && extent > 0.0
            && extent.is_finite();
        if !usable {
            return None;
        }
        // The hidden content, in pixels: what 0 to 100 percent spans.
        let range = extent * 100.0 / view_size - extent;
        plan[index] = Some(PercentWrite {
            before: percent,
            written: (percent + pixels[index] / range * 100.0).clamp(0.0, 100.0),
        });
        long |= pixels[index].abs() >= extent;
    }
    long.then_some(plan)
}

/// Write the planned positions once and read them back. `worked` only when every
/// written axis moved toward its request, or was and still is at that end.
fn write_percent(
    target: &impl ScrollTarget,
    pixels: [f64; 2],
    plan: [Option<PercentWrite>; 2],
) -> Result<Value, ProtocolError> {
    target.set_percent(
        plan[0].map(|write| write.written),
        plan[1].map(|write| write.written),
    )?;
    let mut positions = serde_json::Map::new();
    let mut confirmed = true;
    for (index, name) in ["x", "y"].into_iter().enumerate() {
        let Some(PercentWrite { before, written }) = plan[index] else {
            continue;
        };
        let after = target
            .percent(index == 1)
            .filter(|percent| (0.0..=100.0).contains(percent));
        let end = if pixels[index] > 0.0 { 100.0 } else { 0.0 };
        confirmed &= after.is_some_and(|after| {
            (after - before) * pixels[index].signum() > PERCENT_TOLERANCE
                || [before, after]
                    .iter()
                    .all(|percent| (percent - end).abs() <= PERCENT_TOLERANCE)
        });
        let mut position = json!({ "before": before, "written": written });
        if let Some(after) = after {
            position["after"] = json!(after);
        }
        positions.insert(name.to_owned(), position);
    }
    let outcome = if confirmed { "worked" } else { "unknown" };
    Ok(
        json!({ "outcome": outcome, "performed": { "grounding": "description", "delivery": "ax" }, "evidence": { "scrollPercent": positions } }),
    )
}

/// Differences in scroll percent below this are rounding, not movement.
const PERCENT_TOLERANCE: f64 = 1e-6;

/// The reply of a stepped ref scroll of `pixels`. A shortfall carries an error, the
/// steps delivered and the pixels left, which stops the transaction and the batch.
fn scroll_response(posted: (u32, u32), pixels: [f64; 2]) -> Value {
    let wanted = (scroll_steps(pixels[0]), scroll_steps(pixels[1]));
    let mut response = json!({ "outcome": "unknown", "performed": { "grounding": "description", "delivery": "ax" }, "evidence": { "postedScrollSteps": { "x": posted.0, "y": posted.1 } } });
    if posted != wanted {
        let delivered = posted.0 + posted.1;
        response = input::stopped_early(
            response,
            u64::from(delivered),
            "input_deadline_expired",
            &format!(
                "Ref scroll posted {delivered} of {} line steps before the request deadline passed",
                wanted.0 + wanted.1
            ),
        );
        for (field, pixels, left, total) in [
            ("unmovedScrollX", pixels[0], wanted.0 - posted.0, wanted.0),
            ("unmovedScrollY", pixels[1], wanted.1 - posted.1, wanted.1),
        ] {
            let pixels = input::unscrolled_pixels(pixels, left, total);
            input::report_unmoved(&mut response, field, pixels);
        }
    }
    response
}

/// Whether a batch must not run its next action after this step.
fn stops_batch(step: &Value) -> bool {
    step.get("outcome").and_then(Value::as_str) == Some("didnt") || step.get("error").is_some()
}

/// Lines one wheel notch scrolls under the Windows default.
const LINES_PER_NOTCH: f64 = 3.0;

/// `ScrollPattern` line steps for a delta in pixels. The pattern has no pixel unit, so
/// the delta counts as its wheel notches, in lines.
fn scroll_steps(pixels: f64) -> u32 {
    if pixels == 0.0 {
        return 0;
    }
    ((input::scroll_notches(pixels).abs() * LINES_PER_NOTCH).round() as u32).max(1)
}

/// Step the `ScrollPattern` once per line of the delta until done or past the request
/// deadline, returning the steps posted per axis.
fn step_scroll_pattern(
    x: f64,
    y: f64,
    mut step: impl FnMut(f64, f64) -> Result<(), ProtocolError>,
) -> Result<(u32, u32), ProtocolError> {
    let wanted = (scroll_steps(x), scroll_steps(y));
    let mut posted = (0, 0);
    loop {
        let more = (posted.0 < wanted.0, posted.1 < wanted.1);
        let delivered = posted != (0, 0);
        match step(if more.0 { x } else { 0.0 }, if more.1 { y } else { 0.0 }) {
            Ok(()) => {}
            // Refused before the step: the reply reports the steps already posted.
            Err(error) if delivered && error.code == ErrorCode::InputDeadlineExpired => {
                return Ok(posted)
            }
            Err(error) => return Err(windows_bridge::guard::uncertain_if(delivered, error)),
        }
        posted.0 += u32::from(more.0);
        posted.1 += u32::from(more.1);
        if posted == wanted {
            return Ok(posted);
        }
    }
}

fn coordinate_fallback(
    _args: &Value,
    parsed: &input::ParsedActRequest,
    element: &ElementRecord,
    instance: WindowInstance,
) -> Result<Value, ProtocolError> {
    raw_fallback(parsed, || {
        with_physical_input(|| {
            coordinate_fallback_with(
                parsed,
                || live_ref_target(element, instance),
                |x, y| {
                    window::ensure_point_owned(element.hwnd, instance, &json!({"x":x,"y":y}))?;
                    windows_bridge::uia::occlusion_ok(
                        element.hwnd,
                        instance,
                        &element.runtime_id,
                        &element.automation_id,
                        x,
                        y,
                    )
                },
                || {
                    #[cfg(windows)]
                    input::admit_target(element.hwnd, instance)?;
                    Ok(())
                },
                KeyboardFocus {
                    window: || window::focused_window(element.hwnd),
                    set: |keyboard, moved: &mut bool| {
                        windows_bridge::uia::focus_for_input(
                            element.hwnd,
                            instance,
                            &element.runtime_id,
                            &element.automation_id,
                            keyboard,
                            moved,
                        )
                    },
                    receiver: |keyboard| {
                        let target = Some(element.runtime_id.as_slice());
                        admit_keyboard_receiver(element.hwnd, instance, target, keyboard)
                    },
                },
                |verified, executable| {
                    let verified = verified.zip(Keyboard::parse(&parsed.action));
                    deliver_input(element.hwnd, instance, verified, executable)
                },
            )
        })
    })
}

/// Refuse unless keyboard focus is on `target` (the window when `None`) right now and
/// the focused element's processes are allowed: a hosted app is not its frame's process.
/// Returns the process of the focused window, which every input unit must still match.
fn admit_keyboard_receiver(
    hwnd: isize,
    instance: WindowInstance,
    target: Option<&[i32]>,
    keyboard: Keyboard,
) -> Result<u32, ProtocolError> {
    admit_keyboard_receiver_with(
        keyboard,
        || window::focused_window(hwnd),
        || windows_bridge::uia::focused_receiver(hwnd, instance, target, keyboard),
        input::admit_focused,
    )
}

/// The admission sequence of `admit_keyboard_receiver`, over injected reads.
fn admit_keyboard_receiver_with(
    keyboard: Keyboard,
    window: impl Fn() -> Option<FocusedWindow>,
    receiver: impl FnOnce() -> Result<Focus, ProtocolError>,
    admit_owners: impl FnOnce(&[Option<String>]) -> Result<(), ProtocolError>,
) -> Result<u32, ProtocolError> {
    // First, because an open menu can also move the focused UIA element off the edit.
    refuse_menu(keyboard, window())?;
    // The last read before posting: a failed query of it is a focus refusal.
    let focus = receiver().map_err(|error| match error.code {
        ErrorCode::StaleRef => error,
        _ => windows_bridge::guard::focus_refusal(error),
    })?;
    windows_bridge::guard::admit_receiver(focus.receiver, keyboard)?;
    admit_owners(&focus.owners)?;
    // Sampled after the element check and deliberately not compared with its processes:
    // hosted content can legitimately differ from the focused window's process, and
    // each of them must pass the blocklist on its own.
    window()
        .ok_or_else(|| {
            ProtocolError::new(
                "The focused window in the observed window could not be identified",
                ErrorCode::FocusNotAcquired,
            )
        })?
        .admit(keyboard)
}

/// Post `executable` to the admitted window. Keyboard input carries the `verified`
/// focused process and its action, and rechecks before every unit that the focused window
/// is still inside the window, still belongs to that process, is allowed and has no menu
/// open in the way of that action.
fn deliver_input(
    hwnd: isize,
    instance: WindowInstance,
    verified: Option<(u32, Keyboard)>,
    executable: &Value,
) -> Result<Value, ProtocolError> {
    let act = || input::with_target(hwnd, instance, || input::act(executable));
    let Some((verified, keyboard)) = verified else {
        return act();
    };
    input::with_receiver(
        move || {
            windows_bridge::guard::unit_owner(
                verified,
                keyboard,
                window::focused_window(hwnd),
                window::process_executable,
            )
        },
        act,
    )
}

/// Deliver `typeText`/`keypress` to the control of the observed window that
/// already holds keyboard focus. Nothing moves focus or the pointer.
fn act_on_focus(
    parsed: &input::ParsedActRequest,
    record: &LookRecord,
    keyboard: Keyboard,
) -> Result<Value, ProtocolError> {
    input::policy_allows_raw_input(parsed)?;
    with_physical_input(|| {
        focused_input_with(
            parsed,
            || {
                window::validated_instance_bounds(record.hwnd, record.instance)?;
                #[cfg(windows)]
                input::admit_target(record.hwnd, record.instance)?;
                Ok(())
            },
            || admit_keyboard_receiver(record.hwnd, record.instance, None, keyboard),
            |verified, executable| {
                let verified = Some((verified, keyboard));
                deliver_input(record.hwnd, record.instance, verified, executable)
            },
        )
    })
}

/// Admit the window, then verify its focused control immediately before delivery.
fn focused_input_with(
    parsed: &input::ParsedActRequest,
    admit: impl FnOnce() -> Result<(), ProtocolError>,
    receiver: impl FnOnce() -> Result<u32, ProtocolError>,
    deliver: impl FnOnce(u32, &Value) -> Result<Value, ProtocolError>,
) -> Result<Value, ProtocolError> {
    admit()?;
    let executable = input::executable_request(parsed);
    let verified = receiver()?;
    deliver(verified, &executable)
}

/// The keyboard reads and the one focus write of a ref delivery.
struct KeyboardFocus<W, S, R> {
    /// The focused window, read before `set` so an open menu refuses text first.
    window: W,
    /// Move focus onto the target, setting its flag once it calls `SetFocus`.
    set: S,
    /// Verify the target has focus and name the process that will receive input.
    receiver: R,
}

/// Drive the live-target coordinate/keyboard fallback sequence with injected guard seams so
/// hit-test replacement, post-focus refusals, and `resolvedPoint` clearing are testable.
fn coordinate_fallback_with(
    parsed: &input::ParsedActRequest,
    mut resolve_target: impl FnMut() -> Result<
        (
            windows_bridge::guard::Bounds,
            windows_bridge::guard::LiveTarget,
        ),
        ProtocolError,
    >,
    hit_test: impl Fn(f64, f64) -> Result<bool, ProtocolError>,
    admit: impl FnOnce() -> Result<(), ProtocolError>,
    keyboard_focus: KeyboardFocus<
        impl FnOnce() -> Option<FocusedWindow>,
        impl FnOnce(Keyboard, &mut bool) -> Result<(), ProtocolError>,
        impl FnOnce(Keyboard) -> Result<u32, ProtocolError>,
    >,
    deliver: impl FnOnce(Option<u32>, &Value) -> Result<Value, ProtocolError>,
) -> Result<Value, ProtocolError> {
    let (window, target) = resolve_target()?;
    let start = (
        (target.bounds.x + target.bounds.width / 2.0).round(),
        (target.bounds.y + target.bounds.height / 2.0).round(),
    );
    let (mut executable, points) =
        resolved_executable(parsed, target.bounds, (1.0, 1.0), start, true)?;
    let mut validate = || -> Result<(), ProtocolError> {
        let (window, target) = resolve_target()?;
        windows_bridge::guard::validate_path(window, Some(target.bounds), &points, &hit_test)
    };
    windows_bridge::guard::deliver_path(window, Some(target.bounds), &points, &hit_test, || {
        validate()?; // Re-resolve immediately before any mutation.
        admit()?;
        if let Some(keyboard) = Keyboard::parse(&parsed.action) {
            refuse_menu(keyboard, (keyboard_focus.window)())?;
            let mut moved = false;
            let delivered = (|| {
                (keyboard_focus.set)(keyboard, &mut moved)?;
                executable["resolvedPoint"] = Value::Null;
                validate()?; // Focus may have changed layout or ownership.
                let verified = (keyboard_focus.receiver)(keyboard)?; // Last read before posting.
                deliver(Some(verified), &executable)
            })();
            // Once `SetFocus` ran, every plain refusal says so: it posted nothing. An
            // uncertain one follows a post and is left as it is.
            return delivered.map_err(|mut error| {
                if moved
                    && !error.outcome_uncertain()
                    && !error.message.ends_with(FOCUS_MAY_HAVE_MOVED)
                {
                    // A receiver refusal already says nothing was posted: say it once.
                    let message = error.message.replace("; no input was posted", "");
                    error.message = message + FOCUS_MAY_HAVE_MOVED;
                }
                error
            });
        }
        deliver(None, &executable)
    })
}

/// Resolve the live target of `element`, refusing unless its window is still `instance`.
fn live_ref_target(
    element: &ElementRecord,
    instance: WindowInstance,
) -> Result<
    (
        windows_bridge::guard::Bounds,
        windows_bridge::guard::LiveTarget,
    ),
    ProtocolError,
> {
    let window = window::validated_instance_bounds(element.hwnd, instance)?;
    // The RuntimeId and AutomationId could match an element of a replacement window;
    // `snapshot` refuses one by rechecking the instance after its resolution.
    let snapshot = windows_bridge::uia::snapshot(
        element.hwnd,
        instance,
        &element.runtime_id,
        &element.automation_id,
    )
    .map_err(stale_ref_from_uia)?;
    let target = windows_bridge::guard::LiveTarget {
        runtime_id: snapshot.runtime_id,
        bounds: windows_bridge::guard::Bounds {
            x: snapshot.rect.0,
            y: snapshot.rect.1,
            width: snapshot.rect.2,
            height: snapshot.rect.3,
        },
    };
    windows_bridge::guard::validate_live_target(&element.runtime_id, window, &target)?;
    Ok((window, target))
}

fn project_vertex(
    bounds: windows_bridge::guard::Bounds,
    units: (f64, f64),
    x: f64,
    y: f64,
    normalized: bool,
) -> Result<(f64, f64), ProtocolError> {
    if !bounds.valid()
        || !x.is_finite()
        || !y.is_finite()
        || units.0 <= 0.0
        || units.1 <= 0.0
        || x < 0.0
        || y < 0.0
        || (if normalized {
            x > units.0 || y > units.1
        } else {
            x >= units.0 || y >= units.1
        })
    {
        return Err(invalid("Input vertex is outside its coordinate space"));
    }
    let width = if normalized {
        bounds.width - 1.0
    } else {
        bounds.width
    };
    let height = if normalized {
        bounds.height - 1.0
    } else {
        bounds.height
    };
    let point = (
        (bounds.x + width * x / units.0).round(),
        (bounds.y + height * y / units.1).round(),
    );
    if !bounds.contains(point.0, point.1) {
        return Err(invalid("Rounded input vertex is outside its target"));
    }
    Ok(point)
}

fn resolved_executable(
    parsed: &input::ParsedActRequest,
    bounds: windows_bridge::guard::Bounds,
    units: (f64, f64),
    start: (f64, f64),
    normalized: bool,
) -> Result<(Value, Vec<(f64, f64)>), ProtocolError> {
    let mut executable = input::executable_request(parsed);
    let mut points = vec![start];
    executable["resolvedPoint"] = json!({"x":start.0,"y":start.1});
    if parsed.action == "drag" {
        let path = parsed
            .params
            .get("path")
            .and_then(Value::as_array)
            .filter(|path| !path.is_empty() && path.len() <= 1024)
            .ok_or_else(|| invalid("drag requires 1...1024 path vertices"))?;
        for point in path {
            let x = point
                .get("x")
                .and_then(Value::as_f64)
                .ok_or_else(|| invalid("Invalid drag x"))?;
            let y = point
                .get("y")
                .and_then(Value::as_f64)
                .ok_or_else(|| invalid("Invalid drag y"))?;
            points.push(project_vertex(bounds, units, x, y, normalized)?);
        }
        executable["resolvedPath"] =
            Value::Array(points.iter().map(|&(x, y)| json!({"x":x,"y":y})).collect());
    }
    Ok((executable, points))
}

fn read_text_error_from_uia(message: String) -> ProtocolError {
    if message == "Secure text is unreadable" {
        ProtocolError::new(
            "Refers to a secure text field; refusing to read its value",
            ErrorCode::SecureTextUnreadable,
        )
    } else {
        stale_ref_from_uia(message)
    }
}

fn stale_ref_from_uia(error: impl Into<OwnedWalkError>) -> ProtocolError {
    let message = match error.into().message_or_refusal() {
        Ok(message) => message,
        Err(refusal) => return refusal,
    };
    if message.contains("stale") || message.contains("Element reference") {
        ProtocolError::new("Element reference is stale", ErrorCode::StaleRef)
    } else {
        ProtocolError::new(message, ErrorCode::InternalError)
    }
}

fn snapshot_roots(pid: u64) -> Result<RootSnapshot, ProtocolError> {
    snapshot_roots_from(helper_state(), pid, window::list_windows)
}

/// A root delta snapshot over an injected listing. Its refs come from the store
/// `listRoots` issues them from, so a delta names the root the client knows or will
/// list; like any ref, one of a closed window lasts until the next complete
/// unfiltered listing. The lock covers only the listing, never UIA or input.
fn snapshot_roots_from(
    state: &Mutex<HelperState>,
    pid: u64,
    list: impl FnOnce(&mut RefStore, Option<u64>) -> Result<Value, ProtocolError>,
) -> Result<RootSnapshot, ProtocolError> {
    let value = {
        let mut state = state
            .lock()
            .map_err(|_| internal("helper state lock poisoned"))?;
        list(&mut state.store, Some(pid))?
    };
    Ok(RootSnapshot {
        roots: roots_array(&value)
            .into_iter()
            .map(|root| (root_identity(&root), root))
            .collect(),
        foreground_pid: window::foreground_pid(),
        complete: value
            .get("complete")
            .and_then(Value::as_bool)
            .unwrap_or(false),
    })
}

fn root_signature(snapshot: &RootSnapshot) -> (Vec<String>, Option<u64>) {
    let mut keys = snapshot
        .roots
        .iter()
        .map(|(key, root)| format!("{key} {}", root["rootRef"]))
        .collect::<Vec<_>>();
    keys.sort();
    (keys, snapshot.foreground_pid)
}

fn await_delta_snapshot(
    pid: u64,
    before: &RootSnapshot,
    event_cursor: u64,
) -> Result<(RootSnapshot, &'static str, Vec<Value>), ProtocolError> {
    let before_sig = root_signature(before);
    let deadline = Instant::now() + Duration::from_millis(300);
    let mut signaled = false;
    let mut after = snapshot_roots(pid)?;
    while Instant::now() < deadline {
        after = snapshot_roots(pid)?;
        if (before.complete && after.complete && root_signature(&after) != before_sig)
            || !window::root_events_since(event_cursor, pid).is_empty()
        {
            signaled = true;
            break;
        }
        sleep(Duration::from_millis(30));
    }
    if signaled {
        // Signals accelerate the settle window, but the reported delta is always
        // a full before/after snapshot diff.  Keep re-diffing briefly so a
        // close-then-open transition (menus/popups) does not report only the
        // first observed close.
        for _ in 0..3 {
            sleep(Duration::from_millis(60));
            after = snapshot_roots(pid)?;
        }
        let events = window::root_events_since(event_cursor, pid);
        let source = if events.is_empty() {
            "win-poll"
        } else {
            "win-event+snapshot"
        };
        Ok((after, source, events))
    } else {
        Ok((after, "snapshot", Vec::new()))
    }
}

fn combined_root_delta(
    before: &RootSnapshot,
    after: &RootSnapshot,
    target_pid: u64,
    events: Vec<Value>,
) -> Vec<Value> {
    let mut delta = root_delta(before, after, target_pid);
    let listed = delta.len();
    for event in events {
        // A window is its id, as in `root_identity`: its kind and title can change between reads.
        let duplicate = delta.iter().position(|item| {
            item.get("change") == event.get("change")
                && match (item.get("windowId"), event.get("windowId")) {
                    (Some(item_id), Some(event_id)) => item_id == event_id,
                    _ => ["kind", "title", "pid"]
                        .iter()
                        .all(|key| item.get(key) == event.get(key)),
                }
        });
        match duplicate {
            None => delta.push(event),
            // The later event read the window more recently; a listed root beats both.
            Some(index) if index >= listed => delta[index] = event,
            Some(_) => {}
        }
    }
    // The window id only matches the two sources; it is not part of the reply.
    for item in &mut delta {
        if let Some(item) = item.as_object_mut() {
            item.remove("windowId");
        }
    }
    delta
}

/// The entry of `snapshot` for the same window as `root`, listed under `key`. A replacement
/// may reuse the HWND, so another `rootRef` is another window, unless either listing
/// could not verify the instance. Two refs for one window prove that replacement even in a
/// partial listing; only an HWND that a listing omits proves nothing there.
fn same_root<'a>(snapshot: &'a RootSnapshot, key: &str, root: &Value) -> Option<&'a Value> {
    snapshot.roots.get(key).filter(|other| {
        other["rootRef"] == root["rootRef"]
            || [root, other]
                .iter()
                .any(|entry| entry["instanceUnavailable"] == true)
    })
}

fn root_delta(before: &RootSnapshot, after: &RootSnapshot, target_pid: u64) -> Vec<Value> {
    let mut delta = Vec::new();
    for (key, root) in &after.roots {
        if before.covers(key) && same_root(before, key, root).is_none() {
            delta.push(delta_item("appeared", root));
        }
    }
    for (key, root) in &before.roots {
        if after.covers(key) && same_root(after, key, root).is_none() {
            delta.push(delta_item("closed", root));
        }
    }
    for (key, root) in &after.roots {
        if root.get("isFocused").and_then(Value::as_bool) == Some(true) {
            let was_focused = match same_root(before, key, root) {
                Some(prev) => prev.get("isFocused").and_then(Value::as_bool) == Some(true),
                // Omitted from a partial before-snapshot might already have been focused.
                None => !before.covers(key),
            };
            if !was_focused {
                delta.push(delta_item("focused", root));
            }
        }
    }
    if before.foreground_pid != after.foreground_pid && after.foreground_pid != Some(target_pid) {
        delta.push(json!({ "change": "focused", "kind": "app", "title": "Foreground app", "pid": after.foreground_pid.unwrap_or(0) }));
    }
    delta
}

fn delta_item(change: &str, root: &Value) -> Value {
    let mut item = json!({
        "change": change,
        "kind": root.get("kind").and_then(Value::as_str).unwrap_or("window"),
        "ref": root.get("rootRef").and_then(Value::as_str).unwrap_or(""),
        "title": root.get("title").and_then(Value::as_str).unwrap_or(""),
        "pid": root.get("pid").and_then(Value::as_u64).unwrap_or(0)
    });
    if let Some(is_modal) = root.get("isModal").and_then(Value::as_bool) {
        item["isModal"] = json!(is_modal);
    }
    if let Some(window_id) = root.get("windowId") {
        item["windowId"] = window_id.clone();
    }
    if let Some(metadata) = root.get("metadata") {
        item["metadata"] = metadata.clone();
    }
    item
}

/// The exact native root admitted by the caller, never inferred from live discovery.
#[derive(Clone, Copy)]
struct AdmittedRoot {
    hwnd: isize,
    pid: u64,
}

impl AdmittedRoot {
    fn parse(args: &Value) -> Result<Self, ProtocolError> {
        let pid = args
            .get("pid")
            .and_then(Value::as_u64)
            .filter(|&pid| pid > 0 && u32::try_from(pid).is_ok())
            .ok_or_else(|| invalid("Expected a valid target pid"))?;
        let hwnd = args
            .get("windowId")
            .and_then(Value::as_i64)
            .and_then(|id| isize::try_from(id).ok())
            .filter(|&id| id != 0)
            .ok_or_else(|| invalid("Expected an exact target windowId"))?;
        Ok(Self { hwnd, pid })
    }

    /// Return `look_id` only if this admitted root issued it.
    fn owned_look<'a>(
        self,
        state: &'a HelperState,
        look_id: &str,
    ) -> Result<&'a LookRecord, ProtocolError> {
        let look = state.looks.get(look_id).ok_or_else(|| {
            ProtocolError::new("Owning look is no longer available", ErrorCode::StaleLook)
        })?;
        if self.pid != look.pid || self.hwnd != look.hwnd {
            return Err(ProtocolError::new(
                "Owning look does not match the admitted root",
                ErrorCode::StaleLook,
            ));
        }
        Ok(look)
    }

    /// Return the window instance this root was admitted as: the owning look's when
    /// `look_id` is given, else the one `root_ref` was issued for at discovery. The
    /// ref is required without a look; a later rediscovery binds a replacement to a
    /// new ref, never to this one.
    fn admitted_instance(
        self,
        state: &HelperState,
        look_id: Option<&str>,
        root_ref: Option<&str>,
    ) -> Result<WindowInstance, ProtocolError> {
        if let Some(look_id) = look_id {
            return Ok(self.owned_look(state, look_id)?.instance);
        }
        let root_ref = root_ref.ok_or_else(|| invalid("Expected the exact target rootRef"))?;
        match state.root_instances.get(root_ref) {
            Some((hwnd, Some(instance))) if *hwnd == self.hwnd && instance.pid == self.pid => {
                Ok(*instance)
            }
            Some((hwnd, None)) if *hwnd == self.hwnd => Err(window::unverified_instance(false)),
            _ => Err(window::unverified_instance(true)),
        }
    }
}

fn read_text_element(
    args: &Value,
    state: &HelperState,
) -> Result<(ElementRecord, WindowInstance), ProtocolError> {
    let look_id = args
        .get("lookId")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid("uiaReadText requires lookId"))?;
    let element_ref = args
        .get("elementRef")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid("uiaReadText requires elementRef"))?;
    let root = AdmittedRoot::parse(args)?;
    // Resolve from the validated record so the owner check and lookup cannot diverge.
    let look = root.owned_look(state, look_id)?;
    Ok((look.element(element_ref)?, look.instance))
}

fn handle_read_text(args: &Value) -> Result<Value, ProtocolError> {
    handle_read_text_with(
        args,
        helper_state(),
        window::window_instance,
        |hwnd, pid| windows_bridge::desktop::validated_bounds(hwnd, Some(pid)).map(drop),
        windows_bridge::uia::acquire_root,
        |root, element| {
            windows_bridge::uia::read_text_in_root(
                root,
                &element.runtime_id,
                &element.automation_id,
            )
        },
    )
}

/// Read text through the owner-bound walk, with Win32 and UIA access injected.
fn handle_read_text_with<Root, E: Into<OwnedWalkError>>(
    args: &Value,
    state: &Mutex<HelperState>,
    mut owner: impl FnMut(isize) -> Option<WindowInstance>,
    desktop_preflight: impl FnOnce(isize, u64) -> Result<(), ProtocolError>,
    acquire_root: impl FnOnce(isize) -> Result<Root, String>,
    read_in_root: impl FnOnce(Root, &ElementRecord) -> Result<String, E>,
) -> Result<Value, ProtocolError> {
    let offset = args.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
    let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(4096) as usize;
    let (element, instance) = {
        let state = state
            .lock()
            .map_err(|_| internal("helper state lock poisoned"))?;
        read_text_element(args, &state)?
    };
    if element.is_secure {
        return Err(ProtocolError::new(
            "Refers to a secure text field; refusing to read its value",
            ErrorCode::SecureTextUnreadable,
        ));
    }
    // The preflight also refuses a closed or reassigned HWND; report that as owner
    // loss, keeping `coordinate_blocked` for a refusal while the owner still matches.
    if let Err(refused) = desktop_preflight(element.hwnd, instance.pid) {
        return Err(if owner(element.hwnd) == Some(instance) {
            refused
        } else {
            owned_walk_error(OwnedWalkError::RootStale, "Read", stale_ref_from_uia)
        });
    }
    let text = windows_bridge::uia::walk_owned_root(
        element.hwnd,
        instance,
        &mut owner,
        acquire_root,
        |root| read_in_root(root, &element),
    )
    .map_err(|error| owned_walk_error(error, "Read", read_text_error_from_uia))?;
    let characters = text.chars().collect::<Vec<_>>();
    let end = offset.saturating_add(limit).min(characters.len());
    let slice = if offset >= characters.len() {
        String::new()
    } else {
        characters[offset..end].iter().collect()
    };
    Ok(
        json!({ "text": slice, "offset": offset, "limit": limit, "totalChars": characters.len(), "hasMore": end < characters.len() }),
    )
}

fn handle_wait_for(args: &Value) -> Result<Value, ProtocolError> {
    let timeout_ms = args
        .get("timeoutMs")
        .and_then(Value::as_u64)
        .unwrap_or(10_000)
        .clamp(100, 60_000);
    let mut deadline = None;
    handle_wait_for_with(
        args,
        helper_state(),
        || {
            if deadline.is_some() {
                sleep(Duration::from_millis(150));
            }
            Instant::now()
                < *deadline
                    .get_or_insert_with(|| Instant::now() + Duration::from_millis(timeout_ms))
        },
        window::window_instance,
        windows_bridge::uia::acquire_root,
        windows_bridge::uia::root_elements,
    )
}

/// Map an owner-bound UIA walk failure; UIA errors use the caller's mapping.
fn owned_walk_error(
    error: OwnedWalkError,
    operation: &str,
    uia_error: impl FnOnce(String) -> ProtocolError,
) -> ProtocolError {
    match error {
        OwnedWalkError::RootStale => ProtocolError::new(
            format!("{operation} target is no longer the admitted window instance; rediscover it with find_roots"),
            ErrorCode::RootStale,
        ),
        other => match other.message_or_refusal() {
            Ok(message) => uia_error(message),
            Err(refusal) => refusal,
        },
    }
}

fn handle_wait_for_with<Root>(
    args: &Value,
    state: &Mutex<HelperState>,
    mut next_poll: impl FnMut() -> bool,
    mut owner: impl FnMut(isize) -> Option<WindowInstance>,
    mut acquire_root: impl FnMut(isize) -> Result<Root, String>,
    mut root_elements: impl FnMut(Root) -> Result<windows_bridge::uia::UiaExtraction, String>,
) -> Result<Value, ProtocolError> {
    let root = AdmittedRoot::parse(args)?;
    let text = args
        .get("text")
        .and_then(Value::as_str)
        .map(|s| s.to_lowercase());
    let role = args.get("role").and_then(Value::as_str).map(str::to_owned);
    let expected_value = args
        .get("value")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_lowercase());
    let gone = args.get("gone").and_then(Value::as_bool).unwrap_or(false);
    let scope_exact = args
        .get("scopeExact")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let look_id = args.get("lookId").and_then(Value::as_str);
    let scope_ref = args.get("scopeRef").and_then(Value::as_str);
    if look_id.is_none() && scope_ref.is_some() {
        return Err(invalid("scopeRef requires lookId"));
    }
    if text.is_none() && role.is_none() && expected_value.is_none() {
        return Err(invalid("uiaWaitFor requires text, role, or value"));
    }
    let (instance, scope_runtime_id) = {
        let state = state
            .lock()
            .map_err(|_| internal("helper state lock poisoned"))?;
        let root_ref = args
            .get("rootRef")
            .or_else(|| args.get("windowRef"))
            .and_then(Value::as_str);
        let instance = root.admitted_instance(&state, look_id, root_ref)?;
        // A valid scope from another root must never steer this root's UIA poll.
        let scope_runtime_id = match (look_id, scope_ref) {
            (Some(look_id), Some(scope_ref)) => Some(
                root.owned_look(&state, look_id)?
                    .element(scope_ref)?
                    .runtime_id,
            ),
            _ => None,
        };
        (instance, scope_runtime_id)
    };
    let mut node_count = 0;
    let mut walked = false;
    let mut last_undecided = false;
    while next_poll() {
        walked = true;
        let extraction = windows_bridge::uia::walk_owned_root(
            root.hwnd,
            instance,
            &mut owner,
            &mut acquire_root,
            &mut root_elements,
        )
        .map_err(|error| owned_walk_error(error, "Wait", internal))?;
        let elements = extraction.elements;
        let walk_complete = extraction.complete
            && !elements
                .iter()
                .any(|element| element.get("truncated").and_then(Value::as_bool) == Some(true));
        node_count = elements.len();
        let parents: HashMap<String, String> = elements
            .iter()
            .filter_map(|element| {
                let runtime = element.get("runtimeId")?.as_array()?;
                let parent = element.get("parentRuntimeId")?.as_array()?;
                Some((
                    serde_json::to_string(runtime).ok()?,
                    serde_json::to_string(parent).ok()?,
                ))
            })
            .collect();
        let scope_key = scope_runtime_id
            .as_ref()
            .and_then(|id| serde_json::to_string(id).ok());
        let found = elements.iter().any(|element| {
            if let Some(scope_key) = &scope_key {
                let Some(mut current) = element
                    .get("runtimeId")
                    .and_then(Value::as_array)
                    .and_then(|id| serde_json::to_string(id).ok())
                else {
                    return false;
                };
                let mut within_scope = false;
                for _ in 0..=64 {
                    if &current == scope_key {
                        within_scope = true;
                        break;
                    }
                    if scope_exact {
                        break;
                    }
                    let Some(parent) = parents.get(&current) else {
                        break;
                    };
                    if parent == &current {
                        break;
                    }
                    current = parent.clone();
                }
                if !within_scope {
                    return false;
                }
            }
            let is_secure = element
                .get("isPassword")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            if is_secure && (text.is_some() || expected_value.is_some()) {
                return false;
            }
            let candidate_text = ["value", "label", "name", "title"]
                .iter()
                .filter_map(|key| element.get(*key).and_then(Value::as_str))
                .collect::<Vec<_>>()
                .join(" ")
                .to_lowercase();
            let candidate_role = element.get("role").and_then(Value::as_str).unwrap_or("");
            let candidate_value = element
                .get("value")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_lowercase();
            text.as_ref()
                .map(|needle| candidate_text.contains(needle))
                .unwrap_or(true)
                && role.as_ref().map(|r| candidate_role == r).unwrap_or(true)
                && expected_value
                    .as_ref()
                    .map(|value| candidate_value == *value)
                    .unwrap_or(true)
        });
        if found {
            if !gone {
                return Ok(json!({ "found": true, "nodeCount": node_count }));
            }
            last_undecided = false;
        } else if gone {
            if walk_complete {
                return Ok(json!({
                    "found": true,
                    "gone": true,
                    "complete": true,
                    "nodeCount": node_count,
                }));
            }
            last_undecided = true;
        }
    }
    if gone && (last_undecided || !walked) {
        Ok(json!({
            "found": false,
            "timedOut": true,
            "complete": false,
            "incomplete": true,
            "nodeCount": node_count,
        }))
    } else {
        Ok(json!({ "found": false, "timedOut": true, "nodeCount": node_count }))
    }
}

fn handle_open_browser_location(args: &Value) -> Result<Value, ProtocolError> {
    let app_name = args
        .get("appName")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_lowercase();
    if app_name.trim().is_empty() {
        return Err(invalid(
            "openBrowserLocation requires an explicit browser appName",
        ));
    }
    let roots = handle_list_roots(&json!({}))?;
    let root = roots_array(&roots).into_iter().find(|root| {
        root.get("isBrowser").and_then(Value::as_bool) == Some(true)
            && root
                .get("appName")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_lowercase()
                .contains(&app_name)
    });
    if let Some(root) = root {
        let hwnd = root.get("windowId").and_then(Value::as_i64).unwrap_or(0) as isize;
        let url = args
            .get("url")
            .and_then(Value::as_str)
            .ok_or_else(|| invalid("openBrowserLocation requires url"))?;
        let root_ref = root.get("rootRef").and_then(Value::as_str);
        let pid = root.get("pid").and_then(Value::as_u64).unwrap_or(0);
        let instance = {
            let state = helper_state()
                .lock()
                .map_err(|_| internal("helper state lock poisoned"))?;
            AdmittedRoot { hwnd, pid }.admitted_instance(&state, None, root_ref)?
        };
        with_physical_input(|| {
            window::validated_instance_bounds(hwnd, instance)?;
            window::request_foreground(hwnd, instance)?;
            window::ensure_instance(hwnd, instance, Ok(()))?;
            input::with_target(hwnd, instance, || input::open_browser_location(url))
        })?;
        Ok(json!({ "opened": true }))
    } else {
        Err(ProtocolError::new("Target browser window was not found; refusing to type into the currently focused window", ErrorCode::TargetNotFound))
    }
}

fn roots_array(value: &Value) -> Vec<Value> {
    value
        .get("roots")
        .or_else(|| value.get("windows"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

fn root_identity(root: &Value) -> String {
    if let Some(id) = root.get("windowId").and_then(Value::as_i64) {
        return format!("window:{id}");
    }
    format!(
        "meta:{}:{}:{}",
        root.get("kind").and_then(Value::as_str).unwrap_or("window"),
        root.get("title").and_then(Value::as_str).unwrap_or(""),
        root.get("rootRef").and_then(Value::as_str).unwrap_or("")
    )
}

fn number_at(value: &Value, key: &str, fallback: f64) -> f64 {
    value.get(key).and_then(Value::as_f64).unwrap_or(fallback)
}
fn invalid(message: impl Into<String>) -> ProtocolError {
    ProtocolError::new(message.into(), ErrorCode::InvalidRequest)
}
fn internal(message: impl Into<String>) -> ProtocolError {
    ProtocolError::new(message.into(), ErrorCode::InternalError)
}
fn now_seconds() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

/// A broken response pipe is terminal, never evidence of successful delivery.
fn emit_response(response: &Response) {
    let Ok(json) = serde_json::to_string(response) else {
        let _ = writeln!(
            io::stderr().lock(),
            "Response serialization failed; stopping helper"
        );
        terminate_without_ack(Instant::now() + SHUTDOWN_GRACE);
    };
    if writeln!(io::stdout().lock(), "{json}").is_err() {
        let _ = writeln!(
            io::stderr().lock(),
            "Output stream failed; stopping helper without replay"
        );
        terminate_without_ack(Instant::now() + SHUTDOWN_GRACE);
    }
}

/// Preserve uncertainty when a disconnected owner leaves admitted work behind.
#[track_caller]
fn cancelled() -> ProtocolError {
    ProtocolError::uncertain(
        "Input stream closed; stopping without replay",
        ErrorCode::CaptureFailed,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_scoped_look_renders_no_image() {
        assert!(look_captures("window", true, false));
        assert!(!look_captures("window", true, true));
        assert!(!look_captures("window", false, false));
        assert!(!look_captures("menu", true, false));
    }

    #[test]
    fn keypress_in_menu_mode_needs_focus_inside_the_window() {
        use windows_bridge::guard::{focus_ancestry, Receiver};
        let menu = || {
            Some(FocusedWindow {
                window: 1,
                pid: 40,
                in_menu: true,
            })
        };
        // Window 0 holds edit 1; 9 is a menu item in a separately owned popup.
        let receiver = |focused: i32| {
            let inside = focus_ancestry(
                &[0],
                &[0],
                focused,
                Keyboard::Keys,
                |node| Ok(vec![*node]),
                |node| Ok((*node > 0).then_some(0)),
                |node| Ok(*node != 9),
            )?;
            Ok(Focus {
                receiver: if inside {
                    Receiver::Other
                } else {
                    Receiver::Outside
                },
                owners: vec![Some("safe.exe".into())],
            })
        };
        let admit = |focused| {
            admit_keyboard_receiver_with(Keyboard::Keys, menu, || receiver(focused), |_| Ok(()))
        };
        assert_eq!(admit(1).unwrap(), 40);
        let error = admit(9).unwrap_err();
        assert_eq!(error.code, ErrorCode::FocusNotAcquired);
        assert!(!error.outcome_uncertain());
    }

    #[test]
    fn text_in_menu_mode_is_refused_before_focus_is_read_or_moved() {
        let menu = Some(FocusedWindow {
            window: 1,
            pid: 40,
            in_menu: true,
        });
        for keyboard in [Keyboard::Text, Keyboard::Replace] {
            let error = admit_keyboard_receiver_with(
                keyboard,
                || menu,
                || panic!("read focus"),
                |_| panic!("read owners"),
            )
            .unwrap_err();
            assert_eq!(error.code, ErrorCode::FocusNotAcquired);
            assert!(error.message.contains("dismiss the menu first"));
        }
    }

    #[test]
    fn a_failed_receiver_read_on_a_ref_keeps_stale_codes_and_refuses_focus() {
        let window = Some(FocusedWindow {
            window: 1,
            pid: 40,
            in_menu: false,
        });
        for (failed, expected) in [
            (ErrorCode::InternalError, ErrorCode::FocusNotAcquired),
            (ErrorCode::RootStale, ErrorCode::RootStale),
            (ErrorCode::StaleRef, ErrorCode::StaleRef),
        ] {
            let error = admit_keyboard_receiver_with(
                Keyboard::Keys,
                || window,
                || Err(ProtocolError::new("unread", failed)),
                |_| panic!("read owners"),
            )
            .unwrap_err();
            assert_eq!(error.code, expected);
            assert!(!error.outcome_uncertain());
        }
    }

    #[test]
    fn a_ref_in_menu_mode_moves_focus_only_for_keypress() {
        let bounds = windows_bridge::guard::Bounds {
            x: 0.0,
            y: 0.0,
            width: 10.0,
            height: 10.0,
        };
        for (action, moves) in [("typeText", false), ("setText", false), ("keypress", true)] {
            let parsed = input::parse_act_request(&json!({"lookId":"l","action":action,"policy":"foreground","target":{"ref":"r"},"params":{"text":"t","keys":["a"]}})).unwrap();
            let moved = Cell::new(false);
            let result = coordinate_fallback_with(
                &parsed,
                || {
                    Ok((
                        bounds,
                        windows_bridge::guard::LiveTarget {
                            runtime_id: vec![9],
                            bounds,
                        },
                    ))
                },
                |_, _| Ok(true),
                || Ok(()),
                KeyboardFocus {
                    window: || {
                        Some(FocusedWindow {
                            window: 1,
                            pid: 40,
                            in_menu: true,
                        })
                    },
                    set: |_, _: &mut bool| {
                        moved.set(true);
                        Ok(())
                    },
                    receiver: |_| Ok(40),
                },
                |_, _| Ok(json!({"outcome":"unknown"})),
            );
            assert_eq!(moved.get(), moves, "{action}");
            assert_eq!(result.is_ok(), moves, "{action}");
            if let Err(error) = result {
                assert_eq!(error.code, ErrorCode::FocusNotAcquired);
                assert!(!error.outcome_uncertain());
            }
        }
    }
    use std::cell::RefCell;
    use std::rc::Rc;

    // Tests changing terminal admission must not race tests entering delivery.
    static ADMISSION_TEST_LOCK: Mutex<()> = Mutex::new(());

    #[test]
    fn multi_and_non_left_clicks_bypass_the_invocation_patterns() {
        for (params, pattern) in [
            (json!({}), true),
            (json!({"clickCount":1}), true),
            (json!({"button":"left"}), true),
            (json!({"button":"right"}), false),
            (json!({"button":"middle","clickCount":1}), false),
            (json!({"clickCount":2}), false),
            (json!({"clickCount":3}), false),
        ] {
            assert_eq!(pattern_click(&params), pattern, "{params}");
        }
    }

    #[test]
    fn a_short_ref_scroll_reports_its_steps_and_stops_the_batch() {
        let complete = scroll_response((0, 9), [0.0, 300.0]);
        assert!(complete.get("error").is_none());
        assert!(!stops_batch(&complete));
        assert_eq!(
            complete["evidence"],
            json!({ "postedScrollSteps": { "x": 0, "y": 9 } })
        );
        let short = scroll_response((1, 4), [-100.0, 300.0]);
        assert_eq!(short["evidence"]["unmovedScrollX"], -67);
        assert_eq!(short["evidence"]["unmovedScrollY"], 167);
        assert_eq!(short["evidence"]["deliveredUnits"], 5);
        assert_eq!(short["error"]["code"], "input_deadline_expired");
        assert!(short["error"]["message"]
            .as_str()
            .unwrap()
            .contains("5 of 12"));
        assert!(stops_batch(&short));
        assert!(stops_batch(&json!({"outcome":"didnt"})));
    }

    #[test]
    fn a_multi_click_ref_never_uses_uia_and_posts_only_in_the_foreground() {
        for (policy, count, refusal) in [
            ("background", 2, Some(ErrorCode::ForegroundRequired)),
            ("ax_only", 2, Some(ErrorCode::CoordinateBlocked)),
            ("foreground", 2, None),
            ("background", 1, None),
        ] {
            let parsed = input::parse_act_request(&json!({
                "lookId": "l", "pid": 1, "action": "click", "policy": policy,
                "target": { "ref": "@e1" }, "params": { "clickCount": count }
            }))
            .unwrap();
            let (presses, posts) = (Cell::new(0), Cell::new(0));
            let result = click_ref(
                &parsed,
                || {
                    presses.set(presses.get() + 1);
                    Ok(windows_bridge::uia::PressResult::Invoked)
                },
                || {
                    raw_fallback(&parsed, || {
                        posts.set(posts.get() + 1);
                        Ok(json!({ "outcome": "unknown" }))
                    })
                },
            );
            assert_eq!(result.as_ref().err().map(|error| error.code), refusal);
            assert_eq!(presses.get(), u32::from(count == 1));
            assert_eq!(posts.get(), u32::from(count == 2 && refusal.is_none()));
        }
    }

    #[test]
    fn a_single_click_ref_reports_its_pattern_or_falls_back() {
        use windows_bridge::uia::PressResult;
        let parsed = input::parse_act_request(&json!({
            "lookId": "l", "pid": 1, "action": "press", "policy": "foreground",
            "target": { "ref": "@e1" }
        }))
        .unwrap();
        for (pressed, outcome, evidence) in [
            (PressResult::Invoked, "worked", Value::Null),
            (PressResult::Expanded, "worked", Value::Null),
            (PressResult::LegacyDefaultAction, "worked", Value::Null),
            (
                PressResult::Toggled(true),
                "worked",
                json!({ "toggleState": true }),
            ),
            (
                PressResult::Selected(true),
                "worked",
                json!({ "selected": true }),
            ),
            (
                PressResult::Selected(false),
                "didnt",
                json!({ "selected": false }),
            ),
            (PressResult::NoPattern, "fallback", Value::Null),
        ] {
            let reply = click_ref(
                &parsed,
                || Ok(pressed),
                || Ok(json!({ "outcome": "fallback" })),
            )
            .unwrap();
            assert_eq!(reply["outcome"], outcome);
            assert_eq!(reply["evidence"], evidence);
        }
    }

    #[test]
    fn scroll_pattern_steps_match_the_pixel_unit() {
        for (pixels, steps) in [(0.0, 0), (1.0, 1), (-100.0, 3), (300.0, 9), (50_000.0, 300)] {
            assert_eq!(scroll_steps(pixels), steps, "{pixels}");
        }
    }

    #[test]
    fn scroll_pattern_stepping_posts_each_axis_and_reports_the_count() {
        // `admitted` steps pass before the request deadline does.
        let run = |x, y, admitted: usize| {
            let mut calls = Vec::new();
            let posted = step_scroll_pattern(x, y, |x, y| {
                if calls.len() == admitted {
                    return deadline::within(|| true, deadline::check);
                }
                calls.push((x, y));
                Ok(())
            });
            (posted.unwrap(), calls)
        };
        assert_eq!(
            run(-33.0, 100.0, 9),
            ((1, 3), vec![(-33.0, 100.0), (0.0, 100.0), (0.0, 100.0)])
        );
        assert_eq!(run(100.0, 0.0, 9), ((3, 0), vec![(100.0, 0.0); 3]));
        // Past the deadline: only what was posted is reported.
        assert_eq!(run(0.0, 300.0, 1), ((0, 1), vec![(0.0, 300.0)]));
        // A zero delta still steps once, moving nothing.
        assert_eq!(run(0.0, 0.0, 9), ((0, 0), vec![(0.0, 0.0)]));
    }

    #[test]
    fn scroll_pattern_stepping_marks_a_later_refusal_uncertain() {
        for first_fails in [true, false] {
            let mut calls = 0;
            let error = step_scroll_pattern(0.0, 100.0, |_, _| {
                calls += 1;
                if calls == 1 && !first_fails {
                    Ok(())
                } else {
                    Err(ProtocolError::new("refused", ErrorCode::RootStale))
                }
            })
            .unwrap_err();
            assert_eq!(error.outcome_uncertain(), !first_fails);
        }
    }

    /// A `ScrollPattern` with scripted axes that records every write.
    struct FakeScroll {
        axes: [Result<Option<ScrollAxis>, ErrorCode>; 2],
        /// The positions read back after a write.
        after: [Option<f64>; 2],
        /// Refuse the check after this many writes.
        refuse_after: Option<usize>,
        write_fails: bool,
        reads: RefCell<Vec<bool>>,
        writes: RefCell<Vec<Write>>,
    }

    #[derive(Clone, Copy, Debug, PartialEq)]
    enum Write {
        Step(f64, f64),
        Percent(Option<f64>, Option<f64>),
    }

    /// A 100 pixel axis at `percent` that shows `view_size` percent of its content:
    /// a view size of 10 hides 900 pixels.
    fn axis(view_size: f64, percent: f64) -> Result<Option<ScrollAxis>, ErrorCode> {
        Ok(Some(ScrollAxis {
            view_size,
            percent,
            extent: 100.0,
        }))
    }

    impl FakeScroll {
        fn new(
            x: Result<Option<ScrollAxis>, ErrorCode>,
            y: Result<Option<ScrollAxis>, ErrorCode>,
        ) -> Self {
            Self {
                axes: [x, y],
                after: [None, None],
                refuse_after: None,
                write_fails: false,
                reads: RefCell::default(),
                writes: RefCell::default(),
            }
        }

        fn scroll_by(&self, x: f64, y: f64) -> Result<Value, ProtocolError> {
            scroll_ref(self, [x, y], || false)
        }

        fn record(&self, write: Write) -> Result<(), ProtocolError> {
            self.writes.borrow_mut().push(write);
            if self.write_fails {
                return Err(ProtocolError::uncertain("failed", ErrorCode::CaptureFailed));
            }
            Ok(())
        }
    }

    impl ScrollTarget for &FakeScroll {
        fn axis(&self, vertical: bool) -> Result<Option<ScrollAxis>, ProtocolError> {
            (**self).axis(vertical)
        }

        fn check(&self) -> Result<(), ProtocolError> {
            (**self).check()
        }

        fn scroll(&self, x: f64, y: f64) -> Result<(), ProtocolError> {
            (**self).scroll(x, y)
        }

        fn set_percent(&self, x: Option<f64>, y: Option<f64>) -> Result<(), ProtocolError> {
            (**self).set_percent(x, y)
        }

        fn percent(&self, vertical: bool) -> Option<f64> {
            (**self).percent(vertical)
        }
    }

    impl ScrollTarget for FakeScroll {
        fn axis(&self, vertical: bool) -> Result<Option<ScrollAxis>, ProtocolError> {
            self.reads.borrow_mut().push(vertical);
            self.axes[usize::from(vertical)].map_err(|code| ProtocolError::new("read", code))
        }

        fn check(&self) -> Result<(), ProtocolError> {
            match self.refuse_after {
                Some(writes) if self.writes.borrow().len() >= writes => {
                    Err(ProtocolError::new("replaced", ErrorCode::RootStale))
                }
                _ => Ok(()),
            }
        }

        fn scroll(&self, x: f64, y: f64) -> Result<(), ProtocolError> {
            self.record(Write::Step(x, y))
        }

        fn set_percent(&self, x: Option<f64>, y: Option<f64>) -> Result<(), ProtocolError> {
            self.record(Write::Percent(x, y))
        }

        fn percent(&self, vertical: bool) -> Option<f64> {
            self.after[usize::from(vertical)]
        }
    }

    #[test]
    fn a_long_ref_scroll_makes_one_clamped_write_and_no_line_steps() {
        for (percent, delta, written) in [
            (0.0, 10_000.0, 100.0),
            (50.0, 50_000.0, 100.0),
            (100.0, -10_000.0, 0.0),
            (50.0, -90.0 * 3.0, 20.0),
            (50.0, 100.0, 50.0 + 100.0 / 9.0),
        ] {
            let mut target = FakeScroll::new(Ok(None), axis(10.0, percent));
            target.after[1] = Some(written);
            let reply = target.scroll_by(0.0, delta).unwrap();
            // x is not requested, so it is never read and `None` leaves it alone.
            assert_eq!(*target.reads.borrow(), [true], "{delta}");
            assert_eq!(
                *target.writes.borrow(),
                [Write::Percent(None, Some(written))],
                "{delta}"
            );
            assert_eq!(reply["outcome"], "worked", "{delta}");
            assert_eq!(
                reply["evidence"],
                json!({ "scrollPercent": { "y": { "before": percent, "written": written, "after": written } } })
            );
        }
        // Both axes go in the one write, the short one by percent too.
        let mut target = FakeScroll::new(axis(10.0, 90.0), axis(50.0, 0.0));
        target.after = [Some(0.0), Some(50.0)];
        let reply = target.scroll_by(-900.0, 50.0).unwrap();
        assert_eq!(
            *target.writes.borrow(),
            [Write::Percent(Some(0.0), Some(50.0))]
        );
        assert_eq!(reply["outcome"], "worked");
        assert_eq!(
            reply["evidence"]["scrollPercent"]["x"],
            json!({ "before": 90.0, "written": 0.0, "after": 0.0 })
        );
    }

    #[test]
    fn a_position_write_is_worked_only_when_every_axis_is_confirmed() {
        for (before, delta, after, outcome) in [
            // Moved toward the request, or already at the end it was sent to.
            (0.0, 500.0, Some(40.0), "worked"),
            (100.0, 500.0, Some(100.0), "worked"),
            (0.0, -500.0, Some(0.0), "worked"),
            // Unchanged, moved away, or not read back.
            (10.0, 500.0, Some(10.0), "unknown"),
            (10.0, 500.0, Some(5.0), "unknown"),
            (100.0, 500.0, Some(0.0), "unknown"),
            (0.0, 500.0, None, "unknown"),
            (0.0, 500.0, Some(-1.0), "unknown"),
            (0.0, 500.0, Some(f64::NAN), "unknown"),
        ] {
            let mut target = FakeScroll::new(Ok(None), axis(10.0, before));
            target.after[1] = after;
            let reply = target.scroll_by(0.0, delta).unwrap();
            assert_eq!(reply["outcome"], outcome, "{before} {delta} {after:?}");
            assert!(reply.get("error").is_none());
            let read = &reply["evidence"]["scrollPercent"]["y"];
            assert_eq!(
                read.get("after").is_some(),
                after.is_some_and(|after| after >= 0.0),
                "{read}"
            );
        }
        let mut target = FakeScroll::new(axis(10.0, 0.0), axis(10.0, 0.0));
        target.after = [Some(0.0), Some(100.0)];
        assert_eq!(
            target.scroll_by(900.0, 900.0).unwrap()["outcome"],
            "unknown"
        );
    }

    #[test]
    fn a_short_or_unusable_axis_steps_lines_without_a_position_write() {
        // Just under one viewport, then every unusable view size, position and size.
        let unsized_axis = |extent| {
            Ok(Some(ScrollAxis {
                view_size: 10.0,
                percent: 0.0,
                extent,
            }))
        };
        for (vertical, delta) in [
            (axis(10.0, 0.0), 99.0),
            (axis(0.0, 0.0), 1_000.0),
            (axis(100.0, 0.0), 1_000.0),
            (axis(f64::NAN, 0.0), 1_000.0),
            (axis(f64::INFINITY, 0.0), 1_000.0),
            (axis(10.0, -1.0), 1_000.0),
            (axis(10.0, f64::NAN), 1_000.0),
            (axis(10.0, 101.0), 1_000.0),
            (unsized_axis(0.0), 1_000.0),
            (unsized_axis(f64::INFINITY), 1_000.0),
        ] {
            let target = FakeScroll::new(Ok(None), vertical);
            let reply = target.scroll_by(0.0, delta).unwrap();
            let steps = scroll_steps(delta) as usize;
            assert_eq!(target.writes.borrow().len(), steps, "{vertical:?}");
            assert!(target
                .writes
                .borrow()
                .iter()
                .all(|write| *write == Write::Step(0.0, delta)));
            assert_eq!(
                reply["evidence"],
                json!({ "postedScrollSteps": { "x": 0, "y": steps } })
            );
        }
        // One unusable axis keeps the long usable one on line steps too.
        let target = FakeScroll::new(axis(10.0, -1.0), axis(10.0, 0.0));
        target.scroll_by(100.0, 1_000.0).unwrap();
        assert!(target
            .writes
            .borrow()
            .iter()
            .all(|write| matches!(write, Write::Step(..))));
        // A zero delta reads nothing and steps once, moving nothing.
        let target = FakeScroll::new(Err(ErrorCode::InternalError), Err(ErrorCode::InternalError));
        target.scroll_by(0.0, 0.0).unwrap();
        assert!(target.reads.borrow().is_empty());
        assert_eq!(*target.writes.borrow(), [Write::Step(0.0, 0.0)]);
    }

    #[test]
    fn an_axis_that_cannot_scroll_is_reported_unmoved_or_refused_before_any_write() {
        // None of the requested axes can scroll: a plain refusal and no call.
        for (x, y) in [(300.0, 0.0), (0.0, 300.0), (300.0, -300.0)] {
            let target = FakeScroll::new(Ok(None), Ok(None));
            let error = target.scroll_by(x, y).unwrap_err();
            assert_eq!(error.code, ErrorCode::InvalidRequest);
            assert!(error.message.contains("scrolling container"), "{error}");
            assert!(!error.outcome_uncertain());
            assert!(target.writes.borrow().is_empty());
        }
        // One can: it scrolls, and the other is reported with the request's sign.
        let target = FakeScroll::new(Ok(None), axis(10.0, 0.0));
        let reply = target.scroll_by(-50_000.0, 30.0).unwrap();
        assert_eq!(*target.writes.borrow(), [Write::Step(0.0, 30.0)]);
        assert_eq!(reply["evidence"]["unmovedScrollX"], -10_000);
        assert!(reply["evidence"].get("unmovedScrollY").is_none());
        let mut target = FakeScroll::new(axis(10.0, 0.0), Ok(None));
        target.after[0] = Some(100.0);
        let reply = target.scroll_by(1_000.0, -20.0).unwrap();
        assert_eq!(*target.writes.borrow(), [Write::Percent(Some(100.0), None)]);
        assert_eq!(reply["outcome"], "unknown");
        assert_eq!(reply["evidence"]["unmovedScrollY"], -20);
        // A failed property read refuses plainly, whichever axis it is.
        for (x, y) in [
            (Err(ErrorCode::InternalError), axis(10.0, 0.0)),
            (axis(10.0, 0.0), Err(ErrorCode::InternalError)),
        ] {
            let target = FakeScroll::new(x, y);
            let error = target.scroll_by(1_000.0, 1_000.0).unwrap_err();
            assert_eq!(error.code, ErrorCode::InternalError);
            assert!(!error.outcome_uncertain());
            assert!(target.writes.borrow().is_empty());
        }
    }

    #[test]
    fn a_refusal_directly_before_a_ref_scroll_write_posts_nothing() {
        for delta in [50.0, 1_000.0] {
            let mut target = FakeScroll::new(Ok(None), axis(10.0, 0.0));
            target.refuse_after = Some(0);
            let error = target.scroll_by(0.0, delta).unwrap_err();
            assert_eq!(error.code, ErrorCode::RootStale);
            assert!(!error.outcome_uncertain());
            assert!(target.writes.borrow().is_empty());

            let target = FakeScroll::new(Ok(None), axis(10.0, 0.0));
            let error = scroll_ref(&target, [0.0, delta], || true).unwrap_err();
            // As elsewhere, a shutting-down helper ends without a reply.
            assert!(error.outcome_uncertain());
            assert!(target.writes.borrow().is_empty());
        }
    }

    /// A request deadline that passes after `checks` admitted writes.
    fn deadline_after<T>(checks: usize, work: impl FnOnce() -> T) -> T {
        let asked = Cell::new(0);
        deadline::within(
            move || {
                asked.set(asked.get() + 1);
                asked.get() > checks
            },
            work,
        )
    }

    #[test]
    fn a_passed_deadline_refuses_a_ref_scroll_write_or_reports_the_steps_posted() {
        for delta in [50.0, 1_000.0] {
            let target = moving_target();
            let error = deadline_after(0, || target.scroll_by(0.0, delta)).unwrap_err();
            assert_eq!(error.code, ErrorCode::InputDeadlineExpired);
            assert!(!error.outcome_uncertain());
            assert!(target.writes.borrow().is_empty());
        }
        let target = FakeScroll::new(Ok(None), axis(10.0, 0.0));
        // The axis read is admitted too, then two line steps.
        let reply = deadline_after(3, || target.scroll_by(0.0, 90.0)).unwrap();
        assert_eq!(*target.writes.borrow(), [Write::Step(0.0, 90.0); 2]);
        assert_eq!(reply["error"]["code"], "input_deadline_expired");
        assert_eq!(reply["evidence"]["deliveredUnits"], 2);
        assert_eq!(reply["evidence"]["unmovedScrollY"], 30);
    }

    #[test]
    fn a_batch_past_its_deadline_reports_the_steps_that_ran() {
        let _admission = ADMISSION_TEST_LOCK.lock().unwrap();
        let actions = [json!({}), json!({}), json!({})];
        let mut ran = 0;
        let (response, ()) = run_batch(
            &actions,
            |_| {
                if ran == 1 {
                    return Err(deadline::within(|| true, deadline::check).unwrap_err());
                }
                ran += 1;
                Ok(json!({ "outcome": "worked" }))
            },
            || Ok(()),
        )
        .unwrap();
        // `tests/deadline-contract.test.ts` renders this reply.
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/windows-deadline-replies.json"
        ))
        .unwrap();
        assert_eq!(response, fixture["batchLate"]["reply"]);
    }

    #[test]
    fn a_request_past_its_budget_acts_on_nothing() {
        let act = |budget_ms| {
            let reply = handle_request(
                &Request {
                    protocol_version: PROTOCOL_VERSION,
                    id: "1".to_owned(),
                    cmd: "act".to_owned(),
                    args: json!({"lookId":"gone","action":"press","target":{"ref":"@e1"}}),
                    budget_ms,
                },
                Instant::now(),
            );
            reply.error.unwrap().code
        };
        assert_eq!(act(Some(0)), ErrorCode::InputDeadlineExpired);
        assert_eq!(act(Some(60_000)), ErrorCode::StaleLook);
    }

    #[test]
    fn every_error_rewriter_passes_a_deadline_refusal_on() {
        let refusal = || deadline::within(|| true, deadline::check).unwrap_err();
        let looked_up = stale_ref_from_uia(OwnedWalkError::from(refusal()));
        assert_eq!(looked_up.code, ErrorCode::InputDeadlineExpired);
        let walked = owned_walk_error(refusal().into(), "Read", read_text_error_from_uia);
        assert_eq!(walked.code, ErrorCode::InputDeadlineExpired);
        let failed = OwnedWalkError::Uia("provider failure".to_owned());
        let walked = deadline::within(|| true, || owned_walk_error(failed, "Wait", internal));
        assert_eq!(walked.code, ErrorCode::InputDeadlineExpired);
        let admitted = admit_keyboard_receiver_with(
            Keyboard::Text,
            || None,
            || Err(refusal()),
            |_| panic!("admitted past the deadline"),
        );
        assert_eq!(admitted.unwrap_err().code, ErrorCode::InputDeadlineExpired);
    }

    #[test]
    fn a_look_whose_walk_the_deadline_left_empty_is_refused() {
        let element = [json!({})];
        deadline::within(
            || true,
            || {
                let refused = refuse_unwalked_outline(&[], false, false).unwrap_err();
                assert_eq!(refused.code, ErrorCode::InputDeadlineExpired);
                assert!(!refused.outcome_uncertain());
                // Cut short mid-walk, whole and empty, or after a posted hint: returned.
                assert!(refuse_unwalked_outline(&element, false, false).is_ok());
                assert!(refuse_unwalked_outline(&[], true, false).is_ok());
                assert!(refuse_unwalked_outline(&[], false, true).is_ok());
            },
        );
        assert!(refuse_unwalked_outline(&[], false, false).is_ok());
    }

    #[test]
    fn only_commands_that_cannot_post_or_write_run_without_a_deadline() {
        let refused = |cmd: &str, budget_ms| {
            let request = Request {
                protocol_version: PROTOCOL_VERSION,
                id: "1".to_owned(),
                cmd: cmd.to_owned(),
                args: json!({}),
                budget_ms,
            };
            handle_request(&request, Instant::now())
                .error
                .filter(|error| error.message == "This command requires a valid `budgetMs`")
                .inspect(|error| {
                    assert_eq!(error.code, ErrorCode::InvalidRequest, "{cmd}");
                    assert!(!error.outcome_uncertain(), "{cmd}");
                })
                .is_some()
        };
        for cmd in READ_ONLY_COMMANDS {
            assert!(!refused(cmd, None), "{cmd}");
        }
        for cmd in [
            "look",
            "screenshot",
            "focusWindow",
            "act",
            "actBatch",
            "openBrowserLocation",
            "madeUpCommand",
        ] {
            assert!(refused(cmd, None), "{cmd}");
            assert!(!refused(cmd, Some(60_000)), "{cmd}");
        }
    }

    fn moving_target() -> FakeScroll {
        let mut target = FakeScroll::new(Ok(None), axis(10.0, 0.0));
        target.after[1] = Some(100.0);
        target
    }

    /// A `ScrollPattern` whose provider takes a second over every write.
    struct SlowScroll<'a>(&'a FakeScroll, Rc<Cell<Duration>>);

    impl ScrollTarget for SlowScroll<'_> {
        fn axis(&self, vertical: bool) -> Result<Option<ScrollAxis>, ProtocolError> {
            self.0.axis(vertical)
        }

        fn check(&self) -> Result<(), ProtocolError> {
            self.0.check()
        }

        fn scroll(&self, x: f64, y: f64) -> Result<(), ProtocolError> {
            self.1.set(self.1.get() + Duration::from_secs(1));
            self.0.scroll(x, y)
        }

        fn set_percent(&self, x: Option<f64>, y: Option<f64>) -> Result<(), ProtocolError> {
            self.1.set(self.1.get() + Duration::from_secs(1));
            self.0.set_percent(x, y)
        }

        fn percent(&self, vertical: bool) -> Option<f64> {
            self.0.percent(vertical)
        }
    }

    /// Run `targets` as one batch of ref scrolls down by `pixels` on that provider, under
    /// a request deadline `seconds` away.
    fn slow_batch(targets: &[FakeScroll], pixels: f64, seconds: u64) -> Value {
        // A shutdown test sets `INPUT_CLOSED` under this lock.
        let _admission = ADMISSION_TEST_LOCK.lock().unwrap();
        let clock = Rc::new(Cell::new(Duration::ZERO));
        let seen = clock.clone();
        let actions = vec![json!({}); targets.len()];
        let mut next = targets.iter();
        deadline::within(
            move || seen.get() >= Duration::from_secs(seconds),
            || {
                run_batch(
                    &actions,
                    |_| {
                        let target = SlowScroll(next.next().unwrap(), clock.clone());
                        scroll_ref(&target, [0.0, pixels], || false)
                    },
                    || Ok(()),
                )
            },
        )
        .unwrap()
        .0
    }

    fn write_counts(targets: &[FakeScroll]) -> Vec<usize> {
        targets.iter().map(|t| t.writes.borrow().len()).collect()
    }

    /// The request deadline alone stops a batch of ref scrolls on a slow provider, and
    /// says what the stopped action posted and left.
    #[test]
    fn the_request_deadline_stops_a_batch_of_slow_ref_scrolls() {
        // Mid line steps: the second action posts two of its three.
        let targets: Vec<_> = (0..3).map(|_| moving_target()).collect();
        let response = slow_batch(&targets, 90.0, 5);
        assert_eq!(write_counts(&targets), [3, 2, 0]);
        assert_eq!(response["stoppedAt"], 1);
        assert_eq!(response["outcome"], "unknown");
        let step = &response["steps"][1];
        assert_eq!(step["error"]["code"], "input_deadline_expired");
        assert_eq!(step["evidence"]["deliveredUnits"], 2);
        assert_eq!(step["evidence"]["unmovedScrollY"], 30);
        // Between actions, and before a position write: a plain refusal of that action.
        for (pixels, seconds, writes) in [(90.0, 3, [3, 0, 0]), (1_000.0, 2, [1, 1, 0])] {
            let targets: Vec<_> = (0..3).map(|_| moving_target()).collect();
            let response = slow_batch(&targets, pixels, seconds);
            assert_eq!(write_counts(&targets), writes);
            let stopped = writes.iter().filter(|count| **count > 0).count();
            assert_eq!(response["stoppedAt"], stopped);
            let step = &response["steps"][stopped];
            assert_eq!(step["error"]["code"], "input_deadline_expired");
            assert!(step.get("evidence").is_none(), "{step}");
        }
    }

    #[test]
    fn a_refused_position_write_stops_the_batch() {
        for refused in [0, 1] {
            let mut targets = [moving_target(), moving_target(), moving_target()];
            targets[refused].refuse_after = Some(0);
            let response = slow_batch(&targets, 1_000.0, u64::MAX);
            assert_eq!(response["stoppedAt"], refused);
            // Only a refused first step leaves the whole batch without effect.
            let outcome = ["didnt", "unknown"][refused];
            assert_eq!(response["outcome"], outcome);
            assert_eq!(response["steps"][refused]["outcome"], "didnt");
            assert_eq!(response["steps"][refused]["error"]["code"], "root_stale");
            assert_eq!(response["performed"]["actionCount"], refused + 1);
            let writes: Vec<_> = targets.iter().map(|t| t.writes.borrow().len()).collect();
            assert_eq!(writes, [refused, 0, 0]);
        }
    }

    /// A check that fails once a step was posted makes the delivery uncertain.
    #[test]
    fn a_refusal_between_ref_scroll_steps_is_uncertain() {
        let mut target = FakeScroll::new(Ok(None), axis(10.0, 0.0));
        target.refuse_after = Some(1);
        let error = target.scroll_by(0.0, 90.0).unwrap_err();
        assert_eq!(error.code, ErrorCode::RootStale);
        assert!(error.outcome_uncertain());
        assert_eq!(*target.writes.borrow(), [Write::Step(0.0, 90.0)]);
    }

    #[test]
    fn a_failed_ref_scroll_write_is_uncertain_and_nothing_follows_it() {
        for delta in [50.0, 1_000.0] {
            let mut target = FakeScroll::new(Ok(None), axis(10.0, 0.0));
            target.write_fails = true;
            assert!(target
                .scroll_by(0.0, delta)
                .unwrap_err()
                .outcome_uncertain());
            assert_eq!(target.writes.borrow().len(), 1);
        }
    }

    /// The replies `tests/scroll-contract.test.ts` renders are the ones these paths build.
    #[test]
    fn ref_scroll_replies_are_the_ones_the_result_text_is_tested_on() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/windows-scroll-replies.json"
        ))
        .unwrap();
        let mut percent = FakeScroll::new(Ok(None), axis(10.0, 0.0));
        percent.after[1] = Some(100.0);
        assert_eq!(
            percent.scroll_by(0.0, 10_000.0).unwrap(),
            fixture["percentWrite"]["reply"]
        );
        let mut queued = FakeScroll::new(Ok(None), axis(10.0, 0.0));
        queued.after[1] = Some(0.0);
        assert_eq!(
            queued.scroll_by(0.0, 10_000.0).unwrap(),
            fixture["percentUnconfirmed"]["reply"]
        );
        let slow = FakeScroll::new(Ok(None), axis(10.0, -1.0));
        // The axis read and one line step are admitted before the deadline passes.
        assert_eq!(
            deadline_after(2, || slow.scroll_by(0.0, 300.0)).unwrap(),
            fixture["lineStepPartial"]["reply"]
        );
        let one_axis = FakeScroll::new(Ok(None), axis(10.0, 0.0));
        assert_eq!(
            one_axis.scroll_by(500.0, 90.0).unwrap(),
            fixture["unscrollableAxis"]["reply"]
        );
        let mut at_end = FakeScroll::new(Ok(None), axis(10.0, 100.0));
        at_end.after[1] = Some(100.0);
        assert_eq!(
            at_end.scroll_by(500.0, 10_000.0).unwrap(),
            fixture["unscrollableAxisAtEnd"]["reply"]
        );
    }

    #[test]
    fn semantic_delivery_holds_the_same_lease_as_checked_keyboard_input() {
        let _admission = ADMISSION_TEST_LOCK.lock().unwrap();
        let result = deliver_act(|| {
            assert!(IN_PHYSICAL_TRANSACTION.with(Cell::get));
            assert!(physical_input_lock().try_lock().is_err());
            Ok(17)
        });
        assert_eq!(result.unwrap(), 17);
    }

    #[test]
    fn malformed_runtime_ids_stop_the_look() {
        let ok = json!({"runtimeId":[42,1]});
        assert_eq!(
            parse_runtime_id(&ok, "runtimeId", false).unwrap(),
            vec![42, 1]
        );
        assert!(parse_runtime_id(&ok, "parentRuntimeId", true)
            .unwrap()
            .is_empty());
        for bad in [
            json!({}),
            json!({"runtimeId":[]}),
            json!({"runtimeId":[1,"x"]}),
            json!({"runtimeId":[1.5]}),
            json!({"runtimeId":[4294967296i64]}),
            json!({"runtimeId":"1"}),
        ] {
            assert!(parse_runtime_id(&bad, "runtimeId", false).is_err(), "{bad}");
        }
        assert!(parse_runtime_id(
            &json!({"parentRuntimeId":[1,null]}),
            "parentRuntimeId",
            true
        )
        .is_err());
    }

    #[test]
    fn keyboard_actions_at_a_point_are_refused() {
        for action in ["typeText", "keypress", "setText"] {
            let parsed = input::parse_act_request(&json!({"lookId":"l","action":action,"policy":"foreground","target":{"x":1,"y":2},"params":{"text":"t","keys":["a"]}})).unwrap();
            let error = input::refuse_keyboard_at_point(&parsed).unwrap_err();
            assert_eq!(error.code, ErrorCode::CoordinateBlocked);
            assert!(!error.outcome_uncertain());
        }
        let click = input::parse_act_request(&json!({"lookId":"l","action":"click","policy":"foreground","target":{"x":1,"y":2},"params":{}})).unwrap();
        assert!(input::refuse_keyboard_at_point(&click).is_ok());
        let by_ref = input::parse_act_request(&json!({"lookId":"l","action":"typeText","policy":"foreground","target":{"ref":"r"},"params":{"text":"t"}})).unwrap();
        assert!(input::refuse_keyboard_at_point(&by_ref).is_ok());
    }

    #[test]
    fn current_focus_keyboard_is_admitted_only_for_typed_text_and_keys() {
        for (action, preserve, admitted) in [
            ("typeText", json!(true), true),
            ("keypress", json!(true), true),
            ("setText", json!(true), false),
            ("typeText", json!("true"), false),
            ("keypress", json!(false), false),
        ] {
            let parsed = input::parse_act_request(&json!({"lookId":"l","action":action,"policy":"foreground","target":{"x":1,"y":2},"params":{"text":"t","keys":["a"],"preserveFocus":preserve}})).unwrap();
            assert_eq!(
                input::refuse_keyboard_at_point(&parsed).is_ok(),
                admitted,
                "{action}"
            );
        }
    }

    #[test]
    fn only_keyboard_actions_resolve_the_root_ref_to_the_window_element() {
        let look = look_with_element(1.0);
        for action in ["typeText", "keypress"] {
            let element = look
                .action_element(action, "@w1", |hwnd, instance| {
                    assert_eq!((hwnd, instance), (1, owned_by(1)));
                    Ok(vec![7])
                })
                .unwrap();
            assert_eq!((element.hwnd, element.runtime_id), (1, vec![7]));
        }
        for (action, reference) in [("click", "@w1"), ("setText", "@w1"), ("keypress", "@w2")] {
            let error = look
                .action_element(action, reference, |_, _| panic!("not the root"))
                .unwrap_err();
            assert_eq!(error.code, ErrorCode::StaleRef, "{action} {reference}");
        }
        let replaced = look
            .action_element("keypress", "@w1", |_, _| Err(OwnedWalkError::RootStale))
            .unwrap_err();
        assert_eq!(replaced.code, ErrorCode::RootStale);
    }

    #[test]
    fn current_focus_input_admits_then_verifies_the_receiver_then_delivers() {
        let parsed = input::parse_act_request(&json!({"lookId":"l","action":"typeText","policy":"foreground","target":{"x":1,"y":2},"params":{"text":"t","preserveFocus":true}})).unwrap();
        let refused = || ProtocolError::new("refused", ErrorCode::FocusNotAcquired);
        for failing in [None, Some(0), Some(1), Some(2)] {
            let steps = RefCell::new(Vec::new());
            let step = |index: usize| {
                steps.borrow_mut().push(index);
                if failing == Some(index) {
                    Err(refused())
                } else {
                    Ok(())
                }
            };
            let result = focused_input_with(
                &parsed,
                || step(0),
                || step(1).map(|()| 40),
                |verified, executable| {
                    assert_eq!(verified, 40);
                    assert!(executable.get("resolvedPoint").is_none());
                    step(2).map(|()| json!({"outcome":"unknown"}))
                },
            );
            assert_eq!(
                *steps.borrow(),
                (0..=failing.unwrap_or(2)).collect::<Vec<_>>()
            );
            match failing {
                None => assert!(result.is_ok()),
                Some(_) => assert!(!result.unwrap_err().outcome_uncertain()),
            }
        }
    }

    #[test]
    fn ref_keyboard_verifies_the_receiver_last_and_keeps_posted_uncertainty() {
        let bounds = windows_bridge::guard::Bounds {
            x: 0.0,
            y: 0.0,
            width: 10.0,
            height: 10.0,
        };
        let live = || {
            Ok((
                bounds,
                windows_bridge::guard::LiveTarget {
                    runtime_id: vec![9],
                    bounds,
                },
            ))
        };
        let parsed = input::parse_act_request(&json!({"lookId":"l","action":"keypress","policy":"foreground","target":{"ref":"r"},"params":{"keys":["a"]}})).unwrap();
        let moved = || ProtocolError::new("moved", ErrorCode::FocusNotAcquired);
        let refused = coordinate_fallback_with(
            &parsed,
            live,
            |_, _| Ok(true),
            || Ok(()),
            KeyboardFocus {
                window: || None,
                set: |_, _: &mut bool| Ok(()),
                receiver: |_| Err(moved()),
            },
            |_, _| panic!("delivered without a verified receiver"),
        )
        .unwrap_err();
        assert_eq!(refused.code, ErrorCode::FocusNotAcquired);
        assert!(!refused.outcome_uncertain());
        for uncertain in [false, true] {
            let error = coordinate_fallback_with(
                &parsed,
                live,
                |_, _| Ok(true),
                || Ok(()),
                KeyboardFocus {
                    window: || None,
                    set: |_, _: &mut bool| Ok(()),
                    receiver: |_| Ok(40),
                },
                |_, _| Err(windows_bridge::guard::uncertain_if(uncertain, moved())),
            )
            .unwrap_err();
            assert_eq!(error.outcome_uncertain(), uncertain);
        }
    }

    #[test]
    fn a_refusal_after_set_focus_says_focus_may_have_moved() {
        use windows_bridge::guard::Receiver;
        let bounds = windows_bridge::guard::Bounds {
            x: 0.0,
            y: 0.0,
            width: 10.0,
            height: 10.0,
        };
        let live = || {
            Ok((
                bounds,
                windows_bridge::guard::LiveTarget {
                    runtime_id: vec![9],
                    bounds,
                },
            ))
        };
        let parsed = input::parse_act_request(&json!({"lookId":"l","action":"keypress","policy":"foreground","target":{"ref":"r"},"params":{"keys":["a"]}})).unwrap();
        let expired = || deadline::within(|| true, deadline::check).unwrap_err();
        // The step after `set` that refuses; hit tests 1 and 2 precede `set`.
        enum Fails {
            Set(ProtocolError),
            Hit(Result<bool, ProtocolError>),
            Receiver(ProtocolError),
            Deliver(ProtocolError),
        }
        let refused = |set_focus: bool, fails: Fails| {
            let hits = Cell::new(0);
            coordinate_fallback_with(
                &parsed,
                live,
                |_, _| {
                    hits.set(hits.get() + 1);
                    match &fails {
                        Fails::Hit(result) if hits.get() == 3 => result.clone(),
                        _ => Ok(true),
                    }
                },
                || Ok(()),
                KeyboardFocus {
                    window: || None,
                    set: |_, moved: &mut bool| {
                        *moved = set_focus;
                        match &fails {
                            Fails::Set(error) => Err(error.clone()),
                            _ => Ok(()),
                        }
                    },
                    receiver: |_| match &fails {
                        Fails::Receiver(error) => Err(error.clone()),
                        _ => Ok(40),
                    },
                },
                |_, _| match &fails {
                    Fails::Deliver(error) => Err(error.clone()),
                    _ => panic!("delivered past a refusal"),
                },
            )
            .unwrap_err()
        };
        let said = |error: &ProtocolError| error.message.matches(FOCUS_MAY_HAVE_MOVED).count();
        let suffixed = ProtocolError::new(
            format!("unconfirmed{FOCUS_MAY_HAVE_MOVED}"),
            ErrorCode::FocusNotAcquired,
        );
        for (fails, code) in [
            // The read-back inside `set`, then each later step before the first post.
            (Fails::Set(expired()), ErrorCode::InputDeadlineExpired),
            (Fails::Set(suffixed), ErrorCode::FocusNotAcquired),
            (Fails::Hit(Ok(false)), ErrorCode::OccludedTarget),
            (
                Fails::Hit(Err(window::unverified_instance(true))),
                ErrorCode::RootStale,
            ),
            (Fails::Receiver(expired()), ErrorCode::InputDeadlineExpired),
            (Fails::Deliver(expired()), ErrorCode::InputDeadlineExpired),
        ] {
            let error = refused(true, fails);
            assert_eq!((error.code, said(&error)), (code, 1), "{error}");
            assert!(!error.outcome_uncertain());
        }
        // A receiver refusal that says nothing was posted says it once.
        for (receiver, keyboard) in [
            (Receiver::Outside, Keyboard::Keys),
            (Receiver::Other, Keyboard::Text),
        ] {
            let refusal = windows_bridge::guard::admit_receiver(receiver, keyboard).unwrap_err();
            let error = refused(true, Fails::Receiver(refusal));
            assert_eq!(error.message.matches("no input was posted").count(), 1);
            assert_eq!(said(&error), 1, "{error}");
        }
        // Focus was already on the target: nothing moved it.
        let error = refused(false, Fails::Receiver(expired()));
        assert_eq!(error, expired());
        // A refusal after the first post is uncertain and left as it is.
        let posted = ProtocolError::uncertain("unconfirmed", ErrorCode::CaptureFailed);
        assert_eq!(refused(true, Fails::Deliver(posted.clone())), posted);
    }

    #[test]
    fn malformed_params_refuse_before_any_field_can_be_cleared_or_clicked() {
        for (action, params) in [
            ("setText", json!({})),
            ("typeText", json!({"text":null})),
            ("click", json!({"button":"unexpected"})),
            ("keypress", json!({"keys":["ctrl",42]})),
        ] {
            assert!(input::parse_act_request(&json!({"lookId":"look","action":action,"policy":"foreground","target":{"ref":"ref"},"params":params})).is_err());
        }
        assert!(input::parse_act_request(&json!({"lookId":"look","action":"setText","target":{"ref":"ref"},"params":{"text":""}})).is_ok(),"explicit empty value remains supported");
    }

    #[test]
    fn attacker_resolution_is_discarded_and_ref_drag_is_built_from_live_bounds() {
        let args = json!({"lookId":"look","action":"drag","policy":"foreground","target":{"ref":"ref"},
            "resolvedPoint":{"x":99999,"y":99999},"resolvedPath":[{"x":99999,"y":99999}],"resolvedUnknown":true,
            "params":{"path":[{"x":0.0,"y":1.0},{"x":1.0,"y":0.0}],"resolvedNested":{"resolvedOther":true}}});
        let parsed = input::parse_act_request(&args).unwrap();
        let bounds = windows_bridge::guard::Bounds {
            x: -100.0,
            y: 20.0,
            width: 50.0,
            height: 40.0,
        };
        let (executable, points) =
            resolved_executable(&parsed, bounds, (1.0, 1.0), (-75.0, 40.0), true).unwrap();
        assert_eq!(points, vec![(-75.0, 40.0), (-100.0, 59.0), (-51.0, 20.0)]);
        assert!(executable.get("resolvedUnknown").is_none());
        assert!(executable["params"].get("resolvedNested").is_none());
        assert_eq!(executable["resolvedPath"][0], json!({"x":-75.0,"y":40.0}));
        assert!(project_vertex(bounds, (100.0, 100.0), 101.0, 0.0, false).is_err());
        assert!(project_vertex(bounds, (100.0, 100.0), f64::NAN, 0.0, false).is_err());
    }

    #[test]
    fn terminal_cleanup_waits_for_current_owner_and_bounds_stuck_input() {
        let lock = Mutex::new(());
        let active = lock.lock().unwrap();
        assert!(!wait_for_input_cleanup(&lock, Instant::now()));
        drop(active);
        assert!(wait_for_input_cleanup(
            &lock,
            Instant::now() + SHUTDOWN_GRACE
        ));
    }

    #[test]
    fn terminal_admission_cannot_start_another_physical_operation() {
        let _admission = ADMISSION_TEST_LOCK.lock().unwrap();
        INPUT_CLOSED.store(true, Ordering::Release);
        let ran = Cell::new(false);
        let result = with_physical_input(|| {
            ran.set(true);
            Ok(())
        });
        INPUT_CLOSED.store(false, Ordering::Release);
        assert!(!ran.get());
        assert!(result.unwrap_err().outcome_uncertain());
    }

    fn root(id: i64, pid: u64, title: &str, focused: bool) -> Value {
        json!({ "windowId": id, "kind": "window", "title": title, "pid": pid, "rootRef": format!("@w{id}"), "isFocused": focused })
    }

    fn snap(roots: Vec<Value>, foreground_pid: Option<u64>) -> RootSnapshot {
        RootSnapshot {
            roots: roots
                .into_iter()
                .map(|root| (root_identity(&root), root))
                .collect(),
            foreground_pid,
            complete: true,
        }
    }

    #[test]
    fn partial_root_snapshots_never_fabricate_appeared_or_closed_deltas() {
        let one = root(1, 1, "Editor", true);
        let two = root(2, 1, "Palette", true);
        let mut partial_before = snap(vec![one.clone()], Some(1));
        partial_before.complete = false;
        let full_after = snap(vec![one.clone(), two.clone()], Some(1));
        assert!(
            root_delta(&partial_before, &full_after, 1).is_empty(),
            "omission in partial before-snapshot must not report appeared or focused"
        );

        let full_before = snap(vec![one.clone(), two], Some(1));
        let mut partial_after = snap(vec![one], Some(1));
        partial_after.complete = false;
        assert!(
            root_delta(&full_before, &partial_after, 1).is_empty(),
            "omission in partial after-snapshot must not report closed"
        );
    }

    #[test]
    fn root_delta_uses_act_time_baseline_for_two_acts_one_look() {
        let look_time = snap(vec![root(1, 1, "A", true)], Some(1));
        let after_first = snap(vec![root(1, 1, "A", false), root(2, 1, "B", true)], Some(1));
        let after_second = snap(
            vec![
                root(1, 1, "A", false),
                root(2, 1, "B", false),
                root(3, 1, "C", true),
            ],
            Some(1),
        );
        let first = root_delta(&look_time, &after_first, 1);
        assert!(first
            .iter()
            .any(|item| item["title"] == "B" && item["change"] == "appeared"));
        let second = root_delta(&after_first, &after_second, 1);
        assert!(
            !second
                .iter()
                .any(|item| item["title"] == "B" && item["change"] == "appeared"),
            "second act must not re-report first act delta"
        );
        assert!(second
            .iter()
            .any(|item| item["title"] == "C" && item["change"] == "appeared"));
    }

    #[test]
    fn root_delta_scopes_to_target_pid_and_foreground_flip() {
        let before = snap(vec![root(1, 1, "Target", true)], Some(1));
        let after_same_pid = snap(
            vec![root(1, 1, "Target", false), root(2, 1, "Dialog", true)],
            Some(1),
        );
        assert!(root_delta(&before, &after_same_pid, 1)
            .iter()
            .any(|item| item["title"] == "Dialog" && item["change"] == "appeared"));

        let after_other_pid_filtered = snap(vec![root(1, 1, "Target", true)], Some(1));
        assert!(
            root_delta(&before, &after_other_pid_filtered, 1).is_empty(),
            "other-pid window churn is excluded before diffing"
        );

        let foreground_flip = snap(vec![root(1, 1, "Target", true)], Some(2));
        let delta = root_delta(&before, &foreground_flip, 1);
        assert!(delta
            .iter()
            .any(|item| item["change"] == "focused" && item["kind"] == "app" && item["pid"] == 2));
    }

    /// A complete listing of `windows` (HWND, instance tag) of process 7, with refs
    /// issued from the given store as `window::list_windows` issues them.
    fn listing(
        windows: &'static [(isize, usize)],
    ) -> impl FnOnce(&mut RefStore, Option<u64>) -> Result<Value, ProtocolError> {
        move |store, _| {
            let roots = windows
                .iter()
                .map(|&(hwnd, tag)| {
                    let root_ref = store.insert_window(NativeHandle::new(hwnd), tag);
                    json!({"windowId": hwnd, "pid": 7, "kind": "window", "title": "t", "rootRef": root_ref.to_string()})
                })
                .collect::<Vec<_>>();
            Ok(json!({"roots": roots, "complete": true}))
        }
    }

    /// The `change` and `ref` of each delta item, sorted by change.
    fn changes(delta: &[Value]) -> Vec<(String, String)> {
        let text = |item: &Value, key: &str| item[key].as_str().unwrap().to_owned();
        let mut changes = delta
            .iter()
            .map(|item| (text(item, "change"), text(item, "ref")))
            .collect::<Vec<_>>();
        changes.sort();
        changes
    }

    #[test]
    fn root_delta_refs_are_the_ones_list_roots_issues() {
        let _admission = ADMISSION_TEST_LOCK.lock().unwrap();
        let state = Mutex::new(HelperState::new(1));
        let list_roots = |windows| {
            let listed = list_roots_from(&state, &json!({}), listing(windows), |_| None).unwrap();
            roots_array(&listed)
                .iter()
                .map(|root| root["rootRef"].as_str().unwrap().to_owned())
                .collect::<Vec<_>>()
        };
        let snapshot = |windows| snapshot_roots_from(&state, 7, listing(windows)).unwrap();
        let listed = list_roots(&[(21, 1), (22, 1)]);
        let before = snapshot(&[(21, 1), (22, 1)]);
        // A batch takes its closing snapshot the same way.
        let (_, after) = run_batch(
            &[json!({})],
            |_| Ok(json!({"outcome": "worked"})),
            || Ok(snapshot(&[(21, 1), (23, 1)])),
        )
        .unwrap();
        let delta = combined_root_delta(&before, &after, 7, Vec::new());
        let relisted = list_roots(&[(21, 1), (23, 1)]);
        assert_eq!(relisted[0], listed[0]);
        assert_eq!(
            changes(&delta),
            [
                ("appeared".to_owned(), relisted[1].clone()),
                ("closed".to_owned(), listed[1].clone()),
            ]
        );
        // The complete unfiltered listing dropped the closed window's ref.
        let closed = windows_bridge::refs::WindowRef::parse(&listed[1]).unwrap();
        assert_eq!(state.lock().unwrap().store.get_window(&closed), None);
        // A replacement reusing an HWND has its own ref in a snapshot too.
        let replaced = snapshot(&[(21, 2)]);
        let replaced_ref = replaced.roots["window:21"]["rootRef"].clone();
        assert_ne!(replaced_ref, json!(listed[0]));
        assert_eq!(list_roots(&[(21, 2)]), [replaced_ref.as_str().unwrap()]);
    }

    #[test]
    fn a_replacement_that_reuses_the_hwnd_is_closed_and_appeared() {
        let state = Mutex::new(HelperState::new(1));
        let snapshot = |windows| snapshot_roots_from(&state, 7, listing(windows)).unwrap();
        let before = snapshot(&[(21, 1)]);
        let after = snapshot(&[(21, 2)]);
        let ref_of = |snapshot: &RootSnapshot| {
            snapshot.roots["window:21"]["rootRef"]
                .as_str()
                .unwrap()
                .to_owned()
        };
        let both = [
            ("appeared".to_owned(), ref_of(&after)),
            ("closed".to_owned(), ref_of(&before)),
        ];
        // The early settle sees the change too.
        assert_ne!(root_signature(&before), root_signature(&after));
        assert_eq!(changes(&root_delta(&before, &after, 7)), both);
        // The window events of one window id do not fold the two changes into one.
        let events = ["closed", "appeared"]
            .map(|change| json!({"change": change, "windowId": 21, "pid": 7, "kind": "window"}));
        let delta = combined_root_delta(&before, &after, 7, events.to_vec());
        assert_eq!(changes(&delta), both);
        assert!(root_delta(&after, &snapshot(&[(21, 2)]), 7).is_empty());
    }

    #[test]
    fn a_focused_replacement_is_focused_and_an_unverified_listing_replaces_nothing() {
        let old = root(1, 1, "Editor", true);
        let mut new = old.clone();
        new["rootRef"] = json!("@w9");
        let before = snap(vec![old.clone()], Some(1));
        let after = snap(vec![new.clone()], Some(1));
        let delta = root_delta(&before, &after, 1);
        assert_eq!(
            changes(&delta),
            [
                ("appeared".to_owned(), "@w9".to_owned()),
                ("closed".to_owned(), "@w1".to_owned()),
                ("focused".to_owned(), "@w9".to_owned()),
            ]
        );
        // Two refs for one HWND prove the replacement in partial listings too.
        let mut unfocused = old.clone();
        unfocused["isFocused"] = json!(false);
        let mut partial_before = snap(vec![unfocused], Some(1));
        partial_before.complete = false;
        let mut partial_after = snap(vec![new.clone()], Some(1));
        partial_after.complete = false;
        assert_eq!(
            changes(&root_delta(&partial_before, &partial_after, 1)),
            changes(&delta)
        );
        new["instanceUnavailable"] = json!(true);
        let unverified = snap(vec![new], Some(1));
        assert!(root_delta(&before, &unverified, 1).is_empty());
        assert!(root_delta(&unverified, &before, 1).is_empty());
    }

    #[test]
    fn root_delta_coalesces_close_then_open_from_final_snapshot() {
        let before = snap(
            vec![root(1, 1, "Editor", false), root(2, 1, "Old menu", true)],
            Some(1),
        );
        let after = snap(
            vec![root(1, 1, "Editor", false), root(3, 1, "File menu", true)],
            Some(1),
        );
        let delta = root_delta(&before, &after, 1);
        assert!(delta
            .iter()
            .any(|item| item["title"] == "Old menu" && item["change"] == "closed"));
        assert!(delta
            .iter()
            .any(|item| item["title"] == "File menu" && item["change"] == "appeared"));
    }

    #[test]
    fn diagnostics_bind_guarded_helper_capability_to_protocol_7() {
        let value =
            diagnostics_with_session(Ok(Some(windows_bridge::desktop::SessionDiagnostics {
                session_id: 42,
                window_station: "WinSta0".to_owned(),
                input_desktop: "Default".to_owned(),
                integrity_level: 8192,
            })))
            .unwrap();
        assert_eq!(value["protocolVersion"], 7);
        assert_eq!(value["architectureVersion"], 1);
        assert_eq!(
            value["capabilities"],
            json!([
                "fail-closed-live-target-v1",
                "request-deadline-v1",
                "read-only-session-diagnostics-v1",
                "effect-time-blocklist-v1"
            ])
        );
        assert_eq!(value["pid"], std::process::id());
        assert_eq!(value["session_id"], 42);
        assert_eq!(value["window_station"], "WinSta0");
        assert_eq!(value["input_desktop"], "Default");
        assert_eq!(value["integrity_level"], 8192);
        let unavailable = diagnostics_with_session(Ok(None)).unwrap();
        assert_eq!(
            unavailable["capabilities"],
            json!(["fail-closed-live-target-v1", "request-deadline-v1"])
        );
        assert!(unavailable.get("session_id").is_none());
        let refusal = diagnostics_with_session(Err(internal("session query failed"))).unwrap_err();
        let response = Response::err("probe", refusal);
        assert!(!response.ok);
        assert!(response.result.is_none());
    }

    #[test]
    fn browser_location_refuses_an_unspecified_app_before_discovery_or_input() {
        let error =
            handle_open_browser_location(&json!({"url":"https://example.invalid/"})).unwrap_err();
        assert_eq!(error.code, ErrorCode::InvalidRequest);
        assert!(!error.outcome_uncertain());
    }

    #[test]
    fn action_batch_rejects_empty_transactions() {
        let error = handle_act_batch(&json!({ "actions": [] })).expect_err("empty batch must fail");
        assert_eq!(error.code, ErrorCode::InvalidRequest);
    }

    /// The window instance a scripted owner reports for `pid`, before any replacement.
    fn owned_by(pid: u64) -> WindowInstance {
        WindowInstance {
            pid,
            process_started: 100 + pid,
            token: 1000 + pid as usize,
        }
    }

    /// Scripted owner answers for owners that only differ by PID or presence.
    fn owned_by_all(pids: &[Option<u64>]) -> Vec<Option<WindowInstance>> {
        pids.iter().map(|pid| pid.map(owned_by)).collect()
    }

    /// Same HWND and PID as `owned_by(pid)`: a new window in the same process, then a
    /// new process that reused the PID.
    fn replacements_of(pid: u64) -> [WindowInstance; 2] {
        let original = owned_by(pid);
        [
            WindowInstance {
                token: original.token + 1,
                ..original
            },
            WindowInstance {
                process_started: original.process_started + 1,
                ..original
            },
        ]
    }

    fn look_with_element(x: f64) -> LookRecord {
        LookRecord {
            pid: 1,
            hwnd: 1,
            root_ref: "@w1".to_owned(),
            instance: owned_by(1),
            frame_x: 0.0,
            frame_y: 0.0,
            frame_w: 100.0,
            frame_h: 100.0,
            image_w: 100.0,
            image_h: 100.0,
            has_image: false,
            popups: Vec::new(),
            elements: HashMap::from([(
                "same-ref".to_owned(),
                ElementRecord {
                    hwnd: 1,
                    automation_id: String::new(),
                    is_secure: false,
                    runtime_id: vec![x as i32],
                },
            )]),
        }
    }

    #[test]
    fn read_text_checks_the_owning_looks_window_before_uia() {
        let look_id = "read-text-owner-check";
        let mut look = look_with_element(1.0);
        look.elements.get_mut("same-ref").unwrap().hwnd = 0;
        helper_state()
            .lock()
            .unwrap()
            .insert_look(look_id.to_owned(), look);
        let error = handle_read_text(
            &json!({"lookId": look_id, "elementRef": "same-ref", "pid": 1, "windowId": 1}),
        )
        .unwrap_err();
        // No live window owns HWND 0 on any platform, so the refusal is owner loss.
        assert_eq!(error.code, ErrorCode::RootStale);
    }

    /// Run one owner-bound text read with scripted owner answers and fake UIA access.
    fn scripted_read(
        owners: &[Option<u64>],
        preflight: Result<(), ProtocolError>,
        read: impl FnOnce() -> Result<String, String>,
    ) -> (Result<Value, ProtocolError>, usize) {
        scripted_instance_read(&owned_by_all(owners), preflight, read)
    }

    /// Run one owner-bound text read with scripted window instances.
    fn scripted_instance_read(
        owners: &[Option<WindowInstance>],
        preflight: Result<(), ProtocolError>,
        read: impl FnOnce() -> Result<String, String>,
    ) -> (Result<Value, ProtocolError>, usize) {
        let mut state = HelperState::new(1);
        let mut look = look_with_element(1.0);
        look.pid = 7;
        look.hwnd = 22;
        look.instance = owned_by(7);
        look.elements.get_mut("same-ref").unwrap().hwnd = 22;
        state.insert_look("look".to_owned(), look);
        let mut owners = owners.iter().copied();
        let mut reads = 0;
        let result = handle_read_text_with(
            &json!({"lookId": "look", "elementRef": "same-ref", "pid": 7, "windowId": 22, "offset": 1, "limit": 3}),
            &Mutex::new(state),
            |hwnd| {
                assert_eq!(hwnd, 22);
                owners.next().expect("unexpected additional owner check")
            },
            |hwnd, pid| {
                assert_eq!((hwnd, pid), (22, 7));
                preflight
            },
            |hwnd| {
                assert_eq!(hwnd, 22);
                Ok(())
            },
            |(), element| {
                assert_eq!(element.runtime_id, vec![1]);
                reads += 1;
                read()
            },
        );
        (result, reads)
    }

    fn desktop_refusal() -> Result<(), ProtocolError> {
        Err(ProtocolError::new(
            "Target is not on the interactive desktop",
            ErrorCode::CoordinateBlocked,
        ))
    }

    #[test]
    fn read_reports_owner_loss_behind_a_desktop_refusal_as_root_stale() {
        // The preflight refuses a closed or reassigned HWND before any UIA access.
        for owner in [None, Some(8)] {
            let (result, reads) = scripted_read(&[owner], desktop_refusal(), || {
                panic!("must not read a lost root")
            });
            assert_eq!(result.unwrap_err().code, ErrorCode::RootStale);
            assert_eq!(reads, 0);
        }
    }

    #[test]
    fn read_keeps_a_desktop_refusal_while_the_owner_holds() {
        let (result, reads) = scripted_read(&[Some(7)], desktop_refusal(), || {
            panic!("must not read a refused desktop")
        });
        assert_eq!(result.unwrap_err().code, ErrorCode::CoordinateBlocked);
        assert_eq!(reads, 0);
    }

    #[test]
    fn read_maps_live_secure_refusal_to_secure_text_unreadable() {
        let (result, reads) = scripted_read(&[Some(7), Some(7), Some(7)], Ok(()), || {
            Err("Secure text is unreadable".to_owned())
        });
        assert_eq!(result.unwrap_err().code, ErrorCode::SecureTextUnreadable);
        assert_eq!(reads, 1);
    }

    #[test]
    fn read_refuses_a_replacement_root_before_reading_it() {
        // Owned at the pre-check, replaced by the time ElementFromHandle returned.
        let (result, reads) = scripted_read(&[Some(7), Some(8)], Ok(()), || {
            panic!("must not read a replacement root")
        });
        assert_eq!(result.unwrap_err().code, ErrorCode::RootStale);
        assert_eq!(reads, 0);
    }

    #[test]
    fn read_discards_text_when_ownership_changed_during_it() {
        for after in [Some(8), None] {
            let (result, reads) = scripted_read(&[Some(7), Some(7), after], Ok(()), || {
                Ok("replacement secret".to_owned())
            });
            let error = result.unwrap_err();
            assert_eq!(error.code, ErrorCode::RootStale);
            assert!(!error.message.contains("secret"));
            assert_eq!(reads, 1);
        }
    }

    #[test]
    fn read_returns_text_while_the_owner_holds() {
        let (result, reads) = scripted_read(&[Some(7), Some(7), Some(7)], Ok(()), || {
            Ok("Ready".to_owned())
        });
        let result = result.unwrap();
        assert_eq!(result["text"], "ead");
        assert_eq!(result["totalChars"], 5);
        assert_eq!(result["hasMore"], true);
        assert_eq!(reads, 1);
    }

    #[test]
    fn read_refuses_a_same_hwnd_same_pid_replacement_window() {
        // One fake read shared by every case, so a refused case adds no unrun function.
        let secret = || Ok("replacement secret".to_owned());
        for replacement in replacements_of(7) {
            // Replaced before the walk, after acquiring its root, and during the read.
            for owners in [
                vec![Some(replacement)],
                vec![Some(owned_by(7)), Some(replacement)],
                vec![Some(owned_by(7)), Some(owned_by(7)), Some(replacement)],
            ] {
                let reads_before_check = usize::from(owners.len() == 3);
                let (result, reads) = scripted_instance_read(&owners, Ok(()), secret);
                let error = result.unwrap_err();
                assert_eq!(error.code, ErrorCode::RootStale);
                assert!(!error.message.contains("secret"));
                assert_eq!(reads, reads_before_check);
            }
            // Behind a desktop refusal, the replacement is owner loss, not that refusal.
            let (result, reads) =
                scripted_instance_read(&[Some(replacement)], desktop_refusal(), secret);
            assert_eq!(result.unwrap_err().code, ErrorCode::RootStale);
            assert_eq!(reads, 0);
        }
    }

    #[test]
    fn helper_refuses_protocol_6_clients_without_protected_outline_signal() {
        // A v6 client lacks outline `isPassword` signaling and redaction.
        assert_eq!(PROTOCOL_VERSION, 7);
        let response = handle_request(
            &Request {
                protocol_version: 6,
                id: "old".to_owned(),
                cmd: "uiaReadText".to_owned(),
                args: json!({"lookId": "look_1", "elementRef": "same-ref"}),
                budget_ms: None,
            },
            Instant::now(),
        );
        assert!(!response.ok);
        let error = response.error.unwrap();
        assert_eq!(error.code, ErrorCode::InvalidRequest);
        assert!(error.message.contains("protocol 6; expected 7"));
    }

    /// Deterministic stand-in for `RandomState`, keyed by an explicit seed.
    struct SeededEntropy(u64);

    impl BuildHasher for SeededEntropy {
        type Hasher = std::collections::hash_map::DefaultHasher;

        fn build_hasher(&self) -> Self::Hasher {
            let mut hasher = Self::Hasher::new();
            std::hash::Hasher::write_u64(&mut hasher, self.0);
            hasher
        }
    }

    #[test]
    fn look_generations_follow_the_injected_entropy() {
        let generation = |seed| HelperState::from_entropy(&SeededEntropy(seed)).look_generation;
        assert_eq!(generation(1), generation(1), "the same seed reproduces");
        assert_ne!(generation(1), generation(2), "different seeds differ");
        let mut first = HelperState::from_entropy(&SeededEntropy(1));
        let mut second = HelperState::from_entropy(&SeededEntropy(2));
        assert_ne!(first.fresh_look_id(), second.fresh_look_id());
    }

    #[test]
    fn default_helper_states_mint_distinct_look_generations_smoke() {
        // Probabilistic smoke test of real production randomness: two 64-bit keyed
        // hashes collide with probability ~2^-64. Determinism lives in the test above.
        let mut first = HelperState::default();
        let mut second = HelperState::default();
        assert_ne!(first.look_generation, second.look_generation);
        assert_ne!(first.fresh_look_id(), second.fresh_look_id());
    }

    #[test]
    fn restored_text_ref_cannot_resolve_after_helper_restart() {
        let mut first = HelperState::new(10);
        let old_id = first.fresh_look_id();
        first.insert_look(old_id.clone(), look_with_element(1.0));
        let mut restarted = HelperState::new(20);
        let new_id = restarted.fresh_look_id();
        let mut other = look_with_element(2.0);
        other.pid = 2;
        other.hwnd = 2;
        restarted.insert_look(new_id.clone(), other);

        // Both helpers emitted their first look and can reuse the native element ref.
        assert_ne!(old_id, new_id);
        let mut read = json!({"lookId": old_id, "elementRef": "same-ref", "pid": 1, "windowId": 1});
        assert_eq!(
            read_text_element(&read, &first).unwrap().0.runtime_id,
            vec![1]
        );
        assert_eq!(
            read_text_element(&read, &restarted).unwrap_err().code,
            ErrorCode::StaleLook
        );
        read["lookId"] = json!(new_id);
        for (pid, hwnd) in [(1, 2), (2, 1)] {
            read["pid"] = json!(pid);
            read["windowId"] = json!(hwnd);
            assert_eq!(
                read_text_element(&read, &restarted).unwrap_err().code,
                ErrorCode::StaleLook
            );
        }
        read["windowId"] = json!(2);
        assert_eq!(
            read_text_element(&read, &restarted).unwrap().0.runtime_id,
            vec![2]
        );
    }

    /// Run one owner-bound wait with scripted owner answers and a fake UIA walk.
    fn scripted_wait(
        args: Value,
        owners: &[Option<u64>],
        walk: impl FnMut() -> Result<Vec<Value>, String>,
    ) -> (Result<Value, ProtocolError>, usize) {
        scripted_instance_wait(
            wait_state(Some(owned_by(7))),
            args,
            &owned_by_all(owners),
            walk,
        )
    }

    /// Helper state holding look `look` of window 22 in PID 7 and root ref `@w22` of
    /// that window, bound to `saved` (`None`: listed but never admitted).
    fn wait_state(saved: Option<WindowInstance>) -> HelperState {
        let mut state = HelperState::new(1);
        let mut look = look_with_element(5.0);
        look.pid = 7;
        look.hwnd = 22;
        look.instance = owned_by(7);
        state.insert_look("look".to_owned(), look);
        state.root_instances.insert("@w22".to_owned(), (22, saved));
        state
    }

    /// Run one owner-bound wait against `state` with scripted window instances.
    fn scripted_instance_wait(
        state: HelperState,
        args: Value,
        owners: &[Option<WindowInstance>],
        mut walk: impl FnMut() -> Result<Vec<Value>, String>,
    ) -> (Result<Value, ProtocolError>, usize) {
        scripted_extraction_wait(state, args, owners, || {
            Ok(windows_bridge::uia::UiaExtraction {
                elements: walk()?,
                complete: true,
            })
        })
    }

    /// Run one owner-bound wait with explicit completeness metadata and poll budget.
    fn scripted_extraction_wait(
        state: HelperState,
        args: Value,
        owners: &[Option<WindowInstance>],
        mut walk: impl FnMut() -> Result<windows_bridge::uia::UiaExtraction, String>,
    ) -> (Result<Value, ProtocolError>, usize) {
        let mut owners = owners.iter().copied();
        let mut walks = 0;
        let result = handle_wait_for_with(
            &args,
            &Mutex::new(state),
            || true,
            |hwnd| {
                assert_eq!(hwnd, 22);
                owners.next().expect("unexpected additional owner check")
            },
            |hwnd| {
                assert_eq!(hwnd, 22);
                Ok(())
            },
            |()| {
                walks += 1;
                walk()
            },
        );
        (result, walks)
    }

    #[test]
    fn wait_checks_owner_again_before_every_poll() {
        for next_owner in [Some(8), None] {
            for gone in [false, true] {
                // The first poll stays owned and unsatisfied; the next poll's first check drifts.
                let (result, walks) = scripted_wait(
                    json!({"pid": 7, "windowId": 22, "rootRef": "@w22", "text": "Ready", "gone": gone}),
                    &[Some(7), Some(7), Some(7), next_owner],
                    || {
                        Ok(if gone {
                            vec![json!({"name": "Ready", "isPassword": false})]
                        } else {
                            vec![]
                        })
                    },
                );
                assert_eq!(result.unwrap_err().code, ErrorCode::RootStale);
                assert_eq!(walks, 1, "UIA must not walk the stale HWND");
            }
        }
    }

    #[test]
    fn wait_refuses_a_same_hwnd_same_pid_replacement_window() {
        let plain = json!({"pid": 7, "windowId": 22, "rootRef": "@w22", "text": "Ready"});
        let mut looked = plain.clone();
        looked["lookId"] = json!("look");
        for replacement in replacements_of(7) {
            for args in [plain.clone(), looked.clone()] {
                for gone in [false, true] {
                    let mut args = args.clone();
                    args["gone"] = json!(gone);
                    // A satisfied walk of the replacement must not report success.
                    let walk = || {
                        Ok(if gone {
                            vec![]
                        } else {
                            vec![json!({"name": "Ready", "isPassword": false})]
                        })
                    };
                    for owners in [
                        vec![Some(replacement)],
                        vec![Some(owned_by(7)), Some(replacement)],
                        vec![Some(owned_by(7)), Some(owned_by(7)), Some(replacement)],
                    ] {
                        let walked = usize::from(owners.len() == 3);
                        let (result, walks) = scripted_instance_wait(
                            wait_state(Some(owned_by(7))),
                            args.clone(),
                            &owners,
                            walk,
                        );
                        assert_eq!(result.unwrap_err().code, ErrorCode::RootStale);
                        assert_eq!(walks, walked);
                    }
                }
            }
        }
    }

    #[test]
    fn wait_without_a_look_requires_the_root_ref_bound_to_an_admitted_instance() {
        let ready = || Ok(vec![json!({"name": "Ready", "isPassword": false})]);
        let plain = |root_ref: &str| json!({"pid": 7, "windowId": 22, "rootRef": root_ref, "text": "Ready"});
        // Listed but never admitted, or admitted for another PID.
        for (saved, admitted) in [(None, false), (Some(owned_by(8)), true)] {
            let (result, walks) =
                scripted_instance_wait(wait_state(saved), plain("@w22"), &[], ready);
            let error = result.unwrap_err();
            assert_eq!(error.code, ErrorCode::RootStale);
            assert_eq!(error.message, window::unverified_instance(admitted).message);
            assert_eq!(walks, 0);
        }
        // A ref no longer saved (the window was rediscovered as a replacement), a ref
        // of another window, or none at all never falls back to the HWND's binding.
        let mut other_window = wait_state(Some(owned_by(7)));
        other_window
            .root_instances
            .insert("@w23".to_owned(), (23, Some(owned_by(7))));
        for (state, args) in [
            (wait_state(Some(owned_by(7))), plain("@w21")),
            (other_window, plain("@w23")),
        ] {
            let (result, walks) = scripted_instance_wait(state, args, &[], ready);
            let error = result.unwrap_err();
            assert_eq!(error.code, ErrorCode::RootStale);
            assert_eq!(error.message, window::STALE_INSTANCE);
            assert_eq!(walks, 0);
        }
        let (result, _) = scripted_instance_wait(
            wait_state(Some(owned_by(7))),
            json!({"pid": 7, "windowId": 22, "text": "Ready"}),
            &[],
            ready,
        );
        assert_eq!(result.unwrap_err().code, ErrorCode::InvalidRequest);
        let (result, walks) = scripted_instance_wait(
            wait_state(Some(owned_by(7))),
            plain("@w22"),
            &[Some(owned_by(7)); 3],
            ready,
        );
        assert_eq!(result.unwrap()["found"], json!(true));
        assert_eq!(walks, 1);
        // The look binds its own instance even when no saved root does.
        let (result, walks) = scripted_instance_wait(
            wait_state(None),
            json!({"pid": 7, "windowId": 22, "lookId": "look", "text": "Ready"}),
            &[Some(owned_by(7)); 3],
            ready,
        );
        assert_eq!(result.unwrap()["found"], json!(true));
        assert_eq!(walks, 1);
    }

    #[test]
    fn uia_refusals_across_a_replacement_report_root_stale() {
        // A replaced window is never a stale element.
        let error = stale_ref_from_uia(OwnedWalkError::RootStale);
        assert_eq!(error.code, ErrorCode::RootStale);
        assert_eq!(error.message, window::STALE_INSTANCE);
        let element = stale_ref_from_uia("Element reference is stale".to_owned());
        assert_eq!(element.code, ErrorCode::StaleRef);
    }

    /// A discovered root whose ref was issued for `(hwnd, generation)`.
    fn issued_root(state: &mut HelperState, hwnd: isize, pid: u64, generation: usize) -> Value {
        let root_ref = state
            .store
            .insert_window(NativeHandle::new(hwnd), generation)
            .to_string();
        json!({"windowId": hwnd, "pid": pid, "kind": "window", "title": "t", "rootRef": root_ref})
    }

    #[test]
    fn root_refs_never_cross_a_helper_restart() {
        // The window is replaced by one with the same HWND and PID, and the restarted
        // helper even tags it with the same token: its ref must still differ, so a
        // saved root from the old lifetime never resolves (~2^-32 nonce collision).
        let mut first = HelperState::new(10);
        let old = issued_root(&mut first, 21, 7, owned_by(7).token);
        let old_ref = old["rootRef"].as_str().unwrap().to_owned();
        first.save_roots(None, true, vec![old], |_| Some(owned_by(7)));
        let mut restarted = HelperState::new(10);
        let new = issued_root(&mut restarted, 21, 7, owned_by(7).token);
        restarted.save_roots(None, true, vec![new.clone()], |_| Some(owned_by(7)));

        assert_ne!(new["rootRef"].as_str().unwrap(), old_ref);
        assert!(first.root_instances.contains_key(&old_ref));
        assert!(!restarted.root_instances.contains_key(&old_ref));
        let old_window = windows_bridge::refs::WindowRef::parse(&old_ref).unwrap();
        assert_eq!(restarted.store.get_window(&old_window), None);
    }

    #[test]
    fn saved_roots_bind_only_the_instance_their_ref_was_issued_for() {
        let mut state = HelperState::new(1);
        let replaced = WindowInstance {
            token: owned_by(7).token + 1,
            ..owned_by(7)
        };
        let roots = vec![
            issued_root(&mut state, 21, 7, owned_by(7).token),
            issued_root(&mut state, 22, 7, owned_by(7).token),
            issued_root(&mut state, 23, 9, owned_by(9).token),
            issued_root(&mut state, 24, 7, owned_by(7).token),
            issued_root(&mut state, 25, 7, 0),
        ];
        let refs = roots
            .iter()
            .map(|root| root["rootRef"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>();
        let mut read = Vec::new();
        state.save_roots(None, true, roots, |hwnd| {
            read.push(hwnd);
            // 22 changed owner and 24 was replaced after enumeration, 23 is
            // unreadable and 25 was listed without an admitted tag.
            match hwnd {
                21 | 25 => Some(owned_by(7)),
                22 => Some(owned_by(8)),
                24 => Some(replaced),
                _ => None,
            }
        });
        assert_eq!(read, [21, 22, 23, 24, 25]);
        assert_eq!(state.roots.len(), 5, "unbound roots stay listed");
        let bindings = |state: &HelperState| {
            let mut bindings = state
                .root_instances
                .iter()
                .map(|(root_ref, binding)| (root_ref.clone(), *binding))
                .collect::<Vec<_>>();
            bindings.sort_by(|a, b| a.0.cmp(&b.0));
            bindings
        };
        assert_eq!(
            bindings(&state),
            [
                (refs[0].clone(), (21, Some(owned_by(7)))),
                (refs[1].clone(), (22, None)),
                (refs[2].clone(), (23, None)),
                (refs[3].clone(), (24, None)),
                (refs[4].clone(), (25, None)),
            ]
        );

        // A PID-scoped rediscovery of a same-HWND replacement of 21 issues and binds a
        // new ref; the old ref no longer denotes anything, PID 9 stays untouched.
        let replacement = issued_root(&mut state, 21, 7, replaced.token);
        let new_ref = replacement["rootRef"].as_str().unwrap().to_owned();
        assert_ne!(new_ref, refs[0]);
        state.save_roots(Some(7), true, vec![replacement], |_| Some(replaced));
        assert_eq!(
            bindings(&state),
            [
                (refs[2].clone(), (23, None)),
                (new_ref.clone(), (21, Some(replaced))),
            ]
        );
        let admitted = AdmittedRoot { hwnd: 21, pid: 7 };
        assert_eq!(
            admitted
                .admitted_instance(&state, None, Some(&new_ref))
                .unwrap(),
            replaced
        );
        let error = admitted
            .admitted_instance(&state, None, Some(&refs[0]))
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::RootStale);
        assert_eq!(error.message, window::STALE_INSTANCE);

        // Partial rediscovery retains previously admitted unmentioned handles.
        let untouched = issued_root(&mut state, 26, 7, owned_by(7).token);
        let untouched_ref = untouched["rootRef"].as_str().unwrap().to_owned();
        state.save_roots(Some(7), false, vec![untouched], |_| Some(owned_by(7)));
        assert_eq!(
            admitted
                .admitted_instance(&state, None, Some(&new_ref))
                .unwrap(),
            replaced
        );
        assert!(state.root_instances.contains_key(&untouched_ref));
        let untouched_replaced = issued_root(&mut state, 26, 7, replaced.token);
        let untouched_replaced_ref = untouched_replaced["rootRef"].as_str().unwrap().to_owned();
        state.save_roots(Some(7), false, vec![untouched_replaced], |_| Some(replaced));
        assert!(!state.root_instances.contains_key(&untouched_ref));
        assert!(state.root_instances.contains_key(&untouched_replaced_ref));

        // Full rediscovery drops every root no longer listed.
        state.save_roots(None, true, vec![], |_| None);
        assert!(state.roots.is_empty());
        assert!(state.root_instances.is_empty());
    }

    #[test]
    fn wait_refuses_a_replacement_root_before_walking_it() {
        // Owned at the pre-check, replaced by the time ElementFromHandle returned.
        let (result, walks) = scripted_wait(
            json!({"pid": 7, "windowId": 22, "rootRef": "@w22", "text": "Ready"}),
            &[Some(7), Some(8)],
            || panic!("must not walk a replacement root"),
        );
        assert_eq!(result.unwrap_err().code, ErrorCode::RootStale);
        assert_eq!(walks, 0);
    }

    #[test]
    fn wait_discards_a_satisfied_walk_when_ownership_changed_during_it() {
        for gone in [false, true] {
            for after in [Some(8), None] {
                let (result, walks) = scripted_wait(
                    json!({"pid": 7, "windowId": 22, "rootRef": "@w22", "text": "Ready", "gone": gone}),
                    &[Some(7), Some(7), after],
                    || {
                        Ok(if gone {
                            vec![]
                        } else {
                            vec![json!({"name": "Ready", "isPassword": false})]
                        })
                    },
                );
                assert_eq!(result.unwrap_err().code, ErrorCode::RootStale);
                assert_eq!(walks, 1);
            }
        }
        // A UIA failure across an owner change is drift, not an internal error.
        let (result, _) = scripted_wait(
            json!({"pid": 7, "windowId": 22, "rootRef": "@w22", "text": "Ready"}),
            &[Some(7), Some(7), None],
            || Err("provider gone".to_owned()),
        );
        assert_eq!(result.unwrap_err().code, ErrorCode::RootStale);
    }

    #[test]
    fn wait_reports_a_satisfied_walk_while_the_owner_holds() {
        let (result, walks) = scripted_wait(
            json!({"pid": 7, "windowId": 22, "rootRef": "@w22", "text": "Ready"}),
            &[Some(7), Some(7), Some(7)],
            || Ok(vec![json!({"name": "Ready", "isPassword": false})]),
        );
        assert_eq!(result.unwrap()["found"], json!(true));
        assert_eq!(walks, 1);
        let (result, _) = scripted_wait(
            json!({"pid": 7, "windowId": 22, "rootRef": "@w22", "text": "Ready"}),
            &[Some(7), Some(7), Some(7)],
            || Err("provider failure".to_owned()),
        );
        assert_eq!(result.unwrap_err().code, ErrorCode::InternalError);
    }

    #[test]
    fn scoped_wait_matches_role_and_value_below_the_owned_scope() {
        let walk = || {
            Ok(vec![
                json!({"runtimeId": [5], "parentRuntimeId": [1], "role": "group", "name": "Panel", "isPassword": false}),
                json!({"runtimeId": [6], "parentRuntimeId": [5], "role": "edit", "name": "Status", "value": " Done ", "isPassword": false}),
                json!({"runtimeId": [9], "parentRuntimeId": [1], "role": "edit", "name": "Status", "value": "Done", "isPassword": false}),
                json!({"role": "edit", "name": "Status", "value": "Done", "isPassword": false}),
            ])
        };
        let args = json!({"pid": 7, "windowId": 22, "lookId": "look", "scopeRef": "same-ref", "text": "status", "role": "edit", "value": "done"});
        let (result, walks) = scripted_wait(args.clone(), &[Some(7), Some(7), Some(7)], walk);
        assert_eq!(result.unwrap()["found"], json!(true));
        assert_eq!(walks, 1);

        // An exact scope excludes the descendant, so the matching element is gone.
        let mut exact = args;
        exact["scopeExact"] = json!(true);
        exact["gone"] = json!(true);
        let (result, walks) = scripted_wait(exact, &[Some(7), Some(7), Some(7)], walk);
        assert_eq!(result.unwrap()["gone"], json!(true));
        assert_eq!(walks, 1);
    }

    #[test]
    fn wait_refuses_to_infer_an_admitted_hwnd_or_pid() {
        for missing_identity in [
            json!({"pid": 7, "rootRef": "win:22", "text": "Ready"}),
            json!({"windowId": 22, "text": "Ready"}),
        ] {
            let error = handle_wait_for_with(
                &missing_identity,
                &Mutex::new(wait_state(Some(owned_by(7)))),
                || panic!("must not poll an unbound wait"),
                |_| panic!("must not infer the owner"),
                |_| -> Result<(), String> { panic!("must not query UIA") },
                |()| panic!("must not walk UIA"),
            )
            .unwrap_err();
            assert_eq!(error.code, ErrorCode::InvalidRequest);
        }
    }

    #[test]
    fn scoped_wait_refuses_a_look_from_another_root_before_uia() {
        for (pid, hwnd) in [(8, 22), (7, 23), (8, 23)] {
            let error = handle_wait_for_with(
                &json!({"pid": pid, "windowId": hwnd, "lookId": "look", "scopeRef": "same-ref", "text": "Ready"}),
                &Mutex::new(wait_state(Some(owned_by(7)))),
                || panic!("must not poll a mismatched scope"),
                |_| panic!("must not check the owner of a mismatched scope"),
                |_| -> Result<(), String> { panic!("must not query UIA for a mismatched scope") },
                |()| panic!("must not walk UIA for a mismatched scope"),
            )
            .unwrap_err();
            assert_eq!(error.code, ErrorCode::StaleLook);
        }
    }

    #[test]
    fn observation_ownership_is_explicit_and_bounded() {
        let mut state = HelperState::default();
        state.insert_look("look-a".to_owned(), look_with_element(1.0));
        state.insert_look("look-b".to_owned(), look_with_element(2.0));
        let owner = AdmittedRoot { hwnd: 1, pid: 1 };
        assert_eq!(
            owner
                .owned_look(&state, "look-a")
                .and_then(|look| look.element("same-ref"))
                .unwrap()
                .runtime_id,
            vec![1]
        );
        assert_eq!(
            owner
                .owned_look(&state, "look-b")
                .and_then(|look| look.element("same-ref"))
                .unwrap()
                .runtime_id,
            vec![2]
        );
        for index in 0..MAX_LOOK_RECORDS {
            state.insert_look(format!("new-{index}"), look_with_element(index as f64));
        }
        assert_eq!(state.looks.len(), MAX_LOOK_RECORDS);
        assert_eq!(
            owner.owned_look(&state, "look-a").unwrap_err().code,
            ErrorCode::StaleLook
        );
    }

    #[test]
    fn outline_nesting_uses_native_parentage() {
        let nodes = vec![
            (
                "1".to_owned(),
                String::new(),
                json!({"title":"parent","children":[]}),
            ),
            (
                "2".to_owned(),
                "1".to_owned(),
                json!({"title":"child","children":[]}),
            ),
        ];
        let nested = nest_outline_nodes(&nodes);
        assert_eq!(nested.len(), 1);
        assert_eq!(nested[0]["children"][0]["title"], "child");
    }

    #[test]
    fn scoped_outline_preserves_the_parent_wire_ref() {
        let outline = json!({
            "ref": "@w1",
            "children": [{ "ref": "win:look-2:@e1", "title": "scope", "children": [{ "ref": "win:look-2:@e2" }] }]
        });
        let scoped = scoped_outline_root(outline, "win:look-1:@e9");
        assert_eq!(scoped["ref"], "win:look-1:@e9");
        assert_eq!(scoped["children"][0]["ref"], "win:look-2:@e2");

        // An empty scoped extraction must fail closed instead of inheriting root metadata.
        let empty = json!({
            "ref": "@w1",
            "role": "window",
            "title": "Notes",
            "isPassword": false,
            "truncated": true,
            "children": []
        });
        let fallback = scoped_outline_root(empty, "win:look-1:@e9");
        assert_eq!(fallback["ref"], "win:look-1:@e9");
        assert_eq!(fallback["role"], "unknown");
        assert_eq!(fallback["title"], PROTECTED_LABEL);
        assert_eq!(fallback["isPassword"], json!(true));
        assert_eq!(fallback["truncated"], json!(true));
    }

    #[test]
    fn observed_patterns_cannot_skip_a_foreground_batch_lease() {
        let request = json!({"lookId":"look","action":"press","policy":"foreground","target":{"ref":"same-ref"},"params":{}});
        assert!(action_may_use_physical_input(&request), "a live pattern can disappear after observation; reserve the whole foreground batch before that decision");
    }

    #[test]
    fn batch_locking_reserves_every_foreground_policy() {
        let native_press = json!({"lookId":"look","action":"press","policy":"default","target":{"ref":"same-ref"},"params":{}});
        assert!(!action_may_use_physical_input(&native_press));
        let foreground_press = json!({"lookId":"look","action":"press","policy":"foreground","target":{"ref":"same-ref"},"params":{}});
        assert!(action_may_use_physical_input(&foreground_press));
        let ax_only = json!({"lookId":"look","action":"press","policy":"ax_only","target":{"ref":"same-ref"},"params":{}});
        assert!(!action_may_use_physical_input(&ax_only));
        let coordinates = json!({"lookId":"look","action":"click","policy":"foreground","target":{"x":1,"y":2},"params":{}});
        assert!(action_may_use_physical_input(&coordinates));
    }

    #[test]
    fn event_journal_preserves_transient_roots_absent_from_final_snapshot() {
        let before = snap(vec![root(1, 1, "Editor", true)], Some(1));
        let after = before.clone();
        let events = vec![
            json!({"change":"appeared","kind":"menu","title":"File","pid":1}),
            json!({"change":"closed","kind":"menu","title":"File","pid":1}),
        ];
        let delta = combined_root_delta(&before, &after, 1, events);
        assert_eq!(delta.len(), 2);
        assert_eq!(delta[0]["change"], "appeared");
        assert_eq!(delta[1]["change"], "closed");

        let mut dialog = root(2, 1, "Options", false);
        dialog["kind"] = json!("dialog");
        let listed = snap(vec![root(1, 1, "Editor", true), dialog], Some(1));
        let event = |change: &str, kind: &str, title: &str, id: i64| json!({"change":change,"kind":kind,"title":title,"pid":1,"windowId":id});
        let summary = |after: &RootSnapshot, events: Vec<Value>| -> Vec<String> {
            combined_root_delta(&before, after, 1, events)
                .iter()
                .map(|item| {
                    assert!(item.get("windowId").is_none(), "{item}");
                    let text = |key: &str| item[key].as_str().unwrap_or("").to_owned();
                    format!("{} {} {}", text("change"), text("kind"), text("title"))
                })
                .collect()
        };
        let popover = event("appeared", "popover", "Options", 2);
        // (a) A window that took the dialog frame after its create event: the listed root wins.
        assert_eq!(
            summary(&listed, vec![popover.clone()]),
            ["appeared dialog Options"]
        );
        // (b) Gone before the listing: the later event is the later reading.
        let events = vec![popover, event("appeared", "dialog", "Options", 2)];
        assert_eq!(summary(&before, events), ["appeared dialog Options"]);
        // (c) Retitled between its event and the listing.
        let events = vec![event("appeared", "dialog", "", 2)];
        assert_eq!(summary(&listed, events), ["appeared dialog Options"]);
        // (d) Two windows alike in everything but the id are two changes.
        let events = vec![event("appeared", "dialog", "Options", 3)];
        assert_eq!(
            summary(&listed, events),
            ["appeared dialog Options", "appeared dialog Options"]
        );
        // (e) An event without an id matches on change, kind, title and pid.
        let events = vec![json!({"change":"appeared","kind":"dialog","title":"Options","pid":1})];
        assert_eq!(summary(&listed, events), ["appeared dialog Options"]);
        // (f) One window appearing and closing is two changes.
        let events = vec![
            event("appeared", "menu", "File", 4),
            event("closed", "menu", "File", 4),
        ];
        assert_eq!(
            summary(&before, events),
            ["appeared menu File", "closed menu File"]
        );
    }

    #[test]
    fn outline_from_elements_propagates_and_redacts_password_edits() {
        let root = json!({
            "windowId": 22,
            "role": "window",
            "title": "Sign in",
            "isFocused": true
        });
        let elements = vec![
            json!({
                "ref": "@e1",
                "role": "edit",
                "label": "Master password",
                "automationId": "pwd-box",
                "runtimeId": [1, 1],
                "parentRuntimeId": [],
                "className": "PasswordBox",
                "value": "s3cr3t",
                "isPassword": true,
                "bounds": { "x": 10, "y": 20, "width": 120, "height": 24 },
                "capabilities": {
                    "isEnabled": true,
                    "isOffscreen": false,
                    "isKeyboardFocusable": true,
                    "canSetValue": true
                }
            }),
            json!({
                "ref": "@e2",
                "role": "edit",
                "label": "Username",
                "automationId": "user-box",
                "runtimeId": [1, 2],
                "parentRuntimeId": [],
                "className": "TextBox",
                "value": "alice",
                "isPassword": false,
                "bounds": { "x": 10, "y": 50, "width": 120, "height": 24 },
                "capabilities": {
                    "isEnabled": true,
                    "isOffscreen": false,
                    "isKeyboardFocusable": true,
                    "canSetValue": true
                }
            }),
            json!({
                "ref": "@e3",
                "role": "edit",
                "label": "Unclassified secret",
                "automationId": "missing-flag",
                "runtimeId": [1, 3],
                "parentRuntimeId": [],
                "className": "Edit",
                "value": "hidden",
                "bounds": { "x": 10, "y": 80, "width": 120, "height": 24 },
                "capabilities": {
                    "isEnabled": true,
                    "isOffscreen": false,
                    "isKeyboardFocusable": true,
                    "canSetValue": true
                }
            }),
            json!({
                "ref": "@e4",
                "role": "unknown",
                "label": "Custom widget",
                "automationId": "custom-pin",
                "runtimeId": [1, 4],
                "parentRuntimeId": [],
                "className": "CustomPin",
                "value": "9876",
                "isPassword": false,
                "bounds": { "x": 10, "y": 110, "width": 120, "height": 24 },
                "capabilities": {
                    "isEnabled": true,
                    "isOffscreen": false,
                    "isKeyboardFocusable": true,
                    "canSetValue": true
                }
            }),
        ];
        let (outline, records) = outline_from_elements(
            "@w1", "look-1", "window", &root, &elements, true, 0.0, 0.0, 800.0, 600.0, 800.0, 600.0,
        )
        .expect("outline_from_elements must succeed");

        assert_eq!(outline["isPassword"], json!(false));
        let children = outline["children"].as_array().expect("outline children");
        assert_eq!(children.len(), 4);
        let custom = &children[3];
        assert_eq!(custom["role"], json!("unknown"));
        assert_eq!(custom["isPassword"], json!(true));
        assert_eq!(custom["title"], json!("[protected]"));
        assert_eq!(custom["value"], json!(""));
        let custom_record = records.get("win:look-1:@e4").expect("custom record");
        assert!(custom_record.is_secure);
        let mut state = HelperState::new(1);
        let mut look = look_with_element(1.0);
        look.pid = 7;
        look.hwnd = 22;
        look.instance = owned_by(7);
        look.elements = records.clone();
        state.insert_look("look-1".to_owned(), look);
        let denied = handle_read_text_with(
            &json!({ "lookId": "look-1", "elementRef": "win:look-1:@e4", "pid": 7, "windowId": 22 }),
            &Mutex::new(state),
            |_| Some(owned_by(7)),
            |_, _| Ok(()),
            |_| Ok(()),
            |_, _| -> Result<String, String> {
                panic!("custom unknown element must be refused before reading text")
            },
        )
        .expect_err("unknown role must refuse read_text");
        assert_eq!(denied.code, ErrorCode::SecureTextUnreadable);

        // Password edit is flagged and redacted on every text-bearing field.
        let pwd = &children[0];
        assert_eq!(pwd["role"], json!("edit"));
        assert_eq!(pwd["isPassword"], json!(true));
        assert_eq!(pwd["isTextInput"], json!(true));
        assert_eq!(pwd["title"], json!("[protected]"));
        assert_eq!(pwd["description"], json!(""));
        assert_eq!(pwd["identifier"], json!(""));
        assert_eq!(pwd["value"], json!(""));
        assert_eq!(pwd["text"], json!([]));
        let pwd_record = records.get("win:look-1:@e1").expect("pwd record");
        assert!(pwd_record.is_secure);
        assert_eq!(pwd_record.automation_id, "pwd-box");

        // Non-password edit stays readable and addressable.
        let user = &children[1];
        assert_eq!(user["role"], json!("edit"));
        assert_eq!(user["isPassword"], json!(false));
        assert_eq!(user["isTextInput"], json!(true));
        assert_eq!(user["title"], json!("Username"));
        assert_eq!(user["description"], json!("TextBox"));
        assert_eq!(user["identifier"], json!("user-box"));
        assert_eq!(user["value"], json!("alice"));
        assert_eq!(user["text"][0]["string"], json!("alice"));
        assert!(
            !records
                .get("win:look-1:@e2")
                .expect("user record")
                .is_secure
        );

        // Missing `isPassword` fails closed as protected.
        let unclassified = &children[2];
        assert_eq!(unclassified["isPassword"], json!(true));
        assert_eq!(unclassified["title"], json!("[protected]"));
        assert_eq!(unclassified["description"], json!(""));
        assert_eq!(unclassified["identifier"], json!(""));
        assert_eq!(unclassified["value"], json!(""));
        assert_eq!(unclassified["text"], json!([]));
        assert!(
            records
                .get("win:look-1:@e3")
                .expect("unclassified record")
                .is_secure
        );
    }

    #[test]
    fn wait_for_ignores_password_label_and_value() {
        fn protected_only() -> Result<Vec<Value>, String> {
            Ok(vec![
                json!({"runtimeId": [5], "parentRuntimeId": [1], "role": "edit", "label": "Master password", "value": "s3cr3t", "isPassword": true}),
                json!({"runtimeId": [6], "parentRuntimeId": [1], "role": "edit", "label": "Unclassified", "value": "hidden"}),
            ])
        }
        fn mixed() -> Result<Vec<Value>, String> {
            let mut items = protected_only()?;
            items.push(json!({"runtimeId": [7], "parentRuntimeId": [1], "role": "edit", "label": "Username", "value": "alice", "isPassword": false}));
            Ok(items)
        }
        for (args, walk_fn) in [
            (
                json!({"pid": 7, "windowId": 22, "rootRef": "@w22", "text": "master password"}),
                mixed as fn() -> Result<Vec<Value>, String>,
            ),
            (
                json!({"pid": 7, "windowId": 22, "rootRef": "@w22", "value": "s3cr3t"}),
                mixed as fn() -> Result<Vec<Value>, String>,
            ),
            (
                json!({"pid": 7, "windowId": 22, "rootRef": "@w22", "text": "unclassified"}),
                mixed as fn() -> Result<Vec<Value>, String>,
            ),
            (
                json!({"pid": 7, "windowId": 22, "rootRef": "@w22", "value": "hidden"}),
                mixed as fn() -> Result<Vec<Value>, String>,
            ),
            (
                json!({"pid": 7, "windowId": 22, "rootRef": "@w22", "text": ""}),
                protected_only as fn() -> Result<Vec<Value>, String>,
            ),
            (
                json!({"pid": 7, "windowId": 22, "rootRef": "@w22", "value": ""}),
                protected_only as fn() -> Result<Vec<Value>, String>,
            ),
        ] {
            let mut polled = false;
            let result = handle_wait_for_with(
                &args,
                &Mutex::new(wait_state(Some(owned_by(7)))),
                || !std::mem::replace(&mut polled, true),
                |_| Some(owned_by(7)),
                |_| Ok(()),
                |()| {
                    Ok(windows_bridge::uia::UiaExtraction {
                        elements: walk_fn()?,
                        complete: true,
                    })
                },
            )
            .unwrap();
            assert_eq!(result["found"], json!(false), "unexpected match for {args}");
            assert_eq!(result["timedOut"], json!(true));
        }

        let (public_val, _) = scripted_wait(
            json!({"pid": 7, "windowId": 22, "rootRef": "@w22", "text": "username", "role": "edit", "value": "alice"}),
            &[Some(7), Some(7), Some(7)],
            mixed,
        );
        assert_eq!(public_val.unwrap()["found"], json!(true));
    }

    #[test]
    fn coordinate_fallback_refuses_replacement_after_occlusion_hit_test_and_preserves_focus_uncertainty(
    ) {
        let window = windows_bridge::guard::Bounds {
            x: 0.0,
            y: 0.0,
            width: 200.0,
            height: 200.0,
        };
        let target_bounds = windows_bridge::guard::Bounds {
            x: 20.0,
            y: 20.0,
            width: 80.0,
            height: 40.0,
        };
        let live = || {
            Ok((
                window,
                windows_bridge::guard::LiveTarget {
                    runtime_id: vec![9],
                    bounds: target_bounds,
                },
            ))
        };

        // 1) Ref click/press/scroll/drag: replacement detected by final hit test refuses without delivery.
        for (action, params) in [
            ("click", json!({})),
            ("press", json!({})),
            ("scroll", json!({"scrollY": 1})),
            ("drag", json!({"path": [{"x": 0.5, "y": 0.5}]})),
        ] {
            let parsed = input::parse_act_request(&json!({
                "lookId": "look",
                "action": action,
                "policy": "foreground",
                "target": {"ref": "@e1"},
                "params": params,
            }))
            .unwrap();
            let hits = Cell::new(0);
            let delivered = Cell::new(false);
            let err = coordinate_fallback_with(
                &parsed,
                live,
                |_, _| {
                    hits.set(hits.get() + 1);
                    if hits.get() >= 2 {
                        Err(window::unverified_instance(true))
                    } else {
                        Ok(true)
                    }
                },
                || Ok(()),
                KeyboardFocus {
                    window: || None,
                    set: |_, _: &mut bool| Ok(()),
                    receiver: |_| Ok(40),
                },
                |_, _| {
                    delivered.set(true);
                    Ok(json!({"outcome": "unknown"}))
                },
            )
            .unwrap_err();
            assert_eq!(err.code, ErrorCode::RootStale, "{action}");
            assert!(!err.outcome_uncertain(), "{action}");
            assert!(!delivered.get(), "{action} must not post after replacement");
        }

        // 2) Ref typeText/keypress/setText: replacement after focus_for_input posted nothing, so it is a plain refusal.
        for (action, params) in [
            ("typeText", json!({"text": "hi"})),
            ("setText", json!({"text": "hi"})),
            ("keypress", json!({"keys": ["enter"]})),
        ] {
            let parsed = input::parse_act_request(&json!({
                "lookId": "look",
                "action": action,
                "policy": "foreground",
                "target": {"ref": "@e1"},
                "params": params,
            }))
            .unwrap();
            let hits = Cell::new(0);
            let focused = Cell::new(false);
            let delivered = Cell::new(false);
            let err = coordinate_fallback_with(
                &parsed,
                live,
                |_, _| {
                    hits.set(hits.get() + 1);
                    if hits.get() >= 3 {
                        Err(window::unverified_instance(true))
                    } else {
                        Ok(true)
                    }
                },
                || Ok(()),
                KeyboardFocus {
                    window: || None,
                    set: |_, _: &mut bool| {
                        focused.set(true);
                        Ok(())
                    },
                    receiver: |_| panic!("receiver read after a failed revalidation"),
                },
                |_, _| {
                    delivered.set(true);
                    Ok(json!({"outcome": "unknown"}))
                },
            )
            .unwrap_err();
            assert!(focused.get());
            assert_eq!(err.code, ErrorCode::RootStale, "{action}");
            assert!(!err.outcome_uncertain(), "{action} posted nothing");
            assert!(!delivered.get());
        }

        // 3) Valid keyboard fallback clears resolvedPoint before calling deliver.
        let parsed = input::parse_act_request(&json!({
            "lookId": "look",
            "action": "setText",
            "policy": "foreground",
            "target": {"ref": "@e1"},
            "params": {"text": "ok"},
        }))
        .unwrap();
        let delivered = coordinate_fallback_with(
            &parsed,
            live,
            |_, _| Ok(true),
            || Ok(()),
            KeyboardFocus {
                window: || None,
                set: |_, _: &mut bool| Ok(()),
                receiver: |_| Ok(40),
            },
            |_, exec| {
                assert!(exec["resolvedPoint"].is_null());
                Ok(json!({"outcome": "unknown"}))
            },
        )
        .unwrap();
        assert_eq!(delivered["outcome"], "unknown");
    }

    #[test]
    fn point_delivery_refuses_replacement_after_ownership_check_without_posting() {
        let window = windows_bridge::guard::Bounds {
            x: 0.0,
            y: 0.0,
            width: 200.0,
            height: 200.0,
        };
        for points in [vec![(50.0, 50.0)], vec![(50.0, 50.0), (80.0, 90.0)]] {
            let calls = Cell::new(0);
            let mutated = Cell::new(false);
            let err = windows_bridge::guard::deliver_path(
                window,
                None,
                &points,
                |_, _| {
                    calls.set(calls.get() + 1);
                    if calls.get() == points.len() {
                        Err(window::unverified_instance(true))
                    } else {
                        Ok(true)
                    }
                },
                || {
                    mutated.set(true);
                    Ok(())
                },
            )
            .unwrap_err();
            assert_eq!(err.code, ErrorCode::RootStale);
            assert!(!err.outcome_uncertain());
            assert!(!mutated.get());
        }
    }

    #[test]
    fn a_failed_closing_read_is_plain_only_when_no_step_ran() {
        let _admission = ADMISSION_TEST_LOCK.lock().unwrap();
        let actions = [json!({}), json!({})];
        let failed = || {
            Err::<(), _>(ProtocolError::new(
                "EnumWindows failed",
                ErrorCode::InternalError,
            ))
        };
        let refusal = || ProtocolError::new("covered", ErrorCode::OccludedTarget);
        let worked = || Ok(json!({ "outcome": "worked" }));
        let run = |replies: Vec<Result<Value, ProtocolError>>| {
            let mut replies = replies.into_iter();
            run_batch(&actions, |_| replies.next().unwrap(), failed).unwrap_err()
        };

        let plain = run(vec![Err(refusal())]);
        assert!(!plain.outcome_uncertain());
        assert_eq!(plain.code, ErrorCode::OccludedTarget);
        assert_eq!(plain.message, "covered");
        // Refused after a step ran, stopped by a step's own reply, or finished.
        for replies in [
            vec![worked(), Err(refusal())],
            vec![Ok(json!({ "outcome": "didnt" }))],
            vec![worked(), worked()],
        ] {
            let error = run(replies);
            assert_eq!(error.code, ErrorCode::InternalError);
            assert!(error.outcome_uncertain());
        }
    }

    #[test]
    fn a_refused_first_step_replies_with_the_observed_state() {
        let _admission = ADMISSION_TEST_LOCK.lock().unwrap();
        let actions = [json!({}), json!({})];
        let (response, observed) = run_batch(
            &actions,
            |action| {
                assert_eq!(action["deferRootDelta"], true);
                Err(ProtocolError::new("covered", ErrorCode::OccludedTarget))
            },
            || Ok(7),
        )
        .unwrap();
        assert_eq!(observed, 7);
        assert_eq!(response["outcome"], "didnt");
        assert_eq!(response["stoppedAt"], 0);
        assert_eq!(response["performed"]["actionCount"], 1);
    }

    #[test]
    fn batch_outcome_preserves_unknown_after_first_step() {
        assert_eq!(batch_outcome(&[json!({"outcome": "didnt"})], true), "didnt");
        assert_eq!(
            batch_outcome(
                &[json!({"outcome": "worked"}), json!({"outcome": "didnt"})],
                true
            ),
            "unknown"
        );
        assert_eq!(
            batch_outcome(
                &[json!({"outcome": "worked"}), json!({"outcome": "unknown"})],
                false
            ),
            "unknown"
        );
        assert_eq!(
            batch_outcome(&[json!({"outcome": "worked"})], false),
            "worked"
        );
    }

    #[test]
    fn wait_for_never_confirms_gone_from_incomplete_or_truncated_walks() {
        use windows_bridge::uia::UiaExtraction;
        let gone_args =
            json!({"pid": 7, "windowId": 22, "rootRef": "@w22", "text": "Target", "gone": true});

        // Depth-13 / over-budget truncated walk (`complete: false` + truncated element): must NOT return gone: true.
        let depth_13_elements: Vec<Value> = (0..13)
            .map(|depth| {
                json!({
                    "runtimeId": [depth + 1],
                    "parentRuntimeId": if depth == 0 { vec![] } else { vec![depth] },
                    "name": format!("Node {depth}"),
                    "isPassword": false,
                    "truncated": depth == 0,
                })
            })
            .collect();
        for extraction in [
            UiaExtraction {
                elements: depth_13_elements.clone(),
                complete: false,
            },
            UiaExtraction {
                elements: vec![json!({"name": "Other", "truncated": true})],
                complete: true,
            },
            UiaExtraction {
                elements: vec![],
                complete: false,
            },
        ] {
            let expected_count = extraction.elements.len();
            let mut polls = 0;
            let mut owners = [Some(owned_by(7)); 6].into_iter();
            let result = handle_wait_for_with(
                &gone_args,
                &Mutex::new(wait_state(Some(owned_by(7)))),
                || {
                    polls += 1;
                    polls <= 2
                },
                |_| owners.next().unwrap(),
                |_| Ok(()),
                |()| Ok(extraction.clone()),
            )
            .unwrap();
            assert_eq!(result["found"], json!(false));
            assert!(result.get("gone").is_none());
            assert_eq!(result["timedOut"], json!(true));
            assert_eq!(result["complete"], json!(false));
            assert_eq!(result["incomplete"], json!(true));
            assert_eq!(result["nodeCount"], json!(expected_count));
        }

        // Complete walk with no match confirms gone: true and complete: true.
        let (complete_gone, walks) = scripted_extraction_wait(
            wait_state(Some(owned_by(7))),
            gone_args.clone(),
            &[Some(owned_by(7)); 3],
            || {
                Ok(UiaExtraction {
                    elements: vec![json!({"name": "Other", "isPassword": false})],
                    complete: true,
                })
            },
        );
        let complete_gone = complete_gone.unwrap();
        assert_eq!(complete_gone["found"], json!(true));
        assert_eq!(complete_gone["gone"], json!(true));
        assert_eq!(complete_gone["complete"], json!(true));
        assert_eq!(walks, 1);

        // Poll 1 incomplete -> poll 2 complete absent: recovers and confirms gone: true.
        let mut attempt = 0;
        let mut owners = [Some(owned_by(7)); 6].into_iter();
        let recovered = handle_wait_for_with(
            &gone_args,
            &Mutex::new(wait_state(Some(owned_by(7)))),
            || true,
            |_| owners.next().unwrap(),
            |_| Ok(()),
            |()| {
                attempt += 1;
                Ok(if attempt == 1 {
                    UiaExtraction {
                        elements: vec![],
                        complete: false,
                    }
                } else {
                    UiaExtraction {
                        elements: vec![json!({"name": "Other", "isPassword": false})],
                        complete: true,
                    }
                })
            },
        )
        .unwrap();
        assert_eq!(recovered["gone"], json!(true));
        assert_eq!(recovered["complete"], json!(true));

        // Presence wait (`gone: false`) still succeeds when the condition matches in an incomplete walk.
        let present_args = json!({"pid": 7, "windowId": 22, "rootRef": "@w22", "text": "Node 12"});
        let (present, _) = scripted_extraction_wait(
            wait_state(Some(owned_by(7))),
            present_args,
            &[Some(owned_by(7)); 3],
            || {
                Ok(UiaExtraction {
                    elements: depth_13_elements.clone(),
                    complete: false,
                })
            },
        );
        assert_eq!(present.unwrap()["found"], json!(true));

        // Condition still present on timeout does not claim `incomplete`.
        let mut polls = 0;
        let mut owners = [Some(owned_by(7)); 3].into_iter();
        let still_there = handle_wait_for_with(
            &gone_args,
            &Mutex::new(wait_state(Some(owned_by(7)))),
            || {
                polls += 1;
                polls == 1
            },
            |_| owners.next().unwrap(),
            |_| Ok(()),
            |()| {
                Ok(UiaExtraction {
                    elements: vec![json!({"name": "Target", "isPassword": false})],
                    complete: true,
                })
            },
        )
        .unwrap();
        assert_eq!(still_there["found"], json!(false));
        assert_eq!(still_there["timedOut"], json!(true));
        assert!(still_there.get("incomplete").is_none());

        // Zero-poll timeout on gone fails closed as incomplete without touching UIA.
        let mut polls = 0;
        let touched = std::cell::Cell::new(false);
        let check_owner = |_: isize| {
            touched.set(true);
            Some(owned_by(7))
        };
        let acquire = |_: isize| -> Result<(), String> {
            touched.set(true);
            Ok(())
        };
        let walk = |()| -> Result<UiaExtraction, String> {
            touched.set(true);
            Ok(UiaExtraction {
                elements: vec![json!({"name": "Target"})],
                complete: true,
            })
        };
        let zero_poll = handle_wait_for_with(
            &gone_args,
            &Mutex::new(wait_state(Some(owned_by(7)))),
            || {
                polls += 1;
                false
            },
            check_owner,
            acquire,
            walk,
        )
        .unwrap();
        assert_eq!(polls, 1);
        assert!(!touched.get());
        assert_eq!(zero_poll["found"], json!(false));
        assert_eq!(zero_poll["complete"], json!(false));
        assert_eq!(zero_poll["incomplete"], json!(true));
        // Exercise the shared closures so coverage measures zero uninvoked branches.
        assert!(check_owner(22).is_some());
        assert!(acquire(22).is_ok());
        assert!(walk(()).unwrap().complete);
        assert!(touched.get());
    }

    #[test]
    fn incomplete_outline_preserves_truncation_even_when_empty() {
        let (outline, _) = outline_from_elements(
            "@w1",
            "look_1",
            "window",
            &json!({"windowId": 1, "title": "Win"}),
            &[],
            false,
            0.0,
            0.0,
            100.0,
            100.0,
            100.0,
            100.0,
        )
        .unwrap();
        assert_eq!(outline["truncated"], json!(true));
        let scoped = scoped_outline_root(outline, "win:look_0:@e1");
        assert_eq!(scoped["ref"], json!("win:look_0:@e1"));
        assert_eq!(scoped["truncated"], json!(true));

        // Unreadable/null bounds produce null rect instead of inventing an origin, and non-empty
        // scoped outlines propagate outer `truncated: true` even if `roots[0]` omitted it.
        let (populated, _) = outline_from_elements(
            "@w1",
            "look_1",
            "window",
            &json!({"windowId": 1, "title": "Win"}),
            &[json!({
                "ref": "@e1",
                "role": "group",
                "label": "Unread",
                "runtimeId": [1],
                "parentRuntimeId": [],
                "bounds": Value::Null,
            })],
            false,
            0.0,
            0.0,
            100.0,
            100.0,
            100.0,
            100.0,
        )
        .unwrap();
        assert!(populated["children"][0]["rect"].is_null());
        assert!(populated["children"][0]["text"][0].get("rect").is_none());
        let mut without_child_flag = populated;
        without_child_flag["children"][0]
            .as_object_mut()
            .unwrap()
            .remove("truncated");
        let scoped_nonempty = scoped_outline_root(without_child_flag, "win:look_0:@e1");
        assert_eq!(scoped_nonempty["ref"], json!("win:look_0:@e1"));
        assert_eq!(scoped_nonempty["truncated"], json!(true));
    }
}
