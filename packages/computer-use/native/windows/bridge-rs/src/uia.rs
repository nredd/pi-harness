//! Read-only UIA (UI Automation) element extraction for Windows.
//!
//! On Windows, uses the `windows` crate to walk the UIA accessibility tree
//! of a given top-level window and extract semantic elements with their
//! properties.  On non-Windows platforms all entry points are stubbed out
//! and return empty results.
//!
//! UIA element extraction for model-visible outlines and element metadata.

use serde_json::{json, Value};

use crate::refs::{NativeHandle, RefStore};

/// Result of extracting UIA elements from a window or scope root.
#[derive(Debug, Clone)]
pub struct UiaExtraction {
    /// Serialized element payloads discovered during the walk.
    pub elements: Vec<Value>,
    /// Whether the walk and serialization completed without truncation, deadline expiry, or COM read failures.
    pub complete: bool,
}

/// Result of a bounded breadth-first tree walk.
#[derive(Debug, Clone)]
pub struct BoundedWalk<T> {
    /// Elements visited in breadth-first order before any bound stopped traversal.
    pub elements: Vec<T>,
    /// Whether traversal hit a depth, node, or deadline bound.
    pub truncated: bool,
}

/// Outcome of reading a single UIA element into outline/wait JSON.
#[derive(Debug, PartialEq)]
pub enum ElementRead {
    /// Readable, visible, non-empty element.
    Included(Value),
    /// Legitimately filtered (zero/negative extent or `isOffscreen == true`).
    Filtered,
    /// One or more COM property reads failed; must not be dropped as filtered or absent.
    Unread(Value),
}

/// Property reads needed to serialize or filter one UIA element.
pub trait ElementSource {
    /// Read the UIA `ControlType` identifier.
    fn control_type(&self) -> Result<u32, String>;
    /// Read the screen-coordinate bounding rectangle `(left, top, right, bottom)`.
    fn bounding_rect(&self) -> Result<(i32, i32, i32, i32), String>;
    /// Read whether the element reports `IsOffscreen`.
    fn is_offscreen(&self) -> Result<bool, String>;
    /// Read the accessible element name.
    fn name(&self) -> Result<String, String>;
    /// Read the UIA `AutomationId`.
    fn automation_id(&self) -> Result<String, String>;
    /// Read the native window class name.
    fn class_name(&self) -> Result<String, String>;
    /// Read whether the element is enabled.
    fn is_enabled(&self) -> Result<bool, String>;
    /// Read whether the element can accept keyboard focus.
    fn is_keyboard_focusable(&self) -> Result<bool, String>;
    /// Read whether the element holds a password value.
    fn is_password(&self) -> Result<bool, String>;
    /// Read `(value, is_read_only)` when ValuePattern is available.
    fn value_and_read_only(&self) -> Result<(String, Option<bool>), String>;
    /// Compute pattern annotation signals and whether ScrollPattern is available.
    fn annotation_signals(
        &self,
        value_read_only: Option<bool>,
    ) -> Result<(ElementAnnotationSignals, bool), String>;
}

/// Walk a tree breadth-first within `max_elements`, `max_depth`, and `expired`.
///
/// Nodes at `depth >= max_depth` probe `first_child` so a leaf at the limit
/// completes cleanly while any subtree below the limit marks `truncated`.
pub fn walk_bounded_elements<T: Clone, E>(
    root: T,
    max_elements: usize,
    max_depth: usize,
    mut expired: impl FnMut() -> bool,
    mut first_child: impl FnMut(&T) -> Result<Option<T>, E>,
    mut next_sibling: impl FnMut(&T) -> Result<Option<T>, E>,
) -> Result<BoundedWalk<T>, E> {
    let mut pending = std::collections::VecDeque::from([(root, 0usize)]);
    let mut elements = Vec::new();
    let mut truncated = false;
    while let Some((element, depth)) = pending.pop_front() {
        if elements.len() >= max_elements || expired() {
            truncated = true;
            break;
        }
        elements.push(element.clone());
        if depth >= max_depth {
            if first_child(&element)?.is_some() {
                truncated = true;
            }
            continue;
        }
        let mut child = first_child(&element)?;
        while let Some(current) = child {
            if pending.len() + elements.len() >= max_elements || expired() {
                truncated = true;
                break;
            }
            pending.push_back((current.clone(), depth + 1));
            child = next_sibling(&current)?;
        }
    }
    Ok(BoundedWalk {
        elements,
        truncated,
    })
}

/// The walked element whose runtime id is `target`. Each id is a provider call, so the
/// scan stops once `out_of_budget` or the request deadline passed. A scan cut short by
/// its budget reports the element stale, as a truncated walk does.
pub fn find_runtime_id<T>(
    elements: Vec<T>,
    target: &[i32],
    mut out_of_budget: impl FnMut() -> bool,
    mut runtime_id: impl FnMut(&T) -> Result<Vec<i32>, String>,
) -> Result<T, OwnedWalkError> {
    for element in elements {
        crate::deadline::check()?;
        if out_of_budget() {
            break;
        }
        if runtime_id(&element)? == target {
            return Ok(element);
        }
    }
    // A walk the deadline cut short may have found nothing to scan.
    crate::deadline::check()?;
    Err("Element reference is stale".to_owned().into())
}

/// Classify and serialize one element, distinguishing COM read errors from
/// intentional empty-extent or offscreen filtering.
pub fn build_element_json<S: ElementSource>(
    store: &mut RefStore,
    source: &S,
    parent_runtime_id: Vec<i32>,
    runtime_id: Vec<i32>,
) -> ElementRead {
    let rect_res = source.bounding_rect();
    let bounds = match rect_res {
        Ok((left, top, right, bottom)) => {
            let w = right.saturating_sub(left);
            let h = bottom.saturating_sub(top);
            if w <= 0 || h <= 0 {
                return ElementRead::Filtered;
            }
            Some((left, top, w, h))
        }
        Err(_) => None,
    };

    let offscreen_res = source.is_offscreen();
    let is_offscreen = match offscreen_res {
        Ok(true) if bounds.is_some() => return ElementRead::Filtered,
        Ok(value) => value,
        Err(_) => false,
    };

    let ctrl_res = source.control_type();
    let role = ctrl_res
        .as_ref()
        .copied()
        .map(control_type_to_role)
        .unwrap_or("unknown");
    let password_res = source.is_password();
    // Fail closed if password status could not be read or the control type is unclassified (`unknown`):
    // never read or expose name or value text.
    let is_password = password_res.as_ref().copied().unwrap_or(true) || role == "unknown";
    let name_res = if is_password {
        Ok(String::new())
    } else {
        source.name()
    };
    let auto_res = source.automation_id();
    let class_res = source.class_name();
    let enabled_res = source.is_enabled();
    let focusable_res = source.is_keyboard_focusable();
    let value_res = if is_password {
        Ok((String::new(), None))
    } else {
        source.value_and_read_only()
    };
    let value_read_only = value_res.as_ref().ok().and_then(|(_, ro)| *ro);
    let signals_res = source.annotation_signals(value_read_only);

    let unread = bounds.is_none()
        || offscreen_res.is_err()
        || ctrl_res.is_err()
        || name_res.is_err()
        || auto_res.is_err()
        || class_res.is_err()
        || enabled_res.is_err()
        || focusable_res.is_err()
        || password_res.is_err()
        || value_res.is_err()
        || signals_res.is_err();

    let name = name_res.unwrap_or_default();
    let automation_id = auto_res.unwrap_or_default();
    let class_name = class_res.unwrap_or_default();
    let is_enabled = enabled_res.unwrap_or(false);
    let is_keyboard_focusable = focusable_res.unwrap_or(false);
    let value = if is_password {
        String::new()
    } else {
        value_res.map(|(v, _)| v).unwrap_or_default()
    };
    let (signals, can_scroll) = signals_res.unwrap_or_default();
    let can_press = annotation_can_press(&signals);
    let can_set_value = annotation_can_set_text(&signals);
    let eref = store.insert_element(NativeHandle::new(0));

    let bounds_json = match bounds {
        Some((left, top, w, h)) => json!({
            "x": left,
            "y": top,
            "width": w,
            "height": h,
        }),
        // Never invent origin bounds when CurrentBoundingRectangle failed; outline consumers treat null as unknown area.
        None => Value::Null,
    };
    let mut payload = json!({
        "ref": eref.to_string(),
        "role": role,
        "label": name,
        "automationId": automation_id,
        "runtimeId": runtime_id,
        "parentRuntimeId": parent_runtime_id,
        "className": class_name,
        "value": value,
        "isPassword": is_password,
        "bounds": bounds_json,
        "capabilities": {
            "isEnabled": is_enabled,
            "isOffscreen": is_offscreen,
            "isKeyboardFocusable": is_keyboard_focusable,
            "canInvoke": signals.invoke,
            "canPress": can_press,
            "canSetValue": can_set_value,
            "canScroll": can_scroll,
        },
    });
    if unread {
        payload["truncated"] = json!(true);
        ElementRead::Unread(payload)
    } else {
        ElementRead::Included(payload)
    }
}

/// Serialize a bounded walk into JSON elements while preserving completeness.
pub fn collect_elements_with<E>(
    store: &mut RefStore,
    walk: BoundedWalk<E>,
    mut expired: impl FnMut() -> bool,
    mut parent_runtime_id: impl FnMut(&E) -> Result<Vec<i32>, String>,
    mut runtime_id: impl FnMut(&E) -> Result<Vec<i32>, String>,
    mut read_element: impl FnMut(&mut RefStore, &E, Vec<i32>, Vec<i32>) -> ElementRead,
) -> Result<UiaExtraction, String> {
    let mut elements = Vec::with_capacity(walk.elements.len());
    let mut complete = !walk.truncated;
    for element in walk.elements {
        if expired() {
            complete = false;
            break;
        }
        let parent = parent_runtime_id(&element)?;
        let identity = runtime_id(&element)?;
        match read_element(store, &element, parent, identity) {
            ElementRead::Included(value) => elements.push(value),
            ElementRead::Filtered => {}
            ElementRead::Unread(value) => {
                complete = false;
                elements.push(value);
            }
        }
    }
    if !complete {
        if let Some(root) = elements.first_mut() {
            root["truncated"] = json!(true);
        }
    }
    Ok(UiaExtraction { elements, complete })
}

// ---------------------------------------------------------------------------
// Public interface
// ---------------------------------------------------------------------------

/// Extract UIA accessible elements from the window identified by `hwnd`.
///
/// Returns a `Vec` of JSON objects, each with shape:
/// ```json
/// {
///   "ref": "@e1",
///   "role": "edit",
///   "label": "Address bar",
///   "automationId": "1001",
///   "className": "Edit",
///   "bounds": { "x": 0, "y": 0, "width": 100, "height": 20 },
///   "capabilities": { "isEnabled": true, "isOffscreen": false }
/// }
/// ```
///
/// On non-Windows this always returns an empty `Vec`.
pub fn extract_elements(store: &mut RefStore, hwnd: isize) -> Vec<Value> {
    #[cfg(not(windows))]
    {
        let _ = store;
        let _ = hwnd;
        Vec::new()
    }

    #[cfg(windows)]
    {
        match uia_extract(store, hwnd) {
            Ok(extraction) => extraction.elements,
            Err(e) => {
                eprintln!("[uia] WARN extraction skipped: {e}");
                Vec::new()
            }
        }
    }
}

/// Extract the subtree rooted at a previously observed element.
pub fn extract_elements_from(
    store: &mut RefStore,
    hwnd: isize,
    instance: crate::window::WindowInstance,
    runtime_id: &[i32],
    automation_id: &str,
) -> Result<UiaExtraction, OwnedWalkError> {
    #[cfg(not(windows))]
    {
        let _ = (store, hwnd, instance, runtime_id, automation_id);
        Ok(UiaExtraction {
            elements: Vec::new(),
            complete: true,
        })
    }
    #[cfg(windows)]
    {
        native::uia_extract_from(store, hwnd, instance, runtime_id, automation_id)
    }
}

// ---------------------------------------------------------------------------
// UIA control type → semantic role mapping
//
// `build_element_json` calls `control_type_to_role` on every platform, and
// `mod native` asserts all 41 constants match `windows::Win32::UI::Accessibility`
// at compile time on Windows targets.
// ---------------------------------------------------------------------------

const UIA_BUTTON_CONTROL: u32 = 50000;
const UIA_CALENDAR_CONTROL: u32 = 50001;
const UIA_CHECKBOX_CONTROL: u32 = 50002;
const UIA_COMBOBOX_CONTROL: u32 = 50003;
const UIA_EDIT_CONTROL: u32 = 50004;
const UIA_HYPERLINK_CONTROL: u32 = 50005;
const UIA_IMAGE_CONTROL: u32 = 50006;
const UIA_LISTITEM_CONTROL: u32 = 50007;
const UIA_LIST_CONTROL: u32 = 50008;
const UIA_MENU_CONTROL: u32 = 50009;
const UIA_MENUBAR_CONTROL: u32 = 50010;
const UIA_MENUITEM_CONTROL: u32 = 50011;
const UIA_PROGRESSBAR_CONTROL: u32 = 50012;
const UIA_RADIOBUTTON_CONTROL: u32 = 50013;
const UIA_SCROLLBAR_CONTROL: u32 = 50014;
const UIA_SLIDER_CONTROL: u32 = 50015;
const UIA_SPINNER_CONTROL: u32 = 50016;
const UIA_STATUSBAR_CONTROL: u32 = 50017;
const UIA_TAB_CONTROL: u32 = 50018;
const UIA_TABITEM_CONTROL: u32 = 50019;
const UIA_TEXT_CONTROL: u32 = 50020;
const UIA_TOOLBAR_CONTROL: u32 = 50021;
const UIA_TOOLTIP_CONTROL: u32 = 50022;
const UIA_TREE_CONTROL: u32 = 50023;
const UIA_TREEITEM_CONTROL: u32 = 50024;
const UIA_CUSTOM_CONTROL: u32 = 50025;
const UIA_GROUP_CONTROL: u32 = 50026;
const UIA_THUMB_CONTROL: u32 = 50027;
const UIA_DATAGRID_CONTROL: u32 = 50028;
const UIA_DATAITEM_CONTROL: u32 = 50029;
const UIA_DOCUMENT_CONTROL: u32 = 50030;
const UIA_SPLITBUTTON_CONTROL: u32 = 50031;
const UIA_WINDOW_CONTROL: u32 = 50032;
const UIA_PANE_CONTROL: u32 = 50033;
const UIA_HEADER_CONTROL: u32 = 50034;
const UIA_HEADERITEM_CONTROL: u32 = 50035;
const UIA_TABLE_CONTROL: u32 = 50036;
const UIA_TITLEBAR_CONTROL: u32 = 50037;
const UIA_SEPARATOR_CONTROL: u32 = 50038;
const UIA_SEMANTICZOOM_CONTROL: u32 = 50039;
const UIA_APPBAR_CONTROL: u32 = 50040;

/// Map a UIA control type ID to a semantic role string.
///
/// Returns `"unknown"` for custom or unrecognised control type IDs so
/// unclassified widgets stay fail-closed under `PROTECTED_ROLES`.
fn control_type_to_role(ctrl_type: u32) -> &'static str {
    match ctrl_type {
        UIA_BUTTON_CONTROL => "button",
        UIA_CALENDAR_CONTROL => "calendar",
        UIA_CHECKBOX_CONTROL => "checkbox",
        UIA_COMBOBOX_CONTROL => "comboBox",
        UIA_EDIT_CONTROL => "edit",
        UIA_HYPERLINK_CONTROL => "link",
        UIA_IMAGE_CONTROL => "image",
        UIA_LISTITEM_CONTROL => "listItem",
        UIA_LIST_CONTROL => "list",
        UIA_MENU_CONTROL => "menu",
        UIA_MENUBAR_CONTROL => "menuBar",
        UIA_MENUITEM_CONTROL => "menuItem",
        UIA_PROGRESSBAR_CONTROL => "progressBar",
        UIA_RADIOBUTTON_CONTROL => "radio",
        UIA_SCROLLBAR_CONTROL => "scrollBar",
        UIA_SLIDER_CONTROL => "slider",
        UIA_SPINNER_CONTROL => "spinner",
        UIA_STATUSBAR_CONTROL => "statusBar",
        UIA_TAB_CONTROL => "tab",
        UIA_TABITEM_CONTROL => "tabItem",
        UIA_TEXT_CONTROL => "text",
        UIA_TOOLBAR_CONTROL => "toolBar",
        UIA_TOOLTIP_CONTROL => "toolTip",
        UIA_TREE_CONTROL => "tree",
        UIA_TREEITEM_CONTROL => "treeItem",
        // Custom UIA controls are unclassified and can render passwords without setting IsPassword;
        // keep them as `"unknown"` so `#1911` fails closed under `PROTECTED_ROLES`.
        UIA_CUSTOM_CONTROL => "unknown",
        UIA_GROUP_CONTROL => "group",
        UIA_THUMB_CONTROL => "thumb",
        UIA_DATAGRID_CONTROL => "dataGrid",
        UIA_DATAITEM_CONTROL => "dataItem",
        UIA_DOCUMENT_CONTROL => "document",
        UIA_SPLITBUTTON_CONTROL => "splitButton",
        UIA_WINDOW_CONTROL => "window",
        UIA_PANE_CONTROL => "pane",
        UIA_HEADER_CONTROL => "header",
        UIA_HEADERITEM_CONTROL => "headerItem",
        UIA_TABLE_CONTROL => "table",
        UIA_TITLEBAR_CONTROL => "titleBar",
        UIA_SEPARATOR_CONTROL => "separator",
        UIA_SEMANTICZOOM_CONTROL => "semanticZoom",
        UIA_APPBAR_CONTROL => "appBar",
        _ => "unknown",
    }
}

#[derive(Clone, Debug, Default)]
pub struct ElementAnnotationSignals {
    pub invoke: bool,
    pub toggle: bool,
    pub selection_item: bool,
    pub expand_collapse: bool,
    pub legacy_default_action: bool,
    pub value: bool,
    pub text: bool,
    pub value_read_only: Option<bool>,
}

pub fn annotation_can_press(signals: &ElementAnnotationSignals) -> bool {
    signals.invoke
        || signals.toggle
        || signals.selection_item
        || signals.expand_collapse
        || signals.legacy_default_action
}

pub fn annotation_can_set_text(signals: &ElementAnnotationSignals) -> bool {
    signals.value && !signals.value_read_only.unwrap_or(false) || signals.text
}

/// Why an owner-bound UIA walk or element lookup produced no usable result.
#[derive(Debug, PartialEq, Eq)]
pub enum OwnedWalkError {
    /// The HWND stopped being the admitted owner at one of the checks.
    RootStale,
    /// UIA or the lookup failed while the admitted owner still held the HWND.
    Uia(String),
    /// A refusal that already has its code, such as a passed request deadline.
    Refused(crate::ProtocolError),
}

impl From<String> for OwnedWalkError {
    fn from(message: String) -> Self {
        Self::Uia(message)
    }
}

impl From<crate::ProtocolError> for OwnedWalkError {
    fn from(refusal: crate::ProtocolError) -> Self {
        Self::Refused(refusal)
    }
}

impl OwnedWalkError {
    /// The failure text a caller maps to its own code, or the refusal it passes on; owner
    /// loss is already `root_stale`. Every UIA lookup or read made before a delivery is
    /// converted here, so one that fails, or finds its target unusable, past the request
    /// deadline (e.g. on UIA's own call timeout) is the deadline refusal.
    #[track_caller]
    pub fn message_or_refusal(self) -> Result<String, crate::ProtocolError> {
        match self {
            Self::RootStale => Err(crate::window::unverified_instance(true)),
            Self::Uia(message) => {
                crate::deadline::check()?;
                Ok(message)
            }
            Self::Refused(refusal) => Err(refusal),
        }
    }
}

/// Acquire and walk the UIA root of `hwnd` only while `owner` reports `admitted`.
///
/// The owner is checked before acquisition, after acquisition but before any
/// traversal, and after the walk; a result or error seen across an owner change
/// is discarded as [`OwnedWalkError::RootStale`]. The helper passes a
/// [`crate::window::WindowInstance`], so a replacement window that reuses the
/// exact HWND and PID still differs by its instance tag.
pub fn walk_owned_root<O: PartialEq, R, T, E: Into<OwnedWalkError>>(
    hwnd: isize,
    admitted: O,
    mut owner: impl FnMut(isize) -> Option<O>,
    acquire: impl FnOnce(isize) -> Result<R, String>,
    walk: impl FnOnce(R) -> Result<T, E>,
) -> Result<T, OwnedWalkError> {
    let mut owned = || {
        (owner(hwnd).as_ref() == Some(&admitted))
            .then_some(())
            .ok_or(OwnedWalkError::RootStale)
    };
    owned()?;
    let root = acquire(hwnd);
    // ElementFromHandle may have resolved a replacement window.
    owned()?;
    let walked = walk(root.map_err(OwnedWalkError::Uia)?);
    owned()?;
    walked.map_err(Into::into)
}

// ---------------------------------------------------------------------------
// Windows implementation  (windows crate)
// ---------------------------------------------------------------------------

/// Whether focusing a target of `role` could put an edit control in focus. The
/// clickable leaf controls cannot, so `typeText` refuses them before `SetFocus`,
/// which could select or highlight them, and so are static text and images.
pub fn focus_may_reach_edit(role: &str) -> bool {
    !matches!(
        role,
        "button"
            | "checkbox"
            | "radio"
            | "link"
            | "splitButton"
            | "menuItem"
            | "tabItem"
            | "listItem"
            | "treeItem"
            | "text"
            | "image"
    )
}

#[cfg(windows)]
mod native {
    use super::{
        build_element_json, collect_elements_with, walk_bounded_elements, ElementAnnotationSignals,
        ElementRead, ElementSource, UiaExtraction,
    };
    use super::{OwnedWalkError, ScrollAxis, ScrollTarget};
    use crate::guard::{Keyboard, Receiver};
    use crate::refs::RefStore;
    use crate::window::WindowInstance;
    use crate::{ErrorCode, ProtocolError};

    use windows::core::{Interface, BSTR};
    use windows::Win32::Foundation::*;
    use windows::Win32::System::Com::*;
    use windows::Win32::System::Ole::{
        SafeArrayDestroy, SafeArrayGetElement, SafeArrayGetLBound, SafeArrayGetUBound,
    };
    use windows::Win32::UI::Accessibility::*;
    use windows::Win32::UI::WindowsAndMessaging::{GetAncestor, GetForegroundWindow, GA_ROOT};

    const MAX_ELEMENTS: usize = 200;
    const MAX_DEPTH: usize = 64;

    // Compile-time check so cross-compilation catches any drift from Win32 UIA control-type IDs.
    const _: () = {
        assert!(super::UIA_BUTTON_CONTROL == UIA_ButtonControlTypeId.0 as u32);
        assert!(super::UIA_CALENDAR_CONTROL == UIA_CalendarControlTypeId.0 as u32);
        assert!(super::UIA_CHECKBOX_CONTROL == UIA_CheckBoxControlTypeId.0 as u32);
        assert!(super::UIA_COMBOBOX_CONTROL == UIA_ComboBoxControlTypeId.0 as u32);
        assert!(super::UIA_EDIT_CONTROL == UIA_EditControlTypeId.0 as u32);
        assert!(super::UIA_HYPERLINK_CONTROL == UIA_HyperlinkControlTypeId.0 as u32);
        assert!(super::UIA_IMAGE_CONTROL == UIA_ImageControlTypeId.0 as u32);
        assert!(super::UIA_LISTITEM_CONTROL == UIA_ListItemControlTypeId.0 as u32);
        assert!(super::UIA_LIST_CONTROL == UIA_ListControlTypeId.0 as u32);
        assert!(super::UIA_MENU_CONTROL == UIA_MenuControlTypeId.0 as u32);
        assert!(super::UIA_MENUBAR_CONTROL == UIA_MenuBarControlTypeId.0 as u32);
        assert!(super::UIA_MENUITEM_CONTROL == UIA_MenuItemControlTypeId.0 as u32);
        assert!(super::UIA_PROGRESSBAR_CONTROL == UIA_ProgressBarControlTypeId.0 as u32);
        assert!(super::UIA_RADIOBUTTON_CONTROL == UIA_RadioButtonControlTypeId.0 as u32);
        assert!(super::UIA_SCROLLBAR_CONTROL == UIA_ScrollBarControlTypeId.0 as u32);
        assert!(super::UIA_SLIDER_CONTROL == UIA_SliderControlTypeId.0 as u32);
        assert!(super::UIA_SPINNER_CONTROL == UIA_SpinnerControlTypeId.0 as u32);
        assert!(super::UIA_STATUSBAR_CONTROL == UIA_StatusBarControlTypeId.0 as u32);
        assert!(super::UIA_TAB_CONTROL == UIA_TabControlTypeId.0 as u32);
        assert!(super::UIA_TABITEM_CONTROL == UIA_TabItemControlTypeId.0 as u32);
        assert!(super::UIA_TEXT_CONTROL == UIA_TextControlTypeId.0 as u32);
        assert!(super::UIA_TOOLBAR_CONTROL == UIA_ToolBarControlTypeId.0 as u32);
        assert!(super::UIA_TOOLTIP_CONTROL == UIA_ToolTipControlTypeId.0 as u32);
        assert!(super::UIA_TREE_CONTROL == UIA_TreeControlTypeId.0 as u32);
        assert!(super::UIA_TREEITEM_CONTROL == UIA_TreeItemControlTypeId.0 as u32);
        assert!(super::UIA_CUSTOM_CONTROL == UIA_CustomControlTypeId.0 as u32);
        assert!(super::UIA_GROUP_CONTROL == UIA_GroupControlTypeId.0 as u32);
        assert!(super::UIA_THUMB_CONTROL == UIA_ThumbControlTypeId.0 as u32);
        assert!(super::UIA_DATAGRID_CONTROL == UIA_DataGridControlTypeId.0 as u32);
        assert!(super::UIA_DATAITEM_CONTROL == UIA_DataItemControlTypeId.0 as u32);
        assert!(super::UIA_DOCUMENT_CONTROL == UIA_DocumentControlTypeId.0 as u32);
        assert!(super::UIA_SPLITBUTTON_CONTROL == UIA_SplitButtonControlTypeId.0 as u32);
        assert!(super::UIA_WINDOW_CONTROL == UIA_WindowControlTypeId.0 as u32);
        assert!(super::UIA_PANE_CONTROL == UIA_PaneControlTypeId.0 as u32);
        assert!(super::UIA_HEADER_CONTROL == UIA_HeaderControlTypeId.0 as u32);
        assert!(super::UIA_HEADERITEM_CONTROL == UIA_HeaderItemControlTypeId.0 as u32);
        assert!(super::UIA_TABLE_CONTROL == UIA_TableControlTypeId.0 as u32);
        assert!(super::UIA_TITLEBAR_CONTROL == UIA_TitleBarControlTypeId.0 as u32);
        assert!(super::UIA_SEPARATOR_CONTROL == UIA_SeparatorControlTypeId.0 as u32);
        assert!(super::UIA_SEMANTICZOOM_CONTROL == UIA_SemanticZoomControlTypeId.0 as u32);
        assert!(super::UIA_APPBAR_CONTROL == UIA_AppBarControlTypeId.0 as u32);
    };

    #[windows::core::implement(IUIAutomationEventHandler)]
    struct DiscoveryListener;

    impl IUIAutomationEventHandler_Impl for DiscoveryListener_Impl {
        fn HandleAutomationEvent(
            &self,
            _sender: Option<&IUIAutomationElement>,
            _event_id: UIA_EVENT_ID,
        ) -> windows::core::Result<()> {
            Ok(())
        }
    }

    /// Scoped assistive-client registration. It asks only this provider for
    /// events; unlike SPI_SETSCREENREADER it cannot alter owner-global state.
    struct DiscoveryLease {
        _registration: std::sync::MutexGuard<'static, ()>,
        uia: IUIAutomation,
        root: IUIAutomationElement,
        handler: IUIAutomationEventHandler,
    }

    impl DiscoveryLease {
        fn begin(uia: &IUIAutomation, root: &IUIAutomationElement) -> Result<Self, String> {
            // UIA forbids overlapping add/remove operations in one client.
            static REGISTRATION: std::sync::Mutex<()> = std::sync::Mutex::new(());
            let deadline = std::time::Instant::now() + std::time::Duration::from_millis(500);
            let registration = loop {
                match REGISTRATION.try_lock() {
                    Ok(guard) => break guard,
                    Err(std::sync::TryLockError::Poisoned(_)) => {
                        return Err("UIA discovery registration poisoned".to_owned())
                    }
                    Err(std::sync::TryLockError::WouldBlock)
                        if std::time::Instant::now() < deadline =>
                    {
                        std::thread::sleep(std::time::Duration::from_millis(5))
                    }
                    Err(_) => return Err("UIA discovery registration busy".to_owned()),
                }
            };
            let handler: IUIAutomationEventHandler = DiscoveryListener.into();
            // SAFETY: COM is initialized; cloned interfaces keep root/handler alive
            // until the matching serialized removal in Drop.
            unsafe {
                uia.AddAutomationEventHandler(
                    UIA_LayoutInvalidatedEventId,
                    root,
                    TreeScope_Subtree,
                    None,
                    &handler,
                )
            }
            .map_err(|e| format!("Scoped UIA discovery registration: {e}"))?;
            Ok(Self {
                _registration: registration,
                uia: uia.clone(),
                root: root.clone(),
                handler,
            })
        }
    }

    impl Drop for DiscoveryLease {
        fn drop(&mut self) {
            // SAFETY: remove only the registration owned by this operation.
            let _ = unsafe {
                self.uia.RemoveAutomationEventHandler(
                    UIA_LayoutInvalidatedEventId,
                    &self.root,
                    &self.handler,
                )
            };
        }
    }

    /// A UIA root acquired for one HWND. Fields drop in order, so COM is
    /// uninitialized only after both interfaces are released.
    pub struct UiaRoot {
        root: IUIAutomationElement,
        uia: IUIAutomation,
        com: ComGuard,
    }

    /// Acquire the UIA root for `hwnd` without walking it.
    pub fn acquire_root(hwnd: isize) -> Result<UiaRoot, String> {
        crate::desktop::validated_bounds(hwnd, None).map_err(|error| error.to_string())?;
        let com = ComGuard::new()?;
        let uia = automation()?;
        // SAFETY: COM is initialized; a stale HWND is reported as an HRESULT.
        let root = unsafe {
            uia.ElementFromHandle(HWND(hwnd as *mut _))
                .map_err(|e| format!("ElementFromHandle: {e}"))?
        };
        Ok(UiaRoot { root, uia, com })
    }

    /// Walk an acquired root into fresh outline elements.
    pub fn root_elements(root: UiaRoot) -> Result<UiaExtraction, String> {
        extract_from_root(&mut RefStore::new(), &root.uia, &root.root)
    }

    /// Entry point called from the public stub on cfg(windows).
    pub fn uia_extract(store: &mut RefStore, hwnd: isize) -> Result<UiaExtraction, String> {
        let root = acquire_root(hwnd)?;
        extract_from_root(store, &root.uia, &root.root)
    }

    pub fn uia_extract_from(
        store: &mut RefStore,
        hwnd: isize,
        instance: WindowInstance,
        runtime_id_target: &[i32],
        automation_id: &str,
    ) -> Result<UiaExtraction, OwnedWalkError> {
        let (_com, uia, root) = resolve(hwnd, instance, runtime_id_target, automation_id)?;
        let extracted = extract_from_root(store, &uia, &root);
        if crate::window::window_instance(hwnd) != Some(instance) {
            return Err(OwnedWalkError::RootStale);
        }
        Ok(extracted?)
    }

    /// windows-rs represents an S_OK/null tree-walker result as Error::empty.
    /// Only that successful end-of-tree sentinel is optional; real provider
    /// failures must not silently turn a sparse extraction into a complete one.
    fn optional_element(
        result: windows::core::Result<IUIAutomationElement>,
    ) -> Result<Option<IUIAutomationElement>, String> {
        match result {
            Ok(element) => Ok(Some(element)),
            Err(error) if error.code().is_ok() => Ok(None),
            Err(error) => Err(format!("UIA tree-walker provider failure: {error}")),
        }
    }

    /// The time budget of one tree walk, and of each pass over the elements it found.
    const WALK_BUDGET: std::time::Duration = std::time::Duration::from_millis(1500);

    /// Walk one selected subtree, never an unbounded provider-side FindAll.
    fn bounded_elements(
        uia: &IUIAutomation,
        root: &IUIAutomationElement,
    ) -> Result<(Vec<IUIAutomationElement>, bool), String> {
        // SAFETY: caller owns initialized COM and live automation/root interfaces.
        let walker = unsafe { uia.RawViewWalker() }.map_err(|e| format!("RawViewWalker: {e}"))?;
        let deadline = std::time::Instant::now() + WALK_BUDGET;
        let walk = walk_bounded_elements(
            root.clone(),
            MAX_ELEMENTS,
            MAX_DEPTH,
            || std::time::Instant::now() >= deadline || crate::deadline::expired(),
            // SAFETY: walker and element are owned COM interfaces on this thread;
            // a removed provider is reported as an HRESULT, never a raw pointer.
            |element| optional_element(unsafe { walker.GetFirstChildElement(element) }),
            // SAFETY: current is still owned; optional_element checks end/error.
            |current| optional_element(unsafe { walker.GetNextSiblingElement(current) }),
        )?;
        Ok((walk.elements, walk.truncated))
    }

    fn extract_from_root(
        store: &mut RefStore,
        uia: &IUIAutomation,
        root: &IUIAutomationElement,
    ) -> Result<UiaExtraction, String> {
        let _discovery = DiscoveryLease::begin(uia, root)?;
        let (found, truncated) = bounded_elements(uia, root)?;
        // SAFETY: caller holds COM initialization and the automation interface.
        let walker = unsafe { uia.RawViewWalker() }.map_err(|e| format!("RawViewWalker: {e}"))?;
        let deadline = std::time::Instant::now() + WALK_BUDGET;
        collect_elements_with(
            store,
            super::BoundedWalk {
                elements: found,
                truncated,
            },
            || std::time::Instant::now() >= deadline,
            // SAFETY: walker and element are live COM interfaces on this STA-initialized thread.
            |element| match optional_element(unsafe { walker.GetParentElement(element) })? {
                Some(parent) => runtime_id(&parent),
                None => Ok(Vec::new()),
            },
            runtime_id,
            element_to_json,
        )
    }

    /// First-party UIA client activation scoped to the requested HWND. Raw-view
    /// traversal discovers provider labels excluded by control-view filtering.
    /// No SPI_SETSCREENREADER or other global owner setting is changed.
    fn automation() -> Result<IUIAutomation, String> {
        let uia: IUIAutomation2 =
            unsafe { CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER) }
                .map_err(|e| format!("CoCreateInstance IUIAutomation2: {e}"))?;
        unsafe {
            uia.SetConnectionTimeout(500)
                .map_err(|e| format!("ConnectionTimeout: {e}"))?;
            uia.SetTransactionTimeout(500)
                .map_err(|e| format!("TransactionTimeout: {e}"))?;
        }
        uia.cast().map_err(|e| format!("IUIAutomation: {e}"))
    }

    struct RuntimeArray(*mut SAFEARRAY);

    impl Drop for RuntimeArray {
        fn drop(&mut self) {
            // SAFETY: GetRuntimeId transfers this SAFEARRAY to the caller.
            let _ = unsafe { SafeArrayDestroy(self.0) };
        }
    }

    fn runtime_id(element: &IUIAutomationElement) -> Result<Vec<i32>, String> {
        let values = runtime_id_or_empty(element)?;
        if values.is_empty() {
            return Err("Invalid RuntimeId length".to_owned());
        }
        Ok(values)
    }

    /// `runtime_id`, but an element that reports no identity yields an empty one:
    /// only `hit_ancestry` may accept that, for the hit element itself.
    fn runtime_id_or_empty(element: &IUIAutomationElement) -> Result<Vec<i32>, String> {
        // SAFETY: caller owns the live COM interface; the returned array is owned here.
        let array =
            // SAFETY: owned live COM interface on this COM-initialized thread; every HRESULT is propagated or refused.
            unsafe { element.GetRuntimeId() }.map_err(|error| format!("GetRuntimeId: {error}"))?;
        if array.is_null() {
            return Err("GetRuntimeId returned null".to_owned());
        }
        let _owned = RuntimeArray(array);
        // SAFETY: array is nonnull, owned, and bounded before reading elements.
        let lower = unsafe { SafeArrayGetLBound(array, 1) }
            .map_err(|error| format!("RuntimeId lower bound: {error}"))?;
        // SAFETY: RuntimeArray owns this nonnull SAFEARRAY until after all bound/element queries.
        let upper = unsafe { SafeArrayGetUBound(array, 1) }
            .map_err(|error| format!("RuntimeId upper bound: {error}"))?;
        let count = upper
            .checked_sub(lower)
            .and_then(|value| value.checked_add(1))
            .filter(|count| (0..=128).contains(count))
            .ok_or("Invalid RuntimeId length")?;
        let mut values = Vec::with_capacity(count as usize);
        for index in lower..=upper {
            let mut value = 0i32;
            // SAFETY: index is in checked bounds and destination is one writable i32.
            unsafe { SafeArrayGetElement(array, &index, (&mut value as *mut i32).cast()) }
                .map_err(|error| format!("RuntimeId element: {error}"))?;
            values.push(value);
        }
        Ok(values)
    }

    struct ComElement<'a>(&'a IUIAutomationElement);

    impl ElementSource for ComElement<'_> {
        fn control_type(&self) -> Result<u32, String> {
            // SAFETY: owned live COM interface on this COM-initialized thread.
            unsafe { self.0.CurrentControlType() }
                .map(|ct| ct.0 as u32)
                .map_err(|e| format!("CurrentControlType: {e}"))
        }

        fn bounding_rect(&self) -> Result<(i32, i32, i32, i32), String> {
            // SAFETY: owned live COM interface on this COM-initialized thread.
            unsafe { self.0.CurrentBoundingRectangle() }
                .map(|rect| (rect.left, rect.top, rect.right, rect.bottom))
                .map_err(|e| format!("CurrentBoundingRectangle: {e}"))
        }

        fn is_offscreen(&self) -> Result<bool, String> {
            // SAFETY: owned live COM interface on this COM-initialized thread.
            unsafe { self.0.CurrentIsOffscreen() }
                .map(|v| v.as_bool())
                .map_err(|e| format!("CurrentIsOffscreen: {e}"))
        }

        fn name(&self) -> Result<String, String> {
            // SAFETY: owned live COM interface on this COM-initialized thread.
            unsafe { self.0.CurrentName() }
                .map(|v| v.to_string())
                .map_err(|e| format!("CurrentName: {e}"))
        }

        fn automation_id(&self) -> Result<String, String> {
            // SAFETY: owned live COM interface on this COM-initialized thread.
            unsafe { self.0.CurrentAutomationId() }
                .map(|v| v.to_string())
                .map_err(|e| format!("CurrentAutomationId: {e}"))
        }

        fn class_name(&self) -> Result<String, String> {
            // SAFETY: owned live COM interface on this COM-initialized thread.
            unsafe { self.0.CurrentClassName() }
                .map(|v| v.to_string())
                .map_err(|e| format!("CurrentClassName: {e}"))
        }

        fn is_enabled(&self) -> Result<bool, String> {
            // SAFETY: owned live COM interface on this COM-initialized thread.
            unsafe { self.0.CurrentIsEnabled() }
                .map(|v| v.as_bool())
                .map_err(|e| format!("CurrentIsEnabled: {e}"))
        }

        fn is_keyboard_focusable(&self) -> Result<bool, String> {
            // SAFETY: owned live COM interface on this COM-initialized thread.
            unsafe { self.0.CurrentIsKeyboardFocusable() }
                .map(|v| v.as_bool())
                .map_err(|e| format!("CurrentIsKeyboardFocusable: {e}"))
        }

        fn is_password(&self) -> Result<bool, String> {
            // SAFETY: owned live COM interface on this COM-initialized thread.
            unsafe { self.0.CurrentIsPassword() }
                .map(|v| v.as_bool())
                .map_err(|e| format!("CurrentIsPassword: {e}"))
        }

        fn value_and_read_only(&self) -> Result<(String, Option<bool>), String> {
            if !try_pattern_available(self.0, UIA_IsValuePatternAvailablePropertyId)? {
                return Ok((String::new(), None));
            }
            // SAFETY: owned live COM interface on this COM-initialized thread.
            let pattern = unsafe {
                self.0
                    .GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
            }
            .map_err(|e| format!("GetCurrentPatternAs(Value): {e}"))?;
            // SAFETY: pattern is an owned live IUIAutomationValuePattern on this COM-initialized thread.
            let value = unsafe { pattern.CurrentValue() }
                .map_err(|e| format!("CurrentValue: {e}"))?
                .to_string();
            // SAFETY: pattern is an owned live IUIAutomationValuePattern on this COM-initialized thread.
            let read_only = unsafe { pattern.CurrentIsReadOnly() }
                .map_err(|e| format!("CurrentIsReadOnly: {e}"))?
                .as_bool();
            Ok((value, Some(read_only)))
        }

        fn annotation_signals(
            &self,
            value_read_only: Option<bool>,
        ) -> Result<(ElementAnnotationSignals, bool), String> {
            let signals = ElementAnnotationSignals {
                invoke: try_pattern_available(self.0, UIA_IsInvokePatternAvailablePropertyId)?,
                toggle: try_pattern_available(self.0, UIA_IsTogglePatternAvailablePropertyId)?,
                selection_item: try_pattern_available(
                    self.0,
                    UIA_IsSelectionItemPatternAvailablePropertyId,
                )?,
                expand_collapse: try_pattern_available(
                    self.0,
                    UIA_IsExpandCollapsePatternAvailablePropertyId,
                )?,
                legacy_default_action: try_legacy_default_action_available(self.0)?,
                value: try_pattern_available(self.0, UIA_IsValuePatternAvailablePropertyId)?,
                text: try_pattern_available(self.0, UIA_IsTextPatternAvailablePropertyId)?,
                value_read_only,
            };
            let can_scroll = try_pattern_available(self.0, UIA_IsScrollPatternAvailablePropertyId)?;
            Ok((signals, can_scroll))
        }
    }

    /// Convert a single UIA element to its JSON representation, preserving COM read
    /// failures as `ElementRead::Unread` instead of silently dropping the node.
    fn element_to_json(
        store: &mut RefStore,
        element: &IUIAutomationElement,
        parent_runtime_id: Vec<i32>,
        runtime_id: Vec<i32>,
    ) -> ElementRead {
        build_element_json(store, &ComElement(element), parent_runtime_id, runtime_id)
    }

    /// Read the observed element's text inside an acquired root. Callers bind the
    /// root to its owner with [`super::walk_owned_root`].
    pub fn read_text_in_root(
        root: UiaRoot,
        runtime_id_target: &[i32],
        automation_id: &str,
    ) -> Result<String, OwnedWalkError> {
        let element = find_in_root(&root, runtime_id_target, automation_id)?;
        // SAFETY: owned live COM interface on this COM-initialized thread; every HRESULT is propagated or refused.
        let ctrl_type = unsafe { element.CurrentControlType() }
            .map_err(|e| format!("CurrentControlType: {e}"))?;
        let is_unknown_role = u32::try_from(ctrl_type.0)
            .ok()
            .map(super::control_type_to_role)
            .unwrap_or("unknown")
            == "unknown";
        if is_unknown_role {
            return Err("Secure text is unreadable".to_owned().into());
        }
        // SAFETY: owned live COM interface on this COM-initialized thread; every HRESULT is propagated or refused.
        if unsafe { element.CurrentIsPassword() }
            .map_err(|e| format!("CurrentIsPassword: {e}"))?
            .as_bool()
        {
            return Err("Secure text is unreadable".to_owned().into());
        }
        Ok(read_text_from_element(&element))
    }

    pub fn live_elements(hwnd: isize) -> Result<UiaExtraction, String> {
        let mut store = RefStore::new();
        uia_extract(&mut store, hwnd)
    }

    /// Extract live UIA elements for `hwnd` only while its window instance stays `instance`.
    pub fn live_elements_owned(
        hwnd: isize,
        instance: WindowInstance,
    ) -> Result<UiaExtraction, OwnedWalkError> {
        walk_instance(hwnd, instance, root_elements)
    }

    pub struct ElementSnapshot {
        pub rect: (f64, f64, f64, f64),
        pub runtime_id: Vec<i32>,
    }

    pub enum PressResult {
        Invoked,
        Toggled(bool),
        Selected(bool),
        Expanded,
        LegacyDefaultAction,
        NoPattern,
    }

    pub enum SetTextResult {
        Set { value: Option<String> },
        NoPattern,
    }

    pub fn snapshot(
        hwnd: isize,
        instance: WindowInstance,
        runtime_id_target: &[i32],
        automation_id: &str,
    ) -> Result<ElementSnapshot, OwnedWalkError> {
        let (_com, _uia, element) = resolve(hwnd, instance, runtime_id_target, automation_id)?;
        let snapshot = (|| -> Result<ElementSnapshot, OwnedWalkError> {
            ensure_actionable(&element)?;
            // SAFETY: owned live COM interface on this COM-initialized thread; every HRESULT is propagated or refused.
            let rect = unsafe {
                element
                    .CurrentBoundingRectangle()
                    .map_err(|e| format!("CurrentBoundingRectangle: {e}"))?
            };
            Ok(ElementSnapshot {
                rect: (
                    f64::from(rect.left),
                    f64::from(rect.top),
                    f64::from(rect.right - rect.left),
                    f64::from(rect.bottom - rect.top),
                ),
                runtime_id: runtime_id(&element)?,
            })
        })();
        if crate::window::window_instance(hwnd) != Some(instance) {
            return Err(OwnedWalkError::RootStale);
        }
        snapshot
    }

    pub fn press(
        hwnd: isize,
        instance: WindowInstance,
        runtime_id_target: &[i32],
        automation_id: &str,
    ) -> Result<PressResult, ProtocolError> {
        let (_com, _uia, element) = resolve(hwnd, instance, runtime_id_target, automation_id)
            .map_err(|error| before_delivery(error))?;
        ensure_actionable(&element).map_err(|error| before_delivery(error))?;
        if let Some(pattern) = probe_pattern::<IUIAutomationInvokePattern>(
            &element,
            UIA_InvokePatternId,
            UIA_IsInvokePatternAvailablePropertyId,
        )? {
            crate::window::admit_write(hwnd, instance)?;
            // SAFETY: owned live COM interface on this COM-initialized thread; every HRESULT is propagated or refused.
            unsafe {
                pattern.Invoke().map_err(|e| after_delivery("Invoke", e))?;
            }
            return Ok(PressResult::Invoked);
        }
        if let Some(pattern) = probe_pattern::<IUIAutomationTogglePattern>(
            &element,
            UIA_TogglePatternId,
            UIA_IsTogglePatternAvailablePropertyId,
        )? {
            crate::window::admit_write(hwnd, instance)?;
            // SAFETY: owned live COM interface on this COM-initialized thread; every HRESULT is propagated or refused.
            unsafe {
                pattern.Toggle().map_err(|e| after_delivery("Toggle", e))?;
            }
            // SAFETY: owned live COM interface on this COM-initialized thread; every HRESULT is propagated or refused.
            let state = unsafe {
                pattern
                    .CurrentToggleState()
                    .map_err(|e| after_delivery("Toggle read-back", e))?
                    .0
                    != 0
            };
            return Ok(PressResult::Toggled(state));
        }
        if let Some(pattern) = probe_pattern::<IUIAutomationSelectionItemPattern>(
            &element,
            UIA_SelectionItemPatternId,
            UIA_IsSelectionItemPatternAvailablePropertyId,
        )? {
            crate::window::admit_write(hwnd, instance)?;
            // SAFETY: owned live COM interface on this COM-initialized thread; every HRESULT is propagated or refused.
            unsafe {
                pattern.Select().map_err(|e| after_delivery("Select", e))?;
            }
            // SAFETY: owned live COM interface on this COM-initialized thread; every HRESULT is propagated or refused.
            let selected = unsafe {
                pattern
                    .CurrentIsSelected()
                    .map_err(|e| after_delivery("Select read-back", e))?
                    .as_bool()
            };
            return Ok(PressResult::Selected(selected));
        }
        if let Some(pattern) = probe_pattern::<IUIAutomationExpandCollapsePattern>(
            &element,
            UIA_ExpandCollapsePatternId,
            UIA_IsExpandCollapsePatternAvailablePropertyId,
        )? {
            crate::window::admit_write(hwnd, instance)?;
            // SAFETY: owned live COM interface on this COM-initialized thread; every HRESULT is propagated or refused.
            unsafe {
                pattern.Expand().map_err(|e| after_delivery("Expand", e))?;
            }
            return Ok(PressResult::Expanded);
        }
        if let Some(pattern) = probe_pattern::<IUIAutomationLegacyIAccessiblePattern>(
            &element,
            UIA_LegacyIAccessiblePatternId,
            UIA_IsLegacyIAccessiblePatternAvailablePropertyId,
        )? {
            let actionable = crate::guard::has_default_action(|| {
                // SAFETY: owned live COM interface on this COM-initialized thread; every HRESULT is propagated or refused.
                unsafe { pattern.CurrentDefaultAction() }
                    .map(|action| action.to_string())
                    .map_err(|error| before_delivery(format!("CurrentDefaultAction: {error}")))
            })?;
            if actionable {
                crate::window::admit_write(hwnd, instance)?;
                // SAFETY: owned live COM interface on this COM-initialized thread; every HRESULT is propagated or refused.
                unsafe {
                    pattern
                        .DoDefaultAction()
                        .map_err(|e| after_delivery("DoDefaultAction", e))?;
                }
                return Ok(PressResult::LegacyDefaultAction);
            }
        }
        Ok(PressResult::NoPattern)
    }

    /// Pattern absence is a successful false capability query, not an arbitrary
    /// provider error. Never turn denied/stale/failed probes into raw input.
    fn probe_pattern<T: Interface>(
        element: &IUIAutomationElement,
        pattern_id: UIA_PATTERN_ID,
        availability: UIA_PROPERTY_ID,
    ) -> Result<Option<T>, ProtocolError> {
        crate::deadline::check()?;
        // SAFETY: owned live COM interface on this COM-initialized thread; every HRESULT is propagated or refused.
        let value = unsafe { element.GetCurrentPropertyValue(availability) }
            .map_err(|error| before_delivery(format!("Pattern availability: {error}")))?;
        let available = bool::try_from(&value)
            .map_err(|error| before_delivery(format!("Pattern availability type: {error}")))?;
        if !available {
            return Ok(None);
        }
        // SAFETY: owned live COM interface on this COM-initialized thread; every HRESULT is propagated or refused.
        unsafe { element.GetCurrentPatternAs::<T>(pattern_id) }
            .map(Some)
            .map_err(|error| before_delivery(format!("Supported pattern query failed: {error}")))
    }

    /// Query failures refuse safely; no mutating pattern has been attempted.
    /// Pass it to `map_err` in a closure: by name, `track_caller` reports a `core` line.
    #[track_caller]
    fn before_delivery(error: impl Into<OwnedWalkError>) -> ProtocolError {
        let message = match error.into().message_or_refusal() {
            Ok(message) => message,
            Err(refusal) => return refusal,
        };
        let code = if message == "Element reference is stale" {
            ErrorCode::StaleRef
        } else {
            ErrorCode::InternalError
        };
        ProtocolError::new(message, code)
    }

    /// A failed mutation/read-back cannot acknowledge that nothing happened.
    #[track_caller]
    fn after_delivery(operation: &str, error: impl std::fmt::Display) -> ProtocolError {
        ProtocolError::uncertain(
            format!("UIA '{operation}' outcome uncertain: {error}"),
            ErrorCode::CaptureFailed,
        )
    }

    fn ensure_actionable(element: &IUIAutomationElement) -> Result<(), OwnedWalkError> {
        crate::deadline::check()?;
        if !unsafe { element.CurrentIsEnabled() }
            .map_err(|e| format!("CurrentIsEnabled: {e}"))?
            .as_bool()
            || unsafe { element.CurrentIsOffscreen() }
                .map_err(|e| format!("CurrentIsOffscreen: {e}"))?
                .as_bool()
        {
            return Err("Element reference is disabled or offscreen"
                .to_owned()
                .into());
        }
        Ok(())
    }

    fn try_pattern_available(
        element: &IUIAutomationElement,
        property_id: UIA_PROPERTY_ID,
    ) -> Result<bool, String> {
        // SAFETY: element is an owned live COM interface on this COM-initialized thread.
        let value = unsafe { element.GetCurrentPropertyValue(property_id) }
            .map_err(|e| format!("GetCurrentPropertyValue({}): {e}", property_id.0))?;
        bool::try_from(&value).map_err(|e| format!("Property value type: {e}"))
    }

    fn try_legacy_default_action_available(element: &IUIAutomationElement) -> Result<bool, String> {
        if !try_pattern_available(element, UIA_IsLegacyIAccessiblePatternAvailablePropertyId)? {
            return Ok(false);
        }
        // SAFETY: element is an owned live COM interface on this COM-initialized thread.
        let pattern = unsafe {
            element.GetCurrentPatternAs::<IUIAutomationLegacyIAccessiblePattern>(
                UIA_LegacyIAccessiblePatternId,
            )
        }
        .map_err(|e| format!("GetCurrentPatternAs(LegacyIAccessible): {e}"))?;
        // SAFETY: pattern is an owned live LegacyIAccessible COM interface on this thread.
        let action = unsafe { pattern.CurrentDefaultAction() }
            .map_err(|e| format!("CurrentDefaultAction: {e}"))?;
        Ok(!action.to_string().trim().is_empty())
    }

    pub fn set_text(
        hwnd: isize,
        instance: WindowInstance,
        runtime_id_target: &[i32],
        automation_id: &str,
        text: &str,
    ) -> Result<SetTextResult, ProtocolError> {
        let (_com, _uia, element) = resolve(hwnd, instance, runtime_id_target, automation_id)
            .map_err(|error| before_delivery(error))?;
        ensure_actionable(&element).map_err(|error| before_delivery(error))?;
        if let Some(pattern) = probe_pattern::<IUIAutomationValuePattern>(
            &element,
            UIA_ValuePatternId,
            UIA_IsValuePatternAvailablePropertyId,
        )? {
            crate::deadline::check()?;
            // SAFETY: pattern is an owned live COM interface on this initialized thread.
            let read_only = unsafe { pattern.CurrentIsReadOnly() }
                .map_err(|error| before_delivery(format!("CurrentIsReadOnly: {error}")))?;
            crate::guard::admit_value_write(read_only.as_bool())?;
            crate::deadline::check()?;
            // SAFETY: element is a live owned COM interface on this initialized thread.
            let ctrl_type = unsafe { element.CurrentControlType() }
                .map_err(|error| before_delivery(format!("CurrentControlType: {error}")))?;
            let is_unknown_role = u32::try_from(ctrl_type.0)
                .ok()
                .map(super::control_type_to_role)
                .unwrap_or("unknown")
                == "unknown";
            crate::deadline::check()?;
            // SAFETY: element is a live owned COM interface on this initialized thread.
            let password = is_unknown_role
                || unsafe { element.CurrentIsPassword() }
                    .map_err(|error| before_delivery(format!("CurrentIsPassword: {error}")))?
                    .as_bool();
            crate::window::admit_write(hwnd, instance)?;
            let value = BSTR::from(text);
            // SAFETY: pattern is owned and value remains live throughout SetValue.
            unsafe {
                pattern
                    .SetValue(&value)
                    .map_err(|e| after_delivery("SetValue", e))?;
            }
            let value = crate::guard::read_written_text(password, || {
                // SAFETY: pattern remains owned on this COM-initialized thread.
                let read = unsafe { pattern.CurrentValue() }
                    .map(|value| value.to_string())
                    .map_err(|e| after_delivery("SetValue read-back", e));
                crate::window::ensure_instance(hwnd, instance, read)
            })?;
            return Ok(SetTextResult::Set { value });
        }
        Ok(SetTextResult::NoPattern)
    }

    /// Bring focus onto the control or one of its descendants and verify it there.
    /// No input has been posted, so every failure is a plain refusal. `moved` is set once
    /// `SetFocus` is called, which focus already on the target never needs.
    pub fn focus_for_input(
        hwnd: isize,
        instance: WindowInstance,
        runtime_id_target: &[i32],
        automation_id: &str,
        keyboard: Keyboard,
        moved: &mut bool,
    ) -> Result<(), ProtocolError> {
        let (_com, _uia, element) = resolve(hwnd, instance, runtime_id_target, automation_id)
            .map_err(|error| before_delivery(error))?;
        focus_element(hwnd, instance, &element, keyboard, moved)
    }

    fn focus_element(
        hwnd: isize,
        instance: WindowInstance,
        element: &IUIAutomationElement,
        keyboard: Keyboard,
        moved: &mut bool,
    ) -> Result<(), ProtocolError> {
        ensure_actionable(element).map_err(|error| before_delivery(error))?;
        // SAFETY: all property calls use this thread's owned live COM interface.
        let control_type = unsafe { element.CurrentControlType() }
            .map_err(|error| before_delivery(format!("CurrentControlType: {error}")))?;
        let role = u32::try_from(control_type.0)
            .ok()
            .map(super::control_type_to_role)
            .unwrap_or("unknown");
        let not_editable = || {
            ProtocolError::new(
                "Target is not an editable text control",
                ErrorCode::TargetNotEditable,
            )
        };
        // `setText` replaces the target's own value, so a focused descendant will not do.
        if keyboard == Keyboard::Replace && role != "edit" {
            return Err(not_editable());
        }
        let target = runtime_id(element).map_err(|message| before_delivery(message))?;
        // Focus already inside the target stays where it is.
        let probe = focused_receiver(hwnd, instance, Some(&target), keyboard)
            .map(|focus| focus.receiver != Receiver::Outside);
        let leaf = || {
            let acquired = acquire_root(hwnd).map_err(|message| before_delivery(message))?;
            let window_root =
                runtime_id(&acquired.root).map_err(|message| before_delivery(message))?;
            // SAFETY: owned live COM interface on this thread.
            let walker = unsafe { acquired.uia.RawViewWalker() }
                .map_err(|e| before_delivery(format!("RawViewWalker: {e}")))?;
            crate::guard::leaf_control(&target, &window_root, || {
                // SAFETY: owned walker/element; optional_element distinguishes null end from failure.
                optional_element(unsafe { walker.GetFirstChildElement(element) })
                    .map(|child| child.is_some())
                    .map_err(|message| before_delivery(message))
            })
        };
        if crate::guard::already_focused(probe, leaf)? {
            return Ok(());
        }
        if keyboard == Keyboard::Text && !super::focus_may_reach_edit(role) {
            return Err(not_editable());
        }
        // SAFETY: same owned COM element on this thread.
        if !unsafe { element.CurrentIsKeyboardFocusable() }
            .map_err(|error| before_delivery(format!("CurrentIsKeyboardFocusable: {error}")))?
            .as_bool()
        {
            return Err(ProtocolError::new(
                "Target does not accept keyboard focus",
                ErrorCode::FocusNotAcquired,
            ));
        }
        crate::window::admit_write(hwnd, instance)?;
        *moved = true;
        crate::guard::deliver_focus(
            || {
                // SAFETY: caller validated the exact live target before this mutation.
                unsafe { element.SetFocus() }
                    // Not `before_delivery`: this call may have moved focus, so it stays
                    // `focus_not_acquired`, with that warning, even past the deadline.
                    .map_err(|error| {
                        ProtocolError::new(format!("SetFocus: {error}"), ErrorCode::InternalError)
                    })
            },
            || {
                let focus = focused_receiver(hwnd, instance, Some(&target), keyboard)?;
                Ok(focus.receiver != Receiver::Outside)
            },
        )
    }

    /// Where system keyboard focus sits and, when inside the target, the executables of
    /// the focused element's process and of its nearest native window: a hosted app
    /// runs in another process than the frame around it.
    pub struct Focus {
        /// Where focus sits relative to the target.
        pub receiver: Receiver,
        /// Executables of the focused element's process and of its nearest native window,
        /// `None` where unidentified; empty when focus is outside the target.
        pub owners: Vec<Option<String>>,
    }

    /// Where system keyboard focus sits relative to `target` (the whole window when
    /// `None`). The window must be foreground and still be `instance`. Read-only.
    pub fn focused_receiver(
        hwnd: isize,
        instance: WindowInstance,
        target: Option<&[i32]>,
        input: Keyboard,
    ) -> Result<Focus, ProtocolError> {
        let outside = || Focus {
            receiver: Receiver::Outside,
            owners: Vec::new(),
        };
        let receiver = (|| -> Result<Focus, ProtocolError> {
            // SAFETY: plain Win32 reads of borrowed HWND values.
            let in_window =
                |window: HWND| unsafe { GetAncestor(window, GA_ROOT) }.0 as isize == hwnd;
            // SAFETY: as above.
            if !in_window(unsafe { GetForegroundWindow() }) {
                return Ok(outside());
            }
            // Kept whole: its fields drop in order, releasing UIA before COM.
            let acquired = acquire_root(hwnd).map_err(|message| before_delivery(message))?;
            let (root, uia) = (&acquired.root, &acquired.uia);
            // SAFETY: owned live COM interfaces on this COM-initialized thread.
            let (focused, walker) = unsafe {
                (
                    uia.GetFocusedElement()
                        .map_err(|e| before_delivery(format!("GetFocusedElement: {e}")))?,
                    uia.RawViewWalker()
                        .map_err(|e| before_delivery(format!("RawViewWalker: {e}")))?,
                )
            };
            let window_root = runtime_id(root).map_err(|message| before_delivery(message))?;
            let nearest = std::cell::Cell::new(None);
            let inside = crate::guard::focus_ancestry(
                target.unwrap_or(&window_root),
                &window_root,
                focused.clone(),
                input,
                |element| runtime_id(element).map_err(|message| before_delivery(message)),
                |element| {
                    // SAFETY: owned walker/element; optional_element distinguishes null end from failure.
                    optional_element(unsafe { walker.GetParentElement(element) })
                        .map_err(|message| before_delivery(message))
                },
                |element| {
                    // SAFETY: owned live element on this thread.
                    let native = unsafe { element.CurrentNativeWindowHandle() }
                        .map_err(|e| before_delivery(format!("CurrentNativeWindowHandle: {e}")))?;
                    if !native.0.is_null() && nearest.get().is_none() {
                        nearest.set(Some(native.0 as isize));
                    }
                    Ok(crate::guard::focus_stays_within(
                        hwnd,
                        native.0 as isize,
                        input,
                        // SAFETY: plain Win32 read of a borrowed HWND.
                        |_| unsafe { GetAncestor(native, GA_ROOT) }.0 as isize,
                        || crate::window::content_pid(hwnd),
                        crate::window::top_level,
                    ))
                },
            )?;
            if !inside {
                return Ok(outside());
            }
            // SAFETY: owned live element on this thread.
            let pid = unsafe { focused.CurrentProcessId() }
                .map_err(|e| before_delivery(format!("CurrentProcessId: {e}")))?;
            let owners = vec![
                u32::try_from(pid)
                    .ok()
                    .and_then(crate::window::process_executable),
                nearest.get().and_then(crate::window::owner_executable),
            ];
            // SAFETY: owned live element on this thread.
            let control_type = unsafe { focused.CurrentControlType() }
                .map_err(|e| before_delivery(format!("CurrentControlType: {e}")))?;
            // `keypress` accepts any control, so no editability query can refuse it.
            let editable = if input == Keyboard::Keys {
                false
            } else if control_type == UIA_EditControlTypeId {
                let (value, text) = read_only_signals(&focused);
                crate::guard::writable_signals(value, text)?.is_some()
            } else {
                control_type == UIA_DocumentControlTypeId && editable_document(&focused)?
            };
            Ok(Focus {
                receiver: if editable {
                    Receiver::Editable
                } else {
                    Receiver::Other
                },
                owners,
            })
        })();
        crate::window::ensure_instance(hwnd, instance, receiver)
    }

    type ValueSignal = Result<Option<bool>, ProtocolError>;
    type TextSignal = Result<Option<Option<bool>>, ProtocolError>;

    /// `ValuePattern.IsReadOnly` and the TextPattern read-only attribute, queried
    /// independently, as `guard::writable_signals` takes them.
    fn read_only_signals(element: &IUIAutomationElement) -> (ValueSignal, TextSignal) {
        let value = || -> Result<Option<bool>, ProtocolError> {
            Ok(
                match probe_pattern::<IUIAutomationValuePattern>(
                    element,
                    UIA_ValuePatternId,
                    UIA_IsValuePatternAvailablePropertyId,
                )? {
                    // SAFETY: owned live pattern on this thread.
                    Some(pattern) => Some(
                        unsafe { pattern.CurrentIsReadOnly() }
                            .map_err(|e| before_delivery(format!("CurrentIsReadOnly: {e}")))?
                            .as_bool(),
                    ),
                    None => None,
                },
            )
        };
        let text = || -> Result<Option<Option<bool>>, ProtocolError> {
            Ok(
                match probe_pattern::<IUIAutomationTextPattern>(
                    element,
                    UIA_TextPatternId,
                    UIA_IsTextPatternAvailablePropertyId,
                )? {
                    Some(pattern) => {
                        // SAFETY: owned live pattern and range on this thread.
                        let flag = unsafe {
                            pattern.DocumentRange().and_then(|range| {
                                range.GetAttributeValue(UIA_IsReadOnlyAttributeId)
                            })
                        }
                        .map_err(|e| before_delivery(format!("IsReadOnly attribute: {e}")))?;
                        // A mixed or unsupported attribute is not a boolean: no signal.
                        Some(bool::try_from(&flag).ok())
                    }
                    None => None,
                },
            )
        };
        (value(), text())
    }

    /// Read the signals `guard::document_editable` decides on.
    fn editable_document(element: &IUIAutomationElement) -> Result<bool, ProtocolError> {
        // SAFETY: owned live element on this thread.
        let (focusable, enabled) = unsafe {
            (
                element
                    .CurrentIsKeyboardFocusable()
                    .map_err(|e| before_delivery(format!("CurrentIsKeyboardFocusable: {e}")))?,
                element
                    .CurrentIsEnabled()
                    .map_err(|e| before_delivery(format!("CurrentIsEnabled: {e}")))?,
            )
        };
        let (value, text) = read_only_signals(element);
        crate::guard::document_editable(focusable.as_bool(), enabled.as_bool(), value, text)
    }

    /// RuntimeId of the window's own UIA element, only while it is `instance`.
    pub fn window_runtime_id(
        hwnd: isize,
        instance: WindowInstance,
    ) -> Result<Vec<i32>, OwnedWalkError> {
        walk_instance(hwnd, instance, |root| runtime_id(&root.root))
    }

    /// Run `walk` on the window's UIA root only while it is `instance`.
    fn walk_instance<T, E: Into<OwnedWalkError>>(
        hwnd: isize,
        instance: WindowInstance,
        walk: impl FnOnce(UiaRoot) -> Result<T, E>,
    ) -> Result<T, OwnedWalkError> {
        super::walk_owned_root(
            hwnd,
            instance,
            crate::window::window_instance,
            acquire_root,
            walk,
        )
    }

    /// A ref's `ScrollPattern`, resolved once so that a long scroll spends its time
    /// scrolling instead of finding the element again for every call.
    pub struct Scroller {
        // Declared first so both are released before COM is uninitialized.
        pattern: IUIAutomationScrollPattern,
        element: IUIAutomationElement,
        hwnd: isize,
        instance: WindowInstance,
        runtime_id: Vec<i32>,
        automation_id: String,
        _com: ComGuard,
    }

    impl ScrollTarget for Scroller {
        fn axis(&self, vertical: bool) -> Result<Option<ScrollAxis>, ProtocolError> {
            let read = || -> Result<Option<ScrollAxis>, ProtocolError> {
                let pattern = &self.pattern;
                crate::deadline::check()?;
                // SAFETY: owned live COM interface on this COM-initialized thread.
                let scrollable = unsafe {
                    if vertical {
                        pattern.CurrentVerticallyScrollable()
                    } else {
                        pattern.CurrentHorizontallyScrollable()
                    }
                }
                .map_err(|e| before_delivery(format!("Scrollable: {e}")))?;
                if !scrollable.as_bool() {
                    return Ok(None);
                }
                crate::deadline::check()?;
                // SAFETY: as above.
                let view_size = unsafe {
                    if vertical {
                        pattern.CurrentVerticalViewSize()
                    } else {
                        pattern.CurrentHorizontalViewSize()
                    }
                }
                .map_err(|e| before_delivery(format!("ViewSize: {e}")))?;
                crate::deadline::check()?;
                // SAFETY: as above.
                let percent = unsafe {
                    if vertical {
                        pattern.CurrentVerticalScrollPercent()
                    } else {
                        pattern.CurrentHorizontalScrollPercent()
                    }
                }
                .map_err(|e| before_delivery(format!("ScrollPercent: {e}")))?;
                crate::deadline::check()?;
                // SAFETY: owned live element on this thread.
                let rect = unsafe { self.element.CurrentBoundingRectangle() }
                    .map_err(|e| before_delivery(format!("BoundingRectangle: {e}")))?;
                let extent = if vertical {
                    rect.bottom - rect.top
                } else {
                    rect.right - rect.left
                };
                Ok(Some(ScrollAxis {
                    view_size,
                    percent,
                    extent: f64::from(extent),
                }))
            };
            crate::window::ensure_instance(self.hwnd, self.instance, read())
        }

        fn check(&self) -> Result<(), ProtocolError> {
            crate::deadline::check()?;
            if runtime_id(&self.element).map_err(|message| before_delivery(message))?
                != self.runtime_id
            {
                return Err(before_delivery("Element reference is stale".to_owned()));
            }
            crate::deadline::check()?;
            ensure_observed_automation_id(&self.element, &self.automation_id)
                .map_err(|message| before_delivery(message))?;
            ensure_actionable(&self.element).map_err(|error| before_delivery(error))?;
            crate::window::ensure_instance(self.hwnd, self.instance, Ok(()))
        }

        fn scroll(&self, x: f64, y: f64) -> Result<(), ProtocolError> {
            let amount = |delta: f64| {
                if delta > 0.0 {
                    ScrollAmount_SmallIncrement
                } else if delta < 0.0 {
                    ScrollAmount_SmallDecrement
                } else {
                    ScrollAmount_NoAmount
                }
            };
            // SAFETY: owned live COM interface on this COM-initialized thread; every HRESULT is propagated or refused.
            unsafe { self.pattern.Scroll(amount(x), amount(y)) }
                .map_err(|e| after_delivery("Scroll", e))
        }

        fn set_percent(&self, x: Option<f64>, y: Option<f64>) -> Result<(), ProtocolError> {
            // SAFETY: owned live COM interface on this COM-initialized thread; every HRESULT is propagated or refused.
            unsafe {
                self.pattern.SetScrollPercent(
                    x.unwrap_or(UIA_ScrollPatternNoScroll),
                    y.unwrap_or(UIA_ScrollPatternNoScroll),
                )
            }
            .map_err(|e| after_delivery("SetScrollPercent", e))
        }

        fn percent(&self, vertical: bool) -> Option<f64> {
            // SAFETY: owned live COM interface on this COM-initialized thread.
            let read = unsafe {
                if vertical {
                    self.pattern.CurrentVerticalScrollPercent()
                } else {
                    self.pattern.CurrentHorizontalScrollPercent()
                }
            };
            // A value read across a window replacement describes nothing.
            crate::window::ensure_instance(self.hwnd, self.instance, Ok(())).ok()?;
            read.ok()
        }
    }

    /// Resolve the observed element's `ScrollPattern`, or `None` when it has none.
    pub fn scroller(
        hwnd: isize,
        instance: WindowInstance,
        runtime_id_target: &[i32],
        automation_id: &str,
    ) -> Result<Option<Scroller>, ProtocolError> {
        let (com, _uia, element) = resolve(hwnd, instance, runtime_id_target, automation_id)
            .map_err(|error| before_delivery(error))?;
        ensure_actionable(&element).map_err(|error| before_delivery(error))?;
        let pattern = probe_pattern::<IUIAutomationScrollPattern>(
            &element,
            UIA_ScrollPatternId,
            UIA_IsScrollPatternAvailablePropertyId,
        )?;
        // Not `pattern.map`: dropping its unused closure would uninitialize COM
        // while `_uia` is still alive.
        let Some(pattern) = pattern else {
            return Ok(None);
        };
        Ok(Some(Scroller {
            pattern,
            element,
            hwnd,
            instance,
            runtime_id: runtime_id_target.to_vec(),
            automation_id: automation_id.to_owned(),
            _com: com,
        }))
    }

    pub fn occlusion_ok(
        hwnd: isize,
        instance: WindowInstance,
        runtime_id_target: &[i32],
        automation_id: &str,
        x: f64,
        y: f64,
    ) -> Result<bool, ProtocolError> {
        let (_com, uia, target) = resolve(hwnd, instance, runtime_id_target, automation_id)
            .map_err(|error| before_delivery(error))?;
        let unoccluded = (|| -> Result<bool, ProtocolError> {
            let target_id = runtime_id(&target).map_err(|message| before_delivery(message))?;
            let walker = unsafe {
                uia.ControlViewWalker()
                    .map_err(|e| before_delivery(format!("ControlViewWalker: {e}")))?
            };
            crate::guard::hit_ancestry(
                &target_id,
                || {
                    let point = POINT {
                        x: x.round() as i32,
                        y: y.round() as i32,
                    };
                    // SAFETY: owned live automation interface on this COM-initialized thread.
                    unsafe { uia.ElementFromPoint(point) }
                        .map_err(|e| before_delivery(format!("ElementFromPoint: {e}")))
                },
                |element| runtime_id_or_empty(element).map_err(|message| before_delivery(message)),
                |element| {
                    // SAFETY: owned walker/element; optional_element distinguishes null end from failure.
                    optional_element(unsafe { walker.GetParentElement(element) })
                        .map_err(|message| before_delivery(message))
                },
            )
        })();
        crate::window::ensure_instance(hwnd, instance, unoccluded)
    }

    /// Resolve the observed element of `hwnd` only while it is the `instance` the
    /// element was observed in. This is the exact element every caller then reads
    /// or mutates, so the instance is rechecked after ElementFromHandle and the
    /// RuntimeId search; a replacement or an error seen across one is refused as
    /// [`crate::window::STALE_INSTANCE`].
    fn resolve(
        hwnd: isize,
        instance: WindowInstance,
        runtime_id_target: &[i32],
        automation_id: &str,
    ) -> Result<(ComGuard, IUIAutomation, IUIAutomationElement), OwnedWalkError> {
        if runtime_id_target.is_empty() {
            return Err("Element reference is stale".to_owned().into());
        }
        let (root, element) = walk_instance(hwnd, instance, |root| {
            let element = find_in_root(&root, runtime_id_target, automation_id)?;
            Ok::<_, OwnedWalkError>((root, element))
        })?;
        let UiaRoot { uia, com, .. } = root;
        Ok((com, uia, element))
    }

    /// Find the observed element inside an acquired root by RuntimeId.
    fn find_in_root(
        root: &UiaRoot,
        runtime_id_target: &[i32],
        automation_id: &str,
    ) -> Result<IUIAutomationElement, OwnedWalkError> {
        if runtime_id_target.is_empty() {
            return Err("Element reference is stale".to_owned().into());
        }
        crate::deadline::check()?;
        let _discovery = DiscoveryLease::begin(&root.uia, &root.root)?;
        if runtime_id(&root.root)?.as_slice() == runtime_id_target {
            ensure_observed_automation_id(&root.root, automation_id)?;
            return Ok(root.root.clone());
        }
        // An AutomationId can be reused after destruction. Never substitute it
        // for the observed RuntimeId, even when only one matching node exists.
        let (found, _) = bounded_elements(&root.uia, &root.root)?;
        // Its own budget: a walk cut short by time must still be searched.
        let deadline = std::time::Instant::now() + WALK_BUDGET;
        let element = super::find_runtime_id(
            found,
            runtime_id_target,
            || std::time::Instant::now() >= deadline,
            runtime_id,
        )?;
        ensure_observed_automation_id(&element, automation_id)?;
        Ok(element)
    }

    fn ensure_observed_automation_id(
        element: &IUIAutomationElement,
        observed: &str,
    ) -> Result<(), String> {
        // An observed ID is an additional constraint, never a locator fallback.
        if observed.is_empty() {
            return Ok(());
        }
        // SAFETY: the element is live and COM is initialized on this thread.
        let actual = unsafe { element.CurrentAutomationId() }
            .map_err(|error| format!("CurrentAutomationId: {error}"))?
            .to_string();
        if actual != observed {
            return Err("Element reference is stale".to_owned());
        }
        Ok(())
    }

    fn read_text_from_element(element: &IUIAutomationElement) -> String {
        if let Ok(pattern) =
            unsafe { element.GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId) }
        {
            if let Ok(range) = unsafe { pattern.DocumentRange() } {
                if let Ok(value) = unsafe { range.GetText(-1) } {
                    let text = value.to_string();
                    if !text.is_empty() {
                        return text;
                    }
                }
            }
        }
        if let Ok(pattern) =
            unsafe { element.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId) }
        {
            if let Ok(value) = unsafe { pattern.CurrentValue() } {
                let text = value.to_string();
                if !text.is_empty() {
                    return text;
                }
            }
        }
        unsafe { element.CurrentName().unwrap_or_default().to_string() }
    }

    // -----------------------------------------------------------------------
    // COM lifetime guard
    // -----------------------------------------------------------------------

    /// Calls `CoInitializeEx` on construction and `CoUninitialize` on drop.
    struct ComGuard;

    impl ComGuard {
        fn new() -> Result<Self, String> {
            // SAFETY: COM must be initialised for the calling thread before
            // any UIA calls.  S_OK (0) and S_FALSE (1) are both success
            // indicators; only a negative HRESULT means failure.
            let hr = unsafe { CoInitializeEx(Some(std::ptr::null()), COINIT_MULTITHREADED) };
            if hr.0 < 0 {
                return Err(format!("CoInitializeEx failed: {:#010x}", hr.0));
            }
            Ok(Self)
        }
    }

    impl Drop for ComGuard {
        fn drop(&mut self) {
            // SAFETY: each successful CoInitializeEx (including S_FALSE) must
            // be balanced with a CoUninitialize.
            unsafe {
                CoUninitialize();
            }
        }
    }
}

/// What a scrollable `ScrollPattern` axis reports.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ScrollAxis {
    /// Part of the content in view, in percent.
    pub view_size: f64,
    /// Scroll position, 0 to 100, or -1 when the provider reports none.
    pub percent: f64,
    /// The element's height or width on that axis, in screen pixels.
    pub extent: f64,
}

/// The calls a ref scroll makes on its resolved element.
pub trait ScrollTarget {
    /// The vertical or horizontal axis, `None` when it cannot scroll.
    ///
    /// # Errors
    /// A property read that fails, before anything was changed.
    fn axis(&self, vertical: bool) -> Result<Option<ScrollAxis>, crate::ProtocolError>;
    /// Refuse once the element no longer has its observed identity, is disabled or
    /// offscreen, or the window is no longer the observed one.
    ///
    /// # Errors
    /// The refusal, before the write that follows.
    fn check(&self) -> Result<(), crate::ProtocolError>;
    /// One line step toward the signs of `x` and `y`; 0 leaves that axis alone.
    ///
    /// # Errors
    /// A failed step, whose delivery is uncertain.
    fn scroll(&self, x: f64, y: f64) -> Result<(), crate::ProtocolError>;
    /// Write absolute positions in percent; `None` leaves that axis alone.
    ///
    /// # Errors
    /// A failed write, whose delivery is uncertain.
    fn set_percent(&self, x: Option<f64>, y: Option<f64>) -> Result<(), crate::ProtocolError>;
    /// The position of one axis, `None` when it cannot be read from the observed window.
    fn percent(&self, vertical: bool) -> Option<f64>;
}

#[cfg(windows)]
pub use native::{
    acquire_root, focus_for_input, focused_receiver, live_elements, live_elements_owned,
    occlusion_ok, press, read_text_in_root, root_elements, scroller, set_text, snapshot,
    uia_extract, window_runtime_id, ElementSnapshot, Focus, PressResult, Scroller, SetTextResult,
    UiaRoot,
};

#[cfg(not(windows))]
#[derive(Clone, Debug)]
pub struct ElementSnapshot {
    pub rect: (f64, f64, f64, f64),
    pub runtime_id: Vec<i32>,
}
#[cfg(not(windows))]
pub enum PressResult {
    Invoked,
    Toggled(bool),
    Selected(bool),
    Expanded,
    LegacyDefaultAction,
    NoPattern,
}
#[cfg(not(windows))]
pub enum SetTextResult {
    Set { value: Option<String> },
    NoPattern,
}
#[cfg(not(windows))]
pub fn read_text_in_root(
    root: UiaRoot,
    _runtime_id: &[i32],
    _automation_id: &str,
) -> Result<String, OwnedWalkError> {
    match root {}
}
/// Uninhabited off Windows: no UIA root can be acquired.
#[cfg(not(windows))]
pub enum UiaRoot {}
#[cfg(not(windows))]
pub fn acquire_root(_hwnd: isize) -> Result<UiaRoot, String> {
    Err("UIA is only supported on Windows".to_owned())
}
#[cfg(not(windows))]
pub fn root_elements(root: UiaRoot) -> Result<UiaExtraction, String> {
    match root {}
}
#[cfg(not(windows))]
pub fn live_elements(_hwnd: isize) -> Result<UiaExtraction, String> {
    Ok(UiaExtraction {
        elements: Vec::new(),
        complete: true,
    })
}
/// Extract live UIA elements for `hwnd` only while its window instance stays `instance`.
#[cfg(not(windows))]
pub fn live_elements_owned(
    _hwnd: isize,
    _instance: crate::window::WindowInstance,
) -> Result<UiaExtraction, OwnedWalkError> {
    Ok(UiaExtraction {
        elements: Vec::new(),
        complete: true,
    })
}
#[cfg(not(windows))]
pub fn snapshot(
    _hwnd: isize,
    _instance: crate::window::WindowInstance,
    _runtime_id: &[i32],
    _automation_id: &str,
) -> Result<ElementSnapshot, OwnedWalkError> {
    Err("UIA is only supported on Windows".to_owned().into())
}
#[cfg(not(windows))]
pub fn press(
    _hwnd: isize,
    _instance: crate::window::WindowInstance,
    _runtime_id: &[i32],
    _automation_id: &str,
) -> Result<PressResult, crate::ProtocolError> {
    Err(crate::ProtocolError::new(
        "UIA is only supported on Windows",
        crate::ErrorCode::UnsupportedPlatform,
    ))
}
#[cfg(not(windows))]
pub fn set_text(
    _hwnd: isize,
    _instance: crate::window::WindowInstance,
    _runtime_id: &[i32],
    _automation_id: &str,
    _text: &str,
) -> Result<SetTextResult, crate::ProtocolError> {
    Err(crate::ProtocolError::new(
        "UIA is only supported on Windows",
        crate::ErrorCode::UnsupportedPlatform,
    ))
}
/// Verify keyboard focus is on the live target before physical key input.
#[cfg(not(windows))]
pub fn focus_for_input(
    _hwnd: isize,
    _instance: crate::window::WindowInstance,
    _runtime_id: &[i32],
    _automation_id: &str,
    _keyboard: crate::guard::Keyboard,
    _moved: &mut bool,
) -> Result<(), crate::ProtocolError> {
    Err(crate::ProtocolError::new(
        "UIA is only supported on Windows",
        crate::ErrorCode::UnsupportedPlatform,
    ))
}
/// Off Windows there is no focus to read.
#[cfg(not(windows))]
pub struct Focus {
    /// Where focus sits relative to the target.
    pub receiver: crate::guard::Receiver,
    /// Executables of the focused element's process and of its nearest native window,
    /// `None` where unidentified; empty when focus is outside the target.
    pub owners: Vec<Option<String>>,
}

/// Locate keyboard focus relative to a target in the admitted window.
#[cfg(not(windows))]
pub fn focused_receiver(
    _hwnd: isize,
    _instance: crate::window::WindowInstance,
    _target: Option<&[i32]>,
    _input: crate::guard::Keyboard,
) -> Result<Focus, crate::ProtocolError> {
    Err(crate::ProtocolError::new(
        "UIA is only supported on Windows",
        crate::ErrorCode::UnsupportedPlatform,
    ))
}
/// RuntimeId of the window's own UIA element.
#[cfg(not(windows))]
pub fn window_runtime_id(
    _hwnd: isize,
    _instance: crate::window::WindowInstance,
) -> Result<Vec<i32>, OwnedWalkError> {
    Err("UIA is only supported on Windows".to_owned().into())
}
/// Off Windows no `ScrollPattern` can be resolved, so none exists.
#[cfg(not(windows))]
pub enum Scroller {}
#[cfg(not(windows))]
impl ScrollTarget for Scroller {
    fn axis(&self, _vertical: bool) -> Result<Option<ScrollAxis>, crate::ProtocolError> {
        match *self {}
    }
    fn check(&self) -> Result<(), crate::ProtocolError> {
        match *self {}
    }
    fn scroll(&self, _x: f64, _y: f64) -> Result<(), crate::ProtocolError> {
        match *self {}
    }
    fn set_percent(&self, _x: Option<f64>, _y: Option<f64>) -> Result<(), crate::ProtocolError> {
        match *self {}
    }
    fn percent(&self, _vertical: bool) -> Option<f64> {
        match *self {}
    }
}
/// Off Windows there is no UIA to resolve an element with.
#[cfg(not(windows))]
pub fn scroller(
    _hwnd: isize,
    _instance: crate::window::WindowInstance,
    _runtime_id: &[i32],
    _automation_id: &str,
) -> Result<Option<Scroller>, crate::ProtocolError> {
    Err(crate::ProtocolError::new(
        "UIA is only supported on Windows",
        crate::ErrorCode::UnsupportedPlatform,
    ))
}
#[cfg(not(windows))]
pub fn occlusion_ok(
    _hwnd: isize,
    _instance: crate::window::WindowInstance,
    _runtime_id: &[i32],
    _automation_id: &str,
    _x: f64,
    _y: f64,
) -> Result<bool, crate::ProtocolError> {
    Err(crate::ProtocolError::new(
        "UIA is only supported on Windows",
        crate::ErrorCode::UnsupportedPlatform,
    ))
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod unit_tests {
    fn assert_deadline<T: std::fmt::Debug>(result: Result<T, OwnedWalkError>) {
        let refusal = result.unwrap_err().message_or_refusal().unwrap_err();
        assert_eq!(refusal.code, crate::ErrorCode::InputDeadlineExpired);
    }

    #[test]
    fn a_replaced_window_refusal_names_the_caller_that_mapped_it() {
        let line = line!() + 1;
        let refusal = OwnedWalkError::RootStale.message_or_refusal();
        let report = refusal.unwrap_err().exit_report("act");
        assert!(
            report.contains(&format!("raised=uia.rs:{line} ")),
            "{report}"
        );
    }

    #[test]
    fn a_uia_failure_past_the_deadline_is_the_deadline_refusal() {
        let failed = || OwnedWalkError::from("UIA tree-walker provider failure".to_owned());
        // With time left it keeps its own text, for the caller's code.
        let message = crate::deadline::within(|| false, || failed().message_or_refusal());
        assert_eq!(message, Ok("UIA tree-walker provider failure".to_owned()));
        crate::deadline::within(
            || true,
            || {
                assert_deadline::<()>(Err(failed()));
                // A replaced window is still what the lookup found.
                let replaced = OwnedWalkError::RootStale.message_or_refusal();
                assert_eq!(replaced.unwrap_err().code, crate::ErrorCode::RootStale);
            },
        );
    }

    #[test]
    fn the_runtime_id_scan_is_bounded_by_its_budget_and_the_request_deadline() {
        use super::find_runtime_id;
        use std::cell::Cell;
        let reads = Cell::new(0);
        let id = |element: &i32| {
            reads.set(reads.get() + 1);
            Ok::<_, String>(vec![*element])
        };
        assert_eq!(find_runtime_id(vec![1, 2, 3], &[2], || false, id), Ok(2));
        assert_eq!(reads.replace(0), 2);
        let stale = Err(OwnedWalkError::Uia("Element reference is stale".to_owned()));
        assert_eq!(find_runtime_id(vec![1, 2], &[3], || false, id), stale);
        assert_eq!(reads.replace(0), 2);
        // Out of time after two reads: no further provider call.
        assert_eq!(
            find_runtime_id(vec![1, 2, 3], &[3], || reads.get() >= 2, id),
            stale
        );
        assert_eq!(reads.replace(0), 2);
        let late =
            crate::deadline::within(|| true, || find_runtime_id(vec![1], &[1], || false, id));
        assert_deadline(late);
        let cut_short =
            crate::deadline::within(|| true, || find_runtime_id(Vec::new(), &[1], || false, id));
        assert_deadline(cut_short);
        assert_eq!(reads.get(), 0);
        let failed = find_runtime_id(vec![1], &[1], || false, |_| Err("gone".to_owned()));
        assert_eq!(failed, Err(OwnedWalkError::Uia("gone".to_owned())));
    }

    #[test]
    fn typed_text_refuses_only_clickable_leaves_before_focusing_them() {
        use super::{control_type_to_role, focus_may_reach_edit};
        // UIA control type IDs: Button, CheckBox, RadioButton, Hyperlink, SplitButton,
        // MenuItem, TabItem, ListItem, TreeItem, Text, Image.
        for id in [
            50000, 50002, 50013, 50005, 50031, 50011, 50019, 50007, 50024, 50020, 50006,
        ] {
            assert!(!focus_may_reach_edit(control_type_to_role(id)), "{id}");
        }
        // Edit, Window, Pane, Group, Custom, Document, ComboBox, Spinner, DataItem.
        for id in [
            50004, 50032, 50033, 50026, 50025, 50030, 50003, 50016, 50029,
        ] {
            assert!(focus_may_reach_edit(control_type_to_role(id)), "{id}");
        }
    }

    use super::*;
    use crate::refs::NativeHandle;
    use serde_json::json;

    // -- Platform support check (non-Windows) -------------------------------

    #[test]
    #[cfg(not(windows))]
    fn test_extract_elements_empty_on_non_windows() {
        let mut store = RefStore::new();
        let result = extract_elements(&mut store, 0);
        assert!(result.is_empty());
        let instance = crate::window::WindowInstance {
            pid: 0,
            process_started: 0,
            token: 0,
        };
        let from_el = extract_elements_from(&mut store, 0, instance, &[], "").unwrap();
        assert!(from_el.elements.is_empty());
        assert!(from_el.complete);
        let live = live_elements(0).unwrap();
        assert!(live.elements.is_empty());
        assert!(live.complete);
    }

    // -- Owner-bound walk ----------------------------------------------------

    #[test]
    fn owned_walk_reports_an_acquire_refusal_across_owner_loss_as_root_stale() {
        // `acquire_root` refuses a closed HWND through its own desktop check.
        for after in [None, Some(8)] {
            let mut owners = [Some(7), after].into_iter();
            let result = walk_owned_root(
                22,
                7,
                |_| owners.next().expect("unexpected owner check"),
                |_| -> Result<(), String> { Err("coordinate_blocked".to_owned()) },
                |()| -> Result<(), String> { panic!("must not walk a refused root") },
            );
            assert_eq!(result, Err(OwnedWalkError::RootStale));
        }
        let mut owners = [Some(7), Some(7)].into_iter();
        let result = walk_owned_root(
            22,
            7,
            |_| owners.next().expect("unexpected owner check"),
            |_| -> Result<(), String> { Err("coordinate_blocked".to_owned()) },
            |()| -> Result<(), String> { panic!("must not walk a refused root") },
        );
        assert_eq!(
            result,
            Err(OwnedWalkError::Uia("coordinate_blocked".to_owned()))
        );
    }

    #[test]
    fn owned_walk_never_returns_an_element_resolved_across_a_replacement() {
        // `resolve` acquires the root and finds the delivery element through this walk:
        // a replacement at the second sample (after ElementFromHandle) or the last one
        // (after the RuntimeId search) refuses the element every mutation would use.
        for (owners, searched) in [
            ([Some(7), Some(8), Some(7)], false),
            ([Some(7), Some(7), None], true),
        ] {
            let mut owners = owners.into_iter();
            let mut search_ran = false;
            let result = walk_owned_root(
                22,
                7,
                |_| owners.next().expect("unexpected owner check"),
                |_| Ok("root"),
                |root| {
                    search_ran = true;
                    Ok::<_, String>((root, "element"))
                },
            );
            assert_eq!(result, Err(OwnedWalkError::RootStale));
            assert_eq!(search_ran, searched);
        }
    }

    // -- Role mapping (cross-platform) --------------------------------------

    #[test]
    fn test_control_type_to_role_all_standard_types() {
        let cases = [
            (50000, "button"),
            (50001, "calendar"),
            (50002, "checkbox"),
            (50003, "comboBox"),
            (50004, "edit"),
            (50005, "link"),
            (50006, "image"),
            (50007, "listItem"),
            (50008, "list"),
            (50009, "menu"),
            (50010, "menuBar"),
            (50011, "menuItem"),
            (50012, "progressBar"),
            (50013, "radio"),
            (50014, "scrollBar"),
            (50015, "slider"),
            (50016, "spinner"),
            (50017, "statusBar"),
            (50018, "tab"),
            (50019, "tabItem"),
            (50020, "text"),
            (50021, "toolBar"),
            (50022, "toolTip"),
            (50023, "tree"),
            (50024, "treeItem"),
            (50025, "unknown"),
            (50026, "group"),
            (50027, "thumb"),
            (50028, "dataGrid"),
            (50029, "dataItem"),
            (50030, "document"),
            (50031, "splitButton"),
            (50032, "window"),
            (50033, "pane"),
            (50034, "header"),
            (50035, "headerItem"),
            (50036, "table"),
            (50037, "titleBar"),
            (50038, "separator"),
            (50039, "semanticZoom"),
            (50040, "appBar"),
        ];
        for (id, expected) in cases {
            assert_eq!(control_type_to_role(id), expected, "control type {id}");
        }
    }

    #[test]
    fn test_control_type_to_role_unknown() {
        assert_eq!(control_type_to_role(99999), "unknown");
        assert_eq!(control_type_to_role(0), "unknown");
    }

    // -- Element JSON shape (cross-platform) --------------------------------

    #[test]
    fn test_element_json_shape() {
        let mut store = RefStore::new();
        let eref = store.insert_element(NativeHandle::new(0));
        let ref_str = eref.to_string();

        let element = json!({
            "ref": ref_str,
            "role": "edit",
            "label": "Test Label",
            "automationId": "1001",
            "runtimeId": [42, 7, 9],
            "className": "Edit",
            "bounds": {
                "x": 10,
                "y": 20,
                "width": 100,
                "height": 30,
            },
            "capabilities": {
                "isEnabled": true,
                "isOffscreen": false,
                "isKeyboardFocusable": true,
            },
        });

        assert_eq!(element["ref"].as_str(), Some("@e1"));
        assert_eq!(element["role"].as_str(), Some("edit"));
        assert_eq!(element["label"].as_str(), Some("Test Label"));
        assert_eq!(element["automationId"].as_str(), Some("1001"));
        let runtime_id = element["runtimeId"]
            .as_array()
            .unwrap()
            .iter()
            .map(|value| value.as_i64().unwrap() as i32)
            .collect::<Vec<_>>();
        assert_eq!(runtime_id, vec![42, 7, 9]);
        assert_eq!(element["className"].as_str(), Some("Edit"));
        assert!(element["bounds"].is_object());
        assert_eq!(element["bounds"]["x"], 10);
        assert_eq!(element["bounds"]["y"], 20);
        assert_eq!(element["bounds"]["width"], 100);
        assert_eq!(element["bounds"]["height"], 30);
        assert!(element["capabilities"].is_object());
        assert_eq!(element["capabilities"]["isEnabled"], true);
        assert_eq!(element["capabilities"]["isOffscreen"], false);
        assert_eq!(element["capabilities"]["isKeyboardFocusable"], true);
    }

    #[test]
    fn pressability_annotation_matrix_matches_grounding_ladder() {
        let base = ElementAnnotationSignals::default();
        assert!(!annotation_can_press(&base));

        let cases = [
            ElementAnnotationSignals {
                invoke: true,
                ..base.clone()
            },
            ElementAnnotationSignals {
                toggle: true,
                ..base.clone()
            },
            ElementAnnotationSignals {
                selection_item: true,
                ..base.clone()
            },
            ElementAnnotationSignals {
                expand_collapse: true,
                ..base.clone()
            },
            ElementAnnotationSignals {
                legacy_default_action: true,
                ..base.clone()
            },
        ];
        for signals in cases {
            assert!(annotation_can_press(&signals));
        }
    }

    #[test]
    fn text_editable_annotation_matrix_matches_set_text_grounding() {
        assert!(!annotation_can_set_text(
            &ElementAnnotationSignals::default()
        ));
        assert!(annotation_can_set_text(&ElementAnnotationSignals {
            value: true,
            value_read_only: Some(false),
            ..Default::default()
        }));
        assert!(!annotation_can_set_text(&ElementAnnotationSignals {
            value: true,
            value_read_only: Some(true),
            ..Default::default()
        }));
        assert!(annotation_can_set_text(&ElementAnnotationSignals {
            text: true,
            ..Default::default()
        }));
    }

    #[test]
    fn test_ax_targets_response_shape() {
        // Simulate the screenshot response with axTargets.
        let mut store = RefStore::new();
        let eref = store.insert_element(NativeHandle::new(0));
        let ref_str = eref.to_string();

        let response = json!({
            "target": "@w1",
            "capture": {
                "stateId": "s-0",
                "width": 800,
                "height": 600,
                "imageFormat": "png",
                "imageBase64": "dummy",
            },
            "axTargets": [
                {
                    "ref": ref_str,
                    "role": "edit",
                    "label": "Address bar",
                    "automationId": "1001",
                    "className": "Edit",
                    "bounds": { "x": 0, "y": 0, "width": 800, "height": 30 },
                    "capabilities": {
                        "isEnabled": true,
                        "isOffscreen": false,
                        "isKeyboardFocusable": true,
                    },
                }
            ],
            "warnings": [],
        });

        assert_eq!(response["target"].as_str(), Some("@w1"));
        assert!(response["capture"].is_object());
        assert!(response["warnings"].is_array());
        assert!(response["axTargets"].is_array());

        let targets = response["axTargets"].as_array().unwrap();
        assert_eq!(targets.len(), 1);
        assert_eq!(targets[0]["ref"].as_str(), Some("@e1"));
        assert_eq!(targets[0]["role"].as_str(), Some("edit"));
    }

    // -- Bounded walk & completeness tests (cross-platform) -----------------

    #[derive(Clone)]
    struct FakeElement {
        bounds: Result<(i32, i32, i32, i32), String>,
        offscreen: Result<bool, String>,
        control_type: Result<u32, String>,
        name: Result<String, String>,
        automation_id: Result<String, String>,
        class_name: Result<String, String>,
        enabled: Result<bool, String>,
        focusable: Result<bool, String>,
        password: Result<bool, String>,
        value: Result<(String, Option<bool>), String>,
        signals: Result<(ElementAnnotationSignals, bool), String>,
    }

    impl Default for FakeElement {
        fn default() -> Self {
            Self {
                bounds: Ok((10, 20, 110, 50)),
                offscreen: Ok(false),
                control_type: Ok(UIA_BUTTON_CONTROL),
                name: Ok("Ready".to_owned()),
                automation_id: Ok("btn-1".to_owned()),
                class_name: Ok("Button".to_owned()),
                enabled: Ok(true),
                focusable: Ok(true),
                password: Ok(false),
                value: Ok(("ok".to_owned(), Some(false))),
                signals: Ok((
                    ElementAnnotationSignals {
                        invoke: true,
                        value: true,
                        value_read_only: Some(false),
                        ..Default::default()
                    },
                    false,
                )),
            }
        }
    }

    impl ElementSource for FakeElement {
        fn control_type(&self) -> Result<u32, String> {
            self.control_type.clone()
        }
        fn bounding_rect(&self) -> Result<(i32, i32, i32, i32), String> {
            self.bounds.clone()
        }
        fn is_offscreen(&self) -> Result<bool, String> {
            self.offscreen.clone()
        }
        fn name(&self) -> Result<String, String> {
            self.name.clone()
        }
        fn automation_id(&self) -> Result<String, String> {
            self.automation_id.clone()
        }
        fn class_name(&self) -> Result<String, String> {
            self.class_name.clone()
        }
        fn is_enabled(&self) -> Result<bool, String> {
            self.enabled.clone()
        }
        fn is_keyboard_focusable(&self) -> Result<bool, String> {
            self.focusable.clone()
        }
        fn is_password(&self) -> Result<bool, String> {
            self.password.clone()
        }
        fn value_and_read_only(&self) -> Result<(String, Option<bool>), String> {
            self.value.clone()
        }
        fn annotation_signals(
            &self,
            _value_read_only: Option<bool>,
        ) -> Result<(ElementAnnotationSignals, bool), String> {
            self.signals.clone()
        }
    }

    #[test]
    fn bounded_walk_flags_depth_13_truncation_and_completes_depth_12_leaf() {
        // Chain of depth 0..=13 (14 nodes): limit 12 stops at depth 12 and sees child 13.
        let deep = walk_bounded_elements(
            0usize,
            200,
            12,
            || false,
            |&node| Ok::<Option<usize>, String>((node < 13).then_some(node + 1)),
            |_| Ok(None),
        )
        .unwrap();
        assert_eq!(deep.elements, (0..=12).collect::<Vec<_>>());
        assert!(deep.truncated, "a child at depth 13 must mark truncation");

        // Chain of depth 0..=12 (13 nodes): leaf at depth 12 has no child, so complete.
        let exact = walk_bounded_elements(
            0usize,
            200,
            12,
            || false,
            |&node| Ok::<Option<usize>, String>((node < 12).then_some(node + 1)),
            |_| Ok(None),
        )
        .unwrap();
        assert_eq!(exact.elements, (0..=12).collect::<Vec<_>>());
        assert!(!exact.truncated, "a leaf at the depth limit is complete");
    }

    #[test]
    fn bounded_walk_flags_node_budget_and_deadline_truncation() {
        // Exact node fit (root + 2 leaf children, budget 3) is complete.
        let fit = walk_bounded_elements(
            0usize,
            3,
            64,
            || false,
            |&node| Ok::<Option<usize>, String>((node == 0).then_some(1)),
            |&node| Ok((node == 1).then_some(2)),
        )
        .unwrap();
        assert_eq!(fit.elements, vec![0, 1, 2]);
        assert!(!fit.truncated);

        // One extra sibling beyond budget 3 truncates.
        let over_siblings = walk_bounded_elements(
            0usize,
            3,
            64,
            || false,
            |&node| Ok::<Option<usize>, String>((node == 0).then_some(1)),
            |&node| Ok((node == 1 || node == 2).then_some(node + 1)),
        )
        .unwrap();
        assert_eq!(over_siblings.elements, vec![0, 1, 2]);
        assert!(over_siblings.truncated);

        fn no_child(_: &usize) -> Result<Option<usize>, String> {
            Ok(None)
        }
        let no_deadline = || false;

        // Zero node budget truncates before visiting root.
        let zero = walk_bounded_elements(0usize, 0, 64, no_deadline, no_child, no_child).unwrap();
        assert!(zero.elements.is_empty());
        assert!(zero.truncated);

        // Immediate deadline expiration truncates before root.
        let expired_immediately =
            walk_bounded_elements(0usize, 200, 64, || true, no_child, no_child).unwrap();
        assert!(expired_immediately.elements.is_empty());
        assert!(expired_immediately.truncated);

        // Deadline expiring while queueing siblings truncates cleanly.
        let mut checks = 0usize;
        let expired_in_siblings = walk_bounded_elements(
            0usize,
            200,
            64,
            || {
                checks += 1;
                checks >= 3
            },
            |&node| Ok::<Option<usize>, String>((node == 0).then_some(1)),
            |&node| Ok((node == 1).then_some(2)),
        )
        .unwrap();
        assert_eq!(expired_in_siblings.elements, vec![0]);
        assert!(expired_in_siblings.truncated);
        assert!(format!("{expired_in_siblings:?}").contains("truncated: true"));

        // Provider error propagates instead of yielding a partial walk.
        let err = walk_bounded_elements(
            0usize,
            200,
            64,
            no_deadline,
            |_| Err::<Option<usize>, _>("provider failed".to_owned()),
            no_child,
        )
        .unwrap_err();
        assert_eq!(err, "provider failed");
        assert!(no_child(&0).unwrap().is_none());
        assert!(!no_deadline());
    }

    #[test]
    fn element_json_distinguishes_intentional_filtering_from_com_failures() {
        let mut store = RefStore::new();
        // Readable onscreen node is included without truncation.
        let ok = build_element_json(&mut store, &FakeElement::default(), vec![1], vec![2]);
        assert!(matches!(ok, ElementRead::Included(_)));
        assert!(format!("{ok:?}").contains("Included"));
        let ElementRead::Included(value) = ok else {
            unreachable!();
        };
        assert_eq!(value["role"], "button");
        assert_eq!(value["label"], "Ready");
        assert_eq!(value["value"], "ok");
        assert!(value.get("truncated").is_none());

        // Legitimate empty extent and offscreen elements are filtered cleanly.
        for filtered in [
            FakeElement {
                bounds: Ok((10, 20, 10, 50)),
                ..Default::default()
            },
            FakeElement {
                bounds: Ok((10, 20, 50, 20)),
                ..Default::default()
            },
            FakeElement {
                offscreen: Ok(true),
                ..Default::default()
            },
        ] {
            assert_eq!(
                build_element_json(&mut store, &filtered, vec![1], vec![3]),
                ElementRead::Filtered
            );
        }

        // COM failures on bounds, offscreen, control type, or content properties are Unread, never Filtered.
        fn com_err<T>() -> Result<T, String> {
            Err("COM timeout".to_owned())
        }
        let unread_cases = [
            FakeElement {
                bounds: com_err(),
                offscreen: Ok(true),
                ..Default::default()
            },
            FakeElement {
                offscreen: com_err(),
                ..Default::default()
            },
            FakeElement {
                control_type: com_err(),
                ..Default::default()
            },
            FakeElement {
                name: com_err(),
                ..Default::default()
            },
            FakeElement {
                password: com_err(),
                value: Ok(("secret".to_owned(), Some(false))),
                ..Default::default()
            },
            FakeElement {
                value: com_err(),
                ..Default::default()
            },
            FakeElement {
                signals: com_err(),
                ..Default::default()
            },
            FakeElement {
                automation_id: com_err(),
                ..Default::default()
            },
            FakeElement {
                class_name: com_err(),
                ..Default::default()
            },
            FakeElement {
                enabled: com_err(),
                ..Default::default()
            },
            FakeElement {
                focusable: com_err(),
                ..Default::default()
            },
        ];
        for (idx, case) in unread_cases.into_iter().enumerate() {
            let read = build_element_json(&mut store, &case, vec![1], vec![10 + idx as i32]);
            assert!(matches!(read, ElementRead::Unread(_)));
            if let ElementRead::Unread(unread) = read {
                assert_eq!(unread["truncated"], json!(true));
                if idx == 0 {
                    assert!(
                        unread["bounds"].is_null(),
                        "unreadable bounds must remain null instead of inventing screen origin"
                    );
                } else {
                    assert!(unread["bounds"].is_object());
                }
                if idx == 4 {
                    assert_eq!(
                        unread["isPassword"], true,
                        "unreadable isPassword must fail closed as protected"
                    );
                    assert_eq!(
                        unread["value"], "",
                        "unreadable isPassword must fail closed and blank value"
                    );
                    assert_eq!(
                        unread["label"], "",
                        "unreadable isPassword must fail closed and blank label"
                    );
                }
            }
        }

        // Custom/unclassified control types must stay fail-closed even when IsPassword reports false.
        let custom_read = build_element_json(
            &mut store,
            &FakeElement {
                control_type: Ok(UIA_CUSTOM_CONTROL),
                password: Ok(false),
                name: Ok("Custom PIN".to_owned()),
                value: Ok(("1234".to_owned(), Some(false))),
                ..Default::default()
            },
            vec![1],
            vec![99],
        );
        match custom_read {
            ElementRead::Included(custom) => {
                assert_eq!(custom["role"], json!("unknown"));
                assert_eq!(custom["isPassword"], json!(true));
                assert_eq!(custom["label"], json!(""));
                assert_eq!(custom["value"], json!(""));
            }
            other => panic!("expected included fail-closed custom element, got {other:?}"),
        }
    }

    #[test]
    fn collect_elements_with_propagates_truncation_unread_and_filtered_nodes() {
        let mut store = RefStore::new();
        let id_empty = |_: &FakeElement| Ok::<Vec<i32>, String>(vec![]);
        let id_one = |_: &FakeElement| Ok::<Vec<i32>, String>(vec![1]);
        let not_expired = || false;

        // Complete walk with one filtered child stays complete.
        let complete = collect_elements_with(
            &mut store,
            BoundedWalk {
                elements: vec![
                    FakeElement::default(),
                    FakeElement {
                        offscreen: Ok(true),
                        ..Default::default()
                    },
                ],
                truncated: false,
            },
            not_expired,
            id_empty,
            id_one,
            build_element_json,
        )
        .unwrap();
        assert!(complete.complete);
        assert_eq!(complete.elements.len(), 1);
        assert!(format!("{complete:?}").contains("complete: true"));

        // Unread child marks extraction incomplete without dropping the node.
        let unread = collect_elements_with(
            &mut store,
            BoundedWalk {
                elements: vec![
                    FakeElement::default(),
                    FakeElement {
                        offscreen: Err("RPC_E_DISCONNECTED".to_owned()),
                        ..Default::default()
                    },
                ],
                truncated: false,
            },
            not_expired,
            id_empty,
            id_one,
            build_element_json,
        )
        .unwrap();
        assert!(!unread.complete);
        assert_eq!(unread.elements.len(), 2);
        assert_eq!(unread.elements[0]["truncated"], json!(true));
        assert_eq!(unread.elements[1]["truncated"], json!(true));

        // Serialization deadline marks extraction incomplete even with empty elements.
        let expired = collect_elements_with(
            &mut store,
            BoundedWalk {
                elements: vec![FakeElement::default()],
                truncated: false,
            },
            || true,
            id_empty,
            id_one,
            build_element_json,
        )
        .unwrap();
        assert!(!expired.complete);
        assert!(expired.elements.is_empty());

        // Provider runtime-id errors propagate cleanly instead of silently finishing.
        let id_err = collect_elements_with(
            &mut store,
            BoundedWalk {
                elements: vec![FakeElement::default()],
                truncated: false,
            },
            not_expired,
            id_empty,
            |_| Err("RuntimeId COM failure".to_owned()),
            build_element_json,
        )
        .unwrap_err();
        assert_eq!(id_err, "RuntimeId COM failure");
    }
}
