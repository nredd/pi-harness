//! The deadline of the request a worker is serving.
//!
//! The client stops waiting at its own timeout and reports the reply as lost. Past the
//! deadline it sent, nothing further is posted or written for the request.

use std::cell::RefCell;

use crate::error::{ErrorCode, ProtocolError};

/// The refusal text, also how a lookup that returns text reports the deadline.
pub const MESSAGE: &str = "The request deadline passed";

type Expired = Box<dyn Fn() -> bool>;

thread_local! { static EXPIRED: RefCell<Option<Expired>> = const { RefCell::new(None) }; }

/// Run `work` under the deadline `expired` reports as passed.
pub fn within<T>(expired: impl Fn() -> bool + 'static, work: impl FnOnce() -> T) -> T {
    let previous = EXPIRED.replace(Some(Box::new(expired)));
    let result = work();
    EXPIRED.set(previous);
    result
}

/// Whether this worker's request is past its deadline; never outside [`within`].
pub fn expired() -> bool {
    EXPIRED.with_borrow(|expired| expired.as_ref().is_some_and(|expired| expired()))
}

/// The `input_deadline_expired` refusal.
#[track_caller]
pub fn refusal() -> ProtocolError {
    ProtocolError::new(MESSAGE, ErrorCode::InputDeadlineExpired)
}

/// Refuse with `input_deadline_expired` past the deadline. Call it directly before
/// every effect: a refusal means that effect did not happen. Put it, or a lookup gate,
/// only where its error reaches the reply unchanged.
#[track_caller]
pub fn check() -> Result<(), ProtocolError> {
    if expired() {
        return Err(refusal());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use std::rc::Rc;

    #[test]
    fn the_deadline_holds_only_within_its_scope_and_follows_its_clock() {
        assert!(check().is_ok());
        let passed = Rc::new(Cell::new(false));
        let clock = passed.clone();
        within(
            move || clock.get(),
            || {
                assert!(check().is_ok());
                passed.set(true);
                let error = check().unwrap_err();
                assert_eq!(error.code, ErrorCode::InputDeadlineExpired);
                assert_eq!(
                    error.to_string(),
                    "[input_deadline_expired] The request deadline passed"
                );
                assert!(!error.outcome_uncertain());
                within(|| false, || assert!(!expired()));
                assert!(expired());
            },
        );
        assert!(!expired());
    }
}
