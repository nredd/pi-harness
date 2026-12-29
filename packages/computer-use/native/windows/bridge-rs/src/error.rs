use serde::Serialize;
use std::fmt;
use std::panic::Location;

/// Error code strings sent in JSON error responses.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum ErrorCode {
    #[serde(rename = "capability_deferred")]
    CapabilityDeferred,
    #[serde(rename = "unsupported_command")]
    UnsupportedCommand,
    #[serde(rename = "invalid_request")]
    InvalidRequest,
    #[serde(rename = "target_not_found")]
    TargetNotFound,
    #[serde(rename = "internal_error")]
    InternalError,
    #[serde(rename = "unsupported_platform")]
    UnsupportedPlatform,
    #[serde(rename = "capture_failed")]
    CaptureFailed,
    #[serde(rename = "root_stale")]
    RootStale,
    #[serde(rename = "stale_look")]
    StaleLook,
    #[serde(rename = "stale_ref")]
    StaleRef,
    #[serde(rename = "coordinate_unavailable_for_root")]
    CoordinateUnavailableForRoot,
    #[serde(rename = "coordinate_blocked")]
    CoordinateBlocked,
    #[serde(rename = "app_blocked")]
    AppBlocked,
    #[serde(rename = "foreground_required")]
    ForegroundRequired,
    #[serde(rename = "occluded_target")]
    OccludedTarget,
    /// Keyboard focus is not where the input needs it; nothing was posted by a plain refusal.
    #[serde(rename = "focus_not_acquired")]
    FocusNotAcquired,
    /// The target or focused control takes no typed text.
    #[serde(rename = "target_not_editable")]
    TargetNotEditable,
    #[serde(rename = "secure_text_unreadable")]
    SecureTextUnreadable,
    /// The request deadline passed before this effect.
    #[serde(rename = "input_deadline_expired")]
    InputDeadlineExpired,
}

impl fmt::Display for ErrorCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let s = match self {
            ErrorCode::CapabilityDeferred => "capability_deferred",
            ErrorCode::UnsupportedCommand => "unsupported_command",
            ErrorCode::InvalidRequest => "invalid_request",
            ErrorCode::TargetNotFound => "target_not_found",
            ErrorCode::InternalError => "internal_error",
            ErrorCode::UnsupportedPlatform => "unsupported_platform",
            ErrorCode::CaptureFailed => "capture_failed",
            ErrorCode::RootStale => "root_stale",
            ErrorCode::StaleLook => "stale_look",
            ErrorCode::StaleRef => "stale_ref",
            ErrorCode::CoordinateUnavailableForRoot => "coordinate_unavailable_for_root",
            ErrorCode::CoordinateBlocked => "coordinate_blocked",
            ErrorCode::AppBlocked => "app_blocked",
            ErrorCode::ForegroundRequired => "foreground_required",
            ErrorCode::OccludedTarget => "occluded_target",
            ErrorCode::FocusNotAcquired => "focus_not_acquired",
            ErrorCode::TargetNotEditable => "target_not_editable",
            ErrorCode::SecureTextUnreadable => "secure_text_unreadable",
            ErrorCode::InputDeadlineExpired => "input_deadline_expired",
        };
        write!(f, "{s}")
    }
}

/// A typed protocol error with a human-readable message and a machine-readable code.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ProtocolError {
    pub message: String,
    pub code: ErrorCode,
    /// Where the error was created.
    #[serde(skip)]
    raised_at: &'static Location<'static>,
    /// Where it was first marked as a possibly applied mutation.
    #[serde(skip)]
    uncertain_at: Option<&'static Location<'static>>,
}

impl ProtocolError {
    #[track_caller]
    pub fn new(message: impl Into<String>, code: ErrorCode) -> Self {
        Self {
            message: message.into(),
            code,
            raised_at: Location::caller(),
            uncertain_at: None,
        }
    }

    /// Record a possibly applied mutation. This is internal delivery state,
    /// never a new protocol field: the helper exits without acknowledging it.
    #[track_caller]
    pub fn uncertain(message: impl Into<String>, code: ErrorCode) -> Self {
        let mut error = Self::new(message, code);
        error.mark_uncertain();
        error
    }

    /// Mark this error as following a possibly applied mutation; the first mark is kept.
    #[track_caller]
    pub fn mark_uncertain(&mut self) {
        self.mark_uncertain_at(Location::caller());
    }

    /// `mark_uncertain` for a mutation that happened at `step`, e.g. the input post a later refusal follows.
    pub fn mark_uncertain_at(&mut self, step: &'static Location<'static>) {
        self.uncertain_at.get_or_insert(step);
    }

    /// Whether acknowledging this error would lose uncertain-input ownership.
    pub fn outcome_uncertain(&self) -> bool {
        self.uncertain_at.is_some()
    }

    /// Let a step turn this failure into its own outcome with `f`, unless every step must pass
    /// it on unchanged, which comes back as `Err`: a passed request deadline says why nothing
    /// more was done, not what the step found.
    pub fn rewrite<T>(self, f: impl FnOnce(Self) -> Result<T, Self>) -> Result<T, Self> {
        if self.code == ErrorCode::InputDeadlineExpired {
            return Err(self);
        }
        f(self)
    }

    /// The stderr line the helper writes before it exits instead of replying to `command`.
    ///
    /// Clients parse this line, so it carries only closed forms: the command name, the error
    /// code and source positions (`raised`: the error's origin; `marked`: the step that made the
    /// outcome uncertain, e.g. where input was posted). The message is left out: it can quote provider or request data.
    pub fn exit_report(&self, command: &str) -> String {
        let marked = self.uncertain_at.unwrap_or(self.raised_at);
        format!(
            "Mutating input outcome uncertain; terminating without acknowledgement or replay: command={command} code={} raised={} marked={}",
            self.code,
            position(self.raised_at),
            position(marked),
        )
    }
}

/// `file.rs:line` without directories, on any build host.
fn position(location: &Location<'_>) -> String {
    let file = location
        .file()
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or_default();
    format!("{file}:{}", location.line())
}

impl std::error::Error for ProtocolError {}

impl fmt::Display for ProtocolError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "[{}] {}", self.code, self.message)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exit_report_names_the_command_and_positions_and_never_the_message() {
        let line = line!() + 1;
        let mut error = ProtocolError::new("secret window title", ErrorCode::RootStale);
        assert!(!error.outcome_uncertain());
        error.mark_uncertain();
        let first_mark = line + 2;
        error.mark_uncertain();
        assert_eq!(
            error.exit_report("focusWindow"),
            format!("Mutating input outcome uncertain; terminating without acknowledgement or replay: command=focusWindow code=root_stale raised=error.rs:{line} marked=error.rs:{first_mark}")
        );
    }

    #[test]
    fn exit_report_of_an_unmarked_error_repeats_where_it_was_raised() {
        let line = line!() + 1;
        let error = ProtocolError::new("plain", ErrorCode::CaptureFailed);
        assert!(error.exit_report("look").ends_with(&format!(
            "command=look code=capture_failed raised=error.rs:{line} marked=error.rs:{line}"
        )));
    }

    #[test]
    fn a_tracked_constructor_reached_through_a_closure_keeps_the_helper_line() {
        // By function name (`map_err(f)`) the position would be inside `core`.
        let line = line!() + 2;
        let error = Err::<(), _>("m")
            .map_err(|m| ProtocolError::uncertain(m, ErrorCode::InternalError))
            .unwrap_err();
        assert!(error
            .exit_report("act")
            .contains(&format!("raised=error.rs:{line} marked=error.rs:{line}")));
    }
}
