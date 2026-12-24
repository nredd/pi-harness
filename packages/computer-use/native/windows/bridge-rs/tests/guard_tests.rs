//! The production decision seam, with failures injected only at UIA boundaries.
//!
//! `coordinate_fallback` in `src/main.rs` calls `live_ref_target` (-> `validate_live_target`),
//! `validate_path` (revalidation inside the mutation), `deliver_path` (which calls `validate_path`)
//! and `observe_after_delivery`. The live-target cases below cover `validate_live_target` and
//! `deliver_path`; `coordinate_fallback`'s own pre/re-validation sequence, the HWND snapshot read
//! and the centre-point arithmetic stay in `main.rs` and are not covered here.
use std::cell::Cell;
use windows_bridge::guard::{
    deliver_path, observe_after_delivery, validate_live_target, Bounds, LiveTarget,
};
use windows_bridge::{ErrorCode, ProtocolError};

#[test]
fn uncertain_physical_failure_cannot_acknowledge_or_continue_a_batch() {
    let uncertain = ProtocolError::uncertain("partial OS input", ErrorCode::CaptureFailed);
    assert!(uncertain.outcome_uncertain());
    assert!(
        !ProtocolError::new("ordinary capture refusal", ErrorCode::CaptureFailed)
            .outcome_uncertain()
    );
    assert!(!unavailable().outcome_uncertain());
    assert_eq!(
        serde_json::to_value(&uncertain).unwrap(),
        serde_json::json!({"message":"partial OS input","code":"capture_failed"})
    );
}

#[test]
fn post_delivery_enumeration_failure_is_uncertain_without_retry() {
    let reads = Cell::new(0);
    let result: Result<(), ProtocolError> = observe_after_delivery(|| {
        reads.set(reads.get() + 1);
        Err(ProtocolError::new(
            "EnumWindows failed",
            ErrorCode::InternalError,
        ))
    });
    let error = result.unwrap_err();
    assert_eq!(reads.get(), 1);
    assert_eq!(error.code, ErrorCode::InternalError);
    assert!(error.outcome_uncertain());
}

#[test]
fn successful_post_delivery_observation_is_preserved() {
    let reads = Cell::new(0);
    let result = observe_after_delivery(|| {
        reads.set(reads.get() + 1);
        Ok(42)
    });
    assert_eq!(result.unwrap(), 42);
    assert_eq!(reads.get(), 1);
}

#[test]
fn capture_failure_is_uncertain_only_after_a_real_transition() {
    let plain = ProtocolError::new("render failed", ErrorCode::CaptureFailed);
    let idle: Result<(), _> = windows_bridge::guard::observe_capture(false, || Err(plain));
    assert!(
        !idle.unwrap_err().outcome_uncertain(),
        "front window read is not a mutation"
    );
    let moved: Result<(), _> = windows_bridge::guard::observe_capture(true, || {
        Err(ProtocolError::new(
            "render failed",
            ErrorCode::CaptureFailed,
        ))
    });
    assert!(moved.unwrap_err().outcome_uncertain());
    assert_eq!(
        windows_bridge::guard::observe_capture(false, || Ok(7)).unwrap(),
        7
    );
    assert_eq!(
        windows_bridge::guard::observe_capture(true, || Ok(7)).unwrap(),
        7
    );
}

#[test]
fn partial_text_readback_is_definite_evidence_not_uncertainty() {
    for (expected, actual) in [
        ("complete text", "complete"),
        ("a\nb", "a\r\nb"),
        ("123", "1.23"),
    ] {
        let response = windows_bridge::guard::written_text_response(expected, Some(actual));
        assert_eq!(response["outcome"], "didnt");
        assert_eq!(response["evidence"]["value"], actual);
    }
    assert_eq!(
        windows_bridge::guard::written_text_response("same", Some("same"))["outcome"],
        "worked"
    );
}

#[test]
fn password_write_does_not_attempt_readback_or_expose_value() {
    let value =
        windows_bridge::guard::read_written_text(true, || panic!("password read-back forbidden"))
            .unwrap();
    assert!(value.is_none());
    let response = windows_bridge::guard::written_text_response("private", value.as_deref());
    assert_eq!(response["outcome"], "unknown");
    assert!(response.get("evidence").is_none());
}

#[test]
fn ordinary_write_readback_api_failure_remains_uncertain() {
    let error = windows_bridge::guard::read_written_text(false, || Err(unavailable())).unwrap_err();
    assert!(error.outcome_uncertain());
}

#[test]
fn every_drag_vertex_is_admitted_before_any_input_or_foreground_mutation() {
    let mutations = Cell::new(0);
    for bad in [(-1001.0, 50.0), (-950.0, 701.0)] {
        let result = windows_bridge::guard::deliver_path(
            WINDOW,
            None,
            &[(-950.0, 50.0), bad],
            |_, _| Ok(true),
            || {
                mutations.set(mutations.get() + 1);
                Ok(())
            },
        );
        assert!(result.is_err());
    }
    let result = windows_bridge::guard::deliver_path(
        WINDOW,
        None,
        &[(-950.0, 50.0), (-900.0, 60.0)],
        |x, _| {
            if x == -900.0 {
                Err(unavailable())
            } else {
                Ok(true)
            }
        },
        || {
            mutations.set(mutations.get() + 1);
            Ok(())
        },
    );
    assert!(result.is_err());
    assert_eq!(
        mutations.get(),
        0,
        "includes restore, foreground, cursor and button changes"
    );
}

#[test]
fn focus_mutation_and_verification_failures_preserve_uncertainty() {
    let sets = Cell::new(0);
    let failure = windows_bridge::guard::deliver_focus(
        || {
            sets.set(sets.get() + 1);
            Err(unavailable())
        },
        || panic!("read after failed SetFocus"),
    );
    assert!(failure.unwrap_err().outcome_uncertain());
    for read in [Err(unavailable()), Ok(false)] {
        let failure = windows_bridge::guard::deliver_focus(
            || {
                sets.set(sets.get() + 1);
                Ok(())
            },
            || read,
        );
        assert!(failure.unwrap_err().outcome_uncertain());
    }
    assert_eq!(sets.get(), 3);
}

#[test]
fn failed_hit_identity_never_uses_a_later_ancestor_as_evidence() {
    for failed_at in [0, 1] {
        let visited = Cell::new(0);
        let result = windows_bridge::guard::hit_ancestry(
            &[2],
            0,
            |node| {
                visited.set(visited.get() + 1);
                if *node == failed_at {
                    Err(unavailable())
                } else {
                    Ok(vec![*node])
                }
            },
            |node| Ok(Some(node + 1)),
        );
        assert!(result.is_err());
        assert_eq!(visited.get(), failed_at + 1);
    }
    assert!(
        !windows_bridge::guard::hit_ancestry(&[2], 0, |node| Ok(vec![*node]), |_| Ok(None))
            .unwrap()
    );
    assert!(windows_bridge::guard::hit_ancestry(
        &[2],
        0,
        |node| Ok(vec![*node]),
        |node| Ok(Some(node + 1))
    )
    .unwrap());
}

const WINDOW: Bounds = Bounds {
    x: -1000.0,
    y: 20.0,
    width: 800.0,
    height: 600.0,
};
const CONTROL: Bounds = Bounds {
    x: -900.0,
    y: 70.0,
    width: 100.0,
    height: 40.0,
};

fn unavailable() -> ProtocolError {
    ProtocolError::new("UIA target vanished", ErrorCode::StaleRef)
}

/// Centre of `bounds`, rounded like `coordinate_fallback`'s start point.
fn centre(bounds: Bounds) -> (f64, f64) {
    (
        (bounds.x + bounds.width / 2.0).round(),
        (bounds.y + bounds.height / 2.0).round(),
    )
}

/// Admit `target` as production does, then deliver its centre once through `deliver_path`.
fn deliver_to_target<T>(
    expected: &[i32],
    target: LiveTarget,
    hit: impl FnMut(f64, f64) -> Result<bool, ProtocolError>,
    mutate: impl FnOnce() -> Result<T, ProtocolError>,
) -> Result<T, ProtocolError> {
    validate_live_target(expected, WINDOW, &target)?;
    deliver_path(
        WINDOW,
        Some(target.bounds),
        &[centre(target.bounds)],
        hit,
        mutate,
    )
}

fn live(runtime_id: i32, bounds: Bounds) -> LiveTarget {
    LiveTarget {
        runtime_id: vec![runtime_id],
        bounds,
    }
}

#[test]
fn failed_hit_test_delivers_no_input() {
    let deliveries = Cell::new(0);
    let result = deliver_to_target(
        &[42],
        live(42, CONTROL),
        |_, _| Err(unavailable()),
        || {
            deliveries.set(deliveries.get() + 1);
            Ok(())
        },
    );
    assert_eq!(result.unwrap_err().code, ErrorCode::StaleRef);
    assert_eq!(deliveries.get(), 0);
}

#[test]
fn occluded_target_delivers_no_input() {
    let deliveries = Cell::new(0);
    let result = deliver_to_target(
        &[42],
        live(42, CONTROL),
        |_, _| Ok(false),
        || {
            deliveries.set(deliveries.get() + 1);
            Ok(())
        },
    );
    assert_eq!(result.unwrap_err().code, ErrorCode::OccludedTarget);
    assert_eq!(deliveries.get(), 0);
}

#[test]
fn reused_automation_id_does_not_replace_runtime_identity() {
    let result: Result<(), _> = deliver_to_target(
        &[42],
        live(99, CONTROL),
        |_, _| Ok(true),
        || panic!("stale identity delivered input"),
    );
    assert_eq!(result.unwrap_err().code, ErrorCode::StaleRef);
    let empty: Result<(), _> = deliver_to_target(
        &[],
        LiveTarget {
            runtime_id: vec![],
            bounds: CONTROL,
        },
        |_, _| Ok(true),
        || panic!("empty expected identity delivered input"),
    );
    assert_eq!(empty.unwrap_err().code, ErrorCode::StaleRef);
}

#[test]
fn invalid_or_outside_bounds_deliver_no_input() {
    for bounds in [
        Bounds {
            width: 0.0,
            ..CONTROL
        },
        Bounds {
            x: f64::NAN,
            ..CONTROL
        },
        Bounds {
            x: -1200.0,
            ..CONTROL
        },
        Bounds {
            width: f64::INFINITY,
            ..CONTROL
        },
    ] {
        let result: Result<(), _> = deliver_to_target(
            &[42],
            live(42, bounds),
            |_, _| Ok(true),
            || panic!("invalid geometry delivered input"),
        );
        assert_eq!(result.unwrap_err().code, ErrorCode::CoordinateBlocked);
    }
}

#[test]
fn layout_shift_uses_current_negative_origin_bounds_once() {
    let deliveries = Cell::new(0);
    let point = deliver_to_target(
        &[42],
        live(42, CONTROL),
        |x, y| {
            assert_eq!((x, y), (-850.0, 90.0));
            Ok(true)
        },
        || {
            deliveries.set(deliveries.get() + 1);
            Ok(centre(CONTROL))
        },
    )
    .unwrap();
    assert_eq!(point, (-850.0, 90.0));
    assert_eq!(deliveries.get(), 1);
}

#[test]
fn point_from_stale_bounds_is_refused_against_the_current_target() {
    let moved = Bounds {
        x: -500.0,
        ..CONTROL
    };
    let result: Result<(), _> = deliver_path(
        WINDOW,
        Some(moved),
        &[centre(CONTROL)],
        |_, _| Ok(true),
        || panic!("stale point delivered input"),
    );
    assert_eq!(result.unwrap_err().code, ErrorCode::CoordinateBlocked);
}

#[test]
fn uncertain_delivery_is_never_replayed() {
    let deliveries = Cell::new(0);
    let result: Result<(), _> = deliver_to_target(
        &[42],
        live(42, CONTROL),
        |_, _| Ok(true),
        || {
            deliveries.set(deliveries.get() + 1);
            Err(ProtocolError::uncertain(
                "partial OS input",
                ErrorCode::InternalError,
            ))
        },
    );
    assert!(result.unwrap_err().outcome_uncertain());
    assert_eq!(deliveries.get(), 1);
}

#[test]
fn uncertain_if_and_observe_after_delivery_preserve_existing_uncertainty() {
    let plain = ProtocolError::new("plain", ErrorCode::CaptureFailed);
    let unchanged = windows_bridge::guard::uncertain_if(false, plain);
    assert!(!unchanged.outcome_uncertain());
    assert_eq!(unchanged.message, "plain");

    let upgraded = windows_bridge::guard::uncertain_if(true, unchanged);
    assert!(upgraded.outcome_uncertain());
    assert_eq!(upgraded.message, "plain");

    let already = ProtocolError::uncertain("original uncertain", ErrorCode::InternalError);
    let kept = windows_bridge::guard::uncertain_if(true, already.clone());
    assert!(kept.outcome_uncertain());
    assert_eq!(kept.message, "original uncertain");

    let observed: Result<(), ProtocolError> =
        windows_bridge::guard::observe_after_delivery(|| Err(already));
    let observed_err = observed.unwrap_err();
    assert!(observed_err.outcome_uncertain());
    assert_eq!(observed_err.message, "original uncertain");
}

#[test]
fn bounds_validate_path_and_hit_ancestry_edge_cases() {
    assert!(WINDOW.valid());
    assert!(WINDOW.contains(-1000.0, 20.0));
    assert!(!WINDOW.contains(-200.0, 20.0));
    assert!(!WINDOW.contains(-1000.0, 620.0));
    assert!(!WINDOW.contains(f64::NAN, 20.0));
    assert!(!(Bounds {
        x: f64::MAX,
        y: 0.0,
        width: f64::MAX,
        height: 1.0,
    })
    .valid());

    assert_eq!(
        windows_bridge::guard::validate_path(WINDOW, None, &[], |_, _| Ok(true))
            .unwrap_err()
            .code,
        ErrorCode::CoordinateBlocked
    );
    assert_eq!(
        windows_bridge::guard::validate_path(WINDOW, None, &[(-950.5, 50.0)], |_, _| Ok(true))
            .unwrap_err()
            .code,
        ErrorCode::CoordinateBlocked
    );
    assert_eq!(
        windows_bridge::guard::validate_path(WINDOW, Some(CONTROL), &[(-950.0, 50.0)], |_, _| Ok(
            true
        ),)
        .unwrap_err()
        .code,
        ErrorCode::CoordinateBlocked
    );

    assert_eq!(
        windows_bridge::guard::hit_ancestry(&[], 0, |n| Ok(vec![*n]), |_| Ok(None))
            .unwrap_err()
            .code,
        ErrorCode::StaleRef
    );
    assert_eq!(
        windows_bridge::guard::hit_ancestry(&[2], 0, |_| Ok(vec![]), |_| Ok(None))
            .unwrap_err()
            .code,
        ErrorCode::StaleRef
    );
    assert!(
        !windows_bridge::guard::hit_ancestry(&[999], 0, |n| Ok(vec![*n]), |n| Ok(Some(n + 1)),)
            .unwrap()
    );
}
