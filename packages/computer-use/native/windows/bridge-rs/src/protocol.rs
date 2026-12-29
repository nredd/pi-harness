use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::error::ProtocolError;

pub const PROTOCOL_VERSION: u32 = 7;

/// A request envelope received from the TypeScript host.
#[derive(Debug, Clone, Deserialize)]
pub struct Request {
    #[serde(rename = "protocolVersion")]
    pub protocol_version: u32,
    pub id: String,
    pub cmd: String,
    pub args: Value,
    /// Time the client still waits, less its margin. A command that can post, raise or
    /// write is refused without it.
    #[serde(rename = "budgetMs", default)]
    pub budget_ms: Option<u64>,
}

impl Request {
    /// The instant past which this request, read at `received`, has no further effect.
    /// `budgetMs` is a duration on this process's monotonic clock: the client may run
    /// under another wall clock (WSL2).
    pub fn deadline(&self, received: Instant) -> Option<Instant> {
        received.checked_add(Duration::from_millis(self.budget_ms?))
    }
}

/// A JSON response sent back to the TypeScript host.
#[derive(Debug, Clone, Serialize)]
pub struct Response {
    #[serde(rename = "protocolVersion")]
    pub protocol_version: u32,
    pub id: String,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<ProtocolError>,
}

impl Response {
    /// Build a success response.
    pub fn ok(id: &str, result: Value) -> Self {
        Self {
            protocol_version: PROTOCOL_VERSION,
            id: id.to_owned(),
            ok: true,
            result: Some(result),
            error: None,
        }
    }

    /// Build an error response.
    pub fn err(id: &str, error: ProtocolError) -> Self {
        Self {
            protocol_version: PROTOCOL_VERSION,
            id: id.to_owned(),
            ok: false,
            result: None,
            error: Some(error),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn budget_ms_counts_from_receipt_and_is_optional() {
        let received = Instant::now();
        let request = |extra: &str| -> Request {
            serde_json::from_str(&format!(
                r#"{{"protocolVersion":7,"id":"1","cmd":"act","args":{{}}{extra}}}"#
            ))
            .unwrap()
        };
        assert_eq!(
            request(r#","budgetMs":14000"#).deadline(received),
            Some(received + Duration::from_secs(14))
        );
        assert_eq!(
            request(r#","budgetMs":0"#).deadline(received),
            Some(received)
        );
        // Absent or `null` is no deadline.
        for extra in ["", r#","budgetMs":null"#] {
            assert_eq!(request(extra).deadline(received), None, "{extra}");
        }
    }
}
