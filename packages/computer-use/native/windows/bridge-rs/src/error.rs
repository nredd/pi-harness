use serde::Serialize;
use std::fmt;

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
        };
        write!(f, "{s}")
    }
}

/// A typed protocol error with a human-readable message and a machine-readable code.
#[derive(Debug, Clone, Serialize)]
pub struct ProtocolError {
    pub message: String,
    pub code: ErrorCode,
    #[serde(skip)]
    outcome_uncertain: bool,
}

impl ProtocolError {
    pub fn new(message: impl Into<String>, code: ErrorCode) -> Self {
        Self {
            message: message.into(),
            code,
            outcome_uncertain: false,
        }
    }

    /// Record a possibly applied mutation. This is internal delivery state,
    /// never a new protocol field: the helper exits without acknowledging it.
    pub fn uncertain(message: impl Into<String>, code: ErrorCode) -> Self {
        Self {
            message: message.into(),
            code,
            outcome_uncertain: true,
        }
    }

    /// Whether acknowledging this error would lose uncertain-input ownership.
    pub fn outcome_uncertain(&self) -> bool {
        self.outcome_uncertain
    }
}

impl std::error::Error for ProtocolError {}

impl fmt::Display for ProtocolError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "[{}] {}", self.code, self.message)
    }
}
