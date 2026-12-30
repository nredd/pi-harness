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
fn a_failed_focus_call_or_read_back_is_a_plain_refusal() {
    use windows_bridge::guard::deliver_focus;
    let after = |code| ProtocolError::uncertain("unavailable", code);
    for (code, expected) in [
        (ErrorCode::InternalError, ErrorCode::FocusNotAcquired),
        (ErrorCode::RootStale, ErrorCode::RootStale),
    ] {
        let set_failed =
            deliver_focus(|| Err(after(code)), || panic!("read after failed SetFocus"));
        let read_failed = deliver_focus(|| Ok(()), || Err(after(code)));
        for error in [set_failed.unwrap_err(), read_failed.unwrap_err()] {
            assert_eq!(error.code, expected);
            assert!(!error.outcome_uncertain());
        }
    }
}

#[test]
fn focus_read_back_elsewhere_is_a_plain_refusal() {
    use windows_bridge::guard::deliver_focus;
    let error = deliver_focus(|| Ok(()), || Ok(false)).unwrap_err();
    assert_eq!(error.code, ErrorCode::FocusNotAcquired);
    assert!(!error.outcome_uncertain());
    assert!(deliver_focus(|| Ok(()), || Ok(true)).is_ok());
}

#[test]
fn text_controls_refuse_read_only_signals_and_failed_queries() {
    use windows_bridge::guard::{document_editable, writable_signals};
    type Value = Result<Option<bool>, ProtocolError>;
    type Text = Result<Option<Option<bool>>, ProtocolError>;
    let failed = || ProtocolError::new("query failed", ErrorCode::InternalError);
    let check = |value: fn() -> Value, text: fn() -> Text, edit: bool, document: bool| {
        assert_eq!(writable_signals(value(), text()).unwrap().is_some(), edit);
        assert_eq!(
            document_editable(true, true, value(), text()).unwrap(),
            document
        );
        assert!(!document_editable(false, true, value(), text()).unwrap());
        assert!(!document_editable(true, false, value(), text()).unwrap());
    };
    // Writable: no signal refuses. A Document also needs at least one signal.
    check(|| Ok(None), || Ok(None), true, false);
    check(|| Ok(Some(false)), || Ok(None), true, true);
    check(|| Ok(None), || Ok(Some(None)), true, true);
    check(|| Ok(None), || Ok(Some(Some(false))), true, true);
    // Either signal saying read-only wins.
    check(|| Ok(Some(true)), || Ok(Some(Some(false))), false, false);
    check(|| Ok(Some(false)), || Ok(Some(Some(true))), false, false);
    // A failed query refuses, whatever the other says.
    for (value, text) in [
        (Err(failed()), Ok(None)),
        (Ok(Some(false)), Err(failed())),
        (Ok(Some(true)), Err(failed())),
    ] {
        assert!(writable_signals(value, text).unwrap().is_none());
    }
    let read_only = writable_signals(Err(failed()), Ok(Some(Some(true))));
    assert!(read_only.unwrap().is_none());
}

/// A passed request deadline is not evidence about the control or its focus, so no
/// step that turns failures into its own refusal may replace it.
#[test]
fn guard_rewriters_pass_a_deadline_refusal_on_unchanged() {
    use windows_bridge::guard::{
        already_focused, deliver_focus, document_editable, focus_refusal, writable_signals,
    };
    let refusal = || windows_bridge::deadline::within(|| true, windows_bridge::deadline::check);
    let deadline = refusal().unwrap_err();
    let reworded = |code| ProtocolError::new("x", code).rewrite(|_| Ok::<_, ProtocolError>(()));
    assert!(reworded(ErrorCode::InputDeadlineExpired).is_err());
    assert!(reworded(ErrorCode::RootStale).is_ok());
    let failed = || ProtocolError::new("query failed", ErrorCode::InternalError);
    let passed_on = |result: ProtocolError| assert_eq!(result, deadline);

    passed_on(deliver_focus(|| Err(deadline.clone()), || panic!("read back")).unwrap_err());
    // After `SetFocus` the read-back's refusal keeps its code and adds that focus may have moved.
    let read_back = deliver_focus(|| Ok(()), || Err(deadline.clone())).unwrap_err();
    assert_eq!(read_back.code, ErrorCode::InputDeadlineExpired);
    assert_eq!(
        read_back.message,
        "The request deadline passed; no input was posted, though focus may have moved"
    );
    assert!(!read_back.outcome_uncertain());
    passed_on(focus_refusal(deadline.clone()));
    // The probe's refusal ends it: no further read decides whether to move focus.
    passed_on(already_focused(Err(deadline.clone()), || panic!("leaf read")).unwrap_err());
    passed_on(already_focused(Err(failed()), || Err(deadline.clone())).unwrap_err());
    for (value, text) in [
        (Err(deadline.clone()), Ok(None)),
        (Ok(Some(false)), Err(deadline.clone())),
        (Err(failed()), Err(deadline.clone())),
    ] {
        passed_on(writable_signals(value.clone(), text.clone()).unwrap_err());
        passed_on(document_editable(true, true, value, text).unwrap_err());
    }
}

#[test]
fn a_hit_test_and_a_default_action_read_are_not_started_past_the_deadline() {
    use windows_bridge::guard::{has_default_action, hit_ancestry};
    let reads = Cell::new(0);
    let element = || {
        reads.set(reads.get() + 1);
        Ok(0)
    };
    let action = |name: &str| {
        reads.set(reads.get() + 1);
        Ok(name.to_owned())
    };
    let hit = || hit_ancestry(&[0], element, |node| Ok(vec![*node]), |_| Ok(None));
    let (refused_hit, refused_press) = windows_bridge::deadline::within(
        || true,
        || (hit(), has_default_action(|| action("Press"))),
    );
    for refused in [refused_hit, refused_press] {
        let error = refused.unwrap_err();
        assert_eq!(error.code, ErrorCode::InputDeadlineExpired);
        assert!(!error.outcome_uncertain());
    }
    assert_eq!(reads.get(), 0);
    // With time left each read is made once and decides.
    assert!(hit().unwrap());
    assert!(has_default_action(|| action("Press")).unwrap());
    assert!(!has_default_action(|| action("  ")).unwrap());
    assert_eq!(reads.get(), 3);
    for failed in [
        hit_ancestry(
            &[0],
            || Err(unavailable()),
            |node: &i32| Ok(vec![*node]),
            |_| Ok(None),
        ),
        has_default_action(|| Err(unavailable())),
    ] {
        assert_eq!(failed, Err(unavailable()));
    }
}

/// Both walks ask a provider once or more per level, so each level is gated on the
/// request deadline, and the focus refusals built from a walk keep that refusal plain.
#[test]
fn ancestry_walks_stop_at_the_request_deadline() {
    use windows_bridge::guard::{
        deliver_focus, focus_ancestry, focus_refusal, hit_ancestry, Keyboard,
    };
    for levels in [0, 2] {
        let asked = std::rc::Rc::new(Cell::new(0));
        let clock = asked.clone();
        let identity = |node: &i32| {
            asked.set(asked.get() + 1);
            Ok(vec![*node])
        };
        let (hit, focus) = windows_bridge::deadline::within(
            move || clock.get() >= levels,
            || {
                let hit =
                    hit_ancestry(&[99], || Ok(5), identity, |node| Ok(Some(node - 1))).unwrap_err();
                assert_eq!(asked.replace(0), levels);
                let focus = focus_ancestry(
                    &[99],
                    &[0],
                    5,
                    Keyboard::Text,
                    identity,
                    |node| Ok(Some(node - 1)),
                    |_| Ok(true),
                )
                .unwrap_err();
                assert_eq!(asked.get(), levels);
                (hit, focus)
            },
        );
        let after_focus = deliver_focus(|| Ok(()), || Err(focus.clone())).unwrap_err();
        for error in [hit, focus_refusal(focus), after_focus] {
            assert_eq!(error.code, ErrorCode::InputDeadlineExpired);
            assert!(!error.outcome_uncertain());
        }
    }
}

#[test]
fn keyboard_receiver_must_be_inside_the_target_and_editable_for_text() {
    use windows_bridge::guard::{admit_receiver, Keyboard, Receiver};
    for input in [Keyboard::Keys, Keyboard::Text, Keyboard::Replace] {
        let outside = admit_receiver(Receiver::Outside, input).unwrap_err();
        assert_eq!(outside.code, ErrorCode::FocusNotAcquired);
        assert!(!outside.outcome_uncertain());
        assert!(admit_receiver(Receiver::Editable, input).is_ok());
    }
    assert!(admit_receiver(Receiver::Other, Keyboard::Keys).is_ok());
    for input in [Keyboard::Text, Keyboard::Replace] {
        let error = admit_receiver(Receiver::Other, input).unwrap_err();
        assert_eq!(error.code, ErrorCode::TargetNotEditable);
        assert!(!error.outcome_uncertain());
    }
}

#[test]
fn only_keyboard_actions_parse_and_only_set_text_stays_on_its_target() {
    use windows_bridge::guard::Keyboard;
    for (action, input, follows) in [
        ("keypress", Keyboard::Keys, true),
        ("typeText", Keyboard::Text, true),
        ("setText", Keyboard::Replace, false),
    ] {
        assert_eq!(Keyboard::parse(action), Some(input));
        assert_eq!(input.follows_focus(), follows, "{action}");
    }
    assert_eq!(Keyboard::parse("click"), None);
}

/// Walk a scripted tree where node `n` has parent `n - 1` down to the root `0`.
fn ancestry_for(
    input: windows_bridge::guard::Keyboard,
    target: i32,
    focused: i32,
    foreign: Option<i32>,
) -> Result<bool, ProtocolError> {
    windows_bridge::guard::focus_ancestry(
        &[target],
        &[0],
        focused,
        input,
        |node| Ok(vec![*node]),
        |node| Ok((*node > 0).then(|| node - 1)),
        |node| Ok(foreign != Some(*node)),
    )
}

/// `keypress` admission, which accepts descendants.
fn ancestry(target: i32, focused: i32, foreign: Option<i32>) -> Result<bool, ProtocolError> {
    ancestry_for(
        windows_bridge::guard::Keyboard::Keys,
        target,
        focused,
        foreign,
    )
}

#[test]
fn set_text_needs_the_target_itself_focused_not_an_inner_edit() {
    use windows_bridge::guard::{admit_receiver, Keyboard, Receiver};
    // Outer edit 2 holds inner edit 3, which has focus: typed text and keys may go
    // there, but `setText` would select all in the inner edit.
    for (input, focused, admitted) in [
        (Keyboard::Text, 3, true),
        (Keyboard::Keys, 3, true),
        (Keyboard::Replace, 3, false),
        (Keyboard::Replace, 2, true),
    ] {
        let inside = ancestry_for(input, 2, focused, None).unwrap();
        assert_eq!(inside, admitted, "{input:?} on {focused}");
        let receiver = if inside {
            Receiver::Editable
        } else {
            Receiver::Outside
        };
        assert_eq!(admit_receiver(receiver, input).is_ok(), admitted);
    }
}

#[test]
fn focus_is_accepted_only_on_the_target_or_below_it_in_the_same_window() {
    assert!(ancestry(3, 3, None).unwrap(), "the target itself");
    assert!(ancestry(2, 5, None).unwrap(), "a descendant");
    assert!(
        ancestry(0, 4, None).unwrap(),
        "anything inside the window root"
    );
    assert!(!ancestry(3, 2, None).unwrap(), "an ancestor of the target");
    assert!(!ancestry(9, 4, None).unwrap(), "an unrelated subtree");
    for foreign in [5, 3, 1, 0] {
        assert!(
            !ancestry(2, 5, Some(foreign)).unwrap(),
            "node {foreign} belongs to another window"
        );
    }
    assert!(
        !ancestry(0, 64, None).unwrap(),
        "a walk deeper than the bound"
    );
    let detached = windows_bridge::guard::focus_ancestry(
        &[1],
        &[0],
        1,
        windows_bridge::guard::Keyboard::Keys,
        |node| Ok(vec![*node]),
        |_| Ok(None),
        |_| Ok(true),
    );
    assert!(!detached.unwrap(), "never reaches the admitted window");
}

#[test]
fn focus_walk_query_failures_and_empty_identities_refuse() {
    use windows_bridge::guard::focus_ancestry;
    for (target, root) in [(vec![], vec![0]), (vec![1], vec![])] {
        let error = focus_ancestry(
            &target,
            &root,
            1,
            windows_bridge::guard::Keyboard::Keys,
            |node| Ok(vec![*node]),
            |_| Ok(None),
            |_| Ok(true),
        )
        .unwrap_err();
        assert_eq!(error.code, ErrorCode::StaleRef);
    }
    for failing in 0..3 {
        let fail = |step: i32| (step != failing).then_some(()).ok_or_else(unavailable);
        let result = focus_ancestry(
            &[1],
            &[0],
            1,
            windows_bridge::guard::Keyboard::Keys,
            |node| fail(0).map(|()| vec![*node]),
            |node| fail(1).map(|()| Some(node - 1)),
            |_| fail(2).map(|()| true),
        );
        assert!(result.is_err(), "query {failing}");
    }
}

#[test]
fn failed_hit_identity_never_uses_a_later_ancestor_as_evidence() {
    for failed_at in [0, 1] {
        let visited = Cell::new(0);
        let result = windows_bridge::guard::hit_ancestry(
            &[2],
            || Ok(0),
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
    assert!(!windows_bridge::guard::hit_ancestry(
        &[2],
        || Ok(0),
        |node| Ok(vec![*node]),
        |_| Ok(None)
    )
    .unwrap());
    assert!(windows_bridge::guard::hit_ancestry(
        &[2],
        || Ok(0),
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
fn a_hit_element_without_an_identity_is_judged_by_its_ancestors() {
    let ids = |chain: &'static [&'static [i32]]| {
        windows_bridge::guard::hit_ancestry(
            &[2],
            || Ok(0_usize),
            |node| Ok(chain[*node].to_vec()),
            |node| Ok((*node + 1 < chain.len()).then_some(*node + 1)),
        )
    };
    assert!(ids(&[&[], &[2]]).unwrap());
    assert!(!ids(&[&[], &[3]]).unwrap());
    // Only the hit element itself may lack one, never an ancestor on the way.
    assert_eq!(
        ids(&[&[], &[], &[2]]).unwrap_err().code,
        ErrorCode::StaleRef
    );
    assert_eq!(
        ids(&[&[1], &[], &[2]]).unwrap_err().code,
        ErrorCode::StaleRef
    );
}

#[test]
fn only_the_window_being_moved_or_sized_counts_as_moving() {
    use windows_bridge::guard::{moving_or_sizing, GUI_MOVE_SIZE_FLAG};
    assert!(moving_or_sizing(7, GUI_MOVE_SIZE_FLAG | 0x01, 7));
    assert!(
        !moving_or_sizing(7, GUI_MOVE_SIZE_FLAG, 8),
        "another window"
    );
    assert!(!moving_or_sizing(7, 0x04, 7), "no move or size loop");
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
        windows_bridge::guard::hit_ancestry(&[], || Ok(0), |n| Ok(vec![*n]), |_| Ok(None))
            .unwrap_err()
            .code,
        ErrorCode::StaleRef
    );
    assert_eq!(
        windows_bridge::guard::hit_ancestry(&[2], || Ok(0), |_| Ok(vec![]), |_| Ok(None))
            .unwrap_err()
            .code,
        ErrorCode::StaleRef
    );
    assert!(!windows_bridge::guard::hit_ancestry(
        &[999],
        || Ok(0),
        |n| Ok(vec![*n]),
        |n| Ok(Some(n + 1)),
    )
    .unwrap());
}

#[test]
fn the_focused_window_must_be_identified_inside_the_foreground_target() {
    use windows_bridge::guard::{focused_window, FocusedWindow, GuiThread};
    // Windows 1 (target) and 11 (its child) belong to process 40, child 12 to process
    // 41; 2 is another top-level window; 13 has no readable owner.
    let read = |foreground, gui: Option<(isize, isize)>| {
        focused_window(
            1,
            foreground,
            gui.map(|(focus, active)| GuiThread {
                focus,
                active,
                flags: 0,
            }),
            |window| if window == 2 { 2 } else { 1 },
            |window| match window {
                1 | 11 => Some(40),
                12 => Some(41),
                _ => None,
            },
        )
    };
    assert_eq!(
        read(1, Some((11, 1))),
        Some(FocusedWindow {
            window: 11,
            pid: 40,
            in_menu: false
        })
    );
    assert_eq!(
        read(1, Some((12, 1))),
        Some(FocusedWindow {
            window: 12,
            pid: 41,
            in_menu: false
        })
    );
    // A classic console reports no focus window: its own window is the active one, and
    // Win32 names the attached client as its owner.
    assert_eq!(
        read(1, Some((0, 1))),
        Some(FocusedWindow {
            window: 1,
            pid: 40,
            in_menu: false
        })
    );
    for (foreground, gui) in [
        (1, None),
        (1, Some((0, 0))),
        (1, Some((2, 1))),
        (1, Some((0, 2))),
        (1, Some((13, 1))),
        (2, Some((11, 1))),
        (0, Some((11, 1))),
    ] {
        assert_eq!(read(foreground, gui), None, "{foreground} {gui:?}");
    }
}

#[test]
fn a_later_unit_needs_the_same_focused_process() {
    use windows_bridge::guard::{unit_owner, FocusedWindow, Keyboard};
    let name = |pid| (pid == 40).then(|| "safe.exe".to_owned());
    let window = |pid| {
        Some(FocusedWindow {
            window: 11,
            pid,
            in_menu: false,
        })
    };
    let unit = |verified, current| unit_owner(verified, Keyboard::Text, current, name);
    assert_eq!(unit(40, window(40)).unwrap(), [Some("safe.exe".to_owned())]);
    // An unreadable executable stays unidentified, which the blocklist refuses.
    assert_eq!(unit(41, window(41)).unwrap(), [None]);
    for current in [None, window(41)] {
        let error = unit_owner(40, Keyboard::Keys, current, |_| {
            panic!("read a refused owner")
        })
        .unwrap_err();
        assert_eq!(error.code, ErrorCode::FocusNotAcquired);
        assert!(!error.outcome_uncertain());
    }
}

#[test]
fn an_open_menu_refuses_text_and_lets_keypress_through() {
    use windows_bridge::guard::{focused_window, GuiThread};
    use windows_bridge::guard::{unit_owner, Keyboard};
    // Focus stays on the edit (11) while its window's thread runs a menu loop.
    let read = |flags| {
        let gui = GuiThread {
            focus: 11,
            active: 1,
            flags,
        };
        focused_window(1, 1, Some(gui), |_| 1, |_| Some(40))
    };
    // Move/size and caret blinking are not menu mode.
    assert!(!read(0x01 | 0x02).unwrap().in_menu);
    for flag in [0x04, 0x08, 0x10] {
        let window = read(flag).unwrap();
        assert!(window.in_menu, "{flag:#x}");
        for input in [Keyboard::Text, Keyboard::Replace] {
            for error in [
                window.admit(input).unwrap_err(),
                unit_owner(40, input, Some(window), |_| panic!("read a refused owner"))
                    .unwrap_err(),
            ] {
                assert_eq!(error.code, ErrorCode::FocusNotAcquired);
                assert!(!error.outcome_uncertain());
            }
        }
        assert_eq!(window.admit(Keyboard::Keys).unwrap(), 40);
        assert!(unit_owner(40, Keyboard::Keys, Some(window), |_| None).is_ok());
    }
}

#[test]
fn failed_focus_queries_before_input() {
    use windows_bridge::guard::{already_focused, focus_refusal, leaf_control};
    let error = |code| ProtocolError::new("query failed", code);
    let unread = || panic!("read the target's children");
    assert!(already_focused(Ok(true), unread).unwrap());
    assert!(!already_focused(Ok(false), unread).unwrap());
    assert_eq!(
        already_focused(Err(error(ErrorCode::RootStale)), unread)
            .unwrap_err()
            .code,
        ErrorCode::RootStale
    );
    // Window root 0 holds container 1, which holds edit 2; edit 3 is empty. The edit 2
    // has focus, and the probe of it fails: only a leaf target may move focus.
    let children = |node: i32| matches!(node, 0 | 1);
    for (target, moves) in [(0, false), (1, false), (2, true), (3, true)] {
        let mut focus = 2;
        let outcome = already_focused(Err(error(ErrorCode::InternalError)), || {
            leaf_control(&[target], &[0], || Ok(children(target)))
        })
        .map(|inside| {
            if !inside {
                focus = target;
            }
        });
        assert_eq!(outcome.is_ok(), moves, "target {target}");
        assert_eq!(focus, if moves { target } else { 2 });
        if let Err(refusal) = outcome {
            assert_eq!(refusal.code, ErrorCode::FocusNotAcquired);
            assert!(!refusal.outcome_uncertain());
        }
    }
    // The window root refuses even without children, and so does an unreadable target.
    assert!(!leaf_control(&[0], &[0], unread).unwrap());
    let refusal = already_focused(Err(error(ErrorCode::InternalError)), || {
        Err(error(ErrorCode::StaleRef))
    })
    .unwrap_err();
    assert_eq!(refusal.code, ErrorCode::FocusNotAcquired);
    for (from, to) in [
        (ErrorCode::InternalError, ErrorCode::FocusNotAcquired),
        (ErrorCode::StaleRef, ErrorCode::FocusNotAcquired),
        (ErrorCode::RootStale, ErrorCode::RootStale),
    ] {
        let refusal = focus_refusal(error(from));
        assert_eq!(refusal.code, to);
        assert!(!refusal.outcome_uncertain());
    }
}

#[test]
fn only_a_read_only_value_refuses_a_value_write() {
    use windows_bridge::guard::admit_value_write;
    assert!(admit_value_write(false).is_ok());
    let error = admit_value_write(true).unwrap_err();
    assert_eq!(error.code, ErrorCode::TargetNotEditable);
    assert!(!error.outcome_uncertain());
}

use windows_bridge::guard::{
    focus_ancestry, focus_stays_within, owned_popup, pointer_lands_on_window, popups_admitted,
    root_kind, DrawnPopup, Keyboard, PopupPlace, TopLevel, WS_CAPTION_STYLE, WS_EX_CLICK_THROUGH,
    WS_EX_DLGMODALFRAME, WS_POPUP_STYLE,
};
use windows_bridge::window::WindowInstance;

/// The admitted frame window of a hosted app, as `ApplicationFrameHost` owns one.
const FRAME: isize = 10;
const FRAME_PID: u32 = 1;
/// The process of the window with keyboard focus inside the frame.
const CONTENT_PID: u32 = 2;
/// A third process, of neither the frame nor its content.
const OTHER_PID: u32 = 3;

fn top_level(owner: isize, pid: u32) -> Option<TopLevel> {
    Some(TopLevel {
        owner,
        pid,
        style: WS_POPUP_STYLE,
        ex_style: 0,
        dialog: false,
    })
}

/// `owned_popup` for `window` over scripted `windows`, `FRAME` among them.
fn popup_of_frame(window: isize, windows: &[(isize, Option<TopLevel>)]) -> bool {
    let frame = (
        FRAME,
        Some(TopLevel {
            owner: 0,
            pid: FRAME_PID,
            style: WS_CAPTION_STYLE,
            ex_style: 0,
            dialog: false,
        }),
    );
    let read = |handle| {
        windows
            .iter()
            .chain([&frame])
            .find(|(known, _)| *known == handle)
            .and_then(|(_, facts)| *facts)
    };
    owned_popup(FRAME, window, || Some(CONTENT_PID), read)
}

#[test]
fn a_popup_of_the_window_or_its_content_process_is_part_of_it() {
    assert!(popup_of_frame(20, &[(20, top_level(FRAME, CONTENT_PID))]));
    assert!(popup_of_frame(20, &[(20, top_level(FRAME, FRAME_PID))]));
    // A submenu is owned by the menu that opened it.
    let submenu = [
        (21, top_level(20, CONTENT_PID)),
        (20, top_level(FRAME, CONTENT_PID)),
    ];
    assert!(popup_of_frame(21, &submenu));
}

#[test]
fn a_window_that_only_names_the_window_as_owner_is_not_its_popup() {
    // Any process may name another process's window as its owner.
    assert!(!popup_of_frame(20, &[(20, top_level(FRAME, OTHER_PID))]));
    // Nor may a same-process popup come through another process's popup.
    let through_other = [
        (21, top_level(20, CONTENT_PID)),
        (20, top_level(FRAME, OTHER_PID)),
    ];
    assert!(!popup_of_frame(21, &through_other));
}

#[test]
fn an_owner_chain_that_never_reaches_the_window_is_not_its_popup() {
    assert!(!popup_of_frame(20, &[(20, top_level(0, CONTENT_PID))]));
    let elsewhere = [
        (20, top_level(30, CONTENT_PID)),
        (30, top_level(0, CONTENT_PID)),
    ];
    assert!(!popup_of_frame(20, &elsewhere));
    let cycle = [
        (20, top_level(21, CONTENT_PID)),
        (21, top_level(20, CONTENT_PID)),
    ];
    assert!(!popup_of_frame(20, &cycle));
    // Unread windows, the window itself and no window are never popups.
    assert!(!popup_of_frame(20, &[(20, None)]));
    assert!(!popup_of_frame(FRAME, &[]));
    assert!(!popup_of_frame(0, &[]));
    assert!(!owned_popup(
        FRAME,
        20,
        || Some(CONTENT_PID),
        |handle| (handle == 20)
            .then(|| top_level(FRAME, CONTENT_PID))
            .flatten(),
    ));
}

#[test]
fn a_dialog_or_a_child_window_is_not_a_popup() {
    let styled = |style| {
        Some(TopLevel {
            owner: FRAME,
            pid: CONTENT_PID,
            style,
            ex_style: 0,
            dialog: false,
        })
    };
    for style in [WS_POPUP_STYLE | WS_CAPTION_STYLE, 0, 0x4000_0000] {
        assert!(!popup_of_frame(20, &[(20, styled(style))]), "{style:#x}");
    }
    // A bordered popup, as a menu is drawn, has only one of the caption bits.
    assert!(popup_of_frame(
        20,
        &[(20, styled(WS_POPUP_STYLE | 0x0080_0000))]
    ));
    // Nothing opened by a dialog is part of the window behind it.
    let dialog = [
        (21, top_level(20, CONTENT_PID)),
        (20, styled(WS_POPUP_STYLE | WS_CAPTION_STYLE)),
    ];
    assert!(!popup_of_frame(21, &dialog));
    // A dialog without a title bar is still a dialog.
    let captionless = Some(TopLevel {
        owner: FRAME,
        pid: CONTENT_PID,
        style: WS_POPUP_STYLE,
        ex_style: 0,
        dialog: true,
    });
    assert!(!popup_of_frame(20, &[(20, captionless)]));
    assert!(!popup_of_frame(
        21,
        &[(21, top_level(20, CONTENT_PID)), (20, captionless)]
    ));
}

/// Popup 20 as drawn: 4x1 pixels at (100, 50), of which the middle two are painted.
fn drawn_popup() -> DrawnPopup {
    DrawnPopup {
        place: PopupPlace {
            hwnd: 20,
            instance: WindowInstance {
                pid: 2,
                process_started: 3,
                token: 4,
            },
            rect: (100, 50, 4, 1),
        },
        painted: vec![0b0110],
    }
}

#[test]
fn pointer_input_lands_on_a_popup_only_where_the_look_drew_it() {
    let drawn = [drawn_popup()];
    let place = drawn[0].place;
    let lands = |at_point, point, live: Option<PopupPlace>| {
        pointer_lands_on_window(FRAME, at_point, point, &drawn, |_| live)
    };
    assert!(lands(FRAME, (0, 0), None));
    // A popup over a point the image showed as the window.
    assert!(lands(FRAME, (100, 50), None));
    // The popup painted at the point closed: not what was beneath it either.
    assert!(!lands(FRAME, (101, 50), None));
    assert!(!lands(FRAME, (101, 50), Some(place)));
    assert!(lands(20, (101, 50), Some(place)));
    // Opened after the image, or left out of it.
    assert!(!lands(21, (101, 50), Some(place)));
    // The margin the image left out, and points beside the popup.
    for point in [
        (100, 50),
        (103, 50),
        (99, 50),
        (104, 50),
        (101, 49),
        (101, 51),
    ] {
        assert!(!lands(20, point, Some(place)), "{point:?}");
    }
    // Closed, moved, resized, or the handle reused for another window.
    let mut moved = place;
    moved.rect.0 += 1;
    let mut replaced = place;
    replaced.instance.token += 1;
    for live in [None, Some(moved), Some(replaced)] {
        assert!(!lands(20, (101, 50), live), "{live:?}");
    }
    // A popup the capture could not list or render is not drawn: only the window takes input.
    let undrawn = |at_point| pointer_lands_on_window(FRAME, at_point, (101, 50), &[], |_| None);
    assert!(undrawn(FRAME));
    assert!(!undrawn(20));
}

#[test]
fn a_window_with_an_owner_is_a_dialog_by_class_or_frame_and_else_a_popover() {
    for (class, ex_style, owned, kind) in [
        ("#32768", WS_EX_DLGMODALFRAME, true, "menu"),
        ("#32768", 0, false, "menu"),
        ("#32770", 0, true, "dialog"),
        ("#32770", 0, false, "dialog"),
        ("Form", WS_EX_DLGMODALFRAME, true, "dialog"),
        ("Form", 0, true, "popover"),
        // A main window keeps its kind, whatever its frame.
        ("Form", WS_EX_DLGMODALFRAME, false, "window"),
        ("Form", 0, false, "window"),
    ] {
        // The literal is what the helper writes into the root and its client reads.
        let listed = serde_json::json!(root_kind(class, ex_style, owned));
        assert_eq!(listed, kind, "{class} {owned}");
    }
}

#[test]
fn the_topmost_painted_popup_decides_where_popups_overlap() {
    // A submenu, handle 21, drawn over the middle pixel at (101, 50) of its menu, handle 20.
    let mut submenu = drawn_popup();
    submenu.place.hwnd = 21;
    submenu.painted = vec![0b0010];
    let drawn = [drawn_popup(), submenu];
    let lands = |at_point, point, closed: Option<isize>| {
        pointer_lands_on_window(FRAME, at_point, point, &drawn, |handle| {
            let popup = drawn.iter().find(|popup| popup.place.hwnd == handle)?;
            (closed != Some(handle)).then_some(popup.place)
        })
    };
    assert!(lands(21, (101, 50), None));
    // Once the submenu closed, the menu beneath it was never seen at that point.
    assert!(!lands(20, (101, 50), Some(21)));
    assert!(!lands(FRAME, (101, 50), Some(21)));
    // Where the submenu painted nothing, the menu is still the topmost.
    assert!(lands(20, (102, 50), Some(21)));
    assert!(!lands(21, (102, 50), None));
}

#[test]
fn nothing_is_posted_at_a_popup_that_closed_since_the_look() {
    let drawn = [drawn_popup()];
    let posted = Cell::new(false);
    let error = deliver_path(
        Bounds {
            x: 0.0,
            y: 0.0,
            width: 200.0,
            height: 200.0,
        },
        None,
        &[(101.0, 50.0)],
        // The window is what lies at the point now.
        |x, y| {
            if pointer_lands_on_window(FRAME, FRAME, (x as i32, y as i32), &drawn, |_| None) {
                Ok(true)
            } else {
                Err(ProtocolError::new("covered", ErrorCode::OccludedTarget))
            }
        },
        || {
            posted.set(true);
            Ok(())
        },
    )
    .unwrap_err();
    assert_eq!(error.code, ErrorCode::OccludedTarget);
    assert!(!posted.get());
}

#[test]
fn typed_text_reaches_no_popup_by_point() {
    let drawn = [drawn_popup()];
    for action in ["click", "scroll", "drag", "keypress"] {
        assert_eq!(popups_admitted(action, &drawn), drawn, "{action}");
    }
    for action in ["typeText", "setText"] {
        assert!(popups_admitted(action, &drawn).is_empty(), "{action}");
    }
}

#[test]
fn a_hosted_app_without_a_focused_window_keeps_only_the_frame_process() {
    let read = |handle| match handle {
        FRAME => top_level(0, FRAME_PID),
        20 => top_level(FRAME, CONTENT_PID),
        _ => top_level(FRAME, FRAME_PID),
    };
    assert!(!owned_popup(FRAME, 20, || None, read));
    assert!(owned_popup(FRAME, 21, || None, read));
}

/// The path UIA reports from a flyout item to the window: the popup's own native window
/// sits between them, and `keypress` is admitted only while it is that window's popup.
#[test]
fn keyboard_focus_in_a_popup_counts_only_while_the_popup_is_owned() {
    // Elements 3 (item) -> 2 (popup window) -> 1 (window root); only 2 has a window, 20.
    let admitted = |keyboard, popup_pid| {
        focus_ancestry(
            &[1],
            &[1],
            3,
            keyboard,
            |element| Ok(vec![*element]),
            |element| Ok((*element > 1).then(|| element - 1)),
            |element| {
                Ok(focus_stays_within(
                    FRAME,
                    if *element == 2 { 20 } else { 0 },
                    keyboard,
                    |native| native,
                    || Some(CONTENT_PID),
                    |handle| match handle {
                        FRAME => top_level(0, FRAME_PID),
                        _ => top_level(FRAME, popup_pid),
                    },
                ))
            },
        )
        .unwrap()
    };
    assert!(admitted(Keyboard::Keys, CONTENT_PID));
    assert!(!admitted(Keyboard::Keys, OTHER_PID));
    // Text needs the window itself, owned popup or not.
    assert!(!admitted(Keyboard::Text, CONTENT_PID));
}

#[test]
fn a_focused_window_of_the_target_needs_no_ownership_read() {
    for keyboard in [Keyboard::Keys, Keyboard::Text, Keyboard::Replace] {
        for (native, root) in [(0, 0), (30, FRAME)] {
            assert!(focus_stays_within(
                FRAME,
                native,
                keyboard,
                |_| root,
                || panic!("read the focused process"),
                |_| panic!("read a window"),
            ));
        }
    }
}

/// A layered, transparent popup such as a tooltip takes no click, so it is left out of the
/// owned set; either style alone still takes clicks. Another process's popup is out either way.
#[test]
fn a_click_through_popup_is_not_part_of_the_window() {
    let popup = |pid, ex_style| top_level(FRAME, pid).map(|popup| TopLevel { ex_style, ..popup });
    for (ex_style, owned) in [
        (0, true),
        (0x0000_0020, true),
        (0x0008_0000, true),
        (WS_EX_CLICK_THROUGH, false),
        (WS_EX_CLICK_THROUGH | 0x0800_0080, false),
    ] {
        let own = [(20, popup(CONTENT_PID, ex_style))];
        assert_eq!(popup_of_frame(20, &own), owned, "{ex_style:#x}");
        let foreign = [(20, popup(OTHER_PID, ex_style))];
        assert!(!popup_of_frame(20, &foreign), "{ex_style:#x}");
    }
}
