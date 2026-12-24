use windows_bridge::refs::{NativeHandle, RefStore};

// ---------------------------------------------------------------------------
// First ref assertions
// ---------------------------------------------------------------------------

#[test]
fn test_first_window_ref_is_w1() {
    let mut store = RefStore::new();
    let wref = store.insert_window(NativeHandle::new(0x1234), 0);
    assert_eq!(wref.to_string(), "@w1");
}

#[test]
fn test_first_element_ref_is_e1() {
    let mut store = RefStore::new();
    let eref = store.insert_element(NativeHandle::new(0x5678));
    assert_eq!(eref.to_string(), "@e1");
}

// ---------------------------------------------------------------------------
// Refs are state-scoped: independent stores reset counters
// ---------------------------------------------------------------------------

#[test]
fn test_refs_are_state_scoped() {
    let mut store1 = RefStore::new();
    let mut store2 = RefStore::new();

    let w1 = store1.insert_window(NativeHandle::new(1), 0);
    let e1 = store1.insert_element(NativeHandle::new(2));
    let w2 = store2.insert_window(NativeHandle::new(3), 0);
    let e2 = store2.insert_element(NativeHandle::new(4));

    assert_eq!(w1.to_string(), "@w1");
    assert_eq!(e1.to_string(), "@e1");
    // Second store starts fresh at 1
    assert_eq!(w2.to_string(), "@w1");
    assert_eq!(e2.to_string(), "@e1");
}

// ---------------------------------------------------------------------------
// Monotonically increasing refs within the same store
// ---------------------------------------------------------------------------

#[test]
fn test_window_refs_increment() {
    let mut store = RefStore::new();
    let w1 = store.insert_window(NativeHandle::new(10), 0);
    let w2 = store.insert_window(NativeHandle::new(20), 0);
    let w3 = store.insert_window(NativeHandle::new(30), 0);

    assert_eq!(w1.to_string(), "@w1");
    assert_eq!(w2.to_string(), "@w2");
    assert_eq!(w3.to_string(), "@w3");
}

#[test]
fn test_window_refs_are_per_instance_generation() {
    let mut store = RefStore::new();
    let first = store.insert_window(NativeHandle::new(10), 7);
    assert_eq!(store.insert_window(NativeHandle::new(10), 7), first);
    // A replacement reusing the HWND gets a new ref; the old one never denotes it.
    let replacement = store.insert_window(NativeHandle::new(10), 8);
    assert_ne!(replacement, first);
    assert_eq!(store.get_window(&first), Some(NativeHandle::new(10)));
    store.retain_window_refs([replacement.to_string().as_str()]);
    assert_eq!(store.get_window(&first), None);
    assert_eq!(store.insert_window(NativeHandle::new(10), 8), replacement);
}

#[test]
fn test_element_refs_increment() {
    let mut store = RefStore::new();
    let e1 = store.insert_element(NativeHandle::new(100));
    let e2 = store.insert_element(NativeHandle::new(200));

    assert_eq!(e1.to_string(), "@e1");
    assert_eq!(e2.to_string(), "@e2");
}

// ---------------------------------------------------------------------------
// Retrieve stored native handles by ref
// ---------------------------------------------------------------------------

#[test]
fn test_retrieve_window_handle() {
    let mut store = RefStore::new();
    let wref = store.insert_window(NativeHandle::new(0xABCD), 0);
    let retrieved = store.get_window(&wref);
    assert_eq!(retrieved, Some(NativeHandle::new(0xABCD)));
}

#[test]
fn test_retrieve_element_handle() {
    let mut store = RefStore::new();
    let eref = store.insert_element(NativeHandle::new(0xDEAD));
    let retrieved = store.get_element(&eref);
    assert_eq!(retrieved, Some(NativeHandle::new(0xDEAD)));
}

// ---------------------------------------------------------------------------
// Helper lifetimes never share window refs
// ---------------------------------------------------------------------------

#[test]
fn test_default_stores_namespace_window_refs_per_lifetime() {
    // Probabilistic only in the nonce: two stores collide with probability ~2^-32.
    let handle = NativeHandle::new(42);
    let mut first = RefStore::default();
    let mut restarted = RefStore::default();
    let old = first.insert_window(handle, 7);
    let new = restarted.insert_window(handle, 7);

    assert_ne!(old, new, "a restarted store reissues no earlier ref");
    assert_ne!(old.to_string(), "@w1");
    assert_eq!(restarted.get_window(&old), None);
    assert_eq!(first.get_window(&old), Some(handle));
    let next = first.insert_window(NativeHandle::new(43), 7);
    assert_eq!(
        next.to_string(),
        format!("@w{}", old.to_string()[2..].parse::<u64>().unwrap() + 1)
    );
}

#[test]
fn test_unknown_refs_and_parse_edge_cases() {
    use windows_bridge::refs::WindowRef;
    let mut store = RefStore::new();
    let own = store.insert_window(NativeHandle::new(10), 0);
    let own_el = store.insert_element(NativeHandle::new(20));
    let mut other = RefStore::default();
    let foreign = other.insert_window(NativeHandle::new(1), 0);
    // `RefStore::new()` does not namespace element IDs across stores today (unlike
    // `RefStore::default()` window refs), so `@e1` collides across stores.
    let collided_el = RefStore::new().insert_element(NativeHandle::new(2));
    assert_eq!(store.get_window(&foreign), None);
    assert_eq!(store.get_element(&collided_el), Some(NativeHandle::new(20)));
    assert_eq!(store.get_window(&own), Some(NativeHandle::new(10)));
    assert_eq!(store.get_element(&own_el), Some(NativeHandle::new(20)));
    // An element id past this store's counter is absent.
    let mut larger = RefStore::new();
    larger.insert_element(NativeHandle::new(1));
    let unseen_el = larger.insert_element(NativeHandle::new(2));
    assert_eq!(store.get_element(&unseen_el), None);

    assert_eq!(WindowRef::parse("  @w42 \n").unwrap().to_string(), "@w42");
    assert!(WindowRef::parse("@w-1").is_none());
    assert!(WindowRef::parse("@w99999999999999999999999").is_none());
}
