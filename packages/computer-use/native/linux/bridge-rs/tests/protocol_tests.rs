use linux_bridge::protocol::PROTOCOL_VERSION;
use linux_bridge::{ErrorCode, ProtocolError, Request, Response};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, Command, ExitStatus, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// Upper bound for any single wait on the helper process.
const DEADLINE: Duration = Duration::from_secs(10);

/// A spawned helper whose reads and waits are bounded by a deadline. Dropping it kills
/// and reaps a child that is still running, so a failing assertion never leaks or
/// hangs on a helper that ignores its shutdown.
struct Helper {
    child: Child,
    stdin: Option<ChildStdin>,
    lines: Receiver<String>,
    stderr: Receiver<String>,
    /// Stderr lines already consumed by `ready`.
    seen: std::cell::RefCell<Vec<String>>,
}
impl Helper {
    /// Spawn the helper with no display, so physical input can never reach a desktop.
    fn spawn() -> Self {
        Self::spawn_with(&[])
    }
    /// `spawn` with extra environment variables, e.g. a testing-build seam.
    fn spawn_with(vars: &[(&str, &str)]) -> Self {
        let mut command = Command::new(env!("CARGO_BIN_EXE_linux-bridge"));
        command
            .envs(vars.iter().copied())
            .env_remove("DISPLAY")
            .env_remove("WAYLAND_DISPLAY")
            .env_remove("XDG_SESSION_TYPE")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = command.spawn().expect("spawn linux helper");
        let stdout = child.stdout.take().expect("piped stdout");
        let (line_tx, lines) = mpsc::channel();
        thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                if line_tx.send(line).is_err() {
                    return;
                }
            }
        });
        let stderr_pipe = child.stderr.take().expect("piped stderr");
        let (stderr_tx, stderr) = mpsc::channel();
        thread::spawn(move || {
            for line in BufReader::new(stderr_pipe).lines().map_while(Result::ok) {
                if stderr_tx.send(line).is_err() {
                    return;
                }
            }
        });
        let stdin = child.stdin.take();
        Self {
            child,
            stdin,
            lines,
            stderr,
            seen: std::cell::RefCell::default(),
        }
    }
    fn send(&mut self, request: &Value) {
        let stdin = self.stdin.as_mut().expect("stdin still open");
        writeln!(stdin, "{request}").expect("write request");
        stdin.flush().expect("flush request");
    }
    /// The next reply, or a panic once `DEADLINE` passes.
    fn reply(&self) -> Value {
        let line = self
            .lines
            .recv_timeout(DEADLINE)
            .expect("helper replied before the deadline");
        serde_json::from_str(&line).expect("reply is JSON")
    }
    /// Every reply not yet read, up to stdout closing; call after the helper exited.
    fn rest(&self) -> Vec<Value> {
        let mut rest = Vec::new();
        loop {
            match self.lines.recv_timeout(DEADLINE) {
                Ok(line) => rest.push(serde_json::from_str(&line).expect("reply is JSON")),
                Err(mpsc::RecvTimeoutError::Disconnected) => return rest,
                Err(mpsc::RecvTimeoutError::Timeout) => panic!("stdout still open: {rest:?}"),
            }
        }
    }
    fn close_stdin(&mut self) {
        drop(self.stdin.take());
    }
    fn signal(&self, name: &str) {
        let status = Command::new("kill")
            .args([format!("-{name}"), self.child.id().to_string()])
            .status()
            .expect("run kill");
        assert!(status.success(), "kill -{name} failed");
    }
    /// The exit status within `limit`, or a panic (the drop then kills and reaps).
    fn wait(&mut self, limit: Duration) -> ExitStatus {
        let start = Instant::now();
        loop {
            if let Some(status) = self.child.try_wait().expect("poll helper") {
                return status;
            }
            assert!(
                start.elapsed() < limit,
                "helper still running after {limit:?}"
            );
            thread::sleep(Duration::from_millis(10));
        }
    }
    /// Wait for the testing build's `linux-bridge testing: <event>` stderr line, in any
    /// order with earlier ones, or panic once `DEADLINE` passes. Establishes a scheduling precondition, e.g. that a
    /// request holds the action lock, instead of sleeping and assuming it.
    fn ready(&self, event: &str) {
        let wanted = format!("linux-bridge testing: {event}");
        if self.seen.borrow().contains(&wanted) {
            return;
        }
        let start = Instant::now();
        loop {
            let left = DEADLINE.saturating_sub(start.elapsed());
            let line = self
                .stderr
                .recv_timeout(left)
                .unwrap_or_else(|_| panic!("no `{wanted}` before the deadline"));
            let found = line == wanted;
            self.seen.borrow_mut().push(line);
            if found {
                return;
            }
        }
    }
    /// Everything the helper wrote to stderr; call after it exited.
    fn stderr(&self) -> String {
        let mut lines = self.seen.borrow().clone();
        while let Ok(line) = self.stderr.recv_timeout(DEADLINE) {
            lines.push(line);
        }
        lines.join("\n")
    }
}
impl Drop for Helper {
    fn drop(&mut self) {
        if matches!(self.child.try_wait(), Ok(None)) {
            let _ = self.child.kill();
        }
        let _ = self.child.wait();
    }
}

/// `request`'s `deadlineMs` and `budgetMs`, `budget` from now.
fn with_deadline(mut request: Value, budget: Duration) -> Value {
    let wall = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("after the epoch");
    request["deadlineMs"] = json!(u64::try_from((wall + budget).as_millis()).expect("fits u64"));
    request["budgetMs"] = json!(u32::try_from(budget.as_millis()).expect("fits u32"));
    request
}

/// A request deadline no test reaches.
const FAR: Duration = Duration::from_secs(600);

fn diagnostics(id: &str) -> Value {
    request(id, "diagnostics", json!({}))
}

#[test]
fn protocol_round_trip_matches_other_helpers() {
    let request: Request = serde_json::from_value(diagnostics("linux-1")).unwrap();
    let response = Response::ok(&request.id, json!({"backend":"at-spi2"}));
    let value = serde_json::to_value(response).unwrap();
    assert_eq!(value["protocolVersion"], 11);
    assert_eq!(value["id"], "linux-1");
    assert_eq!(value["result"]["backend"], "at-spi2");
}

#[test]
fn errors_have_stable_machine_codes() {
    let response = Response::err(
        "linux-2",
        ProtocolError::new("no screenshot", ErrorCode::CaptureFailed),
    );
    let value = serde_json::to_value(response).unwrap();
    assert_eq!(value["ok"], false);
    assert_eq!(value["error"]["code"], "capture_failed");
}

#[test]
fn diagnostics_response_is_flushed_after_stdin_eof() {
    let mut helper = Helper::spawn();
    helper.send(&diagnostics("eof-1"));
    helper.close_stdin();
    let status = helper.wait(DEADLINE);
    let stderr = helper.stderr();
    assert!(status.success(), "helper failed: {stderr}");
    assert!(
        !stderr.contains("panicked"),
        "helper panicked during shutdown: {stderr}"
    );
    let response = helper.reply();
    assert_eq!(response["id"], "eof-1");
    assert_eq!(response["ok"], true);
    assert_eq!(response["result"]["protocolVersion"], PROTOCOL_VERSION);
    assert!(
        helper.lines.try_recv().is_err(),
        "expected exactly one response"
    );
}

#[test]
fn termination_signals_drain_and_exit_cleanly() {
    for signal in ["TERM", "INT"] {
        let mut helper = Helper::spawn();
        // One reply proves the handlers are installed: they register before the first read.
        helper.send(&diagnostics("sig"));
        assert_eq!(helper.reply()["id"], "sig");
        helper.signal(signal);
        // Stdin stays open, so only the signal can end the helper here.
        let status = helper.wait(DEADLINE);
        assert!(
            status.success(),
            "SIG{signal} must drain and exit 0, not kill the helper: {status:?}"
        );
    }
}

/// A `testingAct` request typing `text` through a scripted recording sink.
fn typing(id: &str, text: &str, sink: Value) -> Value {
    request(
        id,
        "testingAct",
        json!({"action": "typeText", "params": {"text": text}, "sink": sink}),
    )
}

fn request(id: &str, cmd: &str, args: Value) -> Value {
    with_deadline(
        json!({"protocolVersion": PROTOCOL_VERSION, "id": id, "cmd": cmd, "args": args}),
        FAR,
    )
}

/// A semantic `act` on an element ref; it never reaches XTEST.
fn semantic_press(id: &str) -> Value {
    request(
        id,
        "act",
        json!({"lookId": "l1", "action": "press", "target": {"ref": "e1"}, "policy": "ax_only"}),
    )
}

/// Read `count` replies, keyed by request id.
fn replies(helper: &Helper, count: usize) -> HashMap<String, Value> {
    (0..count)
        .map(|_| {
            let reply = helper.reply();
            (reply["id"].as_str().expect("reply id").to_owned(), reply)
        })
        .collect()
}

#[test]
fn shutdown_with_full_request_queue() {
    for ending in ["TERM", "INT", "EOF"] {
        let mut helper = Helper::spawn();
        helper.send(&diagnostics("ready"));
        assert_eq!(helper.reply()["id"], "ready");
        // Four posts per capital at 25 ms each: about 20 s, with shift held for most of it.
        helper.send(&typing(
            "hold",
            &"A".repeat(200),
            json!({"delayMs": 25, "announce": "hold"}),
        ));
        // Attempt 1 begins only once attempt 0, the shift press, was posted: the action
        // holds the lock and has delivered input, so its stop must be `unknown`.
        helper.ready("posting hold 1");
        // Seven requests take the remaining workers and wait for the action lock; the
        // eighth waits for a worker in the reader, which saturates the queue. One of the
        // seven is a semantic (AT-SPI) action, and the eighth needs no lock at all:
        // none of them may start once shutdown began.
        for n in 0..8 {
            let id = format!("queued-{n}");
            helper.send(&match n {
                3 => semantic_press(&id),
                7 => request(&id, "listRoots", json!({})),
                _ => typing(&id, "a", json!({})),
            });
        }
        for n in 0..7 {
            helper.ready(&format!("waiting queued-{n}"));
        }
        helper.ready("saturated queued-7");
        if ending == "EOF" {
            helper.close_stdin();
        } else {
            helper.signal(ending);
        }
        let status = helper.wait(Duration::from_secs(5));
        assert!(status.success(), "{ending}: {status:?} {}", helper.stderr());
        let replies = replies(&helper, 9);
        let hold = &replies["hold"]["result"];
        assert_eq!(hold["outcome"], "unknown", "{ending}: {hold}");
        assert_eq!(hold["error"]["code"], "cancelled", "{ending}: {hold}");
        assert_eq!(
            hold["evidence"]["held"],
            json!([]),
            "{ending}: shift released"
        );
        for n in 0..8 {
            let queued = &replies[&format!("queued-{n}")];
            assert_eq!(queued["ok"], false, "{ending}: {queued}");
            assert_eq!(queued["error"]["code"], "cancelled", "{ending}: {queued}");
        }
    }
}

#[test]
fn shutdown_with_release_debt() {
    let mut helper = Helper::spawn();
    // Shift's release is rejected on the normal path and again in cleanup.
    helper.send(&typing("held", "A", json!({"failPosts": [3, 4]})));
    let reply = helper.reply();
    assert_eq!(reply["result"]["outcome"], "unknown", "{reply}");
    assert_eq!(
        reply["result"]["evidence"]["unconfirmedReleases"],
        json!(["keycode 8"])
    );
    helper.close_stdin();
    let status = helper.wait(DEADLINE);
    let stderr = helper.stderr();
    // No display here, so the bounded exit settlement cannot confirm it.
    assert_eq!(status.code(), Some(3), "{stderr}");
    assert!(stderr.contains("keycode 8"), "{stderr}");
    assert!(stderr.contains("restart Pi"), "{stderr}");
}

#[test]
fn a_stalled_press_is_named_at_exit_within_the_kill_grace() {
    for ending in ["TERM", "EOF"] {
        let mut helper = Helper::spawn();
        // The shift press stalls for 5 s, as an X11 reply that never comes would.
        helper.send(&typing(
            "stall",
            "A",
            json!({"delayMs": 5000, "announce": "stall"}),
        ));
        helper.ready("posting stall 0");
        let started = Instant::now();
        if ending == "EOF" {
            helper.close_stdin();
        } else {
            helper.signal(ending);
        }
        let status = helper.wait(DEADLINE);
        let elapsed = started.elapsed();
        let stderr = helper.stderr();
        // Inside the client's 750 ms SIGTERM-to-SIGKILL grace, with the press named.
        assert!(
            elapsed < Duration::from_millis(750),
            "{ending}: {elapsed:?}"
        );
        assert_eq!(status.code(), Some(3), "{ending}: {stderr}");
        assert!(
            stderr.contains("keycode 8 (held by a running action)"),
            "{ending}: {stderr}"
        );
        assert!(stderr.contains("restart Pi"), "{ending}: {stderr}");
    }
}

/// The client's SIGTERM-to-SIGKILL grace: the helper must exit inside it.
const KILL_GRACE: Duration = Duration::from_millis(750);

/// How long each stalled request below holds its blocking call.
const STALL: Duration = Duration::from_secs(8);

/// Blocking X11 work stuck on a stalled X server must not hold the Tokio workers that read
/// signals, stdin EOF and the exit deadline (#1261), nor may a request waiting for one.
#[test]
fn every_worker_stalled_in_blocking_x11_still_exits_within_the_kill_grace() {
    let stall_ms = u64::try_from(STALL.as_millis()).expect("stall fits u64");
    // With a stalled press, and with blocking observations alone.
    for (ending, press) in [("TERM", true), ("EOF", true), ("TERM", false)] {
        // The writer holds every reply until the stuck exit path starts its flush, so the
        // ninth's reply arrives only if that path flushes (#1342).
        let mut helper =
            Helper::spawn_with(&[("PI_CU_TESTING_HOLD_REPLIES_UNTIL_EXIT_FLUSH", "1")]);
        if press {
            // The shift press stalls, as an X11 reply that never comes would.
            helper.send(&typing(
                "stall",
                "A",
                json!({"delayMs": stall_ms, "announce": "stall"}),
            ));
            helper.ready("posting stall 0");
        }
        // Blocking observations take every other request worker, so all eight are inside
        // a blocking call, as many as the runtime has workers.
        let observations = if press { 7 } else { 8 };
        for n in 0..observations {
            helper.send(&request(
                &format!("observe-{n}"),
                "testingStall",
                json!({"ms": stall_ms}),
            ));
        }
        for n in 0..observations {
            helper.ready(&format!("stalling observe-{n}"));
        }
        // A ninth waits in the reader for a worker: shutdown must still begin at once.
        helper.send(&request("ninth", "testingStall", json!({"ms": stall_ms})));
        helper.ready("saturated ninth");
        let started = Instant::now();
        if ending == "EOF" {
            helper.close_stdin();
        } else {
            helper.signal(ending);
        }
        let status = helper.wait(DEADLINE);
        let elapsed = started.elapsed();
        let stderr = helper.stderr();
        // The helper gives up on the stuck requests after its 300 ms join limit and at most
        // 200 ms of reply flush, inside the kill grace; the unit tests
        // `saturated_exit_*` in `src/main.rs` pin that on a paused clock. This wall clock
        // also counts the test's own scheduling, so it allows 4 s of slack for a loaded
        // runner: it only proves shutdown is not starved, well below the stall it waits out.
        assert!(
            elapsed < KILL_GRACE + Duration::from_secs(4),
            "{ending}: {elapsed:?}"
        );
        if press {
            assert_eq!(status.code(), Some(3), "{ending}: {stderr}");
            assert!(
                stderr.contains("keycode 8 (held by a running action)"),
                "{ending}: {stderr}"
            );
        } else {
            assert!(status.success(), "{ending}: nothing is held: {stderr}");
        }
        // The ninth never started; its `cancelled` reply is flushed before the exit, once.
        // The stuck requests never reply. Held until the flush, it proves the stuck path
        // flushes at all; how long it waits is the paused-clock unit tests' job.
        let rest = helper.rest();
        assert_eq!(rest.len(), 1, "{ending}: {rest:?}");
        assert_eq!(rest[0]["id"], "ninth", "{ending}: {rest:?}");
        assert_eq!(rest[0]["error"]["code"], "cancelled", "{ending}: {rest:?}");
    }
}

/// A press whose post stalls past the request deadline is the last press: nothing after it
/// is submitted but the release it owes (#1341).
#[test]
fn a_press_stalled_past_its_deadline_posts_nothing_after_it() {
    let mut helper = Helper::spawn();
    helper.send(&diagnostics("ready"));
    assert_eq!(helper.reply()["id"], "ready");
    // Shift is pressed at once and the deadline passes inside its post. Without the
    // deadline, `a` would be pressed and released, then shift released: four posts.
    // `scripted` expires it at that post with no window to race; `timed` is the real
    // clock, a 3 s deadline (the slack to reach the first post) and a 3.5 s stall.
    for (id, budget, mut sink) in [
        ("scripted", FAR, json!({"expirePosts": [0]})),
        (
            "timed",
            Duration::from_secs(3),
            json!({"delayMs": 3500, "delayPosts": [0]}),
        ),
    ] {
        sink["announce"] = json!(id);
        helper.send(&with_deadline(typing(id, "A", sink), budget));
        let reply = helper.reply();
        let result = &reply["result"];
        assert_eq!(result["outcome"], "unknown", "{reply}");
        assert_eq!(result["error"]["code"], "input_deadline_expired", "{reply}");
        assert_eq!(result["evidence"]["deliveredUnits"], 2, "{reply}");
        assert_eq!(
            result["evidence"]["events"], 2,
            "shift press and release only: {reply}"
        );
        assert_eq!(
            result["evidence"]["held"],
            json!([]),
            "shift released: {reply}"
        );
        // The two posts are the press and its owed release, announced in order.
        helper.ready(&format!("posting {id} 0"));
        helper.ready(&format!("posting {id} 1"));
    }
    // A request already past its deadline on arrival starts nothing.
    helper.send(&with_deadline(
        typing("expired", "a", json!({"announce": "expired"})),
        Duration::ZERO,
    ));
    let expired = helper.reply();
    assert_eq!(expired["ok"], false, "{expired}");
    assert_eq!(
        expired["error"]["code"], "input_deadline_expired",
        "{expired}"
    );
    helper.close_stdin();
    let status = helper.wait(DEADLINE);
    let stderr = helper.stderr();
    assert!(status.success(), "{stderr}");
    assert!(!stderr.contains("posting expired"), "{stderr}");
    for id in ["scripted", "timed"] {
        assert!(!stderr.contains(&format!("posting {id} 2")), "{stderr}");
    }
}

/// A `testingAct` request dragging across `path` through a scripted recording sink.
fn dragging(id: &str, path: Value, sink: Value) -> Value {
    request(
        id,
        "testingAct",
        json!({"action": "drag", "params": {"path": path, "button": "left"}, "sink": sink}),
    )
}

#[test]
fn a_stalled_drag_is_named_at_exit_within_the_kill_grace() {
    let path = json!([{"x": 10, "y": 10}, {"x": 20, "y": 20}, {"x": 30, "y": 30}]);
    for (ending, wait_for_attempt) in [("TERM", 1), ("EOF", 1), ("TERM", 2)] {
        let mut helper = Helper::spawn();
        // Attempt 0 is initial move, 1 is button 1 press, 2 is motion while held.
        helper.send(&dragging(
            "drag",
            path.clone(),
            json!({"delayMs": 5000, "delayPosts": [wait_for_attempt], "announce": "drag"}),
        ));
        helper.ready(&format!("posting drag {wait_for_attempt}"));
        let started = Instant::now();
        if ending == "EOF" {
            helper.close_stdin();
        } else {
            helper.signal(ending);
        }
        let status = helper.wait(DEADLINE);
        let elapsed = started.elapsed();
        let stderr = helper.stderr();
        assert!(
            elapsed < KILL_GRACE,
            "{ending} attempt {wait_for_attempt}: {elapsed:?}"
        );
        assert_eq!(
            status.code(),
            Some(3),
            "{ending} attempt {wait_for_attempt}: {stderr}"
        );
        assert!(
            stderr.contains("button 1 (held by a running action)"),
            "{ending} attempt {wait_for_attempt}: {stderr}"
        );
        assert!(stderr.contains("restart Pi"), "{stderr}");
    }
}

#[test]
fn a_drag_stalled_past_its_deadline_releases_button_and_skips_later_motions() {
    let mut helper = Helper::spawn();
    helper.send(&diagnostics("ready"));
    assert_eq!(helper.reply()["id"], "ready");
    let path = json!([{"x": 10, "y": 10}, {"x": 20, "y": 20}, {"x": 30, "y": 30}]);
    // Attempt 0 = move, 1 = button 1 press (expires deadline), 2 = cleanup button 1 release.
    helper.send(&dragging(
        "drag",
        path,
        json!({"expirePosts": [1], "announce": "drag"}),
    ));
    let reply = helper.reply();
    let result = &reply["result"];
    assert_eq!(result["outcome"], "unknown", "{reply}");
    assert_eq!(result["error"]["code"], "input_deadline_expired", "{reply}");
    assert_eq!(result["evidence"]["deliveredUnits"], 3, "{reply}");
    assert_eq!(result["evidence"]["events"], 3, "{reply}");
    assert_eq!(result["evidence"]["held"], json!([]), "{reply}");
    helper.ready("posting drag 0");
    helper.ready("posting drag 1");
    helper.ready("posting drag 2");
    helper.close_stdin();
    let status = helper.wait(DEADLINE);
    let stderr = helper.stderr();
    assert!(status.success(), "{stderr}");
    assert!(!stderr.contains("posting drag 3"), "{stderr}");
}

#[test]
fn reconnect_settles_rejected_release_before_next_action_and_refuses_ambiguous() {
    let mut helper = Helper::spawn();
    // 1. Keypress control: press (0) succeeds, normal release (1) and cleanup (2) are rejected.
    helper.send(&request(
        "fail",
        "testingAct",
        json!({"action": "keypress", "params": {"keys": ["control"]}, "sink": {"failPosts": [1, 2]}}),
    ));
    let first = helper.reply();
    assert_eq!(first["result"]["outcome"], "unknown", "{first}");
    assert_eq!(
        first["result"]["evidence"]["unconfirmedReleases"],
        json!(["keycode 8"])
    );
    // 2. Next action settles keycode 8 first (attempt 0), then types "b" (attempts 1 and 2).
    helper.send(&typing(
        "recover",
        "b",
        json!({"held": [[false, 8]], "announce": "recover"}),
    ));
    let second = helper.reply();
    assert_eq!(second["ok"], true, "{second}");
    assert_eq!(second["result"]["evidence"]["events"], 3, "{second}");
    assert_eq!(second["result"]["evidence"]["held"], json!([]), "{second}");
    helper.ready("posting recover 0");
    helper.ready("posting recover 1");
    helper.ready("posting recover 2");
    // 3. Delivery-unknown release (ack lost, not applied) blocks later actions when still held.
    helper.send(&request(
        "ambig",
        "testingAct",
        json!({"action": "keypress", "params": {"keys": ["control"]}, "sink": {"loseAck": [[1, false]]}}),
    ));
    let third = helper.reply();
    assert_eq!(third["result"]["outcome"], "unknown", "{third}");
    assert_eq!(
        third["result"]["evidence"]["deliveryUncertain"], true,
        "{third}"
    );
    assert_eq!(
        third["result"]["evidence"]["unconfirmedReleases"],
        json!(["keycode 8"])
    );
    helper.send(&typing(
        "blocked",
        "c",
        json!({"held": [[false, 8]], "announce": "blocked"}),
    ));
    let fourth = helper.reply();
    assert_eq!(fourth["ok"], false, "{fourth}");
    assert_eq!(fourth["error"]["code"], "input_unsafe", "{fourth}");
    helper.close_stdin();
    let status = helper.wait(DEADLINE);
    let stderr = helper.stderr();
    assert_eq!(status.code(), Some(3), "{stderr}");
    assert!(!stderr.contains("posting blocked"), "{stderr}");
    assert!(stderr.contains("keycode 8"), "{stderr}");
}
