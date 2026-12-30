//! Minimal, dependency-light AT-SPI2 client built on zbus.
//!
//! Linux desktop accessibility is intentionally used in preference to global
//! pointer/keyboard injection: Action and EditableText calls are delivered to
//! applications in the background and do not steal focus.

use std::collections::{HashMap, HashSet, VecDeque};
use std::future::Future;
use std::os::fd::{AsRawFd, OwnedFd};
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use zbus::proxy::CacheProperties;
use zbus::zvariant::{OwnedObjectPath, OwnedValue, Value as ZValue};
use zbus::{Address, Connection, Proxy};

use crate::x11::{admit_before, InputState};
use crate::{ErrorCode, ProtocolError};

const DBUS_DESTINATION: &str = "org.freedesktop.DBus";
const DBUS_ROOT: &str = "/org/freedesktop/DBus";
const DBUS_INTERFACE: &str = "org.freedesktop.DBus";
const REGISTRY_DESTINATION: &str = "org.a11y.atspi.Registry";
const REGISTRY_ROOT: &str = "/org/a11y/atspi/accessible/root";
const ACCESSIBLE: &str = "org.a11y.atspi.Accessible";
const COMPONENT: &str = "org.a11y.atspi.Component";
const ACTION: &str = "org.a11y.atspi.Action";
// AtspiRole wire IDs from atspi/atspi-constants.h in GNOME/at-spi2-core.
const PASSWORD_TEXT_ROLE: u32 = 40;
const PROTECTED_LABEL: &str = "[protected]";
const MAX_ATSPI_ACTIONS: usize = 64;
/// How many live `Parent` links a scoped or explicit read may follow up to its root before it is
/// refused. Scoped looks nest, so this is above the 64-level snapshot depth clamp.
const MAX_ANCESTRY_DEPTH: usize = 256;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(2);
/// One deadline for a whole snapshot: scope checks, traversal and final validation. Its serial
/// per-child `Parent` checks, each bounded by `REQUEST_TIMEOUT`, otherwise add up past the
/// client's 15 s deadline and keep the request slot busy after the caller gave up (#1349).
const SNAPSHOT_TIMEOUT: Duration = Duration::from_secs(10);
/// How many applications one `list_roots` reads at a time. Serial reads of a batched
/// inventory add up past the client's 15 s deadline (#1320); this many overlap them
/// without flooding the accessibility bus.
const LIST_ROOTS_CONCURRENCY: usize = 4;
const EDITABLE_TEXT: &str = "org.a11y.atspi.EditableText";
pub const TEXT: &str = "org.a11y.atspi.Text";
/// The procfs mount that attributes an accessibility bus PID to its executable.
pub const PROC_ROOT: &str = "/proc";
/// Sandbox and bus-proxy executables whose connection PID is not a directly identifiable app,
/// e.g. Flatpak's shared `xdg-dbus-proxy`, `bwrap`, `flatpak`, `snap`, and `snap-confine`.
/// Roots owned by these stay unidentified (`executable: None`) and fail closed, while reporting
/// strictly scoped block-only aliases (#1912).
const SANDBOX_HOST_EXECUTABLES: [&str; 5] =
    ["xdg-dbus-proxy", "bwrap", "flatpak", "snap", "snap-confine"];
/// The most of a `/proc/<pid>/cmdline` or `/proc/<pid>/cgroup` read (#1333, #1912).
const MAX_PROC_FILE_BYTES: usize = 32 * 1024;
/// The most of `/proc/self/fdinfo/<fd>` read when verifying a `ProcessFD` pidfd (#1912).
/// An oversized `fdinfo` fails verification rather than silently truncating duplicate keys.
const MAX_FDINFO_BYTES: usize = 16 * 1024;
/// The longest script alias reported, a file name's usual limit.
const MAX_SCRIPT_ALIAS_BYTES: usize = 255;
/// Script extensions whose stem is also an alias, so `tool` blocks `tool.py`.
const SCRIPT_EXTENSIONS: [&str; 8] = [
    ".py", ".pyw", ".pyz", ".js", ".mjs", ".cjs", ".jar", ".java",
];
/// Role names that contradict a readable numeric role.
const PROTECTED_ROLE_NAMES: [&str; 3] = ["unknown", "invalid", "password text"];

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AccessibleRef {
    pub destination: String,
    pub path: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Rect {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

/// A root's policy identity: the executable of the process owning its bus connection.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Executable {
    /// The reported identity: the `exe` link basename without one kernel ` (deleted)` suffix.
    pub name: String,
    /// The literal `exe` link basename. It differs from `name` only when the link ends in
    /// ` (deleted)`: a replaced binary or a file literally named so. Both names can block.
    pub link_name: String,
    /// An interpreter's hosted script or module names from its app-controlled `cmdline`,
    /// e.g. `tool.py` and `tool` for `python3 /opt/tool.py`. Block-only, never identity.
    pub script_aliases: Vec<String>,
}

impl Executable {
    /// Names that may only add a block, never admit: the literal link name when it differs,
    /// then each script alias other than the identity, each once.
    pub fn block_aliases(&self) -> Vec<&str> {
        let mut aliases = Vec::new();
        let candidates = std::iter::once(self.link_name.as_str())
            .chain(self.script_aliases.iter().map(String::as_str));
        for alias in candidates {
            if alias != self.name && !aliases.contains(&alias) {
                aliases.push(alias);
            }
        }
        aliases
    }
}

/// Attribution read from `proc_root/<pid>`: the policy identity when the owning process is
/// itself an app (never a sandbox host), plus strictly block-only sandbox aliases.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ProcessAttribution {
    /// The policy identity when the owning process is an app, or `None` for sandbox hosts and
    /// unidentified/rejected owners.
    pub executable: Option<Executable>,
    /// Block-only names from sandbox hosts (`xdg-dbus-proxy`, `bwrap`, `flatpak`, `snap`,
    /// `snap-confine`), cgroup scopes, Snap `/snap/<name>/<rev>/` paths, or strictly parsed
    /// single-target launcher argv. Never identify, admit or unblock a root.
    pub sandbox_aliases: Vec<String>,
}

impl ProcessAttribution {
    /// Empty attribution for an unidentified or rejected bus owner.
    pub fn unidentified() -> Self {
        Self::default()
    }

    fn is_empty(&self) -> bool {
        self.executable.is_none() && self.sandbox_aliases.is_empty()
    }
}

#[derive(Debug, Clone)]
pub struct RootSnapshot {
    pub accessible: AccessibleRef,
    pub pid: u64,
    pub name: String,
    pub app_name: String,
    /// The policy identity: the executable of the root's own bus owner, `None` when unattributable.
    pub executable: Option<Executable>,
    /// Block-only sandbox aliases from the root's verified owning process (#1912).
    pub sandbox_aliases: Vec<String>,
    /// X11 `WM_CLASS` (instance, class) of the paired window. App-supplied metadata, not identity.
    pub wm_class: Option<(String, String)>,
    /// `WM_CLASS` of every window tied for an ambiguous pairing: never attributed to the root,
    /// only reported as block-only aliases, since a class can add a block but never admit.
    pub class_candidates: Vec<(String, String)>,
    pub role: String,
    pub frame: Option<Rect>,
    pub x11_window: Option<u32>,
    pub is_focused: bool,
    pub is_minimized: bool,
    pub z_order: Option<usize>,
}

/// The live owner of an exact root and the fresh metadata its X11 pairing ranks against.
#[derive(Debug, Clone)]
pub struct LiveRoot {
    pub pid: u64,
    pub executable: Option<Executable>,
    /// Block-only sandbox aliases from the root's verified owning process (#1912).
    pub sandbox_aliases: Vec<String>,
    /// The live accessible name, empty when unreadable or protected: no title evidence.
    pub name: String,
    /// The live screen extents, `None` when unreadable: no geometry evidence.
    pub frame: Option<Rect>,
}

#[derive(Debug, Clone)]
pub struct NodeSnapshot {
    pub reference: String,
    pub accessible: AccessibleRef,
    pub parent: Option<AccessibleRef>,
    pub name: String,
    pub role: String,
    pub description: String,
    pub value: String,
    pub interfaces: HashSet<String>,
    pub bounds: Option<Rect>,
    pub is_secure: bool,
    pub depth: usize,
    /// A field or the children of this node were not read, so the outline marks it `truncated`.
    pub unread: bool,
}

/// A best-effort tree plus the information needed to distinguish absence from missing data.
#[derive(Debug)]
pub struct Snapshot {
    pub nodes: Vec<NodeSnapshot>,
    pub incomplete: bool,
    pub root_fields_incomplete: bool,
}

impl NodeSnapshot {
    #[cfg(test)]
    pub(crate) fn minimal(accessible: AccessibleRef) -> Self {
        Self {
            reference: String::new(),
            accessible,
            parent: None,
            name: String::new(),
            role: String::new(),
            description: String::new(),
            value: String::new(),
            interfaces: HashSet::new(),
            bounds: None,
            is_secure: false,
            depth: 0,
            unread: false,
        }
    }

    pub fn searchable_text(&self) -> String {
        format!("{} {} {}", self.name, self.description, self.value).to_lowercase()
    }
}

#[derive(Clone)]
pub struct AtspiClient {
    connection: Connection,
    request_timeout: Duration,
    /// Bounds one snapshot end to end, see `SNAPSHOT_TIMEOUT`.
    snapshot_timeout: Duration,
    /// Its shutdown flag is checked at each semantic mutation.
    input: Arc<InputState>,
    /// The request deadline, checked at each semantic mutation; `None` sets none.
    deadline: Option<Instant>,
    /// The procfs mount used to attribute root PIDs to executables.
    proc_root: Arc<Path>,
    /// This helper's own unique D-Bus name, used to detect a bus PID namespace mismatch (#1912).
    self_bus_name: Option<Arc<str>>,
    /// This helper's own PID from `getpid()`, compared against the bus-reported PID for
    /// `self_bus_name`.
    local_pid: u64,
    /// Memoizes a confirmed same-PID-namespace check for this connection; mismatches and lookup
    /// failures are never cached as verified.
    namespace_verified: Arc<tokio::sync::OnceCell<()>>,
}

impl AtspiClient {
    pub async fn connect() -> Result<Self, ProtocolError> {
        let session = wait_for_reply(
            REQUEST_TIMEOUT,
            "session bus connection",
            Connection::session(),
        )
        .await?
        .map_err(unavailable)?;
        let address = accessibility_bus_address(&session, REQUEST_TIMEOUT).await?;
        let builder = zbus::connection::Builder::address(address).map_err(unavailable)?;
        let connection = wait_for_reply(
            REQUEST_TIMEOUT,
            "accessibility bus connection",
            builder.build(),
        )
        .await?
        .map_err(unavailable)?;
        Ok(Self::from_connection(connection, REQUEST_TIMEOUT))
    }

    /// Use an established accessibility connection with a per-request deadline, and
    /// the helper-wide input state's shutdown flag.
    pub fn from_connection(connection: Connection, request_timeout: Duration) -> Self {
        let self_bus_name = connection
            .unique_name()
            .map(|name| Arc::from(name.as_str()));
        Self {
            connection,
            request_timeout,
            snapshot_timeout: SNAPSHOT_TIMEOUT,
            input: InputState::shared(),
            deadline: None,
            proc_root: Arc::from(Path::new(PROC_ROOT)),
            self_bus_name,
            local_pid: current_pid(),
            namespace_verified: Arc::new(tokio::sync::OnceCell::new()),
        }
    }

    #[cfg(test)]
    fn with_self_bus_identity(self, self_bus_name: &str, local_pid: u64) -> Self {
        Self {
            self_bus_name: Some(Arc::from(self_bus_name)),
            local_pid,
            namespace_verified: Arc::new(tokio::sync::OnceCell::new()),
            ..self
        }
    }

    /// Check `input`'s shutdown flag at each semantic mutation instead, e.g. in tests.
    pub fn with_input_state(self, input: Arc<InputState>) -> Self {
        Self { input, ..self }
    }

    /// Refuse each semantic mutation past `deadline`, the request's. This is the client's
    /// request deadline for input; it does not bound snapshots, see `with_snapshot_timeout`.
    pub fn with_deadline(self, deadline: Instant) -> Self {
        Self {
            deadline: Some(deadline),
            ..self
        }
    }

    /// Bound each snapshot by `snapshot_timeout` instead of `SNAPSHOT_TIMEOUT`, e.g. in tests.
    /// Independent of the request deadline `with_deadline` sets, which only gates mutations.
    pub fn with_snapshot_timeout(self, snapshot_timeout: Duration) -> Self {
        Self {
            snapshot_timeout,
            ..self
        }
    }

    /// Attribute root PIDs through another procfs tree, e.g. a test fixture.
    pub fn with_proc_root(self, proc_root: &Path) -> Self {
        Self {
            proc_root: Arc::from(proc_root),
            ..self
        }
    }

    /// Refuse a semantic mutation once shutdown began or the request deadline passed.
    /// Checked right before `DoAction` or `SetTextContents`, after the proxy setup and
    /// every preparatory read, so an action admitted before shutdown or its deadline never
    /// first mutates the UI after it; a mutation already sent finishes and is never
    /// replayed.
    fn admit_mutation(&self) -> Result<(), ProtocolError> {
        if self.input.is_cancelled() {
            return Err(ProtocolError::new(
                "Helper is shutting down; the semantic action did not run",
                ErrorCode::Cancelled,
            ));
        }
        admit_before(self.deadline)
    }

    /// Bound a single request, keeping transport and reply errors distinct from a deadline.
    async fn request<T>(
        &self,
        operation: &str,
        request: impl Future<Output = zbus::Result<T>>,
    ) -> Result<T, ProtocolError> {
        wait_for_reply(self.request_timeout, operation, request)
            .await?
            .map_err(atspi_error)
    }

    pub async fn available() -> bool {
        Self::connect().await.is_ok()
    }

    async fn proxy<'a>(
        &'a self,
        accessible: &'a AccessibleRef,
        interface: &'a str,
    ) -> Result<Proxy<'a>, ProtocolError> {
        // These proxies are short-lived. Fetch a property directly rather than starting
        // a background `GetAll` that can outlive the request deadline.
        zbus::proxy::Builder::new(&self.connection)
            .destination(accessible.destination.as_str())
            .and_then(|builder| builder.path(accessible.path.as_str()))
            .and_then(|builder| builder.interface(interface))
            .map_err(atspi_error)?
            .cache_properties(CacheProperties::No)
            .build()
            .await
            .map_err(atspi_error)
    }

    async fn children(
        &self,
        accessible: &AccessibleRef,
    ) -> Result<Vec<AccessibleRef>, ProtocolError> {
        let proxy = self.proxy(accessible, ACCESSIBLE).await?;
        let member = "GetChildren";
        let children: Vec<(String, OwnedObjectPath)> =
            self.request(member, proxy.call(member, &())).await?;
        Ok(children
            .into_iter()
            .filter(|(destination, path)| !destination.is_empty() && path.as_str() != "/")
            .map(|(destination, path)| AccessibleRef {
                destination,
                path: path.to_string(),
            })
            .collect())
    }

    async fn string_property(
        &self,
        accessible: &AccessibleRef,
        property: &str,
    ) -> Result<String, ProtocolError> {
        let proxy = self.proxy(accessible, ACCESSIBLE).await?;
        self.request(property, proxy.get_property(property)).await
    }

    async fn role_name(&self, accessible: &AccessibleRef) -> Result<String, ProtocolError> {
        let proxy = self.proxy(accessible, ACCESSIBLE).await?;
        let member = "GetRoleName";
        self.request(member, proxy.call(member, &())).await
    }

    /// The live `Parent` link, as the provider reports it now; an unimplemented `Parent` is an
    /// error here.
    async fn parent(&self, accessible: &AccessibleRef) -> Result<AccessibleRef, ProtocolError> {
        let proxy = self.proxy(accessible, ACCESSIBLE).await?;
        let property = "Parent";
        let reply: zbus::Result<(String, OwnedObjectPath)> =
            wait_for_reply(self.request_timeout, property, proxy.get_property(property)).await?;
        match reply {
            Ok((destination, path)) => Ok(AccessibleRef {
                destination,
                path: path.to_string(),
            }),
            Err(error) if unknown_property(&error) => {
                Err(atspi_error("the provider does not implement `Parent`"))
            }
            Err(error) => Err(atspi_error(error)),
        }
    }

    /// Whether `child`'s live `Parent` is still `parent`, the node that listed it. A failed or
    /// timed-out read, or a provider that does not implement `Parent` (`UnknownProperty`),
    /// cannot confirm the `GetChildren` edge and fails closed (#1233, #1377).
    async fn parent_is(&self, child: &AccessibleRef, parent: &AccessibleRef) -> bool {
        self.parent(child).await.is_ok_and(|live| live == *parent)
    }

    /// Refuse unless every live ancestor of `accessible`, up to and including `root`, is on the
    /// root's connection and has a confirmed readable role, so a node inside a protected
    /// container is never read on its own (#1233). A protected, unclassified or unconfirmed
    /// ancestor, a parent on another connection, a chain that leaves the root's connection or
    /// passes `MAX_ANCESTRY_DEPTH` is `secure_text_unreadable`; a failed or timed-out `Parent`
    /// read, or a failed or timed-out role read of an ancestor, keeps its own error: only a role
    /// the provider did report can refuse with that code.
    pub async fn confirm_readable_ancestry(
        &self,
        root: &AccessibleRef,
        accessible: &AccessibleRef,
    ) -> Result<(), ProtocolError> {
        self.ancestry_chain(root, accessible).await.map(|_| ())
    }

    async fn ancestry_chain(
        &self,
        root: &AccessibleRef,
        accessible: &AccessibleRef,
    ) -> Result<Vec<VerifiedNode>, ProtocolError> {
        let mut chain = Vec::new();
        let mut current = accessible.clone();
        if current == *root {
            return Ok(chain);
        }
        for _ in 0..MAX_ANCESTRY_DEPTH {
            current = self.parent(&current).await?;
            if current.destination != root.destination {
                return Err(protected_ancestry());
            }
            let Some(role) = self.readable_role_fields(&current).await? else {
                return Err(protected_ancestry());
            };
            chain.push(VerifiedNode {
                node: current.clone(),
                role,
            });
            if current == *root {
                return Ok(chain);
            }
        }
        Err(protected_ancestry())
    }

    /// Refuse a scope unless `start` itself and every live ancestor up to `root` is readable,
    /// returning the verified role/ancestry chain so a later check also rejects role or ancestry
    /// changes between two readable states. Same error codes as `confirm_readable_ancestry`; a
    /// scope equal to the root still checks the root.
    async fn confirm_scope_chain(
        &self,
        root: &AccessibleRef,
        start: &AccessibleRef,
    ) -> Result<Vec<VerifiedNode>, ProtocolError> {
        let Some(role) = self.readable_role_fields(start).await? else {
            return Err(protected_ancestry());
        };
        let mut chain = vec![VerifiedNode {
            node: start.clone(),
            role,
        }];
        chain.extend(self.ancestry_chain(root, start).await?);
        Ok(chain)
    }

    /// Whether the edge from `parent` to `child` may still be followed: `parent` keeps both
    /// live role fields it was read with, and `child`'s live `Parent` is `parent` (#1233, #1913).
    /// Distinguishes a turned parent from an unconfirmed child link (moved, failed, timed out,
    /// or `UnknownProperty`) so callers redact and prune `parent` permanently without redacting
    /// a healthy sibling lister.
    async fn edge_confirmed(
        &self,
        parent: &AccessibleRef,
        expected: &VerifiedRole,
        child: &AccessibleRef,
    ) -> EdgeStatus {
        if !self.still_readable(parent, expected).await {
            return EdgeStatus::ParentTurned;
        }
        if self.parent_is(child, parent).await {
            EdgeStatus::Confirmed
        } else {
            EdgeStatus::EdgeUnconfirmed
        }
    }

    /// Whether a container still has both live role fields it was read with.
    async fn still_readable(&self, accessible: &AccessibleRef, expected: &VerifiedRole) -> bool {
        self.role_access(accessible).await == RoleAccess::Readable(expected.id)
            && self.role_name(accessible).await.ok().as_deref() == Some(expected.name.as_str())
    }

    /// Re-read surviving containers in `order`, permanently recording any container whose role
    /// or role name changed, turned protected, or failed to read. Already-turned or moved
    /// containers and their descendants are skipped.
    async fn recheck_containers<'a>(
        &self,
        order: impl IntoIterator<Item = &'a AccessibleRef>,
        roles: &HashMap<AccessibleRef, VerifiedRole>,
        turned: &mut HashSet<AccessibleRef>,
        moved: &HashSet<AccessibleRef>,
        parent_of: &HashMap<AccessibleRef, AccessibleRef>,
    ) {
        for container in order {
            if is_excluded(container, turned, Some(moved), parent_of) {
                continue;
            }
            if !self.still_readable(container, &roles[container]).await {
                turned.insert(container.clone());
            }
        }
    }

    /// The live readable role ID and role name when the numeric role is readable and the role
    /// name is nonblank and does not contradict it; `Ok(None)` when the provider reported a
    /// protected, unclassified, blank or contradicting role; read errors propagate.
    async fn readable_role_fields(
        &self,
        accessible: &AccessibleRef,
    ) -> Result<Option<VerifiedRole>, ProtocolError> {
        let Some(id) = classify_role(Some(self.role_id(accessible).await?)).readable() else {
            return Ok(None);
        };
        let name = self.role_name(accessible).await?;
        if name.trim().is_empty() || contradicts_readable_role(&name) {
            return Ok(None);
        }
        Ok(Some(VerifiedRole { id, name }))
    }

    async fn role_id(&self, accessible: &AccessibleRef) -> Result<u32, ProtocolError> {
        let proxy = self.proxy(accessible, ACCESSIBLE).await?;
        let member = "GetRole";
        self.request(member, proxy.call(member, &())).await
    }

    async fn role_access(&self, accessible: &AccessibleRef) -> RoleAccess {
        classify_role(self.role_id(accessible).await.ok())
    }

    async fn interfaces(
        &self,
        accessible: &AccessibleRef,
    ) -> Result<HashSet<String>, ProtocolError> {
        let proxy = self.proxy(accessible, ACCESSIBLE).await?;
        let member = "GetInterfaces";
        let names: Vec<String> = self.request(member, proxy.call(member, &())).await?;
        Ok(names.into_iter().collect())
    }

    async fn bounds(&self, accessible: &AccessibleRef) -> Option<Rect> {
        let proxy = self.proxy(accessible, COMPONENT).await.ok()?;
        let member = "GetExtents";
        let (x, y, width, height): (i32, i32, i32, i32) = self
            .request(member, proxy.call(member, &(0u32)))
            .await
            .ok()?;
        (width > 0 && height > 0).then_some(Rect {
            x,
            y,
            width,
            height,
        })
    }

    async fn dbus_proxy(&self) -> Result<Proxy<'_>, ProtocolError> {
        zbus::proxy::Builder::new(&self.connection)
            .destination(DBUS_DESTINATION)
            .and_then(|builder| builder.path(DBUS_ROOT))
            .and_then(|builder| builder.interface(DBUS_INTERFACE))
            .map_err(atspi_error)?
            .cache_properties(CacheProperties::No)
            .build()
            .await
            .map_err(atspi_error)
    }

    async fn application_pid(&self, accessible: &AccessibleRef) -> Result<u64, ProtocolError> {
        let connection_pid = self
            .connection_pid_for(&accessible.destination)
            .await?
            .map_err(atspi_error)?;
        Ok(u64::from(connection_pid))
    }

    /// The bus's reply to `GetConnectionUnixProcessID`, kept as the bus sent it so a caller can
    /// tell a connection the bus no longer has from a lookup that failed; a deadline or a proxy
    /// that could not be built is the outer error.
    async fn connection_pid_for(
        &self,
        destination: &str,
    ) -> Result<zbus::Result<u32>, ProtocolError> {
        let bus = self.dbus_proxy().await?;
        let member = "GetConnectionUnixProcessID";
        wait_for_reply(
            self.request_timeout,
            member,
            bus.call(member, &(destination)),
        )
        .await
    }

    /// The bus's reply to `GetConnectionCredentials`, kept as the bus sent it so a caller can
    /// distinguish an unavailable facility (`UnknownMethod` / `NotSupported`) from a gone
    /// connection (`NameHasNoOwner`) or a failed lookup.
    async fn connection_credentials(
        &self,
        destination: &str,
    ) -> Result<zbus::Result<HashMap<String, OwnedValue>>, ProtocolError> {
        let bus = self.dbus_proxy().await?;
        let member = "GetConnectionCredentials";
        wait_for_reply(
            self.request_timeout,
            member,
            bus.call(member, &(destination)),
        )
        .await
    }

    /// Verify that the bus daemon reports `getpid()` for this helper's own unique bus name.
    /// Concurrent callers coalesce via `get_or_try_init`; mismatches and lookup failures are
    /// never cached as verified. Two namespaces can still collide on the same numeric PID when
    /// `ProcessFD` is unavailable, or for out-of-scope PIDs skipped before `verify_pidfd` in a
    /// PID-scoped listing.
    async fn check_pid_namespace(&self) -> Result<(), ProtocolError> {
        let Some(self_name) = self.self_bus_name.as_deref() else {
            if self.connection.is_bus() {
                return Err(atspi_error(
                    "cannot verify PID namespace without a unique bus name",
                ));
            }
            return Ok(());
        };
        let local_pid = self.local_pid;
        self.namespace_verified
            .get_or_try_init(|| async move {
                let bus_pid = self
                    .connection_pid_for(self_name)
                    .await?
                    .map_err(atspi_error)?;
                if u64::from(bus_pid) != local_pid {
                    return Err(ProtocolError::new(
                        format!(
                            "AT-SPI2 PID namespace mismatch: bus reported PID {bus_pid} for helper connection, local PID is {local_pid}"
                        ),
                        ErrorCode::InternalError,
                    ));
                }
                Ok(())
            })
            .await
            .copied()
    }

    /// The connection PID of `accessible`'s bus owner and that process's attribution. Only a
    /// unique connection name (`:1.42`) is attributed: a well-known name can change owner between
    /// requests, so it stays unidentified.
    ///
    /// When the bus provides `GetConnectionCredentials` `ProcessFD`, the helper verifies the
    /// pidfd's `/proc/self/fdinfo/<fd>` `Pid:` matches `pid` both before and after reading
    /// `/proc/<pid>`, refusing identity on failure without falling back to the bus PID recheck.
    /// That rejects PID reuse after exit and reap even when another process inherited the bus
    /// socket or the bus has not processed the owner's hangup. It is NOT atomic with the `/proc`
    /// reads and does not detect `execve()` in the same process instance.
    ///
    /// Only when `GetConnectionCredentials` is unavailable (`UnknownMethod` / `NotSupported`) or
    /// omits `ProcessFD` does the helper fall back to the existing `GetConnectionUnixProcessID`
    /// recheck after reading (#1294). A failed lookup, timeout, or malformed credential entry
    /// fails closed without falling back.
    ///
    /// A PID outside `scope` is returned unidentified straight after its initial lookup
    /// (`GetConnectionCredentials`, plus `GetConnectionUnixProcessID` when credentials are
    /// unavailable or omit `ProcessID`), with no `/proc` read and no recheck.
    async fn bus_owner(
        &self,
        accessible: &AccessibleRef,
        scope: Option<&[u64]>,
    ) -> Result<(u64, Attribution), ProtocolError> {
        self.bus_owner_with(accessible, scope, process_attribution)
            .await
    }

    async fn bus_owner_with(
        &self,
        accessible: &AccessibleRef,
        scope: Option<&[u64]>,
        read: impl FnOnce(&Path, u64) -> ProcessAttribution,
    ) -> Result<(u64, Attribution), ProtocolError> {
        if !accessible.destination.starts_with(':') {
            let pid = self.application_pid(accessible).await?;
            return Ok((pid, Ok(ProcessAttribution::unidentified())));
        }
        if let Err(error) = self.check_pid_namespace().await {
            return Ok((0, Err(error)));
        }
        let (cred_pid, process_fd) = match classify_owner_lookup(
            self.connection_credentials(&accessible.destination).await,
            true,
        ) {
            OwnerLookup::Found(Ok(map)) => match parse_credentials(map) {
                Ok(parsed) => parsed,
                Err(error) => return Ok((0, Err(error))),
            },
            OwnerLookup::Found(Err(_)) => (None, None),
            OwnerLookup::Abort(error) => return Err(error),
            OwnerLookup::Fatal(error) => return Ok((0, Err(error))),
        };
        let pid = match cred_pid {
            Some(pid) => pid,
            None => match classify_owner_lookup(
                self.connection_pid_for(&accessible.destination).await,
                false,
            ) {
                OwnerLookup::Found(Ok(pid)) => u64::from(pid),
                OwnerLookup::Found(Err(error)) => return Ok((0, Err(error))),
                OwnerLookup::Abort(error) => return Err(error),
                OwnerLookup::Fatal(error) => return Ok((0, Err(error))),
            },
        };
        if scope.is_some_and(|wanted| !wanted.contains(&pid)) {
            return Ok((pid, Ok(ProcessAttribution::unidentified())));
        }
        if let Some(fd) = process_fd {
            match verify_pidfd(&fd, pid) {
                Ok(true) => {}
                Ok(false) => return Ok((pid, Ok(ProcessAttribution::unidentified()))),
                Err(error) => return Ok((pid, Err(error))),
            }
            let attribution = read(&self.proc_root, pid);
            let verified = match verify_pidfd(&fd, pid) {
                Ok(true) => Ok(attribution),
                Ok(false) => Ok(ProcessAttribution::unidentified()),
                Err(error) => Err(error),
            };
            return Ok((pid, verified));
        }
        let attribution = read(&self.proc_root, pid);
        if attribution.is_empty() {
            return Ok((pid, Ok(attribution)));
        }
        let verified = match self.connection_pid_for(&accessible.destination).await {
            Ok(Ok(again)) => Ok(if u64::from(again) == pid {
                attribution
            } else {
                ProcessAttribution::unidentified()
            }),
            Ok(Err(error)) if connection_gone(&error) => return Err(atspi_error(error)),
            Ok(Err(error)) => Err(atspi_error(error)),
            Err(error) => Err(error),
        };
        Ok((pid, verified))
    }

    /// Every application's roots, or only those of the processes `filter_pids` names: a
    /// PID-scoped inventory (`Some`, even of several PIDs) fails rather than skip an app it
    /// timed out reading, since it would prove absence.
    ///
    /// Applications are read [`LIST_ROOTS_CONCURRENCY`] at a time (see [`read_bounded`]):
    /// roots keep the registry's application order, and a failure, a panicked read included,
    /// is the first failed application's in that order, whatever finished first.
    pub async fn list_roots(
        &self,
        filter_pids: Option<&[u64]>,
    ) -> Result<Vec<RootSnapshot>, ProtocolError> {
        self.list_roots_bounded(filter_pids, LIST_ROOTS_CONCURRENCY)
            .await
    }

    /// [`Self::list_roots`], reading at most `bound` applications at a time.
    async fn list_roots_bounded(
        &self,
        filter_pids: Option<&[u64]>,
        bound: usize,
    ) -> Result<Vec<RootSnapshot>, ProtocolError> {
        let registry = AccessibleRef {
            destination: REGISTRY_DESTINATION.to_owned(),
            path: REGISTRY_ROOT.to_owned(),
        };
        let applications = self.children(&registry).await?;
        self.check_pid_namespace().await?;
        let filter: Option<Arc<[u64]>> = filter_pids.map(Arc::from);
        let per_app = read_bounded(applications, bound, |app| {
            let client = self.clone();
            let filter = filter.clone();
            async move { client.app_roots(app, filter.as_deref()).await }
        })
        .await?;
        Ok(per_app.into_iter().flatten().collect())
    }

    /// The roots of one registry application `app`, or none when `filter_pids` excludes its
    /// owner; an error only when a PID-scoped inventory could not read it.
    async fn app_roots(
        &self,
        app: AccessibleRef,
        filter_pids: Option<&[u64]>,
    ) -> Result<Vec<RootSnapshot>, ProtocolError> {
        // A PID-scoped inventory proves absence, so an app it could not read must fail it.
        let (pid, attribution) = scoped_inventory(
            filter_pids,
            self.bus_owner(&app, filter_pids).await,
            (0, Ok(ProcessAttribution::unidentified())),
        )?;
        // A failed check leaves the owner unknown: a PID-scoped inventory fails in this app's
        // slot rather than list its root without identity or prove absence; an unscoped one
        // keeps it unidentified.
        let attribution = match attribution {
            Err(error) if filter_pids.is_some() => return Err(error),
            attribution => attribution.unwrap_or_default(),
        };
        if filter_pids.is_some_and(|wanted| !wanted.contains(&pid)) {
            return Ok(Vec::new());
        }
        let app_name = self
            .checked_metadata(&app, async || {
                self.string_property(&app, "Name").await.unwrap_or_default()
            })
            .await
            .unwrap_or_else(|_| PROTECTED_LABEL.to_owned());
        let windows = scoped_inventory(filter_pids, self.children(&app).await, Vec::new())?;
        let mut roots = Vec::new();
        for window in windows {
            // A window on another connection belongs to a process this entry's owner does
            // not vouch for: it never inherits that identity or its block aliases.
            let same_owner = window.destination == app.destination;
            let executable = attribution.executable.clone().filter(|_| same_owner);
            let sandbox_aliases = if same_owner {
                attribution.sandbox_aliases.clone()
            } else {
                Vec::new()
            };
            let (role, name) = self
                .checked_metadata(&window, async || {
                    (
                        self.role_name(&window).await.unwrap_or_default(),
                        self.string_property(&window, "Name")
                            .await
                            .unwrap_or_default(),
                    )
                })
                .await
                .unwrap_or_else(|access| {
                    (
                        access.protected_name().to_owned(),
                        PROTECTED_LABEL.to_owned(),
                    )
                });
            roots.push(RootSnapshot {
                frame: self.bounds(&window).await,
                accessible: window,
                pid,
                name: if name.is_empty() {
                    app_name.clone()
                } else {
                    name
                },
                app_name: app_name.clone(),
                executable,
                sandbox_aliases,
                wm_class: None,
                class_candidates: Vec::new(),
                role,
                x11_window: None,
                is_focused: false,
                is_minimized: false,
                z_order: None,
            });
        }
        Ok(roots)
    }

    /// The live bus owner of `root`, found by its bus name and object path alone (#1300): one
    /// registry read, then only the window lists of applications on `root`'s own connection,
    /// never another application's metadata. `None` only when every read completed without
    /// listing it; a failed or timed-out read is an error, never absence. The root's own live
    /// name and extents follow, so an X11 pairing ranks against the root as it is now, never
    /// against what an earlier pairing saved; an unreadable one is simply no evidence.
    pub async fn exact_root(
        &self,
        root: &AccessibleRef,
    ) -> Result<Option<LiveRoot>, ProtocolError> {
        let registry = AccessibleRef {
            destination: REGISTRY_DESTINATION.to_owned(),
            path: REGISTRY_ROOT.to_owned(),
        };
        let applications = self.children(&registry).await?;
        self.check_pid_namespace().await?;
        for app in applications {
            if app.destination == root.destination && self.children(&app).await?.contains(root) {
                let (pid, attribution) = self.bus_owner(root, None).await?;
                let attribution = attribution?;
                let name = self
                    .checked_metadata(root, async || {
                        self.string_property(root, "Name").await.unwrap_or_default()
                    })
                    .await
                    .unwrap_or_default();
                return Ok(Some(LiveRoot {
                    pid,
                    executable: attribution.executable,
                    sandbox_aliases: attribution.sandbox_aliases,
                    name,
                    frame: self.bounds(root).await,
                }));
            }
        }
        Ok(None)
    }

    /// Read provider metadata only while the live role is readable before and after the read.
    async fn checked_metadata<T>(
        &self,
        accessible: &AccessibleRef,
        read: impl AsyncFnOnce() -> T,
    ) -> Result<T, RoleAccess> {
        let access = self.role_access(accessible).await;
        let Some(id) = access.readable() else {
            return Err(access);
        };
        let metadata = read().await;
        match self.role_access(accessible).await {
            RoleAccess::Readable(confirmed) if confirmed == id => Ok(metadata),
            RoleAccess::Password => Err(RoleAccess::Password),
            _ => Err(RoleAccess::Unclassified),
        }
    }

    pub async fn snapshot(
        &self,
        root: &RootSnapshot,
        max_nodes: usize,
        max_depth: usize,
    ) -> Result<Snapshot, ProtocolError> {
        self.snapshot_from(&root.accessible, max_nodes, max_depth)
            .await
    }

    /// Snapshot from `start` inside `root` only when `start` and every live ancestor of it up to
    /// `root` is readable, and discard the result unless the exact same ancestor chain and roles
    /// still hold afterwards (or if `start` itself was observed turning protected or changing
    /// role during traversal/validation): a scope never escapes its own protection or that of a
    /// container above it (#1233, #1913). A protected scope refuses rather than returning a
    /// redacted node; an unscoped look uses `snapshot_from`, which redacts. Both checks and the
    /// snapshot share one `snapshot_timeout`; past it the whole snapshot is a `timeout`, never
    /// a partial one.
    pub async fn snapshot_within(
        &self,
        root: &AccessibleRef,
        start: &AccessibleRef,
        max_nodes: usize,
        max_depth: usize,
    ) -> Result<Snapshot, ProtocolError> {
        wait_for_reply(self.snapshot_timeout, "snapshot", async {
            let before = self.confirm_scope_chain(root, start).await?;
            let expected = before.first().map(|entry| &entry.role);
            let outcome = self
                .snapshot_impl(start, max_nodes, max_depth, expected)
                .await?;
            // Always run the trailing scope check first so persistent scope/ancestor read errors
            // or timeouts keep their own error code; transient flips that reverted still refuse.
            let after = self.confirm_scope_chain(root, start).await?;
            if outcome.start_turned || after != before {
                return Err(protected_ancestry());
            }
            Ok(outcome.snapshot)
        })
        .await?
    }

    /// `snapshot_impl` within one `snapshot_timeout` for traversal and final validation;
    /// past it the snapshot is a `timeout`, never a partial one whose validation did not run.
    pub async fn snapshot_from(
        &self,
        start: &AccessibleRef,
        max_nodes: usize,
        max_depth: usize,
    ) -> Result<Snapshot, ProtocolError> {
        wait_for_reply(self.snapshot_timeout, "snapshot", async {
            Ok(self
                .snapshot_impl(start, max_nodes, max_depth, None)
                .await?
                .snapshot)
        })
        .await?
    }

    /// Preserve partial observations without mistaking unread nodes for absent nodes. A
    /// protected node, or one without a confirmed role name, protects its subtree: its children
    /// are never read, and the node is `unread` when it has any (#1233). Bounded rechecks
    /// narrow the protected-and-back window without making snapshots atomic (#1913): each child
    /// requires its listing parent to keep both live role fields and match the child's live
    /// `Parent` before reading, each nonblank readable node rechecks both role fields after
    /// reading `GetChildren` and `GetExtents` (and non-`TEXT` nodes check both role fields too),
    /// and each child's immediate parent is rechecked after the child is read. Once a container
    /// fails any role check it is recorded in `turned` permanently: queued descendants under it
    /// are skipped without reading, and final validation redacts it and drops its whole subtree.
    /// Final validation runs two deterministic passes over surviving containers (BFS order, then
    /// reverse order) bracketing one live `Parent` pass over surviving nodes. Returns
    /// `SnapshotOutcome` so `snapshot_within` refuses a scope that turned protected even if it
    /// reverted before the trailing ancestry check.
    async fn snapshot_impl(
        &self,
        start: &AccessibleRef,
        max_nodes: usize,
        max_depth: usize,
        expected_start: Option<&VerifiedRole>,
    ) -> Result<SnapshotOutcome, ProtocolError> {
        let mut result = Vec::new();
        let mut incomplete = false;
        let mut root_fields_incomplete = false;
        let mut seen = HashSet::new();
        let mut unread_parents = HashSet::new();
        let mut turned = HashSet::new();
        let mut parent_of: HashMap<AccessibleRef, AccessibleRef> = HashMap::new();
        // Readable nodes whose children were queued: BFS order plus single source of role truth.
        let mut containers: Vec<AccessibleRef> = Vec::new();
        let mut container_roles: HashMap<AccessibleRef, VerifiedRole> = HashMap::new();
        let mut queue = VecDeque::from([(start.clone(), None::<AccessibleRef>, 0usize)]);
        while let Some((accessible, parent, depth)) = queue.pop_front() {
            if seen.contains(&accessible) {
                continue;
            }
            if let Some(parent) = &parent {
                if is_excluded(parent, &turned, None, &parent_of) {
                    incomplete = true;
                    continue;
                }
            }
            if result.len() >= max_nodes || depth > max_depth {
                seen.insert(accessible);
                incomplete = true;
                unread_parents.extend(parent);
                continue;
            }
            if let Some(parent) = &parent {
                let recorded = &container_roles[parent];
                // An inconsistent edge is unread, not seen: a consistent one may still reach it.
                match self.edge_confirmed(parent, recorded, &accessible).await {
                    EdgeStatus::Confirmed => {}
                    EdgeStatus::ParentTurned => {
                        turned.insert(parent.clone());
                        incomplete = true;
                        continue;
                    }
                    EdgeStatus::EdgeUnconfirmed => {
                        incomplete = true;
                        unread_parents.insert(parent.clone());
                        continue;
                    }
                }
            }
            seen.insert(accessible.clone());
            let mut unread = false;
            let interfaces = field_or_default(self.interfaces(&accessible).await, &mut unread);
            let access = self.role_access(&accessible).await;
            unread |= access == RoleAccess::Unclassified;
            let mut value = String::new();
            let mut fields = match access.readable() {
                Some(id) => {
                    // `wait_for` matches the role name, so a blank or failed one cannot prove absence.
                    let role = self.role_name(&accessible).await.unwrap_or_default();
                    unread |= role.trim().is_empty();
                    NodeFields {
                        readable: Some(id),
                        role,
                        name: field_or_default(
                            self.string_property(&accessible, "Name").await,
                            &mut unread,
                        ),
                        description: field_or_default(
                            self.string_property(&accessible, "Description").await,
                            &mut unread,
                        ),
                    }
                }
                None => NodeFields::protected(access),
            };
            if depth == 0 {
                if let Some(expected) = expected_start {
                    if fields.readable != Some(expected.id) || fields.role != expected.name {
                        redact_turned(
                            &accessible,
                            &mut fields,
                            &mut value,
                            &mut unread,
                            &mut turned,
                        );
                    }
                }
            }
            if fields.readable.is_some() && contradicts_readable_role(&fields.role) {
                redact_turned(
                    &accessible,
                    &mut fields,
                    &mut value,
                    &mut unread,
                    &mut turned,
                );
            }
            if let Some(id) = fields.readable {
                // Text content also needs a confirmed role name; a blank one is already `unread`.
                let result = if interfaces.contains(TEXT) && !fields.role.trim().is_empty() {
                    self.read_checked_text(&accessible, id, &fields.role).await
                } else if !fields.role.trim().is_empty() {
                    let expected = VerifiedRole {
                        id,
                        name: fields.role.clone(),
                    };
                    if self.still_readable(&accessible, &expected).await {
                        Ok(String::new())
                    } else {
                        Err(unconfirmed_role())
                    }
                } else {
                    self.confirm_role(&accessible, id)
                        .await
                        .map(|()| String::new())
                };
                match result {
                    Err(error) if error.code == ErrorCode::SecureTextUnreadable => {
                        redact_turned(
                            &accessible,
                            &mut fields,
                            &mut value,
                            &mut unread,
                            &mut turned,
                        );
                    }
                    other => value = field_or_default(other, &mut unread),
                }
            }
            incomplete |= unread;
            if depth == 0 {
                root_fields_incomplete = incomplete;
            }
            let children = self.children(&accessible).await.unwrap_or_else(|_| {
                unread = true;
                Vec::new()
            });
            // A child on another bus connection belongs to another process, which this root's
            // identity never admitted: leave it unread rather than observe it.
            let (children, foreign): (Vec<_>, Vec<_>) = children
                .into_iter()
                .partition(|child| child.destination == start.destination);
            unread |= !foreign.is_empty();
            let bounds = self.bounds(&accessible).await;
            if let Some(id) = fields.readable {
                if !fields.role.trim().is_empty() {
                    let expected = VerifiedRole {
                        id,
                        name: fields.role.clone(),
                    };
                    if !self.still_readable(&accessible, &expected).await {
                        redact_turned(
                            &accessible,
                            &mut fields,
                            &mut value,
                            &mut unread,
                            &mut turned,
                        );
                    }
                }
            }
            // Recheck the immediate listing parent after reading this child's metadata, text,
            // children and bounds so a flip-and-back before final validation is caught.
            if let Some(parent) = &parent {
                if !self.still_readable(parent, &container_roles[parent]).await {
                    turned.insert(parent.clone());
                    incomplete = true;
                    continue;
                }
            }
            // A blank or failed role name does not confirm the role, so it cannot authorize
            // reading below the node either.
            match fields.readable {
                Some(id) if !fields.role.trim().is_empty() => {
                    if !children.is_empty() {
                        containers.push(accessible.clone());
                        container_roles.insert(
                            accessible.clone(),
                            VerifiedRole {
                                id,
                                name: fields.role.clone(),
                            },
                        );
                    }
                    for child in children {
                        queue.push_back((child, Some(accessible.clone()), depth + 1));
                    }
                }
                _ => unread |= !children.is_empty(),
            }
            incomplete |= unread;
            if let Some(parent) = &parent {
                parent_of.insert(accessible.clone(), parent.clone());
            }
            result.push(NodeSnapshot {
                reference: String::new(),
                bounds,
                accessible,
                parent,
                name: fields.name,
                role: fields.role,
                description: fields.description,
                value,
                interfaces,
                is_secure: fields.readable.is_none(),
                depth,
                unread,
            });
        }
        for node in &mut result {
            node.unread |= unread_parents.contains(&node.accessible);
        }
        // Bounded final validation: check surviving containers in BFS order, then every
        // surviving node's live `Parent`, then surviving containers in reverse order.
        let mut moved = HashSet::new();
        self.recheck_containers(
            containers.iter(),
            &container_roles,
            &mut turned,
            &moved,
            &parent_of,
        )
        .await;
        for node in &result {
            if let Some(parent) = &node.parent {
                if is_excluded(parent, &turned, Some(&moved), &parent_of) {
                    continue;
                }
                if !self.parent_is(&node.accessible, parent).await {
                    moved.insert(node.accessible.clone());
                }
            }
        }
        self.recheck_containers(
            containers.iter().rev(),
            &container_roles,
            &mut turned,
            &moved,
            &parent_of,
        )
        .await;
        let start_turned = turned.contains(start);
        if !turned.is_empty() || !moved.is_empty() {
            incomplete = true;
            root_fields_incomplete |= start_turned;
            // Breadth-first order lists every parent before its children.
            let mut dropped = HashSet::new();
            let mut abandoned = HashSet::new();
            result.retain_mut(|node| {
                let has_moved = moved.contains(&node.accessible);
                if let Some(parent) = node.parent.as_ref().filter(|_| has_moved) {
                    abandoned.insert(parent.clone());
                }
                if has_moved
                    || node
                        .parent
                        .as_ref()
                        .is_some_and(|parent| turned.contains(parent) || dropped.contains(parent))
                {
                    dropped.insert(node.accessible.clone());
                    return false;
                }
                if turned.contains(&node.accessible) {
                    let fields = NodeFields::protected(RoleAccess::Unclassified);
                    node.name = fields.name;
                    node.role = fields.role;
                    node.description = fields.description;
                    node.value.clear();
                    node.is_secure = true;
                    node.unread = true;
                }
                true
            });
            for node in &mut result {
                node.unread |= abandoned.contains(&node.accessible);
            }
        }
        Ok(SnapshotOutcome {
            snapshot: Snapshot {
                nodes: result,
                incomplete,
                root_fields_incomplete,
            },
            start_turned,
        })
    }

    /// Authorize an explicit text read against the live role, never a cached look: a
    /// readable numeric role plus a nonblank role name that does not contradict it, and a
    /// readable live ancestry up to `root`, both before and after the read.
    pub async fn read_live_text(
        &self,
        root: &AccessibleRef,
        accessible: &AccessibleRef,
    ) -> Result<String, ProtocolError> {
        let id = self
            .role_access(accessible)
            .await
            .readable()
            .ok_or_else(unconfirmed_role)?;
        let role_name = self.role_name(accessible).await.unwrap_or_default();
        if role_name.trim().is_empty() || contradicts_readable_role(&role_name) {
            return Err(unconfirmed_role());
        }
        self.confirm_readable_ancestry(root, accessible).await?;
        let text = self.read_checked_text(accessible, id, &role_name).await?;
        self.confirm_readable_ancestry(root, accessible).await?;
        Ok(text)
    }

    /// Discard the reply unless both live role fields still match the authorizing ones: the
    /// numeric role and the role name.
    async fn read_checked_text(
        &self,
        accessible: &AccessibleRef,
        role: u32,
        role_name: &str,
    ) -> Result<String, ProtocolError> {
        let proxy = self.proxy(accessible, TEXT).await?;
        let member = "GetText";
        let reply = self
            .request(member, proxy.call(member, &(0i32, -1i32)))
            .await;
        self.confirm_role(accessible, role).await?;
        if self.role_name(accessible).await.ok().as_deref() != Some(role_name) {
            return Err(unconfirmed_role());
        }
        reply
    }

    async fn confirm_role(
        &self,
        accessible: &AccessibleRef,
        expected: u32,
    ) -> Result<(), ProtocolError> {
        if self.role_access(accessible).await != RoleAccess::Readable(expected) {
            return Err(unconfirmed_role());
        }
        Ok(())
    }

    pub async fn press(&self, node: &NodeSnapshot) -> Result<bool, ProtocolError> {
        if !node.interfaces.contains(ACTION) {
            return Err(ProtocolError::new(
                "Target does not expose the AT-SPI Action interface",
                ErrorCode::CapabilityDeferred,
            ));
        }
        let proxy = self.proxy(&node.accessible, ACTION).await?;
        let action_count = bounded_action_count(
            wait_for_reply(
                self.request_timeout,
                "NActions",
                proxy.get_property::<i32>("NActions"),
            )
            .await?
            .ok(),
        )?;
        let mut names = Vec::new();
        if action_count > 1 {
            let member = "GetName";
            names.reserve(action_count);
            for index in 0..action_count {
                let name: String = wait_for_reply(
                    self.request_timeout,
                    member,
                    proxy.call(member, &(index as i32)),
                )
                .await?
                .unwrap_or_default();
                names.push(name);
            }
        }
        let Some(action_index) = selected_action_index(action_count, &names) else {
            return Ok(false);
        };
        self.admit_mutation()?;
        let member = "DoAction";
        self.request(member, proxy.call(member, &(action_index)))
            .await
    }

    pub async fn set_text(&self, node: &NodeSnapshot, text: &str) -> Result<bool, ProtocolError> {
        if !node.interfaces.contains(EDITABLE_TEXT) {
            return Err(ProtocolError::new(
                "Target does not expose the AT-SPI EditableText interface",
                ErrorCode::CapabilityDeferred,
            ));
        }
        let proxy = self.proxy(&node.accessible, EDITABLE_TEXT).await?;
        self.admit_mutation()?;
        let member = "SetTextContents";
        self.request(member, proxy.call(member, &(text))).await
    }
}

/// Run `read` over `items`, at most `bound` at a time, each on its own task, and wait for
/// every one: the results keep `items` order, and the error is the first failed item's in
/// that order, whatever finished first. A read that panicked is an internal error in its own
/// slot, so it neither aborts the reads still running nor masks an earlier item's error.
async fn read_bounded<I, T, F, R>(
    items: Vec<I>,
    bound: usize,
    read: F,
) -> Result<Vec<T>, ProtocolError>
where
    I: Send + 'static,
    T: Send + 'static,
    F: Fn(I) -> R,
    R: Future<Output = Result<T, ProtocolError>> + Send + 'static,
{
    let mut slots: Vec<Option<Result<T, ProtocolError>>> =
        std::iter::repeat_with(|| None).take(items.len()).collect();
    let mut indices = HashMap::new();
    let mut pending = items.into_iter().enumerate();
    let mut reads = tokio::task::JoinSet::new();
    loop {
        while reads.len() < bound.max(1) {
            let Some((index, item)) = pending.next() else {
                break;
            };
            indices.insert(reads.spawn(read(item)).id(), index);
        }
        let Some(joined) = reads.join_next_with_id().await else {
            break;
        };
        let (id, result) = match joined {
            Ok((id, result)) => (id, result),
            Err(error) => (
                error.id(),
                Err(ProtocolError::new(
                    "An AT-SPI2 application read stopped unexpectedly",
                    ErrorCode::InternalError,
                )),
            ),
        };
        if let Some(index) = indices.remove(&id) {
            slots[index] = Some(result);
        }
    }
    slots
        .into_iter()
        .map(|slot| {
            slot.unwrap_or_else(|| {
                Err(ProtocolError::new(
                    "An AT-SPI2 application read was never joined",
                    ErrorCode::InternalError,
                ))
            })
        })
        .collect()
}

/// The executable's block-only aliases, sandbox aliases, then the non-empty names of every
/// ambiguous class candidate, each once and excluding the primary executable identity.
fn block_aliases(root: &RootSnapshot) -> Vec<&str> {
    let identity = root
        .executable
        .as_ref()
        .map(|executable| executable.name.as_str());
    let mut aliases = Vec::new();
    let candidates = root
        .executable
        .iter()
        .flat_map(Executable::block_aliases)
        .chain(root.sandbox_aliases.iter().map(String::as_str))
        .chain(
            root.class_candidates
                .iter()
                .flat_map(|(instance, class)| [instance.as_str(), class.as_str()]),
        );
    for alias in candidates {
        if !alias.is_empty() && Some(alias) != identity && !aliases.contains(&alias) {
            aliases.push(alias);
        }
    }
    aliases
}

pub fn root_json(reference: &str, root: &RootSnapshot, z_order: usize) -> Value {
    let kind = if root.role.to_lowercase().contains("dialog") {
        "dialog"
    } else {
        "window"
    };
    let frame = root
        .frame
        .as_ref()
        .map(|r| json!({"x":r.x,"y":r.y,"width":r.width,"height":r.height}))
        .unwrap_or_else(|| json!({"x":0,"y":0,"width":0,"height":0}));
    json!({
        "kind": kind,
        "rootRef": reference,
        "windowRef": reference,
        "ref": reference,
        "windowId": root.x11_window,
        "title": root.name,
        "pid": root.pid,
        "appName": root.app_name,
        // The accessible app name is presentation only; policy uses the executable (#1180).
        "appId": root.executable.as_ref().map(|executable| &executable.name),
        "processName": root.executable.as_ref().map(|executable| &executable.name),
        // Block-only names: they can refuse a root, never admit one. An ambiguous X11 pairing
        // reports every tied window's class here, so a blocked sibling blocks conservatively.
        "blockAliases": block_aliases(root),
        "role": root.role,
        "subrole": "",
        "zOrder": root.z_order.unwrap_or(z_order),
        "framePoints": frame,
        "bounds": frame,
        "scaleFactor": 1.0,
        "isFocused": root.is_focused,
        "isMain": root.is_focused || z_order == 0,
        "isMinimized": root.is_minimized,
        "isOnscreen": true,
        "isModal": kind == "dialog",
        "metadata": {
            "backend":"at-spi2",
            "busName":root.accessible.destination,
            "objectPath":root.accessible.path,
            "wmClass":root.wm_class.as_ref().map(|(instance, class)| json!({"instance":instance,"class":class})),
        },
        "isBrowser": false,
        "browserFamily": Value::Null
    })
}

pub fn outline_json(root: &RootSnapshot, nodes: &[NodeSnapshot], max_nodes: usize) -> Value {
    let mut descendants: HashMap<AccessibleRef, Vec<Value>> = HashMap::new();
    let mut roots = Vec::new();
    for node in nodes.iter().rev() {
        let rect = node
            .bounds
            .as_ref()
            .map(|r| {
                let origin_x = root.frame.as_ref().map(|f| f.x).unwrap_or(0);
                let origin_y = root.frame.as_ref().map(|f| f.y).unwrap_or(0);
                json!({"x":relative_coordinate(r.x, origin_x),"y":relative_coordinate(r.y, origin_y),"w":r.width,"h":r.height})
            })
            .unwrap_or_else(|| json!({"x":0,"y":0,"w":0,"h":0}));
        let can_press = node.interfaces.contains(ACTION);
        let can_set_value = node.interfaces.contains(EDITABLE_TEXT);
        let mut actions = Vec::new();
        if can_press {
            actions.push("press");
        }
        if can_set_value {
            actions.push("setValue");
        }
        let mut children = descendants.remove(&node.accessible).unwrap_or_default();
        children.reverse();
        let value = json!({
            "ref": node.reference,
            "role": node.role,
            "subrole": "",
            "identifier": node.accessible.path,
            "title": node.name,
            "description": node.description,
            "value": if node.is_secure { "" } else { &node.value },
            "actions": actions,
            "canPress": can_press,
            "canFocus": false,
            "canSetValue": can_set_value,
            "canScroll": false,
            "canIncrement": false,
            "canDecrement": false,
            "isTextInput": can_set_value,
            "rect": rect,
            "focused": false,
            "offscreen": node.bounds.is_none(),
            "pictureOnly": false,
            "truncated": node.unread || (nodes.len() >= max_nodes && node.depth == 0),
            "text": if node.value.is_empty() || node.is_secure { json!([]) } else {
                json!([{"string":node.value,"confidence":1.0,"rect":rect}])
            },
            "children": children
        });
        if let Some(parent) = &node.parent {
            descendants.entry(parent.clone()).or_default().push(value);
        } else {
            roots.push(value);
        }
    }
    roots.reverse();
    if roots.is_empty() {
        json!({"role":"window","title":"","children":[],"truncated":false})
    } else {
        let mut root = roots.remove(0);
        if !roots.is_empty() {
            root["children"]
                .as_array_mut()
                .expect("children array")
                .extend(roots);
        }
        root
    }
}

fn normalized_action_name(name: &str) -> String {
    name.trim()
        .to_ascii_lowercase()
        .replace(['-', '_'], " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn activation_action_index(names: &[String]) -> usize {
    const PRIORITY: [&str; 5] = ["activate", "click", "press", "invoke", "open"];
    PRIORITY
        .iter()
        .find_map(|wanted| {
            names
                .iter()
                .position(|name| normalized_action_name(name) == *wanted)
        })
        .unwrap_or(0)
}

fn selected_action_index(action_count: usize, names: &[String]) -> Option<i32> {
    match action_count {
        0 => None,
        1 => Some(0),
        _ => Some(activation_action_index(names) as i32),
    }
}

fn bounded_action_count(raw_count: Option<i32>) -> Result<usize, ProtocolError> {
    let count = raw_count.unwrap_or(0);
    if count <= 1 {
        return Ok(count.max(0) as usize);
    }
    let count = usize::try_from(count).map_err(|_| {
        ProtocolError::new(
            "AT-SPI action count is invalid",
            ErrorCode::CapabilityDeferred,
        )
    })?;
    if count > MAX_ATSPI_ACTIONS {
        return Err(ProtocolError::new(
            format!(
                "AT-SPI target exposes {count} actions; maximum supported is {MAX_ATSPI_ACTIONS}"
            ),
            ErrorCode::CapabilityDeferred,
        ));
    }
    Ok(count)
}

fn relative_coordinate(value: i32, origin: i32) -> i32 {
    value.saturating_sub(origin)
}

/// Bound the wait without changing how each caller handles a reply error.
async fn wait_for_reply<T>(
    timeout: Duration,
    operation: &str,
    request: impl Future<Output = T>,
) -> Result<T, ProtocolError> {
    tokio::time::timeout(timeout, request).await.map_err(|_| {
        ProtocolError::new(format!("AT-SPI2 {operation} timed out"), ErrorCode::Timeout)
    })
}

/// Resolve and validate the accessibility bus address advertised on the session bus.
async fn accessibility_bus_address(
    session: &Connection,
    timeout: Duration,
) -> Result<Address, ProtocolError> {
    let bus = Proxy::new(session, "org.a11y.Bus", "/org/a11y/bus", "org.a11y.Bus")
        .await
        .map_err(unavailable)?;
    let member = "GetAddress";
    let address: String = wait_for_reply(timeout, member, bus.call(member, &()))
        .await?
        .map_err(unavailable)?;
    address.parse().map_err(unavailable)
}

/// Keep a best-effort unscoped inventory, but fail a PID-scoped one that timed out: it would prove absence.
fn scoped_inventory<T>(
    filter_pids: Option<&[u64]>,
    result: Result<T, ProtocolError>,
    fallback: T,
) -> Result<T, ProtocolError> {
    match result {
        Err(error) if filter_pids.is_some() && error.code == ErrorCode::Timeout => Err(error),
        result => Ok(result.unwrap_or(fallback)),
    }
}

/// The provider fields of one snapshot node, or fixed labels once its role is protected.
struct NodeFields {
    /// The role ID authorizing provider reads; `None` once the node is protected.
    readable: Option<u32>,
    role: String,
    name: String,
    description: String,
}

impl NodeFields {
    /// The single transition to a protected node: no role authorizes a read and no provider
    /// string survives.
    fn protected(access: RoleAccess) -> Self {
        Self {
            readable: None,
            role: access.protected_name().to_owned(),
            name: PROTECTED_LABEL.to_owned(),
            description: String::new(),
        }
    }
}

/// Confirmed readable role ID and role name pair for a snapshot node or ancestor.
#[derive(Clone, Debug, PartialEq, Eq)]
struct VerifiedRole {
    id: u32,
    name: String,
}

/// One node and its confirmed readable role inside a verified scope/ancestry chain.
#[derive(Clone, Debug, PartialEq, Eq)]
struct VerifiedNode {
    node: AccessibleRef,
    role: VerifiedRole,
}

/// Internal result of `snapshot_impl`, keeping whether `start` turned during the walk separate
/// from `root_fields_incomplete` (which also covers unreadable optional fields or blank names).
struct SnapshotOutcome {
    snapshot: Snapshot,
    start_turned: bool,
}

/// Redact a node that failed a live role check during traversal and mark it turned permanently.
fn redact_turned(
    accessible: &AccessibleRef,
    fields: &mut NodeFields,
    value: &mut String,
    unread: &mut bool,
    turned: &mut HashSet<AccessibleRef>,
) {
    *fields = NodeFields::protected(RoleAccess::Unclassified);
    value.clear();
    *unread = true;
    turned.insert(accessible.clone());
}

/// Outcome of validating one `GetChildren` edge before reading the child.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum EdgeStatus {
    Confirmed,
    ParentTurned,
    EdgeUnconfirmed,
}

/// Whether `node` or any recorded ancestor of it is already in `turned` (or `moved`).
fn is_excluded(
    node: &AccessibleRef,
    turned: &HashSet<AccessibleRef>,
    moved: Option<&HashSet<AccessibleRef>>,
    parent_of: &HashMap<AccessibleRef, AccessibleRef>,
) -> bool {
    let mut current = Some(node);
    while let Some(candidate) = current {
        if turned.contains(candidate) || moved.is_some_and(|set| set.contains(candidate)) {
            return true;
        }
        current = parent_of.get(candidate);
    }
    false
}

/// Whether a live `GetRole` reply permits reading provider names, descriptions and text.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RoleAccess {
    /// A recognized, non-password role ID.
    Readable(u32),
    /// The password text role.
    Password,
    /// An unavailable, invalid, unknown, extended or unrecognized role.
    Unclassified,
}

impl RoleAccess {
    /// Return the role ID that authorizes a read, if any.
    fn readable(self) -> Option<u32> {
        match self {
            Self::Readable(id) => Some(id),
            Self::Password | Self::Unclassified => None,
        }
    }

    /// Use a fixed role label rather than provider strings for a protected node.
    fn protected_name(self) -> &'static str {
        match self {
            Self::Password => "password text",
            Self::Readable(_) | Self::Unclassified => "unknown",
        }
    }
}

/// The single readable-role rule for root discovery, snapshots and explicit reads.
fn classify_role(role_id: Option<u32>) -> RoleAccess {
    match role_id {
        Some(PASSWORD_TEXT_ROLE) => RoleAccess::Password,
        Some(id @ (1..=66 | 68..=69 | 71..=130)) => RoleAccess::Readable(id),
        _ => RoleAccess::Unclassified,
    }
}

/// Whether a role name contradicts a readable numeric role, e.g. a literal `unknown` (#1189).
fn contradicts_readable_role(role_name: &str) -> bool {
    let normalized = role_name.trim().to_lowercase();
    PROTECTED_ROLE_NAMES.contains(&normalized.as_str())
}

/// The executable of `pid` under `proc_root`, or `None` when it cannot be attributed: PID 0,
/// an unreadable or non-UTF-8 `exe` link, a relative target, or a sandbox/bus-proxy host.
/// A ` (deleted)` link suffix is ambiguous (a replaced binary, or a file literally named so),
/// so the identity drops it and the literal basename stays a block-only alias.
/// An interpreter reports script aliases from its `cmdline` ([`hosted_aliases`]), even
/// when the suffix could be part of a literal filename.
pub fn process_executable(proc_root: &Path, pid: u64) -> Option<Executable> {
    process_attribution(proc_root, pid).executable
}

/// The full attribution of `pid` under `proc_root`: the executable identity for non-host apps
/// plus strictly block-only sandbox aliases for Flatpak (`xdg-dbus-proxy`, `bwrap`, `flatpak`,
/// cgroup scopes) and Snap (`snap`, `snap-confine`, `/snap/<name>/<rev>/`, cgroup scopes).
/// Unreadable `exe` links return empty attribution with no `cgroup` or `cmdline` reads.
pub fn process_attribution(proc_root: &Path, pid: u64) -> ProcessAttribution {
    if pid == 0 {
        return ProcessAttribution::unidentified();
    }
    let process = proc_root.join(pid.to_string());
    let Ok(target) = std::fs::read_link(process.join("exe")) else {
        return ProcessAttribution::unidentified();
    };
    let Some(full_path) = target.to_str().filter(|path| path.starts_with('/')) else {
        return ProcessAttribution::unidentified();
    };
    let link_name = full_path.rsplit_once('/').map_or(full_path, |(_, n)| n);
    let name = link_name.strip_suffix(" (deleted)").unwrap_or(link_name);
    if name.is_empty() {
        return ProcessAttribution::unidentified();
    }
    let mut sandbox_aliases = Vec::new();
    let cgroup_aliases =
        read_bounded_proc_file(&process.join("cgroup"), MAX_PROC_FILE_BYTES, b'\n')
            .map(|bytes| cgroup_sandbox_aliases(&bytes))
            .unwrap_or_default();
    let snap_path = snap_path_aliases(full_path);

    if SANDBOX_HOST_EXECUTABLES.contains(&name) {
        push_unique(&mut sandbox_aliases, name);
        if link_name != name {
            push_unique(&mut sandbox_aliases, link_name);
        }
        match name {
            "bwrap" => {
                if let Some(cmd) = read_cmdline(&process.join("cmdline"))
                    .and_then(|bytes| bwrap_command_alias(&bytes))
                {
                    push_unique(&mut sandbox_aliases, &cmd);
                }
            }
            "flatpak" => {
                if let Some(app_id) = read_cmdline(&process.join("cmdline"))
                    .and_then(|bytes| flatpak_run_alias(&bytes))
                {
                    push_unique(&mut sandbox_aliases, &app_id);
                }
            }
            "snap-confine" => {
                if let Some(bytes) = read_cmdline(&process.join("cmdline")) {
                    for alias in snap_confine_aliases(&bytes) {
                        push_unique(&mut sandbox_aliases, &alias);
                    }
                }
            }
            // Never read `xdg-dbus-proxy` or `snap` argv: proxy filter flags, bus paths, and
            // unallowlisted launcher options are unrelated to app identity.
            _ => {}
        }
        for alias in snap_path.iter().chain(cgroup_aliases.iter()) {
            push_unique(&mut sandbox_aliases, alias);
        }
        return ProcessAttribution {
            executable: None,
            sandbox_aliases,
        };
    }

    for alias in snap_path.iter().chain(cgroup_aliases.iter()) {
        if alias != name {
            push_unique(&mut sandbox_aliases, alias);
        }
    }
    let aliases = Interpreter::of(name)
        .and_then(|interpreter| {
            let cmdline = read_cmdline(&process.join("cmdline"))?;
            Some(hosted_aliases(interpreter, &cmdline))
        })
        .unwrap_or_default();
    ProcessAttribution {
        executable: Some(Executable {
            name: name.to_owned(),
            link_name: link_name.to_owned(),
            script_aliases: aliases,
        }),
        sandbox_aliases,
    }
}

fn push_unique(aliases: &mut Vec<String>, candidate: &str) {
    if !candidate.is_empty() && !aliases.iter().any(|existing| existing == candidate) {
        aliases.push(candidate.to_owned());
    }
}

/// Extract only the command basename from a `bwrap` command line using an exact flag/arity
/// allowlist from `bwrap --help`. Stops at `--args` (whose FD contents can alter parsing),
/// `--help`, `--version`, any unknown option, any `=` option, or non-UTF-8 token before the
/// command, and never reads command arguments.
fn bwrap_command_alias(cmdline: &[u8]) -> Option<String> {
    let mut tokens = cmdline.split(|&byte| byte == 0).skip(1);
    let mut options = true;
    while let Some(raw) = tokens.next() {
        if raw.is_empty() {
            return None;
        }
        let token = std::str::from_utf8(raw).ok()?;
        if options && token == "--" {
            options = false;
            continue;
        }
        if options && token.starts_with('-') {
            if token.contains('=') {
                return None;
            }
            let skip = match token {
                "--unshare-all"
                | "--share-net"
                | "--unshare-user"
                | "--unshare-user-try"
                | "--unshare-ipc"
                | "--unshare-pid"
                | "--unshare-net"
                | "--unshare-uts"
                | "--unshare-cgroup"
                | "--unshare-cgroup-try"
                | "--disable-userns"
                | "--assert-userns-disabled"
                | "--level-prefix"
                | "--clearenv"
                | "--new-session"
                | "--die-with-parent"
                | "--as-pid-1" => 0,
                "--argv0" | "--userns" | "--userns2" | "--pidns" | "--uid" | "--gid"
                | "--hostname" | "--chdir" | "--unsetenv" | "--lock-file" | "--sync-fd"
                | "--remount-ro" | "--overlay-src" | "--tmp-overlay" | "--ro-overlay"
                | "--exec-label" | "--file-label" | "--proc" | "--dev" | "--tmpfs" | "--mqueue"
                | "--dir" | "--seccomp" | "--add-seccomp-fd" | "--block-fd"
                | "--userns-block-fd" | "--info-fd" | "--json-status-fd" | "--cap-add"
                | "--cap-drop" | "--perms" | "--size" => 1,
                "--setenv" | "--bind" | "--bind-try" | "--dev-bind" | "--dev-bind-try"
                | "--ro-bind" | "--ro-bind-try" | "--bind-fd" | "--ro-bind-fd" | "--file"
                | "--bind-data" | "--ro-bind-data" | "--symlink" | "--chmod" => 2,
                "--overlay" => 3,
                _ => return None,
            };
            for _ in 0..skip {
                std::str::from_utf8(tokens.next()?).ok()?;
            }
            continue;
        }
        let basename = token.rsplit('/').next()?;
        return is_hosted_name(basename).then(|| basename.to_owned());
    }
    None
}

/// Extract only the Flatpak reverse-DNS app ID from `flatpak run <app-id> ...`; stops before
/// any option so `--env=...` and unallowlisted launcher flags are never parsed or disclosed.
fn flatpak_run_alias(cmdline: &[u8]) -> Option<String> {
    let mut tokens = cmdline.split(|&byte| byte == 0).skip(1);
    if tokens.next()? != b"run" {
        return None;
    }
    let target = std::str::from_utf8(tokens.next()?).ok()?;
    is_flatpak_app_id(target).then(|| target.to_owned())
}

/// Extract only the security tag from `snap-confine <snap.pkg.app> ...`; stops before any flag.
fn snap_confine_aliases(cmdline: &[u8]) -> Vec<String> {
    let mut tokens = cmdline.split(|&byte| byte == 0).skip(1);
    let Some(tag) = tokens.next().and_then(|raw| std::str::from_utf8(raw).ok()) else {
        return Vec::new();
    };
    parse_snap_unit(tag)
}

/// Extract Flatpak and Snap sandbox aliases from every segment of each `/proc/<pid>/cgroup` path
/// so processes in delegated child cgroups beneath a sandbox scope remain covered.
fn cgroup_sandbox_aliases(cgroup: &[u8]) -> Vec<String> {
    let mut aliases = Vec::new();
    for raw_line in cgroup.split(|&byte| byte == b'\n') {
        let Ok(line) = std::str::from_utf8(raw_line) else {
            continue;
        };
        let Some(path) = line.splitn(3, ':').nth(2) else {
            continue;
        };
        for segment in path.split('/').filter(|segment| !segment.is_empty()) {
            if let Some(app_id) = parse_flatpak_unit(segment) {
                push_unique(&mut aliases, "flatpak");
                push_unique(&mut aliases, &app_id);
            }
            if let Some(body) = strip_snap_unit_suffix(segment) {
                for alias in parse_snap_unit(body) {
                    push_unique(&mut aliases, &alias);
                }
            }
        }
    }
    aliases
}

/// Extract Snap aliases from `/snap/<name>/<rev>/...` or `/var/lib/snapd/snap/<name>/<rev>/...`.
fn snap_path_aliases(full_path: &str) -> Vec<String> {
    let Some(rest) = full_path
        .strip_prefix("/snap/")
        .or_else(|| full_path.strip_prefix("/var/lib/snapd/snap/"))
    else {
        return Vec::new();
    };
    let mut parts = rest.split('/');
    let (Some(snap_name), Some(rev), Some(_)) = (parts.next(), parts.next(), parts.next()) else {
        return Vec::new();
    };
    if snap_name == "bin" || !is_snap_token(snap_name) || !is_snap_revision(rev) {
        return Vec::new();
    }
    vec!["snap".to_owned(), snap_name.to_owned()]
}

fn parse_flatpak_unit(unit: &str) -> Option<String> {
    let (is_service, body) = if let Some(body) = unit.strip_suffix(".service") {
        (true, body)
    } else {
        (false, unit.strip_suffix(".scope")?)
    };
    let rest = body
        .strip_prefix("app-flatpak-")
        .or_else(|| body.strip_prefix("flatpak-"))?;
    let app_id = if is_service {
        match rest.split_once('@') {
            Some((id, instance)) if !instance.is_empty() => id,
            Some(_) => return None,
            None => rest,
        }
    } else {
        let (id, suffix) = rest.rsplit_once('-')?;
        if suffix.is_empty() || !suffix.bytes().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        id
    };
    is_flatpak_app_id(app_id).then(|| app_id.to_owned())
}

fn strip_snap_unit_suffix(unit: &str) -> Option<&str> {
    if let Some(body) = unit.strip_suffix(".service") {
        Some(body)
    } else {
        strip_trailing_uuid(unit.strip_suffix(".scope")?)
    }
}

fn parse_snap_unit(body: &str) -> Vec<String> {
    let Some(rest) = body.strip_prefix("snap.") else {
        return Vec::new();
    };
    let mut parts = rest.split('.');
    match (parts.next(), parts.next(), parts.next(), parts.next()) {
        (Some(snap_name), Some(app_name), None, None)
            if is_snap_token(snap_name) && is_snap_token(app_name) =>
        {
            vec![
                "snap".to_owned(),
                format!("snap.{snap_name}.{app_name}"),
                snap_name.to_owned(),
                app_name.to_owned(),
            ]
        }
        (Some(snap_name), Some("hook"), Some(_), None) if is_snap_token(snap_name) => {
            vec!["snap".to_owned(), snap_name.to_owned()]
        }
        _ => Vec::new(),
    }
}

fn strip_trailing_uuid(body: &str) -> Option<&str> {
    let uuid_len = 36;
    if body.len() <= uuid_len + 1 {
        return None;
    }
    let split = body.len() - uuid_len;
    if body.as_bytes().get(split - 1) != Some(&b'-') {
        return None;
    }
    let candidate = &body[split..];
    is_uuid(candidate).then_some(&body[..split - 1])
}

fn is_uuid(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(index, byte)| {
            if matches!(index, 8 | 13 | 18 | 23) {
                byte == b'-'
            } else {
                byte.is_ascii_hexdigit()
            }
        })
}

fn is_sandbox_segment(segment: &str) -> bool {
    segment
        .as_bytes()
        .first()
        .is_some_and(u8::is_ascii_alphanumeric)
        && segment
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

fn is_flatpak_app_id(id: &str) -> bool {
    is_hosted_name(id) && id.split('.').count() >= 3 && id.split('.').all(is_sandbox_segment)
}

fn is_snap_token(token: &str) -> bool {
    is_hosted_name(token) && is_sandbox_segment(token)
}

fn is_snap_revision(revision: &str) -> bool {
    revision == "current"
        || (!revision.is_empty() && revision.bytes().all(|byte| byte.is_ascii_digit()))
        || revision
            .strip_prefix('x')
            .is_some_and(|digits| !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()))
}

/// An interpreter whose executable is the host, not the app: its hosted script or module
/// comes from `cmdline`, which the process controls, so it can only add a block (#1333).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Interpreter {
    Python,
    Node,
    Java,
    Gjs,
    Perl,
    Ruby,
}

/// How an interpreter reads one option token.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OptionArg {
    /// A whole option: the next token is read on.
    Flag,
    /// An option whose value is the next token, skipped unread.
    Value,
    /// The next token is a module (`python -m`, `java -m`), or the inline value of
    /// `java --module=`.
    Module,
    /// The next token is a jar path (`java -jar`).
    Jar,
    /// Inline code, stdin, help or an unknown option: no script follows that this reads.
    Stop,
}

impl Interpreter {
    /// The interpreter an `exe` basename names for script-alias parsing only.
    fn of(name: &str) -> Option<Self> {
        match name {
            "node" | "nodejs" => Some(Self::Node),
            "java" => Some(Self::Java),
            "gjs" | "gjs-console" => Some(Self::Gjs),
            _ if matches_versioned_name(name, "python") => Some(Self::Python),
            _ if matches_versioned_name(name, "perl") => Some(Self::Perl),
            _ if matches_versioned_name(name, "ruby") => Some(Self::Ruby),
            _ => None,
        }
    }

    /// How this interpreter reads `token`, which starts with `-`. An option this does not
    /// know might take the next token as its value, so it stops rather than misread it.
    fn option(self, token: &str) -> OptionArg {
        match self {
            Self::Python => match token {
                "-b" | "-bb" | "-B" | "-d" | "-E" | "-i" | "-I" | "-O" | "-OO" | "-P" | "-q"
                | "-R" | "-s" | "-S" | "-u" | "-v" | "-x" => OptionArg::Flag,
                "-W" | "-X" | "--check-hash-based-pycs" => OptionArg::Value,
                "-m" => OptionArg::Module,
                _ if token.starts_with("-W") || token.starts_with("-X") => OptionArg::Flag,
                _ => OptionArg::Stop,
            },
            Self::Node => match token {
                "--inspect"
                | "--inspect-brk"
                | "--no-warnings"
                | "--no-deprecation"
                | "--trace-warnings"
                | "--enable-source-maps"
                | "--expose-gc"
                | "--preserve-symlinks"
                | "--preserve-symlinks-main"
                | "--no-addons"
                | "--abort-on-uncaught-exception"
                | "--pending-deprecation"
                | "--throw-deprecation"
                | "--trace-deprecation"
                | "--trace-uncaught"
                | "--experimental-vm-modules"
                | "--harmony" => OptionArg::Flag,
                "-r"
                | "--require"
                | "--import"
                | "--loader"
                | "--experimental-loader"
                | "-C"
                | "--conditions"
                | "--title"
                | "--input-type" => OptionArg::Value,
                _ => OptionArg::Stop,
            },
            Self::Java => match token {
                "-server" | "-client" | "-showversion" | "-esa" | "-dsa" => OptionArg::Flag,
                "-cp"
                | "-classpath"
                | "--class-path"
                | "-p"
                | "--module-path"
                | "--upgrade-module-path"
                | "--add-modules"
                | "--add-exports"
                | "--add-opens"
                | "--add-reads"
                | "--patch-module"
                | "--limit-modules"
                | "--enable-native-access"
                | "--source" => OptionArg::Value,
                "-m" | "--module" => OptionArg::Module,
                "-jar" => OptionArg::Jar,
                _ if [
                    "-D",
                    "-X",
                    "-agentlib:",
                    "-agentpath:",
                    "-javaagent:",
                    "-ea",
                    "-da",
                    "-enableassertions",
                    "-disableassertions",
                    "-verbose",
                    "-splash:",
                ]
                .iter()
                .any(|prefix| token.starts_with(prefix)) =>
                {
                    OptionArg::Flag
                }
                _ => OptionArg::Stop,
            },
            Self::Gjs => match token {
                "-m" | "--module" | "-d" | "--debugger" => OptionArg::Flag,
                "-I" | "--include-path" | "--coverage-prefix" | "--coverage-output" => {
                    OptionArg::Value
                }
                _ => OptionArg::Stop,
            },
            // No option allowlist for these hosts. In particular, never read past -e or -E.
            Self::Perl | Self::Ruby => OptionArg::Stop,
        }
    }

    /// How this interpreter reads a `--name=value` token by its `name`. Only a known option
    /// that takes a value (now inline), `java --module=` or an allowlisted `=` form is read
    /// on; any other, e.g. `--eval=code` or an unknown option, stops: whether the next token
    /// is the script or an app argument is unknowable, and an argument may be a secret.
    fn inline_option(self, name: &str) -> OptionArg {
        match self.option(name) {
            OptionArg::Value => OptionArg::Flag,
            OptionArg::Module if self == Self::Java => OptionArg::Module,
            _ if self == Self::Node && NODE_INLINE_OPTIONS.contains(&name) => OptionArg::Flag,
            _ => OptionArg::Stop,
        }
    }
}

/// Node options read whole only in their `--name=value` form.
const NODE_INLINE_OPTIONS: [&str; 5] = [
    "--inspect",
    "--inspect-brk",
    "--inspect-port",
    "--max-old-space-size",
    "--stack-size",
];

/// Whether `name` is `base` with an optional version of dot-separated ASCII digit runs.
fn matches_versioned_name(name: &str, base: &str) -> bool {
    name.strip_prefix(base).is_some_and(|version| {
        version.is_empty()
            || version
                .split('.')
                .all(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()))
    })
}

/// `cmdline` at `path`, read only from a regular file and at most [`MAX_PROC_FILE_BYTES`], or
/// `None` when it cannot be read. A longer one keeps only its complete leading tokens.
fn read_cmdline(path: &Path) -> Option<Vec<u8>> {
    read_bounded_proc_file(path, MAX_PROC_FILE_BYTES, 0)
}

/// Read at most `max_bytes` from a regular procfs file at `path`. When `truncate_on` is `Some`,
/// an oversized file keeps bytes up through the last `delimiter`; when `None`, it returns
/// `Ok(None)` so `fdinfo` checks never truncate duplicate keys.
fn read_proc_file(
    path: &Path,
    max_bytes: usize,
    truncate_on: Option<u8>,
) -> Result<Option<Vec<u8>>, std::io::Error> {
    use std::io::Read;
    if !std::fs::symlink_metadata(path)?.file_type().is_file() {
        return Ok(None);
    }
    let file = std::fs::File::open(path)?;
    if !file.metadata()?.is_file() {
        return Ok(None);
    }
    let mut bytes = Vec::new();
    file.take(max_bytes as u64 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > max_bytes {
        let Some(delimiter) = truncate_on else {
            return Ok(None);
        };
        bytes.truncate(max_bytes);
        let complete = bytes
            .iter()
            .rposition(|&byte| byte == delimiter)
            .map_or(0, |end| end + 1);
        bytes.truncate(complete);
    }
    Ok(Some(bytes))
}

fn read_bounded_proc_file(path: &Path, max_bytes: usize, delimiter: u8) -> Option<Vec<u8>> {
    read_proc_file(path, max_bytes, Some(delimiter))
        .ok()
        .flatten()
}

fn current_pid() -> u64 {
    u64::from(
        rustix::process::getpid()
            .as_raw_nonzero()
            .get()
            .unsigned_abs(),
    )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PidfdState {
    Live(u64),
    Absent,
    Invalid,
}

/// Parse the single `Pid:` entry from a Linux pidfd's `/proc/self/fdinfo/<fd>`.
fn parse_pidfd_pid(fdinfo: &str) -> PidfdState {
    let mut found = None;
    for line in fdinfo.lines() {
        let Some(value) = line.strip_prefix("Pid:") else {
            continue;
        };
        if found.is_some() {
            return PidfdState::Invalid;
        }
        let Ok(parsed) = value.trim().parse::<i64>() else {
            return PidfdState::Invalid;
        };
        found = Some(if parsed > 0 {
            PidfdState::Live(parsed.unsigned_abs())
        } else {
            PidfdState::Absent
        });
    }
    found.unwrap_or(PidfdState::Invalid)
}

/// Verify that `fd` is a pidfd referencing `expected_pid` in this helper's PID namespace.
/// `Ok(false)` is a failed identity check (reaped, foreign namespace, wrong PID, or non-pidfd);
/// `Err` means `fdinfo` could not be read to verify the descriptor.
fn verify_pidfd(fd: &OwnedFd, expected_pid: u64) -> Result<bool, ProtocolError> {
    let path = Path::new(PROC_ROOT)
        .join("self/fdinfo")
        .join(fd.as_raw_fd().to_string());
    verify_pidfd_at(&path, expected_pid)
}

fn verify_pidfd_at(path: &Path, expected_pid: u64) -> Result<bool, ProtocolError> {
    let bytes = read_proc_file(path, MAX_FDINFO_BYTES, None)
        .map_err(|error| atspi_error(format!("reading ProcessFD fdinfo failed: {error}")))?
        .ok_or_else(|| atspi_error("ProcessFD fdinfo is not a bounded regular file"))?;
    let Ok(text) = std::str::from_utf8(&bytes) else {
        return Ok(false);
    };
    Ok(parse_pidfd_pid(text) == PidfdState::Live(expected_pid))
}

fn parse_credentials(
    mut map: HashMap<String, OwnedValue>,
) -> Result<(Option<u64>, Option<OwnedFd>), ProtocolError> {
    let process_id = match map.remove("ProcessID") {
        None => None,
        Some(value) => match ZValue::from(value) {
            ZValue::U32(pid) if pid > 0 => Some(u64::from(pid)),
            _ => return Err(atspi_error("invalid ProcessID in GetConnectionCredentials")),
        },
    };
    let process_fd = match map.remove("ProcessFD") {
        None => None,
        Some(value) => match ZValue::from(value) {
            ZValue::Fd(fd) => Some(OwnedFd::try_from(fd).map_err(atspi_error)?),
            _ => return Err(atspi_error("invalid ProcessFD in GetConnectionCredentials")),
        },
    };
    Ok((process_id, process_fd))
}

/// The block-only names of the script or module `interpreter` runs per its NUL-separated
/// `cmdline`: one conservative rule, the first token after the options that the
/// interpreter runs, so never an option value, inline code or a later app argument. Only
/// that token's basename (and stem, e.g. `tool` of `tool.py`) or module name is kept,
/// never the rest of argv, which can carry secrets. Anything it cannot read whole as
/// that (non-UTF-8, an unknown option or `=` option, a control character, past 255
/// bytes) is no alias.
fn hosted_aliases(interpreter: Interpreter, cmdline: &[u8]) -> Vec<String> {
    let java = interpreter == Interpreter::Java;
    let mut tokens = cmdline.split(|&byte| byte == 0).skip(1);
    let mut options = true;
    while let Some(token) = tokens.next() {
        let Ok(token) = std::str::from_utf8(token) else {
            return Vec::new();
        };
        let (kind, inline) = match token {
            "--" if options => {
                options = false;
                continue;
            }
            "-" => (OptionArg::Stop, None),
            _ if options && token.starts_with('-') => match token.split_once('=') {
                Some((name, value)) if token.starts_with("--") => {
                    (interpreter.inline_option(name), Some(value))
                }
                _ => (interpreter.option(token), None),
            },
            // `java Tool.java` runs a source file; any other Java target is a class name.
            _ if java && token.ends_with(".java") => return file_aliases(interpreter, token),
            _ if java && token.starts_with('@') => (OptionArg::Stop, None),
            _ if java => return module_aliases(token, false),
            _ => return file_aliases(interpreter, token),
        };
        let mut value = || {
            inline.or_else(|| {
                tokens
                    .next()
                    .and_then(|value| std::str::from_utf8(value).ok())
            })
        };
        match kind {
            OptionArg::Flag => {}
            OptionArg::Value => {
                value();
            }
            OptionArg::Module => {
                return value().map_or_else(Vec::new, |module| module_aliases(module, java));
            }
            OptionArg::Jar => {
                return value().map_or_else(Vec::new, |path| file_aliases(interpreter, path));
            }
            OptionArg::Stop => return Vec::new(),
        }
    }
    Vec::new()
}

/// A script path's basename, plus its stem for `.pl` with Perl, `.rb` with Ruby,
/// or [`SCRIPT_EXTENSIONS`] with other interpreters.
fn file_aliases(interpreter: Interpreter, path: &str) -> Vec<String> {
    let Some(basename) = path.rsplit('/').next().filter(|name| is_hosted_name(name)) else {
        return Vec::new();
    };
    let extensions: &[&str] = match interpreter {
        Interpreter::Perl => &[".pl"],
        Interpreter::Ruby => &[".rb"],
        _ => &SCRIPT_EXTENSIONS,
    };
    let stem = extensions
        .iter()
        .find_map(|extension| basename.strip_suffix(extension))
        .filter(|stem| is_hosted_name(stem));
    std::iter::once(basename)
        .chain(stem)
        .map(str::to_owned)
        .collect()
}

/// A dotted module or class name (`pkg.tool`, `org.example.Main`), plus a Java
/// `module/class` pair's two names when `split_main` is set. A name with any other
/// character is no alias.
fn module_aliases(module: &str, split_main: bool) -> Vec<String> {
    let names: Vec<&str> = if split_main {
        module.split('/').collect()
    } else {
        vec![module]
    };
    let dotted = |name: &&str| {
        is_hosted_name(name)
            && name
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'$'))
    };
    if names.len() > 2 || !names.iter().all(dotted) {
        return Vec::new();
    }
    names.into_iter().map(str::to_owned).collect()
}

/// Whether `name` is reportable as a script, module or class alias: a non-empty name other
/// than `.` and `..`, at most [`MAX_SCRIPT_ALIAS_BYTES`], with no control character.
fn is_hosted_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= MAX_SCRIPT_ALIAS_BYTES
        && name != "."
        && name != ".."
        && !name.chars().any(char::is_control)
}

fn protected_ancestry() -> ProtocolError {
    ProtocolError::new(
        "Cannot confirm that every live ancestor up to the root permits reading",
        ErrorCode::SecureTextUnreadable,
    )
}

fn unconfirmed_role() -> ProtocolError {
    ProtocolError::new(
        "Cannot confirm that the live accessibility role permits reading text",
        ErrorCode::SecureTextUnreadable,
    )
}

/// Retain optional field defaults, but do not use a missing timed-out field to prove absence.
fn field_or_default<T: Default>(result: Result<T, ProtocolError>, incomplete: &mut bool) -> T {
    result.unwrap_or_else(|error| {
        *incomplete |= error.code == ErrorCode::Timeout;
        T::default()
    })
}

fn unavailable(error: impl std::fmt::Display) -> ProtocolError {
    ProtocolError::new(
        format!("AT-SPI2 is unavailable: {error}"),
        ErrorCode::CapabilityDeferred,
    )
}

/// A bus owner's attribution once verified by `ProcessFD` (or by the bus PID recheck when
/// `ProcessFD` is unavailable), empty when rejected or unidentified, or the error of a check
/// that could not tell (#1294, #1912).
type Attribution = Result<ProcessAttribution, ProtocolError>;

enum OwnerLookup<T> {
    Found(Result<T, ProtocolError>),
    /// `NameHasNoOwner` or `Timeout`: handled by `scoped_inventory` on the outer `Err` path.
    Abort(ProtocolError),
    /// Any other lookup failure, kept on the inner `Err` path so scoped listings fail closed.
    Fatal(ProtocolError),
}

fn classify_owner_lookup<T>(
    result: Result<zbus::Result<T>, ProtocolError>,
    allow_unavailable: bool,
) -> OwnerLookup<T> {
    match result {
        Ok(Ok(value)) => OwnerLookup::Found(Ok(value)),
        Ok(Err(error)) if connection_gone(&error) => OwnerLookup::Abort(atspi_error(error)),
        Ok(Err(error)) if allow_unavailable && credentials_unavailable(&error) => {
            OwnerLookup::Found(Err(atspi_error(error)))
        }
        Ok(Err(error)) => OwnerLookup::Fatal(atspi_error(error)),
        Err(error) if error.code == ErrorCode::Timeout => OwnerLookup::Abort(error),
        Err(error) => OwnerLookup::Fatal(error),
    }
}

/// The bus no longer has the connection, so its owner is gone.
fn connection_gone(error: &zbus::Error) -> bool {
    matches!(error, zbus::Error::MethodError(name, _, _)
        if name.as_str() == "org.freedesktop.DBus.Error.NameHasNoOwner")
        || matches!(
            error,
            zbus::Error::FDO(error) if matches!(**error, zbus::fdo::Error::NameHasNoOwner(_))
        )
}

/// `GetConnectionCredentials` is unavailable on this bus (not a failed identity check).
fn credentials_unavailable(error: &zbus::Error) -> bool {
    matches!(
        error,
        zbus::Error::FDO(error)
            if matches!(
                **error,
                zbus::fdo::Error::UnknownMethod(_) | zbus::fdo::Error::NotSupported(_)
            )
    ) || matches!(
        error,
        zbus::Error::MethodError(name, _, _)
            if matches!(
                name.as_str(),
                "org.freedesktop.DBus.Error.UnknownMethod"
                    | "org.freedesktop.DBus.Error.NotSupported"
            )
    )
}

/// The provider replied `org.freedesktop.DBus.Error.UnknownProperty`: the object does not
/// implement the property. `Properties.Get` replies parse as `fdo::Error`, so that name always
/// arrives as this variant.
fn unknown_property(error: &zbus::Error) -> bool {
    matches!(error, zbus::Error::FDO(error) if matches!(**error, zbus::fdo::Error::UnknownProperty(_)))
}

fn atspi_error(error: impl std::fmt::Display) -> ProtocolError {
    ProtocolError::new(
        format!("AT-SPI2 request failed: {error}"),
        ErrorCode::InternalError,
    )
}

// Keep the shared test module here so `lib.rs` remains a declaration-only
// module that the native coverage accountant can validate without an LLVM map.
#[cfg(test)]
#[path = "tests.rs"]
pub(crate) mod test_peer;

#[cfg(test)]
mod tests {
    use super::test_peer::{with_peer, StalledReply};
    use super::*;
    use std::{
        future::pending,
        sync::{Arc, Mutex},
    };
    const STALLED_REQUEST_TIMEOUT: Duration = Duration::from_millis(250);

    const FIXTURE_REGISTRY_ROOT: &str = "/org/a11y/atspi/accessible/root";

    const FIXTURE_DBUS_ROOT: &str = "/org/freedesktop/DBus";

    fn peer_client(connection: Connection) -> AtspiClient {
        AtspiClient::from_connection(connection, REQUEST_TIMEOUT)
    }

    #[test]
    fn activation_action_selection_prefers_semantics_over_index_zero() {
        let row = ["expand or contract", "edit", "activate"].map(str::to_owned);
        assert_eq!(activation_action_index(&row), 2);
        let mixed = ["open", "press", "click"].map(str::to_owned);
        assert_eq!(activation_action_index(&mixed), 2);
        let unsupported = ["expand or contract", "edit"].map(str::to_owned);
        assert_eq!(activation_action_index(&unsupported), 0);
        assert_eq!(activation_action_index(&["  InVoKe  ".into()]), 0);
    }

    #[test]
    fn action_count_and_dispatch_boundaries_are_explicit() {
        assert_eq!(bounded_action_count(Some(0)).unwrap(), 0);
        assert_eq!(selected_action_index(0, &[]), None);
        assert_eq!(bounded_action_count(Some(1)).unwrap(), 1);
        assert_eq!(selected_action_index(1, &[]), Some(0));

        let mut names = vec!["edit".to_owned(); 64];
        names[63] = "activate".to_owned();
        assert_eq!(bounded_action_count(Some(64)).unwrap(), 64);
        assert_eq!(selected_action_index(64, &names), Some(63));
        assert!(bounded_action_count(Some(65)).is_err());
        assert!(bounded_action_count(Some(i32::MAX)).is_err());
    }

    #[test]
    fn relative_coordinates_saturate_instead_of_overflowing() {
        assert_eq!(relative_coordinate(i32::MIN, i32::MAX), i32::MIN);
        assert_eq!(relative_coordinate(i32::MAX, i32::MIN), i32::MAX);
        assert_eq!(relative_coordinate(355, 100), 255);
    }

    struct MockBus;

    #[zbus::interface(name = "org.freedesktop.DBus")]
    impl MockBus {
        #[zbus(name = "GetConnectionUnixProcessID")]
        fn get_connection_unix_process_id(&self, name: &str) -> u32 {
            assert_eq!(name, ":1.42");
            25361
        }
    }

    struct MockApplication;

    #[zbus::interface(name = "org.a11y.atspi.Application")]
    impl MockApplication {
        #[zbus(property)]
        fn id(&self) -> i32 {
            8
        }
    }

    #[tokio::test]
    async fn application_pid_uses_only_accessibility_bus_process_id() {
        with_peer(
            |server| {
                server
                    .serve_at(DBUS_ROOT, MockBus)?
                    .serve_at(REGISTRY_ROOT, MockApplication)
            },
            async |connection| {
                let client = peer_client(connection);
                let app = AccessibleRef {
                    destination: ":1.42".into(),
                    path: REGISTRY_ROOT.into(),
                };
                let application = client
                    .proxy(&app, "org.a11y.atspi.Application")
                    .await
                    .unwrap();
                assert_eq!(application.get_property::<i32>("Id").await.unwrap(), 8);
                assert_eq!(client.application_pid(&app).await.unwrap(), 25361);
            },
        )
        .await;
    }

    struct MockAccessibilityBus(&'static str);

    #[zbus::interface(name = "org.a11y.Bus")]
    impl MockAccessibilityBus {
        fn get_address(&self) -> &str {
            self.0
        }
    }

    /// Drive address discovery over a private peer connection, without a session daemon.
    async fn discover_from_peer(reply: &'static str) -> Result<Address, ProtocolError> {
        with_peer(
            |server| server.serve_at("/org/a11y/bus", MockAccessibilityBus(reply)),
            async |session| accessibility_bus_address(&session, REQUEST_TIMEOUT).await,
        )
        .await
    }

    #[tokio::test]
    async fn discovers_accessibility_address_via_get_address_method() {
        let advertised = "unix:path=/fixture/atspi";
        let address = discover_from_peer(advertised).await.unwrap();
        assert_eq!(address.to_string(), advertised);
    }

    #[tokio::test]
    async fn defers_capability_when_accessibility_address_is_invalid() {
        let error = discover_from_peer("not a bus address").await.unwrap_err();
        assert_eq!(error.code, ErrorCode::CapabilityDeferred);
        assert!(error.message.starts_with("AT-SPI2 is unavailable: "));
    }

    struct StalledAccessibilityBus(StalledReply);

    #[zbus::interface(name = "org.a11y.Bus")]
    impl StalledAccessibilityBus {
        async fn get_address(&self) -> String {
            self.0.wait().await
        }
    }

    #[tokio::test]
    async fn reports_timeout_when_address_discovery_never_replies() {
        let (stall, mut requests) = StalledReply::new();
        with_peer(
            |server| server.serve_at("/org/a11y/bus", StalledAccessibilityBus(stall)),
            async |session| {
                let (result, received) = tokio::join!(
                    accessibility_bus_address(&session, STALLED_REQUEST_TIMEOUT),
                    requests.recv(),
                );
                assert_eq!(received, Some(()));
                let error = result.unwrap_err();
                assert_eq!(error.code, ErrorCode::Timeout);
                assert_eq!(error.message, "AT-SPI2 GetAddress timed out");
            },
        )
        .await;
    }

    /// Accessible properties and edges for a small, cyclic AT-SPI tree.
    struct TreeNode {
        name: &'static str,
        role: &'static str,
        children: &'static [(&'static str, &'static str)],
        has_text: bool,
        /// The live `Parent` (bus name, path); `None` does not implement the property.
        parent: Option<(&'static str, &'static str)>,
    }

    #[zbus::interface(name = "org.a11y.atspi.Accessible")]
    impl TreeNode {
        #[zbus(property)]
        fn name(&self) -> &str {
            self.name
        }

        #[zbus(property)]
        fn description(&self) -> &str {
            "fixture description"
        }

        fn get_children(&self) -> Vec<(&str, OwnedObjectPath)> {
            self.children
                .iter()
                .map(|&(destination, path)| (destination, OwnedObjectPath::try_from(path).unwrap()))
                .collect()
        }

        fn get_role_name(&self) -> &str {
            self.role
        }

        fn get_role(&self) -> u32 {
            match self.role {
                "desktop" => 14,
                "dialog" => 16,
                "frame" => 23,
                "label" => 29,
                "PaSsWoRd TeXt" => 40,
                "application" => 75,
                other => panic!("Missing fixture role ID for {other}"),
            }
        }

        fn get_interfaces(&self) -> Vec<&str> {
            if self.has_text {
                vec![TEXT]
            } else {
                vec![]
            }
        }

        #[zbus(property)]
        fn parent(&self) -> zbus::fdo::Result<(&str, OwnedObjectPath)> {
            let (destination, path) = self
                .parent
                .ok_or_else(|| zbus::fdo::Error::UnknownProperty("no Parent".into()))?;
            Ok((destination, OwnedObjectPath::try_from(path).unwrap()))
        }
    }

    struct WindowExtents {
        width: i32,
        coordinate_requests: Arc<Mutex<Vec<u32>>>,
    }

    #[zbus::interface(name = "org.a11y.atspi.Component")]
    impl WindowExtents {
        fn get_extents(&self, coordinate_type: u32) -> (i32, i32, i32, i32) {
            assert_eq!(coordinate_type, 0, "use screen coordinates");
            self.coordinate_requests
                .lock()
                .unwrap()
                .push(coordinate_type);
            (-20, 40, self.width, 480)
        }
    }

    #[tokio::test]
    async fn lists_atspi_roots_with_pid_filter_title_fallback_and_screen_bounds() {
        const DESTINATION: &str = ":1.42";
        const APP: &str = "/app";
        const WINDOW: &str = "/app/window";
        const DIALOG: &str = "/app/dialog";
        let dialog_coordinate_requests = Arc::new(Mutex::new(Vec::new()));

        with_peer(
            |server| {
                let node = |name, role, children: &'static [(&str, &str)]| TreeNode {
                    name,
                    role,
                    children,
                    has_text: false,
                    parent: None,
                };
                server
                    .serve_at(FIXTURE_DBUS_ROOT, MockBus)?
                    .serve_at(
                        FIXTURE_REGISTRY_ROOT,
                        node("Registry", "desktop", &[(DESTINATION, APP)]),
                    )?
                    .serve_at(
                        APP,
                        node(
                            "Editor",
                            "application",
                            &[(DESTINATION, WINDOW), (DESTINATION, DIALOG)],
                        ),
                    )?
                    .serve_at(WINDOW, node("Notes", "frame", &[]))?
                    .serve_at(
                        WINDOW,
                        WindowExtents {
                            width: 640,
                            coordinate_requests: Arc::default(),
                        },
                    )?
                    .serve_at(DIALOG, node("", "dialog", &[]))?
                    .serve_at(
                        DIALOG,
                        WindowExtents {
                            width: 0,
                            coordinate_requests: Arc::clone(&dialog_coordinate_requests),
                        },
                    )
            },
            async |connection| {
                let proc = ProcFixture::new(&[(25361, "/usr/bin/fixture-editor")]);
                let client = peer_client(connection).with_proc_root(&proc.0);
                let roots = client.list_roots(None).await.unwrap();
                let [window, dialog] = roots.as_slice() else {
                    panic!(
                        "expected one window and one dialog, got {} roots",
                        roots.len()
                    );
                };
                assert_eq!(window.accessible.path, WINDOW);
                assert_eq!(window.accessible.destination, DESTINATION);
                assert_eq!(window.pid, 25361);
                assert_eq!(window.name, "Notes");
                assert_eq!(window.app_name, "Editor");
                // Identity comes from the bus PID's executable, never the accessible Name.
                assert_eq!(executable_name(window), Some("fixture-editor"));
                assert_eq!(executable_name(dialog), Some("fixture-editor"));
                assert_eq!(root_json("@w1", window, 0)["appId"], "fixture-editor");
                assert_eq!(window.role, "frame");
                assert_eq!(
                    window.frame,
                    Some(Rect {
                        x: -20,
                        y: 40,
                        width: 640,
                        height: 480
                    })
                );
                assert_eq!(dialog.accessible.path, DIALOG);
                assert_eq!(dialog.name, "Editor");
                assert_eq!(dialog.role, "dialog");
                assert_eq!(*dialog_coordinate_requests.lock().unwrap(), [0]);
                assert_eq!(dialog.frame, None);

                let matching = client.list_roots(Some(&[25361])).await.unwrap();
                assert_eq!(
                    matching
                        .iter()
                        .map(|root| root.accessible.path.as_str())
                        .collect::<Vec<_>>(),
                    [WINDOW, DIALOG]
                );
                assert!(client.list_roots(Some(&[25362])).await.unwrap().is_empty());
                // One inventory of several processes lists the roots of any of them.
                let several = client.list_roots(Some(&[25362, 25361])).await.unwrap();
                assert_eq!(
                    several
                        .iter()
                        .map(|root| root.accessible.path.as_str())
                        .collect::<Vec<_>>(),
                    [WINDOW, DIALOG]
                );

                let unattributed = ProcFixture::new(&[]);
                let client = client.with_proc_root(&unattributed.0);
                let roots = client.list_roots(None).await.unwrap();
                assert_eq!(roots.len(), 2);
                assert!(roots.iter().all(|root| root.executable.is_none()));
            },
        )
        .await;
    }

    /// Reply once with a readable role, then persistently with `after`.
    struct FlippingNode {
        name: &'static str,
        readable: u32,
        after: u32,
        role_requests: std::sync::atomic::AtomicUsize,
        children: &'static [(&'static str, &'static str)],
    }

    impl FlippingNode {
        fn new(
            name: &'static str,
            readable: u32,
            after: u32,
            children: &'static [(&'static str, &'static str)],
        ) -> Self {
            Self {
                name,
                readable,
                after,
                role_requests: Default::default(),
                children,
            }
        }
    }

    #[zbus::interface(name = "org.a11y.atspi.Accessible")]
    impl FlippingNode {
        #[zbus(property)]
        fn name(&self) -> &str {
            self.name
        }

        fn get_children(&self) -> Vec<(&str, OwnedObjectPath)> {
            self.children
                .iter()
                .map(|&(destination, path)| (destination, OwnedObjectPath::try_from(path).unwrap()))
                .collect()
        }

        fn get_role_name(&self) -> &str {
            "frame"
        }

        fn get_role(&self) -> u32 {
            let order = std::sync::atomic::Ordering::SeqCst;
            if self.role_requests.fetch_add(1, order) == 0 {
                self.readable
            } else {
                self.after
            }
        }
    }

    #[tokio::test]
    async fn list_roots_discards_metadata_when_the_role_turns_protected_during_the_read() {
        const DESTINATION: &str = ":1.42";
        const APP: &str = "/app";
        const SECRET: &str = "private fixture title";
        with_peer(
            |server| {
                server
                    .serve_at(FIXTURE_DBUS_ROOT, MockBus)?
                    .serve_at(
                        FIXTURE_REGISTRY_ROOT,
                        TreeNode {
                            name: "Registry",
                            role: "desktop",
                            children: &[(DESTINATION, APP)],
                            has_text: false,
                            parent: None,
                        },
                    )?
                    .serve_at(
                        APP,
                        FlippingNode::new(
                            SECRET,
                            75,
                            PASSWORD_TEXT_ROLE,
                            &[
                                (DESTINATION, "/app/unknown"),
                                (DESTINATION, "/app/password"),
                                (DESTINATION, "/app/changed"),
                            ],
                        ),
                    )?
                    .serve_at("/app/unknown", FlippingNode::new(SECRET, 23, 67, &[]))?
                    .serve_at(
                        "/app/password",
                        FlippingNode::new(SECRET, 23, PASSWORD_TEXT_ROLE, &[]),
                    )?
                    .serve_at("/app/changed", FlippingNode::new(SECRET, 23, 16, &[]))
            },
            async |connection| {
                let roots = peer_client(connection).list_roots(None).await.unwrap();
                let roles = roots
                    .iter()
                    .map(|root| root.role.as_str())
                    .collect::<Vec<_>>();
                assert_eq!(roles, ["unknown", "password text", "unknown"]);
                for (index, root) in roots.iter().enumerate() {
                    assert_eq!(root.name, PROTECTED_LABEL);
                    assert_eq!(root.app_name, PROTECTED_LABEL);
                    assert!(!root_json("@w1", root, index).to_string().contains(SECRET));
                }
            },
        )
        .await;
    }

    struct DisconnectingRegistry;

    #[zbus::interface(name = "org.a11y.atspi.Accessible")]
    impl DisconnectingRegistry {
        async fn get_children(
            &self,
            #[zbus(connection)] connection: &Connection,
        ) -> Vec<(String, OwnedObjectPath)> {
            connection.clone().close().await.unwrap();
            pending().await
        }
    }

    #[tokio::test]
    async fn list_roots_reports_registry_disconnect() {
        with_peer(
            |server| server.serve_at(FIXTURE_REGISTRY_ROOT, DisconnectingRegistry),
            async |connection| {
                let error = peer_client(connection).list_roots(None).await.unwrap_err();
                assert_eq!(error.code, ErrorCode::InternalError);
                assert_eq!(
                    error.message,
                    "AT-SPI2 request failed: I/O error: failed to read from socket"
                );
            },
        )
        .await;
    }

    struct MalformedRegistry;

    #[zbus::interface(name = "org.a11y.atspi.Accessible")]
    impl MalformedRegistry {
        fn get_children(&self) -> u32 {
            42
        }
    }

    #[tokio::test]
    async fn list_roots_reports_malformed_registry_reply() {
        with_peer(
            |server| server.serve_at(FIXTURE_REGISTRY_ROOT, MalformedRegistry),
            async |connection| {
                let error = peer_client(connection).list_roots(None).await.unwrap_err();
                assert_eq!(error.code, ErrorCode::InternalError);
                assert_eq!(
                    error.message,
                    "AT-SPI2 request failed: Signature mismatch: got `u`, expected `a(so)`"
                );
            },
        )
        .await;
    }

    struct StalledRegistry(StalledReply);

    #[zbus::interface(name = "org.a11y.atspi.Accessible")]
    impl StalledRegistry {
        async fn get_children(&self) -> Vec<(String, OwnedObjectPath)> {
            self.0.wait().await
        }
    }

    #[tokio::test]
    async fn list_roots_reports_timeout_when_registry_never_replies() {
        let (stall, mut requests) = StalledReply::new();
        with_peer(
            |server| server.serve_at(FIXTURE_REGISTRY_ROOT, StalledRegistry(stall)),
            async |connection| {
                let client = AtspiClient::from_connection(connection, STALLED_REQUEST_TIMEOUT);
                let (result, received) = tokio::join!(client.list_roots(None), requests.recv());
                assert_eq!(received, Some(()));
                let error = result.unwrap_err();
                assert_eq!(error.code, ErrorCode::Timeout);
                assert_eq!(error.code.to_string(), "timeout");
                assert_eq!(error.message, "AT-SPI2 GetChildren timed out");
            },
        )
        .await;
    }

    /// An application whose window inventory never replies.
    struct StalledApplication(StalledReply);

    #[zbus::interface(name = "org.a11y.atspi.Accessible")]
    impl StalledApplication {
        #[zbus(property)]
        fn name(&self) -> &str {
            "Editor"
        }

        async fn get_children(&self) -> Vec<(String, OwnedObjectPath)> {
            self.0.wait().await
        }
    }

    /// A bus whose connection PID lookup never replies.
    struct StalledBus(StalledReply);

    #[zbus::interface(name = "org.freedesktop.DBus")]
    impl StalledBus {
        #[zbus(name = "GetConnectionUnixProcessID")]
        async fn get_connection_unix_process_id(&self, _name: &str) -> u32 {
            self.0.wait().await
        }
    }

    #[tokio::test]
    async fn partial_inventory_cannot_verify_absence() {
        for stalled_pid in [false, true] {
            let (stall, mut requests) = StalledReply::new();
            with_peer(
                |server| {
                    let registry = TreeNode {
                        name: "Registry",
                        role: "desktop",
                        children: &[(":1.42", "/app")],
                        has_text: false,
                        parent: None,
                    };
                    let server = server.serve_at(FIXTURE_REGISTRY_ROOT, registry)?;
                    if stalled_pid {
                        server.serve_at(FIXTURE_DBUS_ROOT, StalledBus(stall))
                    } else {
                        server
                            .serve_at(FIXTURE_DBUS_ROOT, MockBus)?
                            .serve_at("/app", StalledApplication(stall))
                    }
                },
                async |connection| {
                    let client = AtspiClient::from_connection(connection, STALLED_REQUEST_TIMEOUT);
                    // An unscoped listing stays best-effort.
                    assert!(client.list_roots(None).await.unwrap().is_empty());
                    assert_eq!(requests.try_recv(), Ok(()));
                    // A PID-scoped probe must not read a stalled inventory as an empty one.
                    let error = client.list_roots(Some(&[25361])).await.unwrap_err();
                    assert_eq!(requests.try_recv(), Ok(()));
                    assert_eq!(error.code, ErrorCode::Timeout);
                    let member = if stalled_pid {
                        "GetConnectionUnixProcessID"
                    } else {
                        "GetChildren"
                    };
                    assert_eq!(error.message, format!("AT-SPI2 {member} timed out"));
                    if !stalled_pid {
                        // Another app's PID is read in full, so its absence is still provable.
                        assert!(client.list_roots(Some(&[25362])).await.unwrap().is_empty());
                    }
                },
            )
            .await;
        }
    }

    /// The read bound #1320 asks for, pinned here so a changed `LIST_ROOTS_CONCURRENCY`
    /// fails the tests instead of moving them along with it.
    const READ_BOUND: usize = 4;

    /// Window paths of the gated applications, one per application.
    const GATED_WINDOWS: [&str; 8] = [
        "/app0/window",
        "/app1/window",
        "/app2/window",
        "/app3/window",
        "/app4/window",
        "/app5/window",
        "/app6/window",
        "/app7/window",
    ];

    /// Holds each application `GetChildren` read until its whole wave of `wave` reads has
    /// arrived (the last wave is whatever is left of `total`): only reads overlapped `wave`
    /// at a time ever get a reply.
    struct ReadGate {
        wave: usize,
        total: usize,
        arrived: tokio::sync::watch::Sender<usize>,
    }

    impl ReadGate {
        fn new(wave: usize, total: usize) -> Arc<Self> {
            Arc::new(Self {
                wave,
                total,
                arrived: tokio::sync::watch::Sender::new(0),
            })
        }

        async fn pass(&self) {
            let mut arrival = 0;
            self.arrived.send_modify(|arrived| {
                arrival = *arrived;
                *arrived += 1;
            });
            let released = ((arrival / self.wave + 1) * self.wave).min(self.total);
            let _ = self
                .arrived
                .subscribe()
                .wait_for(|&arrived| arrived >= released)
                .await;
        }
    }

    /// Holds each application `GetChildren` read until the test releases it, counting the
    /// reads outstanding at once: each release round stands in for one provider delay.
    struct CountingGate {
        outstanding: tokio::sync::watch::Sender<usize>,
        finished: tokio::sync::watch::Sender<usize>,
        most: std::sync::atomic::AtomicUsize,
        release: tokio::sync::Semaphore,
    }

    impl CountingGate {
        fn new() -> Arc<Self> {
            Arc::new(Self {
                outstanding: tokio::sync::watch::Sender::new(0),
                finished: tokio::sync::watch::Sender::new(0),
                most: std::sync::atomic::AtomicUsize::new(0),
                release: tokio::sync::Semaphore::new(0),
            })
        }

        async fn pass(&self) {
            self.outstanding.send_modify(|outstanding| {
                *outstanding += 1;
                self.most
                    .fetch_max(*outstanding, std::sync::atomic::Ordering::SeqCst);
            });
            self.release.acquire().await.unwrap().forget();
            self.outstanding
                .send_modify(|outstanding| *outstanding -= 1);
            self.finished.send_modify(|finished| *finished += 1);
        }

        /// Release `total` reads in rounds of `wave`, each once a whole wave is outstanding
        /// and after the previous one finished: the number of rounds, i.e. provider delays
        /// the listing waits out.
        async fn release_in_rounds(&self, total: usize, wave: usize) -> usize {
            let mut outstanding = self.outstanding.subscribe();
            let mut finished = self.finished.subscribe();
            let (mut released, mut rounds) = (0, 0);
            while released < total {
                let round = wave.min(total - released);
                outstanding.wait_for(|&n| n >= round).await.unwrap();
                self.release.add_permits(round);
                released += round;
                rounds += 1;
                finished.wait_for(|&n| n >= released).await.unwrap();
            }
            rounds
        }
    }

    enum Gate {
        Wave(Arc<ReadGate>),
        Counting(Arc<CountingGate>),
    }

    /// An application whose window inventory replies only through a shared [`Gate`].
    struct GatedApplication {
        window: &'static str,
        gate: Arc<Gate>,
    }

    #[zbus::interface(name = "org.a11y.atspi.Accessible")]
    impl GatedApplication {
        #[zbus(property)]
        fn name(&self) -> &str {
            "Gated"
        }

        fn get_role(&self) -> u32 {
            75
        }

        async fn get_children(&self) -> Vec<(String, OwnedObjectPath)> {
            match &*self.gate {
                Gate::Wave(gate) => gate.pass().await,
                Gate::Counting(gate) => gate.pass().await,
            }
            vec![(
                ":1.42".to_owned(),
                OwnedObjectPath::try_from(self.window).unwrap(),
            )]
        }
    }

    const GATED_APPS: [(&str, &str); 8] = [
        (":1.42", "/app0"),
        (":1.42", "/app1"),
        (":1.42", "/app2"),
        (":1.42", "/app3"),
        (":1.42", "/app4"),
        (":1.42", "/app5"),
        (":1.42", "/app6"),
        (":1.42", "/app7"),
    ];

    /// Serve eight applications whose `GetChildren` replies pass through `gate`.
    fn serve_gated(
        server: zbus::connection::Builder<'static>,
        gate: Gate,
    ) -> zbus::Result<zbus::connection::Builder<'static>> {
        let gate = Arc::new(gate);
        let mut server = server.serve_at(FIXTURE_DBUS_ROOT, MockBus)?.serve_at(
            FIXTURE_REGISTRY_ROOT,
            TreeNode {
                name: "Registry",
                role: "desktop",
                children: &GATED_APPS,
                has_text: false,
                parent: None,
            },
        )?;
        for ((_, app), window) in GATED_APPS.into_iter().zip(GATED_WINDOWS) {
            server = server
                .serve_at(
                    app,
                    GatedApplication {
                        window,
                        gate: Arc::clone(&gate),
                    },
                )?
                .serve_at(
                    window,
                    TreeNode {
                        name: window,
                        role: "frame",
                        children: &[],
                        has_text: false,
                        parent: None,
                    },
                )?;
        }
        Ok(server)
    }

    fn window_paths(roots: &[RootSnapshot]) -> Vec<&str> {
        roots
            .iter()
            .map(|root| root.accessible.path.as_str())
            .collect()
    }

    /// List the roots of eight gated applications, read through [`ReadGate`]s of `wave`.
    async fn list_wave_gated_roots(
        wave: usize,
        request_timeout: Duration,
    ) -> Result<Vec<RootSnapshot>, ProtocolError> {
        let gate = ReadGate::new(wave, GATED_APPS.len());
        with_peer(
            |server| serve_gated(server, Gate::Wave(gate)),
            async |connection| {
                AtspiClient::from_connection(connection, request_timeout)
                    .list_roots(Some(&[25361]))
                    .await
            },
        )
        .await
    }

    #[tokio::test]
    async fn list_roots_never_overlaps_more_reads_than_its_bound() {
        // Reads overlapped up to the bound all reply, and roots keep registry order.
        let roots = list_wave_gated_roots(READ_BOUND, REQUEST_TIMEOUT)
            .await
            .unwrap();
        assert_eq!(window_paths(&roots), GATED_WINDOWS);
        // A wave one larger never fills, so its reads time out and the scoped inventory
        // fails rather than skip them.
        let error = list_wave_gated_roots(READ_BOUND + 1, STALLED_REQUEST_TIMEOUT)
            .await
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::Timeout);
        assert_eq!(error.message, "AT-SPI2 GetChildren timed out");
    }

    /// List the eight counting-gated applications, through `list_roots` (`None`) or at most
    /// `bound` at a time, releasing their reads in rounds of that bound: the roots, the rounds
    /// waited out, and the most reads ever outstanding at once.
    async fn list_counting_gated_roots(bound: Option<usize>) -> (Vec<RootSnapshot>, usize, usize) {
        let gate = CountingGate::new();
        let controller = Arc::clone(&gate);
        let wave = bound.unwrap_or(READ_BOUND);
        with_peer(
            |server| serve_gated(server, Gate::Counting(gate)),
            async |connection| {
                let client = AtspiClient::from_connection(connection, REQUEST_TIMEOUT);
                let list = async {
                    match bound {
                        Some(bound) => client.list_roots_bounded(Some(&[25361]), bound).await,
                        None => client.list_roots(Some(&[25361])).await,
                    }
                };
                let (roots, rounds) =
                    tokio::join!(list, controller.release_in_rounds(GATED_APPS.len(), wave));
                let most = controller.most.load(std::sync::atomic::Ordering::SeqCst);
                (roots.unwrap(), rounds, most)
            },
        )
        .await
    }

    #[tokio::test]
    async fn batched_list_roots_bounds_serial_provider_latency() {
        // Each release round stands in for one provider delay (e.g. 1.7 s per `GetChildren`).
        // Read one at a time, eight apps wait out eight of them.
        let (roots, rounds, most) = list_counting_gated_roots(Some(1)).await;
        assert_eq!(window_paths(&roots), GATED_WINDOWS);
        assert_eq!((rounds, most), (GATED_APPS.len(), 1));
        // `list_roots` reaches its bound of outstanding reads and never passes it, so the
        // same eight apps wait out ceil(8 / 4) = 2 delays, and roots keep registry order.
        let (roots, rounds, most) = list_counting_gated_roots(None).await;
        assert_eq!(window_paths(&roots), GATED_WINDOWS);
        assert_eq!(
            (rounds, most),
            (GATED_APPS.len().div_ceil(READ_BOUND), READ_BOUND)
        );
    }

    type BoxedRead = std::pin::Pin<Box<dyn Future<Output = Result<u8, ProtocolError>> + Send>>;

    fn failed(message: &str) -> Result<u8, ProtocolError> {
        Err(ProtocolError::new(message, ErrorCode::Timeout))
    }

    #[tokio::test]
    async fn bounded_reads_report_the_first_failure_in_registry_order() {
        // The first read fails only once the second has failed, so the second fails first in
        // time; the first in registry order is still the one reported.
        let (second_done, first_gate) = tokio::sync::oneshot::channel();
        let first: BoxedRead = Box::pin(async move {
            first_gate.await.unwrap();
            failed("first app")
        });
        let second: BoxedRead = Box::pin(async move {
            let result = failed("second app");
            second_done.send(()).unwrap();
            result
        });
        let error = read_bounded(vec![first, second], READ_BOUND, |read| read)
            .await
            .unwrap_err();
        assert_eq!(error.message, "first app");
    }

    /// Releases the read waiting on it once dropped, e.g. by a panic unwinding.
    struct ReleaseOnDrop(Option<tokio::sync::oneshot::Sender<()>>);

    impl Drop for ReleaseOnDrop {
        fn drop(&mut self) {
            if let Some(release) = self.0.take() {
                let _ = release.send(());
            }
        }
    }

    fn panicking_read() -> Result<u8, ProtocolError> {
        panic!("application read panicked")
    }

    #[tokio::test]
    async fn list_roots_orders_panics_by_registry_index() {
        // A later read panics before an earlier one fails: the panic fills only its own slot,
        // the earlier read still runs to its own error, and that error is reported.
        let (release, released) = tokio::sync::oneshot::channel();
        let earlier: BoxedRead = Box::pin(async move {
            released.await.unwrap();
            failed("earlier app")
        });
        let later: BoxedRead = Box::pin(async move {
            let _release = ReleaseOnDrop(Some(release));
            panicking_read()
        });
        let error = read_bounded(vec![earlier, later], READ_BOUND, |read| read)
            .await
            .unwrap_err();
        assert_eq!(error.message, "earlier app");
        // Alone, the panic is an internal error, and later reads still run to completion.
        let (finished, finished_read) = tokio::sync::oneshot::channel();
        let reads: Vec<BoxedRead> = vec![
            Box::pin(async { Ok(1) }),
            Box::pin(async { panicking_read() }),
            Box::pin(async move {
                finished.send(()).unwrap();
                Ok(3)
            }),
        ];
        let error = read_bounded(reads, 1, |read| read).await.unwrap_err();
        assert_eq!(error.code, ErrorCode::InternalError);
        assert_eq!(
            error.message,
            "An AT-SPI2 application read stopped unexpectedly"
        );
        assert_eq!(finished_read.await, Ok(()));
    }

    struct StalledAction(StalledReply);

    #[zbus::interface(name = "org.a11y.atspi.Action")]
    impl StalledAction {
        #[zbus(property, name = "NActions")]
        async fn n_actions(&self) -> i32 {
            self.0.wait().await
        }
    }

    #[tokio::test]
    async fn press_reports_timeout_when_action_count_never_replies() {
        let (stall, mut requests) = StalledReply::new();
        with_peer(
            |server| server.serve_at("/node", StalledAction(stall)),
            async |connection| {
                let client = AtspiClient::from_connection(connection, STALLED_REQUEST_TIMEOUT);
                let mut node = NodeSnapshot::minimal(AccessibleRef {
                    destination: ":1.42".into(),
                    path: "/node".into(),
                });
                node.interfaces.insert(ACTION.into());
                let (result, received) = tokio::join!(client.press(&node), requests.recv());
                assert_eq!(received, Some(()));
                let error = result.unwrap_err();
                assert_eq!(error.code, ErrorCode::Timeout);
                assert_eq!(error.message, "AT-SPI2 NActions timed out");
            },
        )
        .await;
    }

    /// Record calls so a password read fails even if its result is subsequently discarded.
    #[derive(Clone, Default)]
    struct TreeText(std::sync::Arc<std::sync::Mutex<Vec<(i32, i32)>>>);

    #[zbus::interface(name = "org.a11y.atspi.Text")]
    impl TreeText {
        fn get_text(&self, start: i32, end: i32) -> &str {
            self.0.lock().unwrap().push((start, end));
            "fixture text"
        }
    }

    #[tokio::test]
    async fn snapshots_bound_tree_traversal_and_never_read_password_text() {
        const DESTINATION: &str = ":1.42";
        const ROOT: &str = "/window";
        const PASSWORD: &str = "/window/password";
        const LABEL: &str = "/window/label";
        let password_text = TreeText::default();
        let label_text = TreeText::default();
        with_peer(
            |server| {
                server
                    .serve_at(
                        ROOT,
                        TreeNode {
                            name: "frame",
                            role: "frame",
                            children: &[
                                (DESTINATION, PASSWORD),
                                ("", LABEL),
                                (DESTINATION, "/"),
                                (DESTINATION, LABEL),
                            ],
                            has_text: false,
                            parent: None,
                        },
                    )?
                    .serve_at(
                        PASSWORD,
                        TreeNode {
                            name: "PaSsWoRd TeXt",
                            role: "PaSsWoRd TeXt",
                            children: &[],
                            has_text: true,
                            parent: Some((DESTINATION, ROOT)),
                        },
                    )?
                    .serve_at(PASSWORD, password_text.clone())?
                    .serve_at(
                        LABEL,
                        TreeNode {
                            name: "label",
                            role: "label",
                            children: &[(DESTINATION, ROOT)],
                            has_text: true,
                            parent: Some((DESTINATION, ROOT)),
                        },
                    )?
                    .serve_at(LABEL, label_text.clone())
            },
            async |connection| {
                let client = peer_client(connection);
                let root = AccessibleRef {
                    destination: DESTINATION.into(),
                    path: ROOT.into(),
                };

                let Snapshot {
                    nodes, incomplete, ..
                } = client.snapshot_from(&root, 10, 10).await.unwrap();
                assert!(!incomplete);
                assert!(nodes.iter().all(|node| !node.unread));
                assert_eq!(nodes.len(), 3);
                assert_eq!(nodes[0].accessible, root);
                assert_eq!(nodes[0].parent, None);
                assert_eq!(nodes[0].depth, 0);
                assert_eq!(nodes[0].name, "frame");
                assert_eq!(nodes[0].description, "fixture description");
                assert_eq!(nodes[0].bounds, None);
                assert_eq!(nodes[1].accessible.path, PASSWORD);
                assert_eq!(nodes[2].accessible.path, LABEL);
                for child in &nodes[1..] {
                    assert_eq!(child.parent.as_ref(), Some(&root));
                    assert_eq!(child.depth, 1);
                    assert!(child.interfaces.contains(TEXT));
                }
                assert!(nodes[1].is_secure);
                assert!(nodes[1].value.is_empty());
                assert!(!nodes[2].is_secure);
                assert_eq!(nodes[2].value, "fixture text");

                let depth_limited = client.snapshot_from(&root, 10, 0).await.unwrap();
                assert!(depth_limited.incomplete);
                assert_eq!(depth_limited.nodes.len(), 1);
                assert_eq!(depth_limited.nodes[0].accessible, root);
                assert!(
                    depth_limited.nodes[0].unread,
                    "unread children mark the parent"
                );
                let node_limited = client.snapshot_from(&root, 2, 10).await.unwrap();
                assert!(node_limited.incomplete);
                assert_eq!(node_limited.nodes.len(), 2);
                assert!(node_limited.nodes[0].unread);
                assert_eq!(node_limited.nodes[1].accessible.path, PASSWORD);
                assert!(!node_limited.nodes[1].unread);
                assert_eq!(SNAPSHOT_TIMEOUT, Duration::from_secs(10));
                assert!(password_text.0.lock().unwrap().is_empty());
                assert_eq!(*label_text.0.lock().unwrap(), [(0, -1)]);
            },
        )
        .await;
    }

    #[test]
    fn root_shape_has_cross_platform_aliases() {
        let root = RootSnapshot {
            accessible: AccessibleRef {
                destination: ":1.2".into(),
                path: "/window".into(),
            },
            pid: 42,
            name: "Editor".into(),
            app_name: "Text Editor".into(),
            executable: Some(Executable {
                name: "fixture-editor".into(),
                link_name: "fixture-editor".into(),
                script_aliases: Vec::new(),
            }),
            sandbox_aliases: Vec::new(),
            wm_class: Some(("fixture".into(), "Fixture".into())),
            class_candidates: Vec::new(),
            role: "frame".into(),
            frame: Some(Rect {
                x: 1,
                y: 2,
                width: 3,
                height: 4,
            }),
            x11_window: Some(99),
            is_focused: true,
            is_minimized: false,
            z_order: Some(0),
        };
        let value = root_json("@w1", &root, 0);
        assert_eq!(value["rootRef"], "@w1");
        assert_eq!(value["windowRef"], "@w1");
        assert_eq!(value["windowId"], 99);
        assert_eq!(value["metadata"]["backend"], "at-spi2");
        assert_eq!(value["title"], "Editor");
        assert_eq!(value["appName"], "Text Editor");
        assert_eq!(value["appId"], "fixture-editor");
        assert_eq!(value["processName"], "fixture-editor");
        assert_eq!(value["blockAliases"], json!([]));
        assert_eq!(
            value["metadata"]["wmClass"],
            json!({"instance":"fixture","class":"Fixture"})
        );

        // A ` (deleted)` link reports the stripped name and keeps the literal one as a block alias.
        let mut replaced = root.clone();
        replaced.executable = Some(Executable {
            name: "editor".into(),
            link_name: "editor (deleted)".into(),
            script_aliases: Vec::new(),
        });
        let replaced = root_json("@w3", &replaced, 0);
        assert_eq!(replaced["appId"], "editor");
        assert_eq!(replaced["blockAliases"], json!(["editor (deleted)"]));

        // An interpreter keeps its own identity; its script names are block-only, each once.
        let mut hosted = root.clone();
        hosted.wm_class = None;
        hosted.class_candidates = vec![("tool".into(), "Tool".into())];
        hosted.executable = Some(Executable {
            name: "python3".into(),
            link_name: "python3 (deleted)".into(),
            script_aliases: vec!["tool.py".into(), "tool".into(), "python3".into()],
        });
        let hosted = root_json("@w4", &hosted, 0);
        assert_eq!(hosted["appId"], "python3");
        assert_eq!(hosted["processName"], "python3");
        assert_eq!(
            hosted["blockAliases"],
            json!(["python3 (deleted)", "tool.py", "tool", "Tool"])
        );

        let mut wayland_root = root;
        wayland_root.x11_window = None;
        wayland_root.executable = None;
        wayland_root.wm_class = None;
        let wayland = root_json("@w2", &wayland_root, 0);
        assert!(wayland["windowId"].is_null());
        // An unattributed root has no identity: never the accessible app name.
        assert!(wayland["appId"].is_null());
        assert!(wayland["processName"].is_null());
        assert_eq!(wayland["blockAliases"], json!([]));
        assert!(wayland["metadata"]["wmClass"].is_null());
    }

    fn executable_name(root: &RootSnapshot) -> Option<&str> {
        root.executable
            .as_ref()
            .map(|executable| executable.name.as_str())
    }

    /// A bus daemon with two application connections and one well-known name.
    struct OwnerBus;

    #[zbus::interface(name = "org.freedesktop.DBus")]
    impl OwnerBus {
        #[zbus(name = "GetConnectionUnixProcessID")]
        fn get_connection_unix_process_id(&self, name: &str) -> u32 {
            match name {
                ":1.42" => 25361,
                ":1.43" => 25362,
                "org.fixture.Named" => 25363,
                other => panic!("unexpected PID lookup for {other}"),
            }
        }
    }

    /// A root never inherits its application entry's identity: a window that `GetChildren`
    /// places on another connection is unidentified, and so is a well-known destination.
    #[tokio::test]
    async fn roots_are_identified_only_by_their_own_unique_bus_owner() {
        with_peer(
            |server| {
                let node = |name, role, children: &'static [(&str, &str)]| TreeNode {
                    name,
                    role,
                    children,
                    has_text: false,
                    parent: None,
                };
                server
                    .serve_at(FIXTURE_DBUS_ROOT, OwnerBus)?
                    .serve_at(
                        FIXTURE_REGISTRY_ROOT,
                        node(
                            "Registry",
                            "desktop",
                            &[(":1.42", "/app"), ("org.fixture.Named", "/named")],
                        ),
                    )?
                    .serve_at(
                        "/app",
                        node(
                            "Editor",
                            "application",
                            &[(":1.42", "/app/window"), (":1.43", "/other/window")],
                        ),
                    )?
                    .serve_at("/app/window", node("Notes", "frame", &[]))?
                    .serve_at("/other/window", node("Foreign", "frame", &[]))?
                    .serve_at(
                        "/named",
                        node(
                            "Named",
                            "application",
                            &[("org.fixture.Named", "/named/window")],
                        ),
                    )?
                    .serve_at("/named/window", node("Named window", "frame", &[]))
            },
            async |connection| {
                let proc = ProcFixture::new(&[
                    (25361, "/usr/bin/fixture-editor"),
                    (25362, "/usr/bin/other-app"),
                    (25363, "/usr/bin/named-app"),
                ]);
                let client = peer_client(connection).with_proc_root(&proc.0);
                let roots = client.list_roots(None).await.unwrap();
                let identities = roots
                    .iter()
                    .map(|root| (root.name.as_str(), executable_name(root)))
                    .collect::<Vec<_>>();
                assert_eq!(
                    identities,
                    [
                        ("Notes", Some("fixture-editor")),
                        ("Foreign", None),
                        ("Named window", None),
                    ]
                );
                assert!(root_json("@w2", &roots[1], 1)["appId"].is_null());
            },
        )
        .await;
    }

    /// One scripted answer to `GetConnectionUnixProcessID`.
    #[derive(Clone, Copy, Debug)]
    enum Lookup {
        Pid(u32),
        /// The bus no longer has the connection: `NameHasNoOwner`.
        Gone,
        /// Any other bus error, which says nothing about the owner.
        Failed,
        /// Never answered.
        Stalled,
        /// [`Lookup::Failed`], but only once another connection's lookup has failed: a reader
        /// that waits for this app before reading the others never gets this reply.
        FailedAfterAnother,
    }

    /// One scripted lookup and the `exe` target the fixture PID links to from then on.
    type PidReply = (Lookup, Option<&'static str>);

    /// One connection's scripted PID lookups, how many lookups it was sent, and the `exe` link
    /// of the PID its replies name.
    struct OwnerScript {
        replies: std::collections::VecDeque<PidReply>,
        scripted: usize,
        requests: usize,
        exe: std::path::PathBuf,
    }

    /// A bus answering connection PID lookups from a script per connection name, so lookups for
    /// different apps read at once still consume each app's replies in order. A reply can
    /// relink its PID's `exe` before it is sent, as a PID reused right after the lookup would
    /// (#1294).
    struct ScriptedBus {
        scripts: Arc<Mutex<HashMap<String, OwnerScript>>>,
        /// Set once any [`Lookup::Failed`] reply was sent.
        failed: tokio::sync::watch::Sender<bool>,
    }

    #[zbus::interface(name = "org.freedesktop.DBus")]
    impl ScriptedBus {
        #[zbus(name = "GetConnectionUnixProcessID")]
        async fn get_connection_unix_process_id(&self, name: &str) -> zbus::fdo::Result<u32> {
            let lookup = {
                let mut scripts = self.scripts.lock().unwrap();
                let script = scripts.get_mut(name).expect("unscripted connection");
                script.requests += 1;
                // An unscripted lookup fails, and the request count catches it afterwards.
                let (lookup, relink) = script.replies.pop_front().unwrap_or((Lookup::Failed, None));
                if let Some(target) = relink {
                    std::fs::remove_file(&script.exe).unwrap();
                    std::os::unix::fs::symlink(target, &script.exe).unwrap();
                }
                lookup
            };
            match lookup {
                Lookup::Pid(pid) => Ok(pid),
                Lookup::Gone => Err(zbus::fdo::Error::NameHasNoOwner(format!("{name} is gone"))),
                Lookup::Failed => {
                    self.failed.send_replace(true);
                    Err(zbus::fdo::Error::Failed(format!("{name} overloaded")))
                }
                Lookup::Stalled => std::future::pending().await,
                Lookup::FailedAfterAnother => {
                    let mut failed = self.failed.subscribe();
                    failed.wait_for(|failed| *failed).await.unwrap();
                    Err(zbus::fdo::Error::Failed(format!("{name} overloaded")))
                }
            }
        }
    }

    /// The scripted owners' applications: `/app` (`Editor`, window `/app/window`) on `:1.42`
    /// and `/viewer` (`Viewer`, window `/viewer/window`) on `:1.43`.
    const SCRIPTED_APPS: [(&str, &str); 2] = [(":1.42", "/app"), (":1.43", "/viewer")];

    /// Exercise the applications `registry` lists (of [`SCRIPTED_APPS`]), each connection's
    /// bus owner answering PID lookups from its `(connection, pid, exe target, script)` in
    /// `owners`, then check the helper asked for every scripted reply.
    async fn with_scripted_owners<T>(
        registry: &'static [(&'static str, &'static str)],
        owners: &[(&str, u64, &str, &[PidReply])],
        exercise: impl AsyncFnOnce(&AtspiClient) -> T,
    ) -> T {
        let links: Vec<_> = owners.iter().map(|&(_, pid, exe, _)| (pid, exe)).collect();
        let proc = ProcFixture::new(&links);
        let scripts = Arc::new(Mutex::new(
            owners
                .iter()
                .map(|&(connection, pid, _, script)| {
                    let replies = script.iter().copied().collect();
                    let exe = proc.0.join(pid.to_string()).join("exe");
                    let script = OwnerScript {
                        replies,
                        scripted: script.len(),
                        requests: 0,
                        exe,
                    };
                    (connection.to_owned(), script)
                })
                .collect::<HashMap<_, _>>(),
        ));
        let bus = ScriptedBus {
            scripts: Arc::clone(&scripts),
            failed: tokio::sync::watch::Sender::new(false),
        };
        with_peer(
            |server| {
                let node = |name, role, children: &'static [(&str, &str)]| TreeNode {
                    name,
                    role,
                    children,
                    has_text: false,
                    parent: None,
                };
                server
                    .serve_at(FIXTURE_DBUS_ROOT, bus)?
                    .serve_at(FIXTURE_REGISTRY_ROOT, node("Registry", "desktop", registry))?
                    .serve_at(
                        "/app",
                        node("Editor", "application", &[(":1.42", "/app/window")]),
                    )?
                    .serve_at("/app/window", node("Notes", "frame", &[]))?
                    .serve_at(
                        "/viewer",
                        node("Viewer", "application", &[(":1.43", "/viewer/window")]),
                    )?
                    .serve_at("/viewer/window", node("Photos", "frame", &[]))
            },
            async |connection| {
                let client = AtspiClient::from_connection(connection, STALLED_REQUEST_TIMEOUT)
                    .with_proc_root(&proc.0);
                let result = exercise(&client).await;
                let scripts = scripts.lock().unwrap();
                // Exactly the scripted lookups: none left unasked, none asked beyond them.
                assert!(
                    scripts
                        .values()
                        .all(|script| script.requests == script.scripted),
                    "{owners:?}"
                );
                result
            },
        )
        .await
    }

    /// Exercise one fixture root on `:1.42` whose bus answers PID lookups from `script`, then
    /// check the helper asked for every scripted reply.
    async fn with_scripted_owner<T>(
        script: &[PidReply],
        exercise: impl AsyncFnOnce(&AtspiClient) -> T,
    ) -> T {
        with_scripted_owners(
            &SCRIPTED_APPS[..1],
            &[(":1.42", 25361, "/usr/bin/fixture-editor", script)],
            exercise,
        )
        .await
    }

    const REUSED: &str = "/usr/bin/reused-pid";

    /// The `exe` read counts only while the root's connection still reports the same PID after
    /// it (#1294). A gone connection means the owner is gone; a recheck that failed or timed out
    /// leaves the owner unknown: an unscoped listing keeps the root unidentified, a PID-scoped
    /// one fails rather than list it without identity.
    #[tokio::test]
    async fn identity_needs_the_same_bus_owner_after_the_exe_read() {
        use Lookup::{Failed, Gone, Pid, Stalled};
        type Listed = Result<&'static [(u64, Option<&'static str>)], ErrorCode>;
        const EDITOR: Listed = Ok(&[(25361, Some("fixture-editor"))]);
        const UNIDENTIFIED: Listed = Ok(&[(25361, None)]);
        // (script, unscoped listing, listing scoped to 25361)
        let cases: [(&[PidReply], Listed, Listed); 7] = [
            (&[(Pid(25361), None), (Pid(25361), None)], EDITOR, EDITOR),
            // The owner exits and its PID is reused before the read: the connection is gone.
            (
                &[(Pid(25361), Some(REUSED)), (Gone, None)],
                Ok(&[(0, None)]),
                Ok(&[]),
            ),
            (
                &[(Pid(25361), None), (Pid(25362), None)],
                UNIDENTIFIED,
                UNIDENTIFIED,
            ),
            // A PID reused only after the recheck: the read already named the live owner.
            (
                &[(Pid(25361), None), (Pid(25361), Some(REUSED))],
                EDITOR,
                EDITOR,
            ),
            (
                &[(Pid(25361), None), (Failed, None)],
                UNIDENTIFIED,
                Err(ErrorCode::InternalError),
            ),
            (
                &[(Pid(25361), None), (Stalled, None)],
                UNIDENTIFIED,
                Err(ErrorCode::Timeout),
            ),
            // Known limit (#1333): the `exe` changed before the read but both replies match, as
            // with an inherited socket or a bus still processing the hangup, so the new
            // executable is accepted.
            (
                &[(Pid(25361), Some(REUSED)), (Pid(25361), None)],
                Ok(&[(25361, Some("reused-pid"))]),
                Ok(&[(25361, Some("reused-pid"))]),
            ),
        ];
        for (script, unscoped, scoped) in cases {
            for (filter, expected) in [(None, unscoped), (Some(&[25361_u64][..]), scoped)] {
                let listed = with_scripted_owner(script, async |client| {
                    client.list_roots(filter).await.map(|roots| {
                        roots
                            .iter()
                            .map(|root| (root.pid, executable_name(root).map(str::to_owned)))
                            .collect::<Vec<_>>()
                    })
                })
                .await;
                let expected = expected.map(|roots| {
                    roots
                        .iter()
                        .map(|&(pid, name)| (pid, name.map(str::to_owned)))
                        .collect::<Vec<_>>()
                });
                assert_eq!(
                    listed.map_err(|error| error.code),
                    expected,
                    "{script:?} {filter:?}"
                );
            }
        }
    }

    /// A saved root's lookup (`atspiLookRoot`) shares the recheck: a changed PID is
    /// unidentified, and a gone, failed or stalled recheck fails the lookup.
    #[tokio::test]
    async fn exact_root_needs_the_same_bus_owner_after_the_exe_read() {
        use Lookup::{Failed, Gone, Pid, Stalled};
        /// The looked-up root's executable name, or the lookup's error.
        type Found = Result<Option<&'static str>, ErrorCode>;
        let cases: [(&[PidReply], Found); 5] = [
            (
                &[(Pid(25361), None), (Pid(25361), None)],
                Ok(Some("fixture-editor")),
            ),
            (&[(Pid(25361), None), (Pid(25362), None)], Ok(None)),
            (
                &[(Pid(25361), Some(REUSED)), (Gone, None)],
                Err(ErrorCode::InternalError),
            ),
            (
                &[(Pid(25361), None), (Failed, None)],
                Err(ErrorCode::InternalError),
            ),
            (
                &[(Pid(25361), None), (Stalled, None)],
                Err(ErrorCode::Timeout),
            ),
        ];
        let root = AccessibleRef {
            destination: ":1.42".into(),
            path: "/app/window".into(),
        };
        for (script, expected) in cases {
            let found = with_scripted_owner(script, async |client| {
                client.exact_root(&root).await.map(|live| {
                    let live = live.expect("the root is listed");
                    assert_eq!(live.pid, 25361);
                    live.executable.map(|executable| executable.name)
                })
            })
            .await;
            assert_eq!(
                found.map_err(|error| error.code),
                expected.map(|name| name.map(str::to_owned)),
                "{script:?}"
            );
        }
    }

    /// Every app read at once rechecks its own owner (#1294): a failed recheck is that app's
    /// error in its registry slot. An unscoped listing keeps that root unidentified beside an
    /// identified one, a PID-scoped listing fails with the first failed app in registry order
    /// even when a later app failed first, and never rechecks an app outside its PIDs.
    #[tokio::test]
    async fn concurrent_reads_recheck_each_bus_owner_in_its_own_slot() {
        use Lookup::{Failed, FailedAfterAnother, Pid};
        const EDITOR: &str = "/usr/bin/fixture-editor";
        const VIEWER: &str = "/usr/bin/fixture-viewer";
        type Listed = Result<Vec<(u64, Option<String>)>, (ErrorCode, String)>;
        let identified = |pid, name: Option<&str>| (pid, name.map(str::to_owned));
        let list = async |editor: &[PidReply], viewer: &[PidReply], filter: Option<&[u64]>| {
            let owners = [
                (":1.42", 25361, EDITOR, editor),
                (":1.43", 25362, VIEWER, viewer),
            ];
            let listed: Listed = with_scripted_owners(&SCRIPTED_APPS, &owners, async |client| {
                client
                    .list_roots(filter)
                    .await
                    .map(|roots| {
                        roots
                            .iter()
                            .map(|root| (root.pid, executable_name(root).map(str::to_owned)))
                            .collect()
                    })
                    .map_err(|error| (error.code, error.message))
            })
            .await;
            listed
        };
        let code = |listed: Listed| listed.map_err(|(code, _)| code);
        let same = [(Pid(25361), None), (Pid(25361), None)];
        let viewer_same = [(Pid(25362), None), (Pid(25362), None)];
        assert_eq!(
            list(&[(Pid(25361), None), (Failed, None)], &viewer_same, None).await,
            Ok(vec![
                identified(25361, None),
                identified(25362, Some("fixture-viewer"))
            ])
        );
        assert_eq!(
            code(
                list(
                    &same,
                    &[(Pid(25362), None), (Failed, None)],
                    Some(&[25361, 25362])
                )
                .await
            ),
            Err(ErrorCode::InternalError)
        );
        // The editor's recheck fails only once the viewer's has: a reader that finished the
        // editor before reading the viewer would time out on it instead. The editor is first in
        // registry order, so its failure is the error though it came second.
        let (error, message) = list(
            &[(Pid(25361), None), (FailedAfterAnother, None)],
            &[(Pid(25362), None), (Failed, None)],
            Some(&[25361, 25362]),
        )
        .await
        .unwrap_err();
        assert_eq!(error, ErrorCode::InternalError, "{message}");
        assert!(message.contains(":1.42 overloaded"), "{message}");
        // The editor is outside the PIDs: one lookup, no recheck.
        assert_eq!(
            list(&[(Pid(25361), None)], &viewer_same, Some(&[25362])).await,
            Ok(vec![identified(25362, Some("fixture-viewer"))])
        );
    }

    /// Unrelated applications for [`scoped_inventory_skips_unrelated_rechecks`], none served:
    /// a PID-scoped listing that skips them never reads them past the PID lookup.
    const UNRELATED_APPS: [(&str, &str); 6] = [
        (":1.42", "/app"),
        (":1.50", "/other"),
        (":1.51", "/other"),
        (":1.52", "/other"),
        (":1.53", "/other"),
        (":1.54", "/other"),
    ];

    /// A PID-scoped listing filters on the first lookup's PID before the `exe` read, so an app
    /// outside its PIDs costs one lookup and no recheck, keeping a busy bus inside the
    /// inventory deadline; the wanted app is still rechecked.
    #[tokio::test]
    async fn scoped_inventory_skips_unrelated_rechecks() {
        use Lookup::Pid;
        let unrelated: Vec<_> = UNRELATED_APPS[1..]
            .iter()
            .zip(30001_u32..)
            .map(|(&(connection, _), pid)| (connection, pid))
            .collect();
        let scripts: Vec<[PidReply; 1]> = unrelated
            .iter()
            .map(|&(_, pid)| [(Pid(pid), None)])
            .collect();
        let editor = [(Pid(25361), None), (Pid(25361), None)];
        let mut owners = vec![(":1.42", 25361, "/usr/bin/fixture-editor", &editor[..])];
        owners.extend(
            unrelated
                .iter()
                .zip(&scripts)
                .map(|(&(connection, pid), script)| {
                    (
                        connection,
                        u64::from(pid),
                        "/usr/bin/unrelated",
                        &script[..],
                    )
                }),
        );
        // `with_scripted_owners` fails unless each unrelated app got exactly its one lookup.
        let listed = with_scripted_owners(&UNRELATED_APPS, &owners, async |client| {
            client.list_roots(Some(&[25361])).await.map(|roots| {
                roots
                    .iter()
                    .map(|root| (root.pid, executable_name(root).map(str::to_owned)))
                    .collect::<Vec<_>>()
            })
        })
        .await;
        assert_eq!(
            listed.map_err(|error| error.code),
            Ok(vec![(25361, Some("fixture-editor".to_owned()))])
        );
    }

    /// An exact root lookup reads the registry and its own connection's application only: a
    /// stalled application on another connection is never asked (#1300).
    #[tokio::test]
    async fn exact_root_reads_only_its_own_application() {
        let (stall, mut requests) = StalledReply::new();
        with_peer(
            |server| {
                let node = |name, role, children: &'static [(&str, &str)]| TreeNode {
                    name,
                    role,
                    children,
                    has_text: false,
                    parent: None,
                };
                server
                    .serve_at(FIXTURE_DBUS_ROOT, OwnerBus)?
                    .serve_at(
                        FIXTURE_REGISTRY_ROOT,
                        node(
                            "Registry",
                            "desktop",
                            &[(":1.43", "/stalled"), (":1.42", "/app")],
                        ),
                    )?
                    .serve_at("/stalled", StalledApplication(stall))?
                    .serve_at(
                        "/app",
                        node("Editor", "application", &[(":1.42", "/app/window")]),
                    )?
                    .serve_at("/app/window", node("Live title", "frame", &[]))?
                    .serve_at(
                        "/app/window",
                        WindowExtents {
                            width: 640,
                            coordinate_requests: Arc::default(),
                        },
                    )
            },
            async |connection| {
                let proc = ProcFixture::new(&[(25361, "/usr/bin/fixture-editor")]);
                let client = AtspiClient::from_connection(connection, STALLED_REQUEST_TIMEOUT)
                    .with_proc_root(&proc.0);
                let at = |destination: &str, path: &str| AccessibleRef {
                    destination: destination.into(),
                    path: path.into(),
                };
                let live = client
                    .exact_root(&at(":1.42", "/app/window"))
                    .await
                    .unwrap()
                    .unwrap();
                assert_eq!(live.pid, 25361);
                assert_eq!(live.executable.unwrap().name, "fixture-editor");
                // The root's own live name and extents, for an X11 pairing to rank against.
                assert_eq!(live.name, "Live title");
                assert_eq!(
                    live.frame,
                    Some(Rect {
                        x: -20,
                        y: 40,
                        width: 640,
                        height: 480
                    })
                );
                // Absent only once its own application's window list completed without it.
                assert!(client
                    .exact_root(&at(":1.42", "/app/closed"))
                    .await
                    .unwrap()
                    .is_none());
                assert!(client
                    .exact_root(&at(":1.44", "/app/window"))
                    .await
                    .unwrap()
                    .is_none());
                assert!(requests.try_recv().is_err(), "asked another application");
                // Its own application stalls: unknown, never absent.
                let error = client
                    .exact_root(&at(":1.43", "/stalled/window"))
                    .await
                    .unwrap_err();
                assert_eq!(error.code, ErrorCode::Timeout);
                assert_eq!(requests.try_recv(), Ok(()));
            },
        )
        .await;
    }

    #[tokio::test]
    async fn exact_root_reports_a_stalled_registry_or_owner_lookup() {
        for stalled_pid in [false, true] {
            let (stall, mut requests) = StalledReply::new();
            with_peer(
                |server| {
                    if !stalled_pid {
                        return server.serve_at(FIXTURE_REGISTRY_ROOT, StalledRegistry(stall));
                    }
                    server
                        .serve_at(FIXTURE_DBUS_ROOT, StalledBus(stall))?
                        .serve_at(
                            FIXTURE_REGISTRY_ROOT,
                            TreeNode {
                                name: "Registry",
                                role: "desktop",
                                children: &[(":1.42", "/app")],
                                has_text: false,
                                parent: None,
                            },
                        )?
                        .serve_at(
                            "/app",
                            TreeNode {
                                name: "Editor",
                                role: "application",
                                children: &[(":1.42", "/app/window")],
                                has_text: false,
                                parent: None,
                            },
                        )
                },
                async |connection| {
                    let client = AtspiClient::from_connection(connection, STALLED_REQUEST_TIMEOUT);
                    let root = AccessibleRef {
                        destination: ":1.42".into(),
                        path: "/app/window".into(),
                    };
                    let error = client.exact_root(&root).await.unwrap_err();
                    assert_eq!(requests.try_recv(), Ok(()));
                    assert_eq!(error.code, ErrorCode::Timeout);
                    let member = if stalled_pid {
                        "GetConnectionUnixProcessID"
                    } else {
                        "GetChildren"
                    };
                    assert_eq!(error.message, format!("AT-SPI2 {member} timed out"));
                },
            )
            .await;
        }
    }

    /// A descendant on another connection is never read under the root's identity.
    #[tokio::test]
    async fn snapshots_never_read_descendants_on_another_connection() {
        let foreign_text = TreeText::default();
        with_peer(
            |server| {
                server
                    .serve_at(
                        "/window",
                        TreeNode {
                            name: "frame",
                            role: "frame",
                            children: &[(":1.42", "/window/label"), (":1.43", "/foreign")],
                            has_text: false,
                            parent: None,
                        },
                    )?
                    .serve_at(
                        "/window/label",
                        TreeNode {
                            name: "label",
                            role: "label",
                            children: &[],
                            has_text: false,
                            parent: Some((":1.42", "/window")),
                        },
                    )?
                    .serve_at(
                        "/foreign",
                        TreeNode {
                            name: "foreign secret",
                            role: "label",
                            children: &[],
                            has_text: true,
                            parent: Some((":1.42", "/window")),
                        },
                    )?
                    .serve_at("/foreign", foreign_text.clone())
            },
            async |connection| {
                let root = AccessibleRef {
                    destination: ":1.42".into(),
                    path: "/window".into(),
                };
                let snapshot = peer_client(connection)
                    .snapshot_from(&root, 10, 10)
                    .await
                    .unwrap();
                let paths = snapshot
                    .nodes
                    .iter()
                    .map(|node| node.accessible.path.as_str())
                    .collect::<Vec<_>>();
                assert_eq!(paths, ["/window", "/window/label"]);
                assert!(snapshot.incomplete);
                assert!(snapshot.nodes[0].unread, "the parent is marked unread");
                assert!(!snapshot.nodes[1].unread);
                assert!(foreign_text.0.lock().unwrap().is_empty());
            },
        )
        .await;
    }

    /// A child whose provider does not implement `Parent` (`UnknownProperty`) cannot confirm its
    /// `GetChildren` edge, so it is never read and its listing node is `truncated` (#1377).
    #[tokio::test]
    async fn snapshots_never_read_children_without_a_parent_link() {
        let orphan_text = TreeText::default();
        with_peer(
            |server| {
                server
                    .serve_at(
                        "/window",
                        TreeNode {
                            name: "frame",
                            role: "frame",
                            children: &[(":1.42", "/window/label"), (":1.42", "/window/orphan")],
                            has_text: false,
                            parent: None,
                        },
                    )?
                    .serve_at(
                        "/window/label",
                        TreeNode {
                            name: "label",
                            role: "label",
                            children: &[],
                            has_text: false,
                            parent: Some((":1.42", "/window")),
                        },
                    )?
                    .serve_at(
                        "/window/orphan",
                        TreeNode {
                            name: "orphan secret",
                            role: "label",
                            children: &[],
                            has_text: true,
                            parent: None,
                        },
                    )?
                    .serve_at("/window/orphan", orphan_text.clone())
            },
            async |connection| {
                let root = AccessibleRef {
                    destination: ":1.42".into(),
                    path: "/window".into(),
                };
                let snapshot = peer_client(connection)
                    .snapshot_from(&root, 10, 10)
                    .await
                    .unwrap();
                let paths = snapshot
                    .nodes
                    .iter()
                    .map(|node| node.accessible.path.as_str())
                    .collect::<Vec<_>>();
                assert_eq!(paths, ["/window", "/window/label"]);
                assert!(snapshot.incomplete);
                assert!(snapshot.nodes[0].unread, "the listing node is truncated");
                assert!(!snapshot.nodes[1].unread);
                assert!(orphan_text.0.lock().unwrap().is_empty());
            },
        )
        .await;
    }

    /// A unique fixture procfs tree under the system temp directory, removed on drop.
    struct ProcFixture(std::path::PathBuf);

    impl ProcFixture {
        fn new(links: &[(u64, &str)]) -> Self {
            static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
            let unique = NEXT.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let root = std::env::temp_dir()
                .join(format!("linux-bridge-proc-{}-{unique}", std::process::id()));
            for (pid, target) in links {
                let dir = root.join(pid.to_string());
                std::fs::create_dir_all(&dir).unwrap();
                std::os::unix::fs::symlink(target, dir.join("exe")).unwrap();
            }
            std::fs::create_dir_all(&root).unwrap();
            Self(root)
        }
    }

    impl Drop for ProcFixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn process_executable_is_the_exe_basename_or_unattributed() {
        let fixture = ProcFixture::new(&[
            (10, "/usr/bin/KeePassXC"),
            (11, "/usr/libexec/gnome-terminal-server (deleted)"),
            (12, "/usr/bin/xdg-dbus-proxy"),
            (13, "relative/tool"),
            (14, "/"),
            (15, "/app/bin/fixture (deleted) (deleted)"),
            (16, "/opt/editor (deleted)"),
            (17, "/usr/bin/xdg-dbus-proxy (deleted)"),
        ]);
        let proc = fixture.0.as_path();
        let executable = |pid| {
            process_executable(proc, pid).map(|executable| (executable.name, executable.link_name))
        };
        let same = |name: &str| Some((name.to_owned(), name.to_owned()));
        assert_eq!(executable(10), same("KeePassXC"));
        // The ` (deleted)` suffix is ambiguous: report the stripped name, keep the literal one.
        assert_eq!(
            executable(11),
            Some((
                "gnome-terminal-server".into(),
                "gnome-terminal-server (deleted)".into()
            ))
        );
        assert_eq!(
            executable(15),
            Some((
                "fixture (deleted)".into(),
                "fixture (deleted) (deleted)".into()
            ))
        );
        assert_eq!(
            executable(16),
            Some(("editor".into(), "editor (deleted)".into()))
        );
        for pid in [0, 12, 13, 14, 17, 99] {
            assert_eq!(process_executable(proc, pid), None, "pid {pid}");
        }
    }

    /// The script aliases `interpreter` reports for the argv `args`, joined with NULs.
    fn aliases_of(interpreter: Interpreter, args: &[&str]) -> Vec<String> {
        let mut cmdline = args.join("\0").into_bytes();
        cmdline.push(0);
        hosted_aliases(interpreter, &cmdline)
    }

    #[test]
    fn interpreters_are_named_by_their_exe_basename() {
        for name in ["python", "python3", "python3.12", "python2.7"] {
            assert_eq!(Interpreter::of(name), Some(Interpreter::Python), "{name}");
        }
        for name in [
            "python3.",
            "python.3",
            "python3..1",
            "pythonw",
            "python3-config",
        ] {
            assert_eq!(Interpreter::of(name), None, "{name}");
        }
        assert_eq!(Interpreter::of("node"), Some(Interpreter::Node));
        assert_eq!(Interpreter::of("nodejs"), Some(Interpreter::Node));
        assert_eq!(Interpreter::of("java"), Some(Interpreter::Java));
        assert_eq!(Interpreter::of("gjs"), Some(Interpreter::Gjs));
        assert_eq!(Interpreter::of("gjs-console"), Some(Interpreter::Gjs));
        for name in ["perl", "perl5", "perl5.36", "perl5.36.0"] {
            assert_eq!(Interpreter::of(name), Some(Interpreter::Perl), "{name}");
        }
        for name in ["ruby", "ruby3", "ruby3.1", "ruby3.1.2"] {
            assert_eq!(Interpreter::of(name), Some(Interpreter::Ruby), "{name}");
        }
        for name in [
            "KeePassXC",
            "bash",
            "electron",
            "sh",
            "busybox",
            "ruby-foo",
            "rubyx",
            "perl5a",
            "ruby3.",
        ] {
            assert_eq!(Interpreter::of(name), None, "{name}");
        }
    }

    #[test]
    fn script_aliases_read_only_the_run_target() {
        use Interpreter::{Gjs, Java, Node, Python};
        let names = |names: &[&str]| {
            names
                .iter()
                .map(|&name| name.to_owned())
                .collect::<Vec<_>>()
        };
        let none: Vec<String> = Vec::new();
        let cases: &[(Interpreter, &[&str], Vec<String>)] = &[
            // The script's basename and stem, never a later app argument.
            (
                Python,
                &["python3", "-u", "/opt/tool.py", "--token", "secret"],
                names(&["tool.py", "tool"]),
            ),
            (
                Python,
                &["python3", "-W", "ignore", "tool"],
                names(&["tool"]),
            ),
            (
                Python,
                &["python3", "-Wignore", "-X", "dev", "a/b.pyw"],
                names(&["b.pyw", "b"]),
            ),
            (
                Python,
                &["python3", "-m", "pkg.tool", "x.py"],
                names(&["pkg.tool"]),
            ),
            (
                Python,
                &["python3", "--", "-dash.py"],
                names(&["-dash.py", "-dash"]),
            ),
            (Python, &["python3", "-OO", "--", "--"], names(&["--"])),
            // Inline code, stdin, help, an unknown option or a missing value: no alias.
            (Python, &["python3", "-c", "import tool"], none.clone()),
            (Python, &["python3", "-", "tool.py"], none.clone()),
            (Python, &["python3", "-h"], none.clone()),
            (
                Python,
                &["python3", "-Q", "secret", "tool.py"],
                none.clone(),
            ),
            (Python, &["python3", "-m"], none.clone()),
            (Python, &["python3", "-m", "pkg/tool"], none.clone()),
            (Python, &["python3", "-u"], none.clone()),
            (Python, &["python3"], none.clone()),
            (Python, &["python3", "/opt/"], none.clone()),
            (Python, &["python3", ".."], none.clone()),
            (Python, &["python3", "tool\u{7}.py"], none.clone()),
            (Python, &["python3", ".py"], names(&[".py"])),
            (
                Node,
                &[
                    "node",
                    "--max-old-space-size=4096",
                    "--inspect",
                    "/app/main.js",
                ],
                names(&["main.js", "main"]),
            ),
            (
                Node,
                &["node", "-r", "dotenv/config", "srv.mjs"],
                names(&["srv.mjs", "srv"]),
            ),
            (Node, &["node", "-e", "run()"], none.clone()),
            (Node, &["node", "--eval", "run()"], none.clone()),
            // Inline code in a long `=` option is code, not a flag: the next token is argv.
            (Node, &["node", "--eval=run()", "main.js"], none.clone()),
            (Node, &["node", "--print=1", "main.js"], none.clone()),
            // A known value option's `=` form is whole; an unknown `=` option stops.
            (
                Node,
                &["node", "--require=x.js", "app.js", "secretArg"],
                names(&["app.js", "app"]),
            ),
            (
                Node,
                &["node", "--inspect=9229", "app.js"],
                names(&["app.js", "app"]),
            ),
            (Node, &["node", "--unknown=x", "secretArg"], none.clone()),
            (
                Node,
                &["node", "--no-warnings=x", "secretArg"],
                none.clone(),
            ),
            (
                Node,
                &["node", "--unknown", "secret", "main.js"],
                none.clone(),
            ),
            (
                Java,
                &[
                    "java",
                    "-Xmx1g",
                    "-Dk=v",
                    "-cp",
                    "/lib/*",
                    "org.example.Main",
                    "--key",
                ],
                names(&["org.example.Main"]),
            ),
            (
                Java,
                &["java", "-jar", "/opt/KeePass.jar", "--secret"],
                names(&["KeePass.jar", "KeePass"]),
            ),
            (
                Java,
                &["java", "--module", "app.mod/app.Main"],
                names(&["app.mod", "app.Main"]),
            ),
            (
                Java,
                &["java", "--add-opens=a/b=ALL", "-m", "app.mod"],
                names(&["app.mod"]),
            ),
            (
                Java,
                &["java", "--module=app.mod/app.Main", "secretArg"],
                names(&["app.mod", "app.Main"]),
            ),
            (
                Java,
                &["java", "--add-opens=a/b=ALL-UNNAMED", "Main", "secretArg"],
                names(&["Main"]),
            ),
            (
                Java,
                &["java", "--enable-preview=x", "secretArg"],
                none.clone(),
            ),
            (Java, &["java", "--module="], none.clone()),
            // Source-file mode: the basename and stem, from a bare or a full path.
            (
                Java,
                &["java", "Tool.java", "secretArg"],
                names(&["Tool.java", "Tool"]),
            ),
            (
                Java,
                &["java", "--source", "21", "/opt/Tool.java"],
                names(&["Tool.java", "Tool"]),
            ),
            (Java, &["java", "-m", "a/b/c"], none.clone()),
            (Java, &["java", "-m", "a/"], none.clone()),
            (Java, &["java", "@argfile"], none.clone()),
            (Java, &["java", "/opt/Main"], none.clone()),
            (Java, &["java", "-jar"], none.clone()),
            (Java, &["java", "-version"], none.clone()),
            (
                Gjs,
                &["gjs", "-m", "-I", "/lib", "/usr/share/org.example.Tool.js"],
                names(&["org.example.Tool.js", "org.example.Tool"]),
            ),
            (Gjs, &["gjs", "-c", "print(1)"], none.clone()),
            (Gjs, &["gjs", "--command=print(1)", "x.js"], none.clone()),
            (
                Gjs,
                &["gjs", "--include-path=/lib", "app.js"],
                names(&["app.js", "app"]),
            ),
            (Gjs, &["gjs", "--module=x", "secretArg"], none.clone()),
            (
                Python,
                &["python3", "--check-hash-based-pycs=always", "tool.py"],
                names(&["tool.py", "tool"]),
            ),
            (Python, &["python3", "--help=x", "secretArg"], none.clone()),
        ];
        for (interpreter, args, expected) in cases {
            assert_eq!(&aliases_of(*interpreter, args), expected, "{args:?}");
        }
        // The alias is bounded; a non-UTF-8 token before the target is unreadable.
        let long = format!("{}.py", "t".repeat(MAX_SCRIPT_ALIAS_BYTES));
        assert_eq!(aliases_of(Python, &["python3", &long]), none);
        let stem = "t".repeat(MAX_SCRIPT_ALIAS_BYTES - 3);
        assert_eq!(
            aliases_of(Python, &["python3", &format!("{stem}.py")]),
            names(&[&format!("{stem}.py"), &stem])
        );
        assert_eq!(hosted_aliases(Python, b"python3\0-u\0\xff.py\0"), none);
        assert_eq!(
            hosted_aliases(Python, b"python3\0-W\0\xff\0tool.py\0"),
            names(&["tool.py", "tool"])
        );
        // A rewritten title is one token: no argv to read.
        assert_eq!(hosted_aliases(Python, b"python3 tool.py"), none);
    }

    #[test]
    fn perl_and_ruby_add_block_aliases_without_changing_executable_identity() {
        let fixture = ProcFixture::new(&[
            (1, "/usr/bin/perl5.36.0"),
            (2, "/usr/bin/ruby3.1"),
            (3, "/usr/bin/bash"),
            (4, "/usr/bin/electron"),
            (5, "/usr/bin/busybox"),
        ]);
        for (pid, name, cmdline, expected) in [
            (
                1,
                "perl5.36.0",
                "perl\0/opt/tool.pl\0secret\0",
                &["tool.pl", "tool"][..],
            ),
            (
                2,
                "ruby3.1",
                "ruby\0/opt/tool.rb\0secret\0",
                &["tool.rb", "tool"][..],
            ),
            (3, "bash", "bash\0/opt/tool.sh\0secret\0", &[][..]),
            (4, "electron", "electron\0/opt/app.asar\0secret\0", &[][..]),
            (5, "busybox", "busybox\0/opt/tool.pl\0secret\0", &[][..]),
        ] {
            std::fs::write(fixture.0.join(pid.to_string()).join("cmdline"), cmdline).unwrap();
            let executable = process_executable(&fixture.0, pid).unwrap();
            assert_eq!(executable.name, name);
            assert_eq!(executable.script_aliases, expected, "{name}");
        }
    }

    #[test]
    fn perl_and_ruby_alias_only_the_first_script_token() {
        for (interpreter, name, path, basename) in [
            (Interpreter::Perl, "perl", "/opt/tool.pl", "tool.pl"),
            (Interpreter::Ruby, "ruby", "/opt/tool.rb", "tool.rb"),
        ] {
            assert_eq!(
                aliases_of(interpreter, &[name, path, "--token", "secret"]),
                [basename, "tool"]
            );
            assert_eq!(
                aliases_of(interpreter, &[name, "--", path, "secret"]),
                [basename, "tool"]
            );
            for option in [
                "-e",
                "-E",
                "-einline",
                "-Einline",
                "-I",
                "--unknown",
                "--unknown=value",
                "-",
            ] {
                assert!(
                    aliases_of(interpreter, &[name, option, path, "secret"]).is_empty(),
                    "{name} {option}"
                );
            }
            assert_eq!(aliases_of(interpreter, &[name, "/opt/tool"]), ["tool"]);
            let other_suffix = if name == "perl" { "tool.rb" } else { "tool.pl" };
            for other in [other_suffix, "tool.js"] {
                assert_eq!(aliases_of(interpreter, &[name, other]), [other]);
            }
        }
    }

    #[test]
    fn process_executable_adds_interpreter_script_aliases() {
        let fixture = ProcFixture::new(&[
            (20, "/usr/bin/python3.12"),
            (21, "/usr/bin/KeePassXC"),
            (22, "/usr/bin/python3"),
            (23, "/usr/bin/python3"),
            (24, "/usr/bin/python3"),
            (25, "/usr/bin/python3"),
            (26, "/usr/bin/python3"),
        ]);
        let proc = fixture.0.as_path();
        let cmdline = |pid: u64| proc.join(pid.to_string()).join("cmdline");
        std::fs::write(cmdline(20), b"python3\0/opt/tool.py\0--token\0secret\0").unwrap();
        std::fs::write(cmdline(21), b"python3\0/opt/tool.py\0").unwrap();
        // 22 has no cmdline: the identity stands, with no alias.
        std::os::unix::fs::symlink(cmdline(20), cmdline(23)).unwrap();
        std::fs::create_dir(cmdline(24)).unwrap();
        // A target past the read cap is cut, so no partial name becomes an alias.
        let mut cut = b"python3\0-W\0".to_vec();
        cut.resize(MAX_PROC_FILE_BYTES - 4, b'x');
        cut.extend_from_slice(b"\0tool.py\0");
        std::fs::write(cmdline(25), &cut).unwrap();
        // A target before the cap is kept however long the argv after it.
        let mut long = b"python3\0tool.py\0".to_vec();
        long.resize(MAX_PROC_FILE_BYTES * 2, b'x');
        std::fs::write(cmdline(26), &long).unwrap();

        let aliases =
            |pid| process_executable(proc, pid).map(|executable| executable.script_aliases);
        assert_eq!(aliases(20), Some(vec!["tool.py".into(), "tool".into()]));
        assert_eq!(process_executable(proc, 20).unwrap().name, "python3.12");
        assert_eq!(aliases(21), Some(Vec::new()), "not an interpreter");
        for pid in [22, 23, 24, 25] {
            assert_eq!(aliases(pid), Some(Vec::new()), "pid {pid}");
        }
        assert_eq!(aliases(26), Some(vec!["tool.py".into(), "tool".into()]));
    }

    #[test]
    fn unverifiable_deleted_suffix_keeps_interpreter_arguments() {
        let fixture = ProcFixture::new(&[(31, "/nonexistent/python3 (deleted)")]);
        std::fs::write(fixture.0.join("31/cmdline"), b"python3\0tool.py\0").unwrap();
        let executable = process_executable(&fixture.0, 31).unwrap();
        assert_eq!(executable.name, "python3");
        assert_eq!(
            executable.block_aliases(),
            ["python3 (deleted)", "tool.py", "tool"]
        );
    }

    #[cfg(target_os = "linux")]
    struct RunningProcess(std::process::Child);

    #[cfg(target_os = "linux")]
    impl Drop for RunningProcess {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    struct MultiAction {
        names: Vec<&'static str>,
        called: std::sync::Arc<std::sync::Mutex<Vec<i32>>>,
    }

    #[zbus::interface(name = "org.a11y.atspi.Action")]
    impl MultiAction {
        #[zbus(property, name = "NActions")]
        fn n_actions(&self) -> i32 {
            self.names.len() as i32
        }

        fn get_name(&self, index: i32) -> &str {
            self.names.get(index as usize).copied().unwrap_or("")
        }

        fn do_action(&self, index: i32) -> bool {
            self.called.lock().unwrap().push(index);
            true
        }
    }

    #[tokio::test]
    async fn press_selects_named_action_and_skips_empty_action_list() {
        let called = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let empty = MultiAction {
            names: Vec::new(),
            called: std::sync::Arc::clone(&called),
        };
        let multi = MultiAction {
            names: vec!["secondary", "activate"],
            called: std::sync::Arc::clone(&called),
        };
        with_peer(
            |server| server.serve_at("/empty", empty)?.serve_at("/multi", multi),
            async |connection| {
                let client = AtspiClient::from_connection(connection, STALLED_REQUEST_TIMEOUT);
                let mut empty_node = NodeSnapshot::minimal(AccessibleRef {
                    destination: ":1.42".into(),
                    path: "/empty".into(),
                });
                empty_node.interfaces.insert(ACTION.into());
                assert!(!client.press(&empty_node).await.unwrap());

                let mut multi_node = NodeSnapshot::minimal(AccessibleRef {
                    destination: ":1.42".into(),
                    path: "/multi".into(),
                });
                multi_node.interfaces.insert(ACTION.into());
                assert!(client.press(&multi_node).await.unwrap());

                let plain = NodeSnapshot::minimal(AccessibleRef {
                    destination: ":1.42".into(),
                    path: "/multi".into(),
                });
                assert_eq!(
                    client.set_text(&plain, "hi").await.unwrap_err().code,
                    ErrorCode::CapabilityDeferred
                );
            },
        )
        .await;
        assert_eq!(*called.lock().unwrap(), vec![1]);
    }

    #[test]
    fn field_or_default_and_read_cmdline_handle_errors_safely() {
        let mut incomplete = false;
        assert_eq!(field_or_default(Ok("ok".to_owned()), &mut incomplete), "ok");
        assert!(!incomplete);
        assert_eq!(
            field_or_default::<String>(
                Err(ProtocolError::new("other", ErrorCode::InternalError)),
                &mut incomplete
            ),
            ""
        );
        assert!(!incomplete);
        assert_eq!(
            field_or_default::<String>(
                Err(ProtocolError::new("slow", ErrorCode::Timeout)),
                &mut incomplete
            ),
            ""
        );
        assert!(incomplete);

        let fixture = ProcFixture::new(&[]);
        assert!(read_cmdline(&fixture.0.join("missing")).is_none());
        assert!(read_cmdline(&fixture.0).is_none());
        let target = fixture.0.join("real");
        std::fs::write(&target, b"cmd\0").unwrap();
        let link = fixture.0.join("link");
        std::os::unix::fs::symlink(&target, &link).unwrap();
        assert!(read_cmdline(&link).is_none());
    }

    #[cfg(target_os = "linux")]
    fn idle_stub_bytes() -> &'static [u8] {
        // Avoid copying `/bin/sleep`: Ubuntu 26.04 ships uutils coreutils multicall
        // binaries that exit with `unknown program 'python3'` when run under a renamed exe.
        static BYTES: std::sync::OnceLock<Vec<u8>> = std::sync::OnceLock::new();
        BYTES.get_or_init(|| {
            let dir = tempfile::tempdir().unwrap();
            let source = dir.path().join("idle.c");
            let binary = dir.path().join("idle");
            // Self-exit after 60s so even a SIGKILLed test runner leaves no orphan behind.
            std::fs::write(
                &source,
                "#include <unistd.h>\nint main(void) { sleep(60); return 0; }\n",
            )
            .unwrap();
            let compiler = std::env::var_os("CC")
                .filter(|value| !value.is_empty())
                .unwrap_or_else(|| "cc".into());
            let output = std::process::Command::new(&compiler)
                .arg(&source)
                .arg("-o")
                .arg(&binary)
                .output()
                .unwrap_or_else(|error| panic!("running {}: {error}", compiler.to_string_lossy()));
            assert!(
                output.status.success(),
                "compiling idle stub with {} failed ({}): {}",
                compiler.to_string_lossy(),
                output.status,
                String::from_utf8_lossy(&output.stderr)
            );
            std::fs::read(&binary).unwrap()
        })
    }

    #[cfg(target_os = "linux")]
    fn spawn_idle_binary(path: &Path) -> RunningProcess {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        // Compile before opening `path` so `cc` never inherits the writable fd or leaves an empty file on error.
        let bytes = idle_stub_bytes();
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o755)
            .open(path)
            .unwrap();
        file.write_all(bytes).unwrap();
        drop(file);
        // Another test thread forking while the binary was open for writing leaks that write fd into
        // its child until it execs, so exec of the fresh file can fail ETXTBSY (rust-lang/rust#114554).
        // The fd closes on that exec, so retry the spawn briefly.
        let spawn_deadline = std::time::Instant::now() + Duration::from_secs(5);
        let child = loop {
            match std::process::Command::new(path).arg("60").spawn() {
                Ok(child) => break child,
                Err(error)
                    if error.kind() == std::io::ErrorKind::ExecutableFileBusy
                        && std::time::Instant::now() < spawn_deadline =>
                {
                    std::thread::sleep(Duration::from_millis(5));
                }
                Err(error) => panic!("spawning {}: {error}", path.display()),
            }
        };
        let mut child = RunningProcess(child);
        // posix_spawn's vfork wakes the parent while the child is still in execve: exec_mmap()
        // releases the parent before it installs the new mm, so /proc/<pid> can still show this
        // test binary's `exe` and `cmdline` (#2104). The new `cmdline` is populated later still.
        // Wait for both so procfs tests observe the post-execve process.
        let process = Path::new("/proc").join(child.0.id().to_string());
        let image = path.canonicalize().unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while std::fs::read_link(process.join("exe")).unwrap() != image
            || std::fs::read(process.join("cmdline")).unwrap().is_empty()
        {
            assert!(
                std::time::Instant::now() < deadline && child.0.try_wait().unwrap().is_none(),
                "idle binary {} never finished execve",
                path.display()
            );
            std::thread::sleep(Duration::from_millis(1));
        }
        child
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn procfs_literal_deleted_filename_keeps_script_aliases() {
        let fixture = ProcFixture::new(&[]);
        let child = spawn_idle_binary(&fixture.0.join("python3 (deleted)"));
        let executable = process_executable(Path::new("/proc"), child.0.id().into()).unwrap();
        assert_eq!(executable.name, "python3");
        assert_eq!(executable.block_aliases(), ["python3 (deleted)", "60"]);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn procfs_unlinked_hard_linked_interpreter_keeps_script_aliases() {
        let fixture = ProcFixture::new(&[]);
        let path = fixture.0.join("python3");
        let child = spawn_idle_binary(&path);
        std::fs::hard_link(&path, fixture.0.join("python3 (deleted)")).unwrap();
        std::fs::remove_file(path).unwrap();
        let executable = process_executable(Path::new("/proc"), child.0.id().into()).unwrap();
        assert_eq!(executable.block_aliases(), ["python3 (deleted)", "60"]);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn procfs_unlinked_interpreter_keeps_script_aliases() {
        let fixture = ProcFixture::new(&[]);
        let path = fixture.0.join("python3");
        let child = spawn_idle_binary(&path);
        std::fs::remove_file(path).unwrap();
        let executable = process_executable(Path::new("/proc"), child.0.id().into()).unwrap();
        assert_eq!(executable.name, "python3");
        assert_eq!(executable.block_aliases(), ["python3 (deleted)", "60"]);
    }

    #[test]
    fn literal_deleted_suffix_keeps_interpreter_arguments() {
        let fixture = ProcFixture::new(&[]);
        let target = fixture.0.join("ruby3.1 (deleted)");
        std::fs::write(&target, b"executable").unwrap();
        std::fs::create_dir(fixture.0.join("32")).unwrap();
        std::os::unix::fs::symlink(&target, fixture.0.join("32/exe")).unwrap();
        std::fs::write(fixture.0.join("32/cmdline"), b"ruby3.1\0tool.rb\0").unwrap();
        let executable = process_executable(&fixture.0, 32).unwrap();
        assert_eq!(executable.name, "ruby3.1");
        assert_eq!(
            executable.block_aliases(),
            ["ruby3.1 (deleted)", "tool.rb", "tool"]
        );
    }

    #[test]
    fn sandbox_hosts_stay_unidentified_with_block_only_aliases_and_no_argv_leaks() {
        let fixture = ProcFixture::new(&[
            (1, "/usr/bin/xdg-dbus-proxy"),
            (2, "/usr/bin/xdg-dbus-proxy (deleted)"),
            (3, "/usr/bin/bwrap"),
            (4, "/usr/bin/bwrap (deleted)"),
            (5, "/usr/bin/flatpak"),
            (6, "/usr/bin/flatpak (deleted)"),
            (7, "/usr/bin/snap"),
            (8, "/usr/lib/snapd/snap-confine"),
            (9, "/usr/lib/snapd/snap-confine (deleted)"),
        ]);
        let proc = fixture.0.as_path();
        let write_proc = |pid: u64, file: &str, contents: &[u8]| {
            std::fs::write(proc.join(pid.to_string()).join(file), contents).unwrap();
        };
        write_proc(
            1,
            "cmdline",
            b"xdg-dbus-proxy\0unix:path=/run/secret/bus\0--filter\0--own=org.secret.App\0--args=9\0",
        );
        write_proc(
            1,
            "cgroup",
            b"0::/user.slice/app.slice/app-flatpak-org.keepassxc.KeePassXC-4242.scope\n",
        );
        write_proc(
            3,
            "cmdline",
            b"bwrap\0--ro-bind\0/usr\0/usr\0--setenv\0TOKEN\0secret\0--overlay\0rw\0work\0dst\0--\0/app/bin/keepassxc\0--pass\0hunter2\0",
        );
        write_proc(
            3,
            "cgroup",
            b"0::/user.slice/app.slice/app-flatpak-org.keepassxc.KeePassXC-4242.scope\n",
        );
        write_proc(
            5,
            "cmdline",
            b"flatpak\0run\0org.keepassxc.KeePassXC\0--secret\0hunter2\0",
        );
        write_proc(7, "cmdline", b"snap\0run\0--secret\0keepassxc\0hunter2\0");
        write_proc(
            8,
            "cmdline",
            b"snap-confine\0snap.keepassxc.keepassxc\0/usr/lib/snapd/snap-exec\0hunter2\0",
        );
        write_proc(
            9,
            "cmdline",
            b"snap-confine\0--base\0core22\0snap.keepassxc.keepassxc\0",
        );

        let expected: &[(u64, &[&str])] = &[
            (1, &["xdg-dbus-proxy", "flatpak", "org.keepassxc.KeePassXC"]),
            (2, &["xdg-dbus-proxy", "xdg-dbus-proxy (deleted)"]),
            (
                3,
                &["bwrap", "keepassxc", "flatpak", "org.keepassxc.KeePassXC"],
            ),
            (4, &["bwrap", "bwrap (deleted)"]),
            (5, &["flatpak", "org.keepassxc.KeePassXC"]),
            (6, &["flatpak", "flatpak (deleted)"]),
            (7, &["snap"]),
            (
                8,
                &[
                    "snap-confine",
                    "snap",
                    "snap.keepassxc.keepassxc",
                    "keepassxc",
                ],
            ),
            (9, &["snap-confine", "snap-confine (deleted)"]),
        ];
        for &(pid, aliases) in expected {
            let attribution = process_attribution(proc, pid);
            assert_eq!(
                attribution.executable, None,
                "pid {pid} must stay unidentified"
            );
            assert_eq!(attribution.sandbox_aliases, aliases, "pid {pid}");
            let root = RootSnapshot {
                accessible: AccessibleRef {
                    destination: ":1.42".into(),
                    path: "/window".into(),
                },
                pid,
                name: "Sandbox".into(),
                app_name: "Sandbox".into(),
                executable: attribution.executable,
                sandbox_aliases: attribution.sandbox_aliases,
                wm_class: None,
                class_candidates: Vec::new(),
                role: "frame".into(),
                frame: None,
                x11_window: None,
                is_focused: false,
                is_minimized: false,
                z_order: None,
            };
            let json = root_json("@w1", &root, 0);
            assert!(json["appId"].is_null(), "pid {pid}");
            assert!(json["processName"].is_null(), "pid {pid}");
            assert_eq!(json["blockAliases"], json!(aliases), "pid {pid}");
            let serialized = json.to_string();
            for secret in [
                "hunter2",
                "TOKEN",
                "secret",
                "snap-exec",
                "org.secret.App",
                "work",
            ] {
                assert!(!serialized.contains(secret), "pid {pid} leaked {secret}");
            }
        }
        // `flatpak run` with options before the app ID stops without reading option tokens.
        assert_eq!(
            flatpak_run_alias(b"flatpak\0run\0--env=SECRET=val\0org.example.App\0"),
            None
        );
        assert_eq!(flatpak_run_alias(b"flatpak\0list\0org.example.App\0"), None);
    }

    #[test]
    fn bwrap_command_alias_respects_exact_allowlist_and_stops_on_ambiguous_flags() {
        let cases: &[(&[u8], Option<&str>)] = &[
            (
                b"bwrap\0--unshare-all\0--share-net\0--uid\x001000\0--setenv\0KEY\0VAL\0--overlay\0rw\0wk\0dst\0/app/bin/editor\0--token\0secret\0",
                Some("editor"),
            ),
            (
                b"bwrap\0--ro-bind\0/usr\0/usr\0--\0-dash\0secret\0",
                Some("-dash"),
            ),
            (b"bwrap\0--args\x0042\0/app/bin/keepassxc\0", None),
            (b"bwrap\0--help\0/app/bin/keepassxc\0", None),
            (b"bwrap\0--version\0/app/bin/keepassxc\0", None),
            (b"bwrap\0--unknown\0secret\0/app/bin/keepassxc\0", None),
            (b"bwrap\0--uid=1000\0/app/bin/keepassxc\0", None),
            (b"bwrap\0--ro-bind\0/usr\0", None),
            (b"bwrap\0--uid\0\xff\0/app/bin/keepassxc\0", None),
            (b"bwrap\0--ro-bind\0/usr\0/usr\0", None),
            (b"bwrap\0--unshare-all\0\0", None),
            (b"bwrap\0--\0..\0", None),
            (b"bwrap\0--\0bad\x07name\0", None),
        ];
        for &(cmdline, expected) in cases {
            assert_eq!(
                bwrap_command_alias(cmdline).as_deref(),
                expected,
                "{:?}",
                String::from_utf8_lossy(cmdline)
            );
        }
    }

    #[test]
    fn flatpak_and_snap_cgroup_and_path_aliases_are_strict() {
        let fixture = ProcFixture::new(&[
            (1, "/app/bin/editor"),
            (2, "/snap/keepassxc/1234/usr/bin/keepassxc"),
            (3, "/var/lib/snapd/snap/my-snap/x2/bin/gui"),
            (4, "/snap/suite/current/bin/editor"),
            (5, "/snap/bin/keepassxc"),
            (6, "/snap/bad/notrev/bin/tool"),
        ]);
        let proc = fixture.0.as_path();
        std::fs::write(
            proc.join("1/cgroup"),
            b"0::/user.slice/app-flatpak-org.gnome.Text-Editor-12345.scope\n1:name=systemd:/flatpak-org.example.App@abc.service\n",
        )
        .unwrap();
        let attr1 = process_attribution(proc, 1);
        assert_eq!(attr1.executable.as_ref().unwrap().name, "editor");
        assert_eq!(
            attr1.sandbox_aliases,
            ["flatpak", "org.gnome.Text-Editor", "org.example.App"]
        );

        std::fs::write(
            proc.join("2/cgroup"),
            b"0::/user.slice/snap.keepassxc.keepassxc-12345678-1234-1234-1234-123456789abc.scope\n",
        )
        .unwrap();
        let attr2 = process_attribution(proc, 2);
        assert_eq!(attr2.executable.as_ref().unwrap().name, "keepassxc");
        assert_eq!(attr2.sandbox_aliases, ["snap", "snap.keepassxc.keepassxc"]);

        let attr3 = process_attribution(proc, 3);
        assert_eq!(attr3.executable.as_ref().unwrap().name, "gui");
        assert_eq!(attr3.sandbox_aliases, ["snap", "my-snap"]);

        std::fs::write(
            proc.join("4/cgroup"),
            b"0::/user.slice/snap.suite.editor.service\n",
        )
        .unwrap();
        let attr4 = process_attribution(proc, 4);
        assert_eq!(attr4.executable.as_ref().unwrap().name, "editor");
        assert_eq!(
            attr4.sandbox_aliases,
            ["snap", "suite", "snap.suite.editor"]
        );

        assert!(process_attribution(proc, 5).sandbox_aliases.is_empty());
        assert!(process_attribution(proc, 6).sandbox_aliases.is_empty());

        // Delegated child cgroups beneath a Flatpak or Snap scope remain covered.
        assert_eq!(
            cgroup_sandbox_aliases(
                b"0::/user.slice/app-flatpak-org.keepassxc.KeePassXC-4242.scope/child\n"
            ),
            ["flatpak", "org.keepassxc.KeePassXC"]
        );
        assert_eq!(
            cgroup_sandbox_aliases(
                b"0::/user.slice/snap.keepassxc.keepassxc-12345678-1234-1234-1234-123456789abc.scope/child\n"
            ),
            ["snap", "snap.keepassxc.keepassxc", "keepassxc"]
        );
        // Hooks emit only `snap` and `<snap_name>`, never `hook` or the hook name.
        assert_eq!(
            cgroup_sandbox_aliases(
                b"0::/system.slice/snap.my-snap.hook.configure-12345678-1234-1234-1234-123456789abc.scope\n"
            ),
            ["snap", "my-snap"]
        );
        // Malformed, non-UTF-8, or unrelated units emit no aliases.
        for bad in [
            &b"0::/user.slice/app-gnome-keepassxc-123.scope\n"[..],
            b"0::/user.slice/app-flatpak-two.parts-123.scope\n",
            b"0::/user.slice/app-flatpak-org.example.App-notdigits.scope\n",
            b"0::/user.slice/app-flatpak-org.example.App@.service\n",
            b"0::/user.slice/app-flatpak-org.example.App.scope\n",
            b"0::/user.slice/snap.pkg.app-notauuid.scope\n",
            b"0::/user.slice/snap.pkg.app-1234.scope\n",
            b"0::/user.slice/\xff\n",
            b"malformed-line\n",
        ] {
            assert!(
                cgroup_sandbox_aliases(bad).is_empty(),
                "{:?}",
                String::from_utf8_lossy(bad)
            );
        }
        assert!(snap_path_aliases("/snap/onlyname").is_empty());
    }

    #[test]
    fn parse_pidfd_pid_distinguishes_live_reaped_foreign_ns_and_non_pidfd() {
        assert_eq!(
            parse_pidfd_pid("pos:\t0\nPid:\t1234\nNSpid:\t1234\n"),
            PidfdState::Live(1234)
        );
        assert_eq!(
            parse_pidfd_pid("Pid:\t-1\nNSpid:\t-1\n"),
            PidfdState::Absent
        );
        assert_eq!(parse_pidfd_pid("Pid:\t0\n"), PidfdState::Absent);
        assert_eq!(
            parse_pidfd_pid("pos:\t0\nflags:\t02000000\n"),
            PidfdState::Invalid
        );
        assert_eq!(parse_pidfd_pid("Pid:\t1\nPid:\t2\n"), PidfdState::Invalid);
        assert_eq!(parse_pidfd_pid("Pid:\tabc\n"), PidfdState::Invalid);

        let fixture = ProcFixture::new(&[]);
        let missing = verify_pidfd_at(&fixture.0.join("missing"), 1).unwrap_err();
        assert_eq!(missing.code, ErrorCode::InternalError);
        assert!(missing.message.contains("reading ProcessFD fdinfo failed"));
        let dir_err = verify_pidfd_at(&fixture.0, 1).unwrap_err();
        assert!(dir_err.message.contains("not a bounded regular file"));
        let oversized = fixture.0.join("oversized");
        std::fs::write(&oversized, vec![b'x'; MAX_FDINFO_BYTES + 1]).unwrap();
        let size_err = verify_pidfd_at(&oversized, 1).unwrap_err();
        assert!(size_err.message.contains("not a bounded regular file"));
        let invalid_utf8 = fixture.0.join("badutf8");
        std::fs::write(&invalid_utf8, [0xff, 0xfe]).unwrap();
        assert!(!verify_pidfd_at(&invalid_utf8, 1).unwrap());
    }

    #[derive(Clone)]
    enum CredsPid {
        U32(u32),
        Str(&'static str),
    }

    #[derive(Clone)]
    enum CredsReply {
        Map {
            pid: Option<CredsPid>,
            fd: Option<Arc<OwnedFd>>,
            bad_fd: bool,
            extra_user_id: bool,
        },
        UnknownMethod,
        NotSupported,
        Gone,
        Failed,
        Stalled,
    }

    struct CredentialsBus {
        creds: Arc<Mutex<HashMap<String, CredsReply>>>,
        unix_pids: Arc<Mutex<HashMap<String, zbus::fdo::Result<u32>>>>,
        unix_pid_requests: Arc<Mutex<Vec<String>>>,
        creds_requests: Arc<Mutex<Vec<String>>>,
        stall: Option<StalledReply>,
    }

    #[zbus::interface(name = "org.freedesktop.DBus")]
    impl CredentialsBus {
        #[zbus(name = "GetConnectionCredentials")]
        async fn get_connection_credentials(
            &self,
            name: &str,
        ) -> zbus::fdo::Result<HashMap<String, OwnedValue>> {
            self.creds_requests.lock().unwrap().push(name.to_owned());
            let reply = self
                .creds
                .lock()
                .unwrap()
                .get(name)
                .cloned()
                .unwrap_or(CredsReply::UnknownMethod);
            match reply {
                CredsReply::Map {
                    pid,
                    fd,
                    bad_fd,
                    extra_user_id,
                } => {
                    let mut map = HashMap::new();
                    if let Some(pid) = pid {
                        let value = match pid {
                            CredsPid::U32(pid) => ZValue::U32(pid),
                            CredsPid::Str(text) => ZValue::Str(text.into()),
                        };
                        map.insert("ProcessID".to_owned(), OwnedValue::try_from(value).unwrap());
                    }
                    if bad_fd {
                        map.insert(
                            "ProcessFD".to_owned(),
                            OwnedValue::try_from(ZValue::U32(42)).unwrap(),
                        );
                    } else if let Some(fd) = fd {
                        let dup = fd.try_clone().unwrap();
                        map.insert(
                            "ProcessFD".to_owned(),
                            OwnedValue::try_from(ZValue::Fd(zbus::zvariant::Fd::from(dup)))
                                .unwrap(),
                        );
                    }
                    if extra_user_id {
                        map.insert(
                            "UnixUserID".to_owned(),
                            OwnedValue::try_from(ZValue::U32(1000)).unwrap(),
                        );
                    }
                    Ok(map)
                }
                CredsReply::UnknownMethod => {
                    Err(zbus::fdo::Error::UnknownMethod("unavailable".into()))
                }
                CredsReply::NotSupported => {
                    Err(zbus::fdo::Error::NotSupported("unavailable".into()))
                }
                CredsReply::Gone => Err(zbus::fdo::Error::NameHasNoOwner(format!("{name} gone"))),
                CredsReply::Failed => Err(zbus::fdo::Error::Failed(format!("{name} failed"))),
                CredsReply::Stalled => self.stall.as_ref().unwrap().wait().await,
            }
        }

        #[zbus(name = "GetConnectionUnixProcessID")]
        fn get_connection_unix_process_id(&self, name: &str) -> zbus::fdo::Result<u32> {
            self.unix_pid_requests.lock().unwrap().push(name.to_owned());
            self.unix_pids
                .lock()
                .unwrap()
                .get(name)
                .cloned()
                .unwrap_or_else(|| Err(zbus::fdo::Error::Failed(format!("unexpected {name}"))))
        }
    }

    async fn with_credentials_bus<T>(
        creds: HashMap<String, CredsReply>,
        unix_pids: HashMap<String, zbus::fdo::Result<u32>>,
        proc_root: &Path,
        stall: Option<StalledReply>,
        exercise: impl AsyncFnOnce(AtspiClient, Arc<Mutex<Vec<String>>>, Arc<Mutex<Vec<String>>>) -> T,
    ) -> T {
        let unix_pid_requests = Arc::new(Mutex::new(Vec::new()));
        let creds_requests = Arc::new(Mutex::new(Vec::new()));
        let bus = CredentialsBus {
            creds: Arc::new(Mutex::new(creds)),
            unix_pids: Arc::new(Mutex::new(unix_pids)),
            unix_pid_requests: Arc::clone(&unix_pid_requests),
            creds_requests: Arc::clone(&creds_requests),
            stall,
        };
        with_peer(
            |server| {
                let node = |name, role, children: &'static [(&str, &str)]| TreeNode {
                    name,
                    role,
                    children,
                    has_text: false,
                    parent: None,
                };
                server
                    .serve_at(FIXTURE_DBUS_ROOT, bus)?
                    .serve_at(
                        FIXTURE_REGISTRY_ROOT,
                        node("Registry", "desktop", &[(":1.42", "/app")]),
                    )?
                    .serve_at(
                        "/app",
                        node(
                            "App",
                            "application",
                            &[(":1.42", "/app/window"), (":1.43", "/other/window")],
                        ),
                    )?
                    .serve_at("/app/window", node("Main", "frame", &[]))?
                    .serve_at("/other/window", node("Foreign", "frame", &[]))
            },
            async |connection| {
                let client = AtspiClient::from_connection(connection, STALLED_REQUEST_TIMEOUT)
                    .with_proc_root(proc_root);
                exercise(client, creds_requests, unix_pid_requests).await
            },
        )
        .await
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn process_fd_binding_rejects_inherited_fd_delayed_hangup_and_pid_reuse() {
        let fixture = ProcFixture::new(&[]);
        let exe_path = fixture.0.join("stub");
        let mut owner = spawn_idle_binary(&exe_path);
        let owner_pid = owner.0.id();
        let owner_pid_u64 = u64::from(owner_pid);
        let pid_dir = fixture.0.join(owner_pid.to_string());
        std::fs::create_dir_all(&pid_dir).unwrap();
        std::os::unix::fs::symlink("/usr/bin/bwrap", pid_dir.join("exe")).unwrap();
        std::fs::write(pid_dir.join("cmdline"), b"bwrap\0--\0/app/bin/editor\0").unwrap();
        let owner_pidfd = Arc::new(
            rustix::process::pidfd_open(
                rustix::process::Pid::from_raw(i32::try_from(owner_pid).unwrap()).unwrap(),
                rustix::process::PidfdFlags::empty(),
            )
            .unwrap(),
        );
        // Hold a separate UnixStream fd to exercise the non-pidfd descriptor case below; the
        // delayed-hangup simulation itself is `unix_pids` continuing to report `owner_pid`.
        let (non_pidfd_stream, _peer_stream) = std::os::unix::net::UnixStream::pair().unwrap();

        // Live `ProcessFD` binds the owner and never falls back to `GetConnectionUnixProcessID`.
        let creds = HashMap::from([(
            ":1.42".to_owned(),
            CredsReply::Map {
                pid: Some(CredsPid::U32(owner_pid)),
                fd: Some(Arc::clone(&owner_pidfd)),
                bad_fd: false,
                extra_user_id: false,
            },
        )]);
        let unix_pids = HashMap::from([(":1.42".to_owned(), Ok(owner_pid))]);
        with_credentials_bus(
            creds.clone(),
            unix_pids.clone(),
            &fixture.0,
            None,
            async |client, _creds_req, unix_req| {
                let roots = client.list_roots(None).await.unwrap();
                assert_eq!(roots.len(), 2);
                // Own window gets sandbox aliases, stays unidentified because exe is `bwrap`.
                assert_eq!(roots[0].executable, None);
                assert_eq!(roots[0].sandbox_aliases, ["bwrap", "editor"]);
                // Foreign window inherits neither executable nor sandbox aliases.
                assert_eq!(roots[1].executable, None);
                assert!(roots[1].sandbox_aliases.is_empty());
                assert!(unix_req.lock().unwrap().is_empty());
                // Scope filter skips `/proc` and `GetConnectionUnixProcessID` for unrelated PID.
                assert!(client
                    .list_roots(Some(&[owner_pid_u64 + 1]))
                    .await
                    .unwrap()
                    .is_empty());
                assert!(unix_req.lock().unwrap().is_empty());
            },
        )
        .await;

        // Owner exits and is reaped while the inherited socket keeps the connection open and the
        // bus still reports the old PID (delayed hangup), with the PID reused by another binary.
        let _ = owner.0.kill();
        let _ = owner.0.wait();
        std::fs::remove_file(pid_dir.join("exe")).unwrap();
        std::os::unix::fs::symlink("/usr/bin/reused-pid", pid_dir.join("exe")).unwrap();
        with_credentials_bus(
            creds.clone(),
            unix_pids.clone(),
            &fixture.0,
            None,
            async |client, _creds_req, unix_req| {
                let roots = client.list_roots(None).await.unwrap();
                assert_eq!(roots[0].executable, None);
                assert!(roots[0].sandbox_aliases.is_empty());
                assert!(unix_req.lock().unwrap().is_empty());
                let live = client
                    .exact_root(&AccessibleRef {
                        destination: ":1.42".into(),
                        path: "/app/window".into(),
                    })
                    .await
                    .unwrap()
                    .unwrap();
                assert_eq!(live.executable, None);
                assert!(live.sandbox_aliases.is_empty());
                assert!(unix_req.lock().unwrap().is_empty());
            },
        )
        .await;

        // Non-pidfd FD (UnixStream) fails identity verification with no fallback.
        let non_pidfd = Arc::new(OwnedFd::from(non_pidfd_stream));
        let bad_fd_creds = HashMap::from([(
            ":1.42".to_owned(),
            CredsReply::Map {
                pid: Some(CredsPid::U32(owner_pid)),
                fd: Some(non_pidfd),
                bad_fd: false,
                extra_user_id: false,
            },
        )]);
        with_credentials_bus(
            bad_fd_creds,
            unix_pids.clone(),
            &fixture.0,
            None,
            async |client, _creds_req, unix_req| {
                let roots = client.list_roots(None).await.unwrap();
                assert_eq!(roots[0].executable, None);
                assert!(roots[0].sandbox_aliases.is_empty());
                assert!(unix_req.lock().unwrap().is_empty());
            },
        )
        .await;

        // Wrong live pidfd (belongs to another live process) fails with no fallback.
        let other = spawn_idle_binary(&fixture.0.join("other-stub"));
        let other_pid = other.0.id();
        let other_pidfd = Arc::new(
            rustix::process::pidfd_open(
                rustix::process::Pid::from_raw(i32::try_from(other_pid).unwrap()).unwrap(),
                rustix::process::PidfdFlags::empty(),
            )
            .unwrap(),
        );
        let wrong_pidfd_creds = HashMap::from([(
            ":1.42".to_owned(),
            CredsReply::Map {
                pid: Some(CredsPid::U32(owner_pid)),
                fd: Some(Arc::clone(&other_pidfd)),
                bad_fd: false,
                extra_user_id: false,
            },
        )]);
        with_credentials_bus(
            wrong_pidfd_creds,
            unix_pids.clone(),
            &fixture.0,
            None,
            async |client, _creds_req, unix_req| {
                let roots = client.list_roots(None).await.unwrap();
                assert_eq!(roots[0].executable, None);
                assert!(roots[0].sandbox_aliases.is_empty());
                assert!(unix_req.lock().unwrap().is_empty());
            },
        )
        .await;

        // ProcessFD present without ProcessID still binds against `GetConnectionUnixProcessID`.
        let other_dir = fixture.0.join(other_pid.to_string());
        std::fs::create_dir_all(&other_dir).unwrap();
        std::os::unix::fs::symlink("/usr/bin/fixture-editor", other_dir.join("exe")).unwrap();
        let fd_only_creds = HashMap::from([(
            ":1.42".to_owned(),
            CredsReply::Map {
                pid: None,
                fd: Some(Arc::clone(&other_pidfd)),
                bad_fd: false,
                extra_user_id: false,
            },
        )]);
        with_credentials_bus(
            fd_only_creds,
            HashMap::from([(":1.42".to_owned(), Ok(other_pid))]),
            &fixture.0,
            None,
            async |client, _creds_req, unix_req| {
                let roots = client.list_roots(None).await.unwrap();
                assert_eq!(executable_name(&roots[0]), Some("fixture-editor"));
                assert_eq!(unix_req.lock().unwrap().len(), 1);
            },
        )
        .await;

        // Mid-read exit + reap (between pre-read and post-read `verify_pidfd`) discards identity.
        let mut mid = spawn_idle_binary(&fixture.0.join("mid-stub"));
        let mid_pid = mid.0.id();
        let mid_pidfd = Arc::new(
            rustix::process::pidfd_open(
                rustix::process::Pid::from_raw(i32::try_from(mid_pid).unwrap()).unwrap(),
                rustix::process::PidfdFlags::empty(),
            )
            .unwrap(),
        );
        let mid_creds = HashMap::from([(
            ":1.42".to_owned(),
            CredsReply::Map {
                pid: Some(CredsPid::U32(mid_pid)),
                fd: Some(mid_pidfd),
                bad_fd: false,
                extra_user_id: false,
            },
        )]);
        with_credentials_bus(
            mid_creds,
            HashMap::from([(":1.42".to_owned(), Ok(mid_pid))]),
            &fixture.0,
            None,
            async |client, _creds_req, unix_req| {
                let app = AccessibleRef {
                    destination: ":1.42".into(),
                    path: "/app".into(),
                };
                let (pid, attr) = client
                    .bus_owner_with(&app, None, |_proc, _pid| {
                        let _ = mid.0.kill();
                        let _ = mid.0.wait();
                        ProcessAttribution {
                            executable: Some(Executable {
                                name: "reused-pid".into(),
                                link_name: "reused-pid".into(),
                                script_aliases: Vec::new(),
                            }),
                            sandbox_aliases: vec!["bwrap".into()],
                        }
                    })
                    .await
                    .unwrap();
                assert_eq!(pid, u64::from(mid_pid));
                assert_eq!(attr.unwrap(), ProcessAttribution::unidentified());
                assert!(unix_req.lock().unwrap().is_empty());
            },
        )
        .await;

        // Real `/proc` unreaped zombie yields empty attribution (`exe` is `ENOENT`), and
        // `verify_pidfd` refuses once reaped.
        let mut zombie = spawn_idle_binary(&fixture.0.join("zombie-stub"));
        let z_pid = zombie.0.id();
        let z_pidfd = rustix::process::pidfd_open(
            rustix::process::Pid::from_raw(i32::try_from(z_pid).unwrap()).unwrap(),
            rustix::process::PidfdFlags::empty(),
        )
        .unwrap();
        let _ = zombie.0.kill();
        let deadline = Instant::now() + Duration::from_secs(5);
        while std::fs::read_link(Path::new("/proc").join(z_pid.to_string()).join("exe")).is_ok() {
            assert!(Instant::now() < deadline, "zombie exe remained readable");
            std::thread::sleep(Duration::from_millis(2));
        }
        assert_eq!(
            process_attribution(Path::new("/proc"), u64::from(z_pid)),
            ProcessAttribution::unidentified()
        );
        let _ = zombie.0.wait();
        assert!(!verify_pidfd(&z_pidfd, u64::from(z_pid)).unwrap());
    }

    #[tokio::test]
    async fn credentials_unavailable_falls_back_but_lookup_failures_and_malformed_do_not() {
        let fixture = ProcFixture::new(&[(25361, "/usr/bin/fixture-editor")]);
        let unix_pids = HashMap::from([(":1.42".to_owned(), Ok(25361))]);

        // Unavailable facilities fall back to `GetConnectionUnixProcessID`.
        for (reply, expected_unix_calls) in [
            (CredsReply::UnknownMethod, 2),
            (CredsReply::NotSupported, 2),
            (
                CredsReply::Map {
                    pid: Some(CredsPid::U32(25361)),
                    fd: None,
                    bad_fd: false,
                    extra_user_id: false,
                },
                1,
            ),
            (
                CredsReply::Map {
                    pid: None,
                    fd: None,
                    bad_fd: false,
                    extra_user_id: true,
                },
                2,
            ),
        ] {
            let creds = HashMap::from([(":1.42".to_owned(), reply)]);
            with_credentials_bus(
                creds,
                unix_pids.clone(),
                &fixture.0,
                None,
                async |client, _creds_req, unix_req| {
                    let roots = client.list_roots(None).await.unwrap();
                    assert_eq!(executable_name(&roots[0]), Some("fixture-editor"));
                    assert_eq!(unix_req.lock().unwrap().len(), expected_unix_calls);
                },
            )
            .await;
        }

        // Lookup failures and malformed credentials fail closed with NO fallback.
        for reply in [
            CredsReply::Failed,
            CredsReply::Map {
                pid: Some(CredsPid::U32(0)),
                fd: None,
                bad_fd: false,
                extra_user_id: false,
            },
            CredsReply::Map {
                pid: Some(CredsPid::Str("bad")),
                fd: None,
                bad_fd: false,
                extra_user_id: false,
            },
            CredsReply::Map {
                pid: Some(CredsPid::U32(25361)),
                fd: None,
                bad_fd: true,
                extra_user_id: false,
            },
        ] {
            let creds = HashMap::from([(":1.42".to_owned(), reply)]);
            with_credentials_bus(
                creds,
                unix_pids.clone(),
                &fixture.0,
                None,
                async |client, _creds_req, unix_req| {
                    let roots = client.list_roots(None).await.unwrap();
                    assert_eq!(roots[0].executable, None);
                    assert!(roots[0].sandbox_aliases.is_empty());
                    assert_eq!(
                        client.list_roots(Some(&[25361])).await.unwrap_err().code,
                        ErrorCode::InternalError
                    );
                    assert_eq!(
                        client
                            .exact_root(&AccessibleRef {
                                destination: ":1.42".into(),
                                path: "/app/window".into(),
                            })
                            .await
                            .unwrap_err()
                            .code,
                        ErrorCode::InternalError
                    );
                    assert!(unix_req.lock().unwrap().is_empty());
                },
            )
            .await;
        }

        // When credentials are unavailable and the fallback PID lookup fails, scoped listings
        // fail closed instead of proving absence.
        with_credentials_bus(
            HashMap::from([(":1.42".to_owned(), CredsReply::UnknownMethod)]),
            HashMap::from([(
                ":1.42".to_owned(),
                Err(zbus::fdo::Error::Failed("lookup failed".into())),
            )]),
            &fixture.0,
            None,
            async |client, _creds_req, unix_req| {
                assert_eq!(
                    client.list_roots(Some(&[25361])).await.unwrap_err().code,
                    ErrorCode::InternalError
                );
                assert_eq!(unix_req.lock().unwrap().len(), 1);
            },
        )
        .await;

        // `NameHasNoOwner` on `GetConnectionCredentials` treats the connection as gone.
        with_credentials_bus(
            HashMap::from([(":1.42".to_owned(), CredsReply::Gone)]),
            unix_pids.clone(),
            &fixture.0,
            None,
            async |client, _creds_req, unix_req| {
                assert!(client.list_roots(Some(&[25361])).await.unwrap().is_empty());
                assert_eq!(
                    client
                        .exact_root(&AccessibleRef {
                            destination: ":1.42".into(),
                            path: "/app/window".into(),
                        })
                        .await
                        .unwrap_err()
                        .code,
                    ErrorCode::InternalError
                );
                assert!(unix_req.lock().unwrap().is_empty());
            },
        )
        .await;

        // Stalled `GetConnectionCredentials` times out without falling back.
        let (stall, mut requests) = StalledReply::new();
        with_credentials_bus(
            HashMap::from([(":1.42".to_owned(), CredsReply::Stalled)]),
            unix_pids,
            &fixture.0,
            Some(stall),
            async |client, _creds_req, unix_req| {
                let (result, received) =
                    tokio::join!(client.list_roots(Some(&[25361])), requests.recv());
                assert_eq!(received, Some(()));
                assert_eq!(result.unwrap_err().code, ErrorCode::Timeout);
                assert!(unix_req.lock().unwrap().is_empty());
            },
        )
        .await;
    }

    #[tokio::test]
    async fn pid_namespace_mismatch_and_lookup_failure_refuse_identity() {
        let fixture = ProcFixture::new(&[(25361, "/usr/bin/fixture-editor")]);
        let creds = HashMap::new();
        let target = AccessibleRef {
            destination: ":1.42".into(),
            path: "/app/window".into(),
        };

        // Matching helper PID verifies once and caches across calls.
        with_credentials_bus(
            creds.clone(),
            HashMap::from([
                (":1.99".to_owned(), Ok(1234)),
                (":1.42".to_owned(), Ok(25361)),
            ]),
            &fixture.0,
            None,
            async |client, _creds_req, unix_req| {
                let client = client.with_self_bus_identity(":1.99", 1234);
                let roots = client.list_roots(None).await.unwrap();
                assert_eq!(executable_name(&roots[0]), Some("fixture-editor"));
                let _ = client.exact_root(&target).await.unwrap().unwrap();
                let self_calls = unix_req
                    .lock()
                    .unwrap()
                    .iter()
                    .filter(|name| name.as_str() == ":1.99")
                    .count();
                assert_eq!(self_calls, 1);
            },
        )
        .await;

        // Mismatched PID refuses identity, never reads target credentials, and refuses scoped absence.
        with_credentials_bus(
            creds.clone(),
            HashMap::from([(":1.99".to_owned(), Ok(9999))]),
            &fixture.0,
            None,
            async |client, creds_req, _unix_req| {
                let client = client.with_self_bus_identity(":1.99", 1234);
                let error = client.list_roots(None).await.unwrap_err();
                assert!(error.message.contains("PID namespace mismatch"), "{error}");
                assert!(creds_req.lock().unwrap().is_empty());
                for wanted in [25361_u64, 99999] {
                    let error = client.list_roots(Some(&[wanted])).await.unwrap_err();
                    assert!(error.message.contains("PID namespace mismatch"), "{error}");
                }
                let error = client.exact_root(&target).await.unwrap_err();
                assert!(error.message.contains("PID namespace mismatch"), "{error}");
                assert!(creds_req.lock().unwrap().is_empty());
            },
        )
        .await;

        // Self-PID lookup failure refuses identity once per listing (not repeated per app).
        with_credentials_bus(
            creds.clone(),
            HashMap::from([(
                ":1.99".to_owned(),
                Err(zbus::fdo::Error::Failed("down".into())),
            )]),
            &fixture.0,
            None,
            async |client, creds_req, unix_req| {
                let client = client.with_self_bus_identity(":1.99", 1234);
                assert_eq!(
                    client.list_roots(None).await.unwrap_err().code,
                    ErrorCode::InternalError
                );
                assert!(creds_req.lock().unwrap().is_empty());
                assert_eq!(unix_req.lock().unwrap().len(), 1);
                assert_eq!(
                    client.list_roots(Some(&[25361])).await.unwrap_err().code,
                    ErrorCode::InternalError
                );
                assert_eq!(
                    client.exact_root(&target).await.unwrap_err().code,
                    ErrorCode::InternalError
                );
            },
        )
        .await;

        // Multiple apps on a failing self-PID lookup still issue only one self lookup per listing.
        let multi_unix_req = Arc::new(Mutex::new(Vec::new()));
        let multi_bus = CredentialsBus {
            creds: Arc::new(Mutex::new(creds.clone())),
            unix_pids: Arc::new(Mutex::new(HashMap::from([(
                ":1.99".to_owned(),
                Err(zbus::fdo::Error::Failed("down".into())),
            )]))),
            unix_pid_requests: Arc::clone(&multi_unix_req),
            creds_requests: Arc::new(Mutex::new(Vec::new())),
            stall: None,
        };
        with_peer(
            |server| {
                let node = |name, role, children: &'static [(&str, &str)]| TreeNode {
                    name,
                    role,
                    children,
                    has_text: false,
                    parent: None,
                };
                server
                    .serve_at(FIXTURE_DBUS_ROOT, multi_bus)?
                    .serve_at(
                        FIXTURE_REGISTRY_ROOT,
                        node("Registry", "desktop", &[(":1.42", "/a"), (":1.43", "/b")]),
                    )?
                    .serve_at("/a", node("A", "application", &[(":1.42", "/a/w")]))?
                    .serve_at("/a/w", node("WA", "frame", &[]))?
                    .serve_at("/b", node("B", "application", &[(":1.43", "/b/w")]))?
                    .serve_at("/b/w", node("WB", "frame", &[]))
            },
            async |connection| {
                let client = AtspiClient::from_connection(connection, STALLED_REQUEST_TIMEOUT)
                    .with_self_bus_identity(":1.99", 1234);
                assert_eq!(
                    client.list_roots(None).await.unwrap_err().code,
                    ErrorCode::InternalError
                );
                assert_eq!(multi_unix_req.lock().unwrap().len(), 1);
            },
        )
        .await;

        // Empty registry still checks PID namespace mismatch before claiming absence.
        let empty_unix_req = Arc::new(Mutex::new(Vec::new()));
        let empty_bus = CredentialsBus {
            creds: Arc::new(Mutex::new(creds)),
            unix_pids: Arc::new(Mutex::new(HashMap::from([(":1.99".to_owned(), Ok(9999))]))),
            unix_pid_requests: Arc::clone(&empty_unix_req),
            creds_requests: Arc::new(Mutex::new(Vec::new())),
            stall: None,
        };
        with_peer(
            |server| {
                server.serve_at(FIXTURE_DBUS_ROOT, empty_bus)?.serve_at(
                    FIXTURE_REGISTRY_ROOT,
                    TreeNode {
                        name: "Registry",
                        role: "desktop",
                        children: &[],
                        has_text: false,
                        parent: None,
                    },
                )
            },
            async |connection| {
                let client = AtspiClient::from_connection(connection, STALLED_REQUEST_TIMEOUT)
                    .with_self_bus_identity(":1.99", 1234);
                let error = client.list_roots(Some(&[25361])).await.unwrap_err();
                assert!(error.message.contains("PID namespace mismatch"), "{error}");
                let error = client.exact_root(&target).await.unwrap_err();
                assert!(error.message.contains("PID namespace mismatch"), "{error}");
                let error = client.list_roots(None).await.unwrap_err();
                assert!(error.message.contains("PID namespace mismatch"), "{error}");
                assert_eq!(empty_unix_req.lock().unwrap().len(), 3);
            },
        )
        .await;
    }

    #[tokio::test]
    async fn failed_ownership_recheck_discloses_no_sandbox_aliases() {
        let script = [(Lookup::Pid(25361), None), (Lookup::Failed, None)];
        with_scripted_owner(&script, async |client| {
            // Re-run via `bus_owner_with` returning a sandbox attribution against the failing recheck.
            let app = AccessibleRef {
                destination: ":1.42".into(),
                path: "/app".into(),
            };
            let (_pid, attr) = client
                .bus_owner_with(&app, None, |_proc, _pid| ProcessAttribution {
                    executable: None,
                    sandbox_aliases: vec!["bwrap".into(), "keepassxc".into()],
                })
                .await
                .unwrap();
            assert!(attr.is_err());
        })
        .await;
        let changed = [(Lookup::Pid(25361), None), (Lookup::Pid(25362), None)];
        with_scripted_owner(&changed, async |client| {
            let app = AccessibleRef {
                destination: ":1.42".into(),
                path: "/app".into(),
            };
            let (_pid, attr) = client
                .bus_owner_with(&app, None, |_proc, _pid| ProcessAttribution {
                    executable: None,
                    sandbox_aliases: vec!["bwrap".into(), "keepassxc".into()],
                })
                .await
                .unwrap();
            assert_eq!(attr.unwrap(), ProcessAttribution::unidentified());
        })
        .await;
    }
}
