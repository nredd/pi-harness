//! Private, atomic XTEST release journals keyed by server instance.
//! A single lock per home still serializes all cooperating helpers in that home, and
//! a per-server lock in the user's runtime directory serializes helpers across homes.

use std::collections::hash_map::RandomState;
use std::fs::File;
use std::hash::{BuildHasher, Hasher};
use std::io::{self, Read, Write};
use std::os::fd::OwnedFd;
use std::path::{Component, Path, PathBuf};

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use rustix::fs::{
    fchmod, flock, fstat, fsync, mkdirat, openat, renameat, statat, unlinkat, AtFlags, Dir,
    FileType, FlockOperation, Mode, OFlags, CWD,
};
use rustix::io::Errno;
use rustix::process::geteuid;
use serde::{Deserialize, Serialize};

use super::Owed;

const DIR: &str = ".pi-computer-use-input";
const RECORD: &str = "release-debt.json";
const LOCK: &str = "lock";
/// Server-keyed record names: `server-<base64url(server id)>.json`.
const SERVER_PREFIX: &str = "server-";
const SERVER_SUFFIX: &str = ".json";
/// Kept at the legacy path while any server-keyed record exists. Version 1 readers
/// refuse it as unreadable, so a downgraded helper refuses input instead of missing debt.
const MARKER: &[u8] = br#"{"version":2,"server_records":true}"#;
const MAX_RECORD_BYTES: usize = 64 * 1024;
const MAX_BOOT_ID_BYTES: usize = 128;

#[cfg(test)]
thread_local! {
    pub(super) static PROBE_HOOK: std::cell::RefCell<Option<Box<dyn Fn()>>> = std::cell::RefCell::new(None);
    pub(super) static PROBE_WRITE_LIMIT: std::cell::Cell<Option<usize>> = const { std::cell::Cell::new(None) };
    pub(super) static SYNC_HOOK: std::cell::RefCell<Option<Box<dyn Fn()>>> = std::cell::RefCell::new(None);
    static FAIL_MARKER_SCAN: std::cell::Cell<u8> = const { std::cell::Cell::new(0) };
    /// Stands in for `/run/user/<uid>`; `None` skips the cross-home lock in tests.
    pub(super) static RUNTIME_ROOT: std::cell::RefCell<Option<PathBuf>> = const { std::cell::RefCell::new(None) };
}

/// Live X server instance, login session (if exported), and local boot.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Binding {
    pub(super) server_id: String,
    pub(super) session_id: Option<String>,
    pub(super) boot_id: String,
}

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Record {
    version: u32,
    server: Binding,
    releases: Vec<Owed>,
}

/// Read the kernel boot UUID from `<proc_root>/sys/kernel/random/boot_id` safely
/// (`O_NOFOLLOW | O_NONBLOCK`, regular file, bounded).
pub fn read_boot_id_from(proc_root: &Path) -> Result<String, String> {
    let path = proc_root.join("sys/kernel/random/boot_id");
    let fd = openat(
        CWD,
        &path,
        OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
        Mode::empty(),
    )
    .map_err(|err| format!("cannot open '{}': {err}", path.display()))?;
    let stat = fstat(&fd).map_err(|err| format!("cannot stat '{}': {err}", path.display()))?;
    if FileType::from_raw_mode(stat.st_mode) != FileType::RegularFile {
        return Err(format!("'{}' is not a regular file", path.display()));
    }
    let mut bytes = Vec::new();
    File::from(fd)
        .take(MAX_BOOT_ID_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|err| format!("cannot read '{}': {err}", path.display()))?;
    if bytes.len() > MAX_BOOT_ID_BYTES {
        return Err(format!(
            "'{}' exceeds {MAX_BOOT_ID_BYTES} bytes",
            path.display()
        ));
    }
    let text = std::str::from_utf8(&bytes)
        .map_err(|_| format!("'{}' is not valid UTF-8", path.display()))?
        .trim();
    if text.is_empty() || text.chars().any(|ch| ch.is_control() || ch.is_whitespace()) {
        return Err(format!("'{}' does not contain a boot id", path.display()));
    }
    Ok(text.to_owned())
}

/// Generate a random 128-bit lowercase hex identifier from OS-seeded `RandomState`.
pub fn random_hex_128() -> String {
    let first = RandomState::new().build_hasher().finish();
    let second = RandomState::new().build_hasher().finish();
    format!("{first:016x}{second:016x}")
}

/// Private slot, exclusively locked until close. Never unlink the lock file.
#[derive(Debug)]
pub(super) struct Journal {
    dir: OwnedFd,
    _lock: OwnedFd,
    path: PathBuf,
    record: Option<Record>,
    bytes: Option<Vec<u8>>,
    identity: Option<String>,
    name: String,
    selected_server: Option<String>,
    /// Cross-home lock for the selected server, when the runtime directory exists.
    _server_lock: Option<OwnedFd>,
}

impl Journal {
    #[cfg(test)]
    pub(super) fn open(home: &Path) -> Result<Self, String> {
        Self::open_reporting(home, |_| {})
    }

    pub(super) fn open_reporting(
        home: &Path,
        record_error: impl FnOnce(&str),
    ) -> Result<Self, String> {
        let mut contended = false;
        Self::open_inner(home, &mut contended).map_err(|error| {
            if contended {
                return error;
            }
            let message = unreadable_record_message(&home.join(DIR).join(RECORD), &error);
            record_error(&message);
            message
        })
    }

    fn open_inner(home: &Path, contended: &mut bool) -> Result<Self, String> {
        let uid = geteuid().as_raw();
        let anchor = open_anchor_dir(home, uid, false)?;
        let dir_path = home.join(DIR);
        let dir = descend_dir(&anchor, DIR, &dir_path, uid, true)?;
        // Also sync when the directory already exists: an earlier opener may have
        // created it and exited before its parent entry was durable.
        sync_dir(&anchor)
            .map_err(|err| format!("cannot sync journal parent '{}': {err}", home.display()))?;
        let lock_path = dir_path.join(LOCK);
        let lock = acquire_lock(&dir, LOCK, &lock_path, contended)?;
        remove_stale_staging(&dir);
        remove_unused_marker(&dir);
        let path = dir_path.join(RECORD);
        let (record, bytes) = match read_existing_record(&dir, RECORD)? {
            Some((record, bytes)) => (Some(record), Some(bytes)),
            None => (None, None),
        };
        let identity = destination_identity(&dir, RECORD)?;
        Ok(Self {
            dir,
            _lock: lock,
            path,
            record,
            bytes,
            identity,
            name: RECORD.to_owned(),
            selected_server: None,
            _server_lock: None,
        })
    }

    /// Select the slot for a live server while retaining the legacy per-home lock, and
    /// take the server's cross-home lock. `contended` reports a busy server lock. The
    /// first selection is a fresh helper's, so it refuses that server's restart debt;
    /// later ones, by a helper still holding the journal, only bind.
    pub(super) fn select_server(
        &mut self,
        binding: &Binding,
        contended: &mut bool,
    ) -> Result<(), String> {
        if let Some(selected) = &self.selected_server {
            return if selected == &binding.server_id {
                self.bind(binding)
            } else {
                Err(self.recovery("The journal is already bound to another X server."))
            };
        }
        self.require_fresh()?;
        self.validate_destination()?;
        let key = URL_SAFE_NO_PAD.encode(binding.server_id.as_bytes());
        let server_lock = acquire_server_lock(&format!("{SERVER_PREFIX}{key}.lock"), contended)?;
        let name = format!("{SERVER_PREFIX}{key}{SERVER_SUFFIX}");
        let path = self.path.with_file_name(&name);
        let (record, bytes) = match read_existing_record(&self.dir, &name)
            .map_err(|cause| unreadable_record_message(&path, &cause))?
        {
            Some((record, bytes)) => (Some(record), Some(bytes)),
            None => (None, None),
        };
        let identity = destination_identity(&self.dir, &name)
            .map_err(|cause| unreadable_record_message(&path, &cause))?;
        self.name = name;
        self.path = path;
        self.record = record;
        self.bytes = bytes;
        self.identity = identity;
        self.selected_server = Some(binding.server_id.clone());
        self._server_lock = server_lock;
        self.bind(binding)?;
        self.require_fresh()
    }

    /// Refuse restart debt before even connecting to X11. The old connection's
    /// requests may still be pending, so an up observation cannot settle it.
    pub(super) fn require_fresh(&self) -> Result<(), String> {
        if !self.releases().is_empty() {
            return Err(self.recovery(
                "A previous helper may still have queued X11 input. Manual recovery required.",
            ));
        }
        Ok(())
    }

    /// Refuse a record from another desktop before any XTEST or state query.
    pub(super) fn bind(&self, live: &Binding) -> Result<(), String> {
        if self
            .record
            .as_ref()
            .is_some_and(|record| &record.server != live)
        {
            return Err(
                self.recovery("The record belongs to a different X server, session or boot.")
            );
        }
        Ok(())
    }

    /// Reconnect settlement requires positive evidence of the original session.
    pub(super) fn bind_for_reconnect(&self, live: &Binding) -> Result<(), String> {
        self.bind(live)?;
        if !self.releases().is_empty() && live.session_id.is_none() {
            return Err(self.recovery(
                "Cannot verify the original login session: XDG_SESSION_ID is unavailable.",
            ));
        }
        Ok(())
    }

    pub(super) fn releases(&self) -> &[Owed] {
        self.record.as_ref().map_or(&[], |record| &record.releases)
    }

    pub(super) fn recovery(&self, cause: &str) -> String {
        let names = self
            .releases()
            .iter()
            .map(|entry| entry.describe())
            .collect::<Vec<_>>()
            .join(", ");
        format!("Refusing physical input: the release of {names} is unconfirmed. {cause} Stop all helpers using this journal, release the inputs by hand on the original desktop and verify they stay up, then remove only '{}'. Do not remove the lock file.", self.path.display())
    }

    /// Verify the destination still has the identity and content loaded under the lock.
    fn validate_destination(&self) -> Result<(), String> {
        let identity = destination_identity(&self.dir, &self.name)
            .map_err(|cause| unreadable_record_message(&self.path, &cause))?;
        let current = read_existing_record(&self.dir, &self.name)
            .map_err(|cause| unreadable_record_message(&self.path, &cause))?;
        if identity != self.identity
            || current.as_ref().map(|(record, _)| record) != self.record.as_ref()
            || current.as_ref().map(|(_, bytes)| bytes) != self.bytes.as_ref()
        {
            return Err(unreadable_record_message(
                &self.path,
                "record changed since it was loaded",
            ));
        }
        Ok(())
    }

    /// Verify the locked directory can durably stage a record without changing the journal.
    pub(super) fn probe_writable(&self) -> Result<(), String> {
        self.validate_destination()?;
        #[cfg(test)]
        PROBE_HOOK.with(|hook| {
            if let Some(hook) = hook.borrow().as_ref() {
                hook();
            }
        });
        let stage = format!(".probe-{}-{}", std::process::id(), random_hex_128());
        let renamed = format!("{stage}-renamed");
        let result = (|| -> io::Result<()> {
            let fd = openat(
                &self.dir,
                &stage,
                OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC,
                Mode::RUSR | Mode::WUSR,
            )?;
            fchmod(&fd, Mode::RUSR | Mode::WUSR)?;
            let mut file = File::from(fd);
            // Cover every allowed serialized journal size, not a tiny marker that can fit when a record cannot.
            let bytes = vec![0_u8; MAX_RECORD_BYTES];
            #[cfg(test)]
            if PROBE_WRITE_LIMIT.with(|limit| limit.get().is_some_and(|limit| bytes.len() > limit))
            {
                return Err(io::Error::other("injected file-size limit"));
            }
            file.write_all(&bytes)?;
            file.sync_all()?;
            renameat(&self.dir, &stage, &self.dir, &renamed)?;
            sync_dir(&self.dir)?;
            unlinkat(&self.dir, &renamed, AtFlags::empty())?;
            sync_dir(&self.dir)
        })();
        if result.is_err() {
            let _ = unlinkat(&self.dir, &stage, AtFlags::empty());
            let _ = unlinkat(&self.dir, &renamed, AtFlags::empty());
        }
        result.map_err(|cause| {
            format!(
                "cannot write release-debt journal '{}': {cause}",
                self.path.display()
            )
        })?;
        self.validate_destination()
    }

    /// Atomically replace the debt, or clear it once all releases are confirmed.
    pub(super) fn sync(&mut self, server: &Binding, releases: Vec<Owed>) -> Result<(), String> {
        #[cfg(test)]
        SYNC_HOOK.with(|hook| {
            if let Some(hook) = hook.borrow().as_ref() {
                hook();
            }
        });
        self.bind(server)?;
        if self
            .selected_server
            .as_ref()
            .is_some_and(|id| id != &server.server_id)
        {
            return Err(self.recovery("The journal is bound to another X server."));
        }
        let next = (!releases.is_empty()).then(|| Record {
            version: 1,
            server: server.clone(),
            releases,
        });
        self.publish(next).map_err(|cause| format!("could not update release-debt record '{}': {cause}; verify that the inputs are up before clearing the record", self.path.display()))
    }

    fn publish(&mut self, next: Option<Record>) -> io::Result<()> {
        self.publish_with(next, sync_dir)
    }

    fn publish_with(
        &mut self,
        next: Option<Record>,
        sync: impl FnOnce(&OwnedFd) -> io::Result<()>,
    ) -> io::Result<()> {
        let Some(record) = next.as_ref() else {
            self.validate_destination().map_err(io::Error::other)?;
            if self.record.is_none() {
                return Ok(());
            }
            match unlinkat(&self.dir, &self.name, AtFlags::empty()) {
                Ok(()) | Err(Errno::NOENT) => {}
                Err(err) => return Err(err.into()),
            }
            sync(&self.dir)?;
            self.record = None;
            self.bytes = None;
            self.identity = None;
            if self.name != RECORD {
                remove_unused_marker(&self.dir);
            }
            return Ok(());
        };
        let bytes = serde_json::to_vec(record).map_err(io::Error::other)?;
        if bytes.len() > MAX_RECORD_BYTES {
            return Err(io::Error::other(
                "release-debt record exceeded its size limit",
            ));
        }
        if self.name != RECORD {
            // The marker must be durable before the first server-keyed record exists.
            ensure_marker(&self.dir)?;
        }
        stage_and_rename(&self.dir, &bytes, &self.name, || {
            self.validate_destination().map_err(io::Error::other)
        })?;
        // Rename already published the record. Keep it for recovery even if
        // the directory sync fails; callers must still refuse the press.
        self.record = next;
        self.bytes = Some(bytes);
        self.identity = destination_identity(&self.dir, &self.name).map_err(io::Error::other)?;
        sync(&self.dir)
    }
}

/// Durably stage `bytes` and rename them over `name` once `check` passes.
fn stage_and_rename(
    dir: &OwnedFd,
    bytes: &[u8],
    name: &str,
    check: impl FnOnce() -> io::Result<()>,
) -> io::Result<()> {
    let stage = format!(".stage-{}-{}", std::process::id(), random_hex_128());
    let fd = openat(
        dir,
        &stage,
        OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::RUSR | Mode::WUSR,
    )?;
    let result = (|| {
        fchmod(&fd, Mode::RUSR | Mode::WUSR)?;
        let mut file = File::from(fd);
        file.write_all(bytes)?;
        file.sync_all()?;
        check()?;
        renameat(dir, &stage, dir, name).map_err(io::Error::from)
    })();
    if result.is_err() {
        let _ = unlinkat(dir, &stage, AtFlags::empty());
    }
    result
}

fn is_server_record_name(name: &str) -> bool {
    name.len() > SERVER_PREFIX.len() + SERVER_SUFFIX.len()
        && name.starts_with(SERVER_PREFIX)
        && name.ends_with(SERVER_SUFFIX)
}

/// Publish the downgrade marker at the legacy path unless it is already there. Runs
/// under the home lock, which older helpers also take, so nothing races the check.
fn ensure_marker(dir: &OwnedFd) -> io::Result<()> {
    match read_private_file(dir, RECORD) {
        Ok(Some(bytes)) if bytes == MARKER => return Ok(()),
        Ok(None) => {}
        Ok(Some(_)) => {
            return Err(io::Error::other(format!(
                "'{RECORD}' holds a legacy record, not the server-record marker"
            )))
        }
        Err(cause) => return Err(io::Error::other(format!("'{RECORD}': {cause}"))),
    }
    stage_and_rename(dir, MARKER, RECORD, || Ok(()))?;
    sync_dir(dir)
}

fn marker_scan(dir: &OwnedFd) -> io::Result<Dir> {
    #[cfg(test)]
    if FAIL_MARKER_SCAN.with(std::cell::Cell::get) == 1 {
        return Err(io::Error::other("injected marker scan failure"));
    }
    Dir::read_from(dir).map_err(io::Error::from)
}

/// Best effort: drop the marker once no server-keyed entry remains. A leftover marker
/// only makes older helpers refuse; any entry with a server-record name keeps it.
fn remove_unused_marker(dir: &OwnedFd) {
    let Ok(entries) = marker_scan(dir) else {
        return;
    };
    #[cfg(test)]
    let mut entries = entries.map(|entry| {
        if FAIL_MARKER_SCAN.with(std::cell::Cell::get) == 2 {
            return Err(Errno::IO);
        }
        entry
    });
    #[cfg(not(test))]
    let mut entries = entries;
    let in_use = loop {
        match entries.next() {
            Some(Ok(entry)) if entry.file_name().to_str().is_ok_and(is_server_record_name) => {
                break true;
            }
            Some(Ok(_)) => {}
            Some(Err(_)) => return,
            None => break false,
        }
    };
    let marked = matches!(read_private_file(dir, RECORD), Ok(Some(bytes)) if bytes == MARKER);
    if !in_use && marked && unlinkat(dir, RECORD, AtFlags::empty()).is_ok() {
        let _ = sync_dir(dir);
    }
}

/// `/run/user/<uid>`, shared by every home of this user and cleared on logout or reboot.
fn runtime_root() -> Option<PathBuf> {
    #[cfg(test)]
    {
        RUNTIME_ROOT.with(|root| root.borrow().clone())
    }
    #[cfg(not(test))]
    {
        Some(PathBuf::from(format!("/run/user/{}", geteuid().as_raw())))
    }
}

/// Take the per-server lock shared across homes. A missing or unsafe runtime
/// directory fails closed rather than allowing a separate per-home lock namespace.
fn acquire_server_lock(name: &str, contended: &mut bool) -> Result<Option<OwnedFd>, String> {
    let Some(root) = runtime_root() else {
        return Ok(None);
    };
    match statat(CWD, &root, AtFlags::SYMLINK_NOFOLLOW) {
        Err(err) => return Err(format!("cannot stat '{}': {err}", root.display())),
        Ok(_) => {}
    }
    let uid = geteuid().as_raw();
    let anchor = open_anchor_dir(&root, uid, true)?;
    let dir_path = root.join(DIR);
    let dir = descend_dir(&anchor, DIR, &dir_path, uid, true)?;
    acquire_lock(&dir, name, &dir_path.join(name), contended).map(Some)
}

/// The pid in a staging name this module writes: `.stage-<pid>-<32 hex>` for a record, or
/// `.probe-<pid>-<32 hex>` with an optional `-renamed` for a writability probe.
fn staging_pid(name: &str) -> Option<u32> {
    let (rest, probe) = match name.strip_prefix(".probe-") {
        Some(rest) => (rest, true),
        None => (name.strip_prefix(".stage-")?, false),
    };
    let (pid, tail) = rest.split_once('-')?;
    let hex = tail
        .strip_suffix("-renamed")
        .filter(|_| probe)
        .unwrap_or(tail);
    let hex_name = hex.len() == 32 && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
    (hex_name && pid.bytes().all(|b| b.is_ascii_digit()))
        .then(|| pid.parse().ok())
        .flatten()
}

/// Remove staging files a killed or stuck-exit helper left behind. Runs under the held
/// lock, so no other helper is mid-publish and every name from another pid is stale. The
/// directory is private to this uid; an entry that is not a regular file (a symlink
/// included, never followed) is left alone. Best effort: a leftover is only clutter.
fn remove_stale_staging(dir: &OwnedFd) {
    let names = Dir::read_from(dir)
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
        .filter_map(|entry| entry.file_name().to_str().ok().map(str::to_owned))
        .filter(|name| staging_pid(name).is_some_and(|pid| pid != std::process::id()))
        .collect::<Vec<_>>();
    for name in names {
        let regular = statat(dir, &name, AtFlags::SYMLINK_NOFOLLOW)
            .is_ok_and(|stat| FileType::from_raw_mode(stat.st_mode) == FileType::RegularFile);
        if regular {
            let _ = unlinkat(dir, &name, AtFlags::empty());
        }
    }
}

/// Inspect the real destination without following a symlink.
fn destination_identity(dir: &OwnedFd, name: &str) -> Result<Option<String>, String> {
    match statat(dir, name, AtFlags::SYMLINK_NOFOLLOW) {
        Ok(stat) if FileType::from_raw_mode(stat.st_mode) == FileType::RegularFile => {
            Ok(Some(format!("{}:{}", stat.st_dev, stat.st_ino)))
        }
        Ok(_) => Err("not a regular file".into()),
        Err(Errno::NOENT) => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

fn unreadable_record_message(path: &Path, cause: &str) -> String {
    format!(
        "Refusing physical input: the release-debt record '{}' cannot be read safely ({cause}), so held inputs are unknown. Stop all helpers using this journal, release any held inputs on the original desktop and verify they stay up, then remove only '{}' to clear the record. Do not remove the lock file.",
        path.display(),
        path.display()
    )
}

fn is_clean_absolute(path: &Path) -> bool {
    path.is_absolute()
        && !path
            .components()
            .any(|component| matches!(component, Component::ParentDir))
}

fn open_anchor_dir(path: &Path, uid: u32, strict_private: bool) -> Result<OwnedFd, String> {
    if !is_clean_absolute(path) {
        return Err(format!("'{}' is not a clean absolute path", path.display()));
    }
    let flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
    let open_error = |err| format!("cannot open '{}': {err}", path.display());
    let mut fd = openat(CWD, "/", flags, Mode::empty()).map_err(open_error)?;
    for part in path.components() {
        if let Component::Normal(name) = part {
            let stat = fstat(&fd).map_err(open_error)?;
            // Linux is the shipped runtime. Headless macOS tests can run under
            // a shared scratch mount, while still validating the journal itself.
            if cfg!(target_os = "linux")
                && !trusted_ancestor(stat.st_uid, uid, Mode::from_raw_mode(stat.st_mode))
            {
                return Err(format!("unsafe ancestor of '{}'", path.display()));
            }
            fd = openat(&fd, name, flags, Mode::empty()).map_err(open_error)?;
        }
    }
    validate_dir_fd(&fd, path, uid, strict_private)?;
    Ok(fd)
}

fn trusted_ancestor(owner: u32, uid: u32, mode: Mode) -> bool {
    (owner == 0 || owner == uid)
        && (!mode.intersects(Mode::WGRP | Mode::WOTH) || mode.contains(Mode::SVTX))
}

fn descend_dir(
    parent_fd: &OwnedFd,
    name: &str,
    full_path: &Path,
    uid: u32,
    strict_leaf: bool,
) -> Result<OwnedFd, String> {
    let created = match mkdirat(parent_fd, name, Mode::RWXU) {
        Ok(()) => true,
        Err(err) if err == Errno::EXIST => false,
        Err(err) => return Err(format!("cannot create '{}': {err}", full_path.display())),
    };
    let fd = openat(
        parent_fd,
        name,
        OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::empty(),
    )
    .map_err(|err| format!("cannot open '{}': {err}", full_path.display()))?;
    if created {
        fchmod(&fd, Mode::RWXU)
            .map_err(|err| format!("cannot chmod '{}': {err}", full_path.display()))?;
    }
    validate_dir_fd(&fd, full_path, uid, strict_leaf)?;
    Ok(fd)
}

fn validate_dir_fd(
    fd: &OwnedFd,
    path: &Path,
    uid: u32,
    strict_private: bool,
) -> Result<(), String> {
    let stat = fstat(fd).map_err(|err| format!("cannot stat '{}': {err}", path.display()))?;
    if FileType::from_raw_mode(stat.st_mode) != FileType::Directory {
        return Err(format!("'{}' is not a directory", path.display()));
    }
    if stat.st_uid != uid {
        return Err(format!(
            "'{}' is owned by uid {}, expected {uid}",
            path.display(),
            stat.st_uid
        ));
    }
    let mode = Mode::from_raw_mode(stat.st_mode);
    if strict_private {
        if mode != Mode::RWXU {
            return Err(format!(
                "'{}' has mode {:04o}, expected 0700",
                path.display(),
                mode.bits()
            ));
        }
    } else if mode.intersects(Mode::WGRP | Mode::WOTH) {
        return Err(format!(
            "'{}' is group- or world-writable ({:04o})",
            path.display(),
            mode.bits()
        ));
    }
    Ok(())
}

fn acquire_lock(
    dir_fd: &OwnedFd,
    name: &str,
    lock_path: &Path,
    contended: &mut bool,
) -> Result<OwnedFd, String> {
    let uid = geteuid().as_raw();
    let (fd, created) = match openat(
        dir_fd,
        name,
        OFlags::RDWR | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::RUSR | Mode::WUSR,
    ) {
        Ok(fd) => (fd, true),
        Err(err) if err == Errno::EXIST => {
            let fd = openat(
                dir_fd,
                name,
                OFlags::RDWR | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
                Mode::empty(),
            )
            .map_err(|open_err| {
                format!("cannot open lock '{}': {open_err}", lock_path.display())
            })?;
            (fd, false)
        }
        Err(err) => {
            return Err(format!(
                "cannot create lock '{}': {err}",
                lock_path.display()
            ))
        }
    };
    if created {
        fchmod(&fd, Mode::RUSR | Mode::WUSR)
            .map_err(|err| format!("cannot chmod lock '{}': {err}", lock_path.display()))?;
    }
    let stat =
        fstat(&fd).map_err(|err| format!("cannot stat lock '{}': {err}", lock_path.display()))?;
    if FileType::from_raw_mode(stat.st_mode) != FileType::RegularFile {
        return Err(format!(
            "lock '{}' is not a regular file",
            lock_path.display()
        ));
    }
    if stat.st_uid != uid {
        return Err(format!(
            "lock '{}' is owned by uid {}, expected {uid}",
            lock_path.display(),
            stat.st_uid
        ));
    }
    let mode = Mode::from_raw_mode(stat.st_mode);
    if mode != (Mode::RUSR | Mode::WUSR) {
        return Err(format!(
            "lock '{}' has mode {:04o}, expected 0600",
            lock_path.display(),
            mode.bits()
        ));
    }

    flock(&fd, FlockOperation::NonBlockingLockExclusive).map_err(|err| {
        *contended = err == Errno::AGAIN;
        format!(
            "cannot acquire release-debt lock '{}': {err}",
            lock_path.display()
        )
    })?;
    Ok(fd)
}

/// Read a server-keyed record, or the legacy record. The marker at the legacy path
/// stands for "no legacy debt"; anywhere else it is invalid.
fn read_existing_record(
    dir_fd: &OwnedFd,
    record_name: &str,
) -> Result<Option<(Record, Vec<u8>)>, String> {
    let Some(bytes) = read_private_file(dir_fd, record_name)? else {
        return Ok(None);
    };
    if record_name == RECORD && bytes == MARKER {
        return Ok(None);
    }
    parse_record(&bytes).map(|record| Some((record, bytes)))
}

/// Read a bounded, private, regular file without following a symlink.
fn read_private_file(dir_fd: &OwnedFd, record_name: &str) -> Result<Option<Vec<u8>>, String> {
    let fd = match openat(
        dir_fd,
        record_name,
        OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
        Mode::empty(),
    ) {
        Ok(fd) => fd,
        Err(err) if err == Errno::NOENT => return Ok(None),
        Err(err) => return Err(err.to_string()),
    };
    let stat = fstat(&fd).map_err(|err| err.to_string())?;
    if FileType::from_raw_mode(stat.st_mode) != FileType::RegularFile {
        return Err("not a regular file".into());
    }
    let uid = geteuid().as_raw();
    if stat.st_uid != uid {
        return Err(format!("owned by uid {}, expected {uid}", stat.st_uid));
    }
    let mode = Mode::from_raw_mode(stat.st_mode);
    if mode != (Mode::RUSR | Mode::WUSR) {
        return Err(format!("mode {:04o}, expected 0600", mode.bits()));
    }
    if u64::try_from(stat.st_size).map_or(true, |size| size > MAX_RECORD_BYTES as u64) {
        return Err(format!("exceeds {MAX_RECORD_BYTES} bytes"));
    }
    let mut bytes = Vec::new();
    File::from(fd)
        .take(MAX_RECORD_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|err| err.to_string())?;
    if bytes.len() > MAX_RECORD_BYTES {
        return Err(format!("exceeds {MAX_RECORD_BYTES} bytes"));
    }
    Ok(Some(bytes))
}

/// Accept only a non-empty, duplicate-free version 1 record. Older helpers apply exactly
/// this check, so anything it rejects makes them refuse input.
fn parse_record(bytes: &[u8]) -> Result<Record, String> {
    let record: Record = serde_json::from_slice(bytes).map_err(|err| err.to_string())?;
    if record.version != 1
        || record.releases.is_empty()
        || record.releases.iter().enumerate().any(|(i, entry)| {
            !entry.valid()
                || record.releases[..i]
                    .iter()
                    .any(|prev| prev.same_input(*entry))
        })
    {
        return Err("invalid release-debt record".into());
    }
    Ok(record)
}

fn sync_dir(dir: &OwnedFd) -> io::Result<()> {
    fsync(dir).map_err(io::Error::from)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::{symlink, PermissionsExt};

    fn select(journal: &mut Journal, binding: &Binding) -> Result<(), String> {
        let mut contended = false;
        let result = journal.select_server(binding, &mut contended);
        assert!(!contended || result.is_err());
        result
    }

    fn binding(server_id: &str) -> Binding {
        Binding {
            server_id: server_id.into(),
            session_id: Some("session".into()),
            boot_id: "boot".into(),
        }
    }

    const OWED: Owed = Owed {
        event: super::super::KEY_RELEASE_EVENT,
        detail: 37,
        ambiguous: true,
    };

    /// Point the cross-home lock at a private temporary runtime directory.
    fn with_runtime_root<T>(root: Option<&Path>, body: impl FnOnce() -> T) -> T {
        RUNTIME_ROOT.with(|slot| *slot.borrow_mut() = root.map(Path::to_path_buf));
        let result = body();
        RUNTIME_ROOT.with(|slot| *slot.borrow_mut() = None);
        result
    }

    #[test]
    fn marker_keeps_version_1_readers_refusing_while_server_debt_exists() {
        // Older helpers parse the legacy path with exactly `parse_record`.
        assert!(parse_record(MARKER).is_err());
        let home = tempfile::tempdir().unwrap();
        let legacy = home.path().join(DIR).join(RECORD);
        let (a, b) = (binding("server-a"), binding("server-b"));
        let mut journal = Journal::open(home.path()).unwrap();
        select(&mut journal, &a).unwrap();
        assert!(!legacy.exists());
        journal.sync(&a, vec![OWED]).unwrap();
        assert_eq!(fs::read(&legacy).unwrap(), MARKER);
        assert_eq!(
            fs::metadata(&legacy).unwrap().permissions().mode() & 0o777,
            0o600
        );
        drop(journal);
        // The marker is not legacy debt: a helper on another server proceeds.
        let mut other = Journal::open(home.path()).unwrap();
        other.require_fresh().unwrap();
        select(&mut other, &b).unwrap();
        other.sync(&b, vec![OWED]).unwrap();
        other.sync(&b, vec![]).unwrap();
        // Server A's record still needs the marker, and a fresh helper refuses it.
        assert_eq!(fs::read(&legacy).unwrap(), MARKER);
        drop(other);
        let mut fresh = Journal::open(home.path()).unwrap();
        assert!(select(&mut fresh, &a)
            .unwrap_err()
            .contains("Manual recovery required"));
        // Manual recovery removes A's record; the next open drops the unused marker.
        fs::remove_file(&fresh.path).unwrap();
        drop(fresh);
        let mut owner = Journal::open(home.path()).unwrap();
        assert!(!legacy.exists());
        select(&mut owner, &a).unwrap();
        owner.sync(&a, vec![OWED]).unwrap();
        assert_eq!(fs::read(&legacy).unwrap(), MARKER);
        owner.sync(&a, vec![]).unwrap();
        assert!(!legacy.exists());
    }

    #[test]
    fn open_drops_only_an_unused_marker() {
        let home = tempfile::tempdir().unwrap();
        drop(Journal::open(home.path()).unwrap());
        let dir = home.path().join(DIR);
        let legacy = dir.join(RECORD);
        let write_marker = || {
            fs::write(&legacy, MARKER).unwrap();
            fs::set_permissions(&legacy, fs::Permissions::from_mode(0o600)).unwrap();
        };
        // A crash between publishing the marker and the first record leaves it unused.
        write_marker();
        drop(Journal::open(home.path()).unwrap());
        assert!(!legacy.exists());
        // Any entry named like a server record keeps it, even one this helper cannot parse.
        write_marker();
        fs::write(dir.join("server-x.json"), b"junk").unwrap();
        for failure in [1, 2] {
            FAIL_MARKER_SCAN.with(|fail| fail.set(failure));
            drop(Journal::open(home.path()).unwrap());
            FAIL_MARKER_SCAN.with(|fail| fail.set(0));
            assert_eq!(fs::read(&legacy).unwrap(), MARKER);
        }
        drop(Journal::open(home.path()).unwrap());
        assert_eq!(fs::read(&legacy).unwrap(), MARKER);
        fs::remove_file(dir.join("server-x.json")).unwrap();
        // A marker in a server slot is not a record.
        let mut journal = Journal::open(home.path()).unwrap();
        let key = URL_SAFE_NO_PAD.encode(b"server");
        let slot = dir.join(format!("{SERVER_PREFIX}{key}{SERVER_SUFFIX}"));
        fs::write(&slot, MARKER).unwrap();
        fs::set_permissions(&slot, fs::Permissions::from_mode(0o600)).unwrap();
        assert!(select(&mut journal, &binding("server"))
            .unwrap_err()
            .contains("cannot be read safely"));
    }

    #[test]
    fn marker_never_replaces_a_legacy_record() {
        let home = tempfile::tempdir().unwrap();
        let mut journal = Journal::open(home.path()).unwrap();
        let a = binding("a");
        select(&mut journal, &a).unwrap();
        let legacy = home.path().join(DIR).join(RECORD);
        // Only an out-of-lock writer can do this; the marker refuses to overwrite it.
        fs::write(&legacy, b"{}").unwrap();
        fs::set_permissions(&legacy, fs::Permissions::from_mode(0o600)).unwrap();
        assert!(journal
            .sync(&a, vec![OWED])
            .unwrap_err()
            .contains("legacy record"));
        assert_eq!(fs::read(&legacy).unwrap(), b"{}");
        assert!(!journal.path.exists());
        fs::remove_file(&legacy).unwrap();
        symlink("elsewhere", &legacy).unwrap();
        assert!(journal.sync(&a, vec![OWED]).is_err());
        assert!(!journal.path.exists());
    }

    #[test]
    fn server_lock_serializes_one_server_across_homes() {
        let runtime = tempfile::tempdir().unwrap();
        let (home_a, home_b) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let missing = runtime.path().join("late-runtime");
        with_runtime_root(Some(&missing), || {
            let mut first = Journal::open(home_a.path()).unwrap();
            assert!(select(&mut first, &binding("x")).is_err());
            fs::create_dir(&missing).unwrap();
            fs::set_permissions(&missing, fs::Permissions::from_mode(0o700)).unwrap();
            let mut second = Journal::open(home_b.path()).unwrap();
            select(&mut second, &binding("x")).unwrap();
            let mut contended = false;
            assert!(first.select_server(&binding("x"), &mut contended).is_err());
            assert!(contended);
        });
        fs::set_permissions(runtime.path(), fs::Permissions::from_mode(0o700)).unwrap();
        with_runtime_root(Some(runtime.path()), || {
            let mut first = Journal::open(home_a.path()).unwrap();
            select(&mut first, &binding("x")).unwrap();
            let mut second = Journal::open(home_b.path()).unwrap();
            let mut contended = false;
            let error = second
                .select_server(&binding("x"), &mut contended)
                .unwrap_err();
            assert!(contended, "{error}");
            assert!(
                error.contains("cannot acquire release-debt lock"),
                "{error}"
            );
            // Another server is independent of the held lock.
            select(&mut second, &binding("y")).unwrap();
            drop(second);
            drop(first);
            let mut again = Journal::open(home_b.path()).unwrap();
            select(&mut again, &binding("x")).unwrap();
        });
        let dir = runtime.path().join(DIR);
        assert_eq!(
            fs::metadata(&dir).unwrap().permissions().mode() & 0o777,
            0o700
        );
        assert!(dir
            .join(format!(
                "{SERVER_PREFIX}{}.lock",
                URL_SAFE_NO_PAD.encode(b"x")
            ))
            .is_file());
    }

    #[test]
    fn server_lock_fails_closed_on_an_unsafe_runtime_dir_only() {
        let runtime = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let missing = runtime.path().join("missing");
        with_runtime_root(Some(&missing), || {
            let mut journal = Journal::open(home.path()).unwrap();
            assert!(select(&mut journal, &binding("x")).is_err());
        });
        assert!(!missing.exists());
        fs::set_permissions(runtime.path(), fs::Permissions::from_mode(0o755)).unwrap();
        with_runtime_root(Some(runtime.path()), || {
            let mut journal = Journal::open(home.path()).unwrap();
            let mut contended = false;
            let error = journal
                .select_server(&binding("x"), &mut contended)
                .unwrap_err();
            assert!(!contended && error.contains("0700"), "{error}");
        });
        fs::set_permissions(runtime.path(), fs::Permissions::from_mode(0o700)).unwrap();
        symlink("elsewhere", runtime.path().join(DIR)).unwrap();
        with_runtime_root(Some(runtime.path()), || {
            let mut journal = Journal::open(home.path()).unwrap();
            assert!(select(&mut journal, &binding("x")).is_err());
        });
    }

    #[test]
    fn server_slots_keep_foreign_debt_unchanged() {
        let home = tempfile::tempdir().unwrap();
        let a = Binding {
            server_id: "server-a".into(),
            session_id: Some("session".into()),
            boot_id: "boot".into(),
        };
        let b = Binding {
            server_id: "server-b".into(),
            ..a.clone()
        };
        let owed = Owed {
            event: super::super::KEY_RELEASE_EVENT,
            detail: 37,
            ambiguous: true,
        };
        let mut journal = Journal::open(home.path()).unwrap();
        select(&mut journal, &a).unwrap();
        journal.sync(&a, vec![owed]).unwrap();
        let a_path = journal.path.clone();
        let bytes = fs::read(&a_path).unwrap();
        drop(journal);
        let mut journal = Journal::open(home.path()).unwrap();
        select(&mut journal, &b).unwrap();
        journal.sync(&b, vec![owed]).unwrap();
        assert_eq!(fs::read(&a_path).unwrap(), bytes);
        assert!(journal.sync(&a, vec![]).is_err());
        assert_eq!(fs::read(&a_path).unwrap(), bytes);
        drop(journal);
        let mut journal = Journal::open(home.path()).unwrap();
        assert!(select(&mut journal, &a)
            .unwrap_err()
            .contains("Manual recovery required"));
        drop(journal);
        let mut journal = Journal::open(home.path()).unwrap();
        let changed_session = Binding {
            session_id: Some("other".into()),
            ..a.clone()
        };
        assert!(select(&mut journal, &changed_session).is_err());
        assert_eq!(fs::read(&a_path).unwrap(), bytes);
    }

    #[test]
    fn legacy_debt_blocks_server_selection() {
        let home = tempfile::tempdir().unwrap();
        let binding = Binding {
            server_id: "server".into(),
            session_id: Some("session".into()),
            boot_id: "boot".into(),
        };
        let mut journal = Journal::open(home.path()).unwrap();
        journal
            .sync(
                &binding,
                vec![Owed {
                    event: super::super::KEY_RELEASE_EVENT,
                    detail: 37,
                    ambiguous: true,
                }],
            )
            .unwrap();
        let path = journal.path.clone();
        let bytes = fs::read(&path).unwrap();
        assert!(select(&mut journal, &binding).is_err());
        assert_eq!(fs::read(path).unwrap(), bytes);
    }

    #[test]
    fn publish_preserves_unexpected_destination_before_reservation_and_clear() {
        let home = tempfile::tempdir().unwrap();
        let mut journal = Journal::open(home.path()).unwrap();
        let binding = Binding {
            server_id: "server".into(),
            session_id: Some("session".into()),
            boot_id: "boot".into(),
        };
        let owed = Owed {
            event: super::super::KEY_RELEASE_EVENT,
            detail: 37,
            ambiguous: true,
        };
        let path = home.path().join(DIR).join(RECORD);
        let replacement = b"{\"unexpected\":true}";
        fs::write(&path, replacement).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        assert!(journal.sync(&binding, vec![owed]).is_err());
        assert_eq!(fs::read(&path).unwrap(), replacement);
        fs::remove_file(&path).unwrap();
        journal.sync(&binding, vec![owed]).unwrap();
        let bytes = fs::read(&path).unwrap();
        let other = home.path().join(DIR).join("other");
        fs::write(&other, &bytes).unwrap();
        fs::set_permissions(&other, fs::Permissions::from_mode(0o600)).unwrap();
        fs::rename(other, &path).unwrap();
        assert!(journal.sync(&binding, vec![]).is_err());
        assert_eq!(fs::read(&path).unwrap(), bytes);
    }

    #[test]
    fn same_inode_semantically_equal_byte_change_is_refused() {
        use std::io::Write;
        let home = tempfile::tempdir().unwrap();
        let mut journal = Journal::open(home.path()).unwrap();
        let binding = Binding {
            server_id: "server".into(),
            session_id: Some("session".into()),
            boot_id: "boot".into(),
        };
        journal
            .sync(
                &binding,
                vec![Owed {
                    event: super::super::KEY_RELEASE_EVENT,
                    detail: 37,
                    ambiguous: true,
                }],
            )
            .unwrap();
        let path = home.path().join(DIR).join(RECORD);
        std::fs::OpenOptions::new()
            .append(true)
            .open(path)
            .unwrap()
            .write_all(b" ")
            .unwrap();
        assert!(journal.probe_writable().is_err());
    }

    #[test]
    fn identical_replacement_of_loaded_record_is_refused() {
        let home = tempfile::tempdir().unwrap();
        let mut journal = Journal::open(home.path()).unwrap();
        let binding = Binding {
            server_id: "server".into(),
            session_id: Some("session".into()),
            boot_id: "boot".into(),
        };
        journal
            .sync(
                &binding,
                vec![Owed {
                    event: super::super::KEY_RELEASE_EVENT,
                    detail: 37,
                    ambiguous: true,
                }],
            )
            .unwrap();
        let dir = home.path().join(DIR);
        let replacement = dir.join("replacement");
        fs::write(&replacement, fs::read(dir.join(RECORD)).unwrap()).unwrap();
        fs::set_permissions(&replacement, fs::Permissions::from_mode(0o600)).unwrap();
        fs::rename(replacement, dir.join(RECORD)).unwrap();
        assert!(journal
            .probe_writable()
            .unwrap_err()
            .contains("record changed"));
    }

    #[test]
    fn foreign_binding_never_overwrites_or_clears_record() {
        let home = tempfile::tempdir().unwrap();
        let owner = Binding {
            server_id: "a".into(),
            session_id: Some("s".into()),
            boot_id: "b".into(),
        };
        let mut journal = Journal::open(home.path()).unwrap();
        let owed = Owed {
            event: super::super::KEY_RELEASE_EVENT,
            detail: 37,
            ambiguous: false,
        };
        journal.sync(&owner, vec![owed]).unwrap();
        let record = journal.path.clone();
        drop(journal);
        let mut reader = Journal::open(home.path()).unwrap();
        let original = fs::read(&record).unwrap();
        for different in [
            Binding {
                server_id: "other".into(),
                ..owner.clone()
            },
            Binding {
                session_id: None,
                ..owner.clone()
            },
            Binding {
                boot_id: "other".into(),
                ..owner.clone()
            },
        ] {
            let error = reader.sync(&different, Vec::new()).unwrap_err();
            assert!(
                error.contains("keycode 37") && error.contains("remove"),
                "{error}"
            );
            assert_eq!(fs::read(&record).unwrap(), original);
        }
        reader.sync(&owner, Vec::new()).unwrap();
        assert!(!record.exists());
    }

    #[test]
    fn published_record_remains_named_after_directory_sync_failure() {
        let home = tempfile::tempdir().unwrap();
        let mut journal = Journal::open(home.path()).unwrap();
        let record = Record {
            version: 1,
            server: Binding {
                server_id: "x".into(),
                boot_id: "b".into(),
                session_id: None,
            },
            releases: vec![Owed {
                event: super::super::KEY_RELEASE_EVENT,
                detail: 37,
                ambiguous: false,
            }],
        };
        assert!(journal
            .publish_with(Some(record), |_| Err(io::Error::other("sync failed")))
            .is_err());
        assert!(journal.recovery("sync failed").contains("keycode 37"));
        assert!(journal.path.is_file());
    }

    #[test]
    fn reconnect_cannot_settle_without_a_session_id() {
        let home = tempfile::tempdir().unwrap();
        let mut journal = Journal::open(home.path()).unwrap();
        let live = Binding {
            server_id: "x".into(),
            boot_id: "b".into(),
            session_id: None,
        };
        journal
            .sync(
                &live,
                vec![Owed {
                    event: super::super::KEY_RELEASE_EVENT,
                    detail: 37,
                    ambiguous: false,
                }],
            )
            .unwrap();
        assert!(journal
            .bind_for_reconnect(&live)
            .unwrap_err()
            .contains("keycode 37"));
        assert_eq!(journal.releases().len(), 1);
    }

    #[test]
    fn rejects_untrusted_ancestor_modes() {
        assert!(!trusted_ancestor(1000, 1000, Mode::from_raw_mode(0o777)));
        assert!(!trusted_ancestor(1000, 1000, Mode::from_raw_mode(0o775)));
        assert!(!trusted_ancestor(1001, 1000, Mode::from_raw_mode(0o755)));
        assert!(trusted_ancestor(0, 1000, Mode::from_raw_mode(0o1777)));
        assert!(trusted_ancestor(1000, 1000, Mode::from_raw_mode(0o700)));
    }

    #[test]
    fn unsafe_directory_and_record_paths_fail_closed() {
        let home = tempfile::tempdir().unwrap();
        let dir = home.path().join(DIR);
        fs::create_dir(&dir).unwrap();
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(Journal::open(home.path()).unwrap_err().contains("0700"));
        fs::remove_dir(&dir).unwrap();
        symlink(home.path(), &dir).unwrap();
        assert!(Journal::open(home.path()).is_err());
        fs::remove_file(&dir).unwrap();
        drop(Journal::open(home.path()).unwrap());
        let path = dir.join(RECORD);
        symlink(&dir, &path).unwrap();
        assert!(Journal::open(home.path())
            .unwrap_err()
            .contains("cannot be read safely"));
        fs::remove_file(&path).unwrap();
        assert!(std::process::Command::new("/usr/bin/mkfifo")
            .arg(&path)
            .status()
            .unwrap()
            .success());
        assert!(Journal::open(home.path())
            .unwrap_err()
            .contains("not a regular file"));
        fs::remove_file(&path).unwrap();
        fs::write(&path, vec![b' '; MAX_RECORD_BYTES + 1]).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        assert!(Journal::open(home.path()).unwrap_err().contains("exceeds"));
    }

    /// Leftover staging names a killed helper (pid 1 here) and the live one (`mine`) may own.
    fn staging_names(mine: u32) -> Vec<String> {
        let hex = "0123456789abcdef0123456789abcdef";
        vec![
            format!(".probe-1-{hex}"),
            format!(".probe-1-{hex}-renamed"),
            format!(".stage-1-{hex}"),
            format!(".stage-{mine}-{hex}"),
        ]
    }

    #[test]
    fn open_removes_staging_files_left_by_another_pid_only() {
        let home = tempfile::tempdir().unwrap();
        drop(Journal::open(home.path()).unwrap());
        let dir = home.path().join(DIR);
        let mine = std::process::id();
        for name in staging_names(mine) {
            fs::write(dir.join(&name), b"x").unwrap();
        }
        // Lookalikes the journal never writes stay: other names, a non-hex suffix, a
        // symlink and a directory.
        let others = [
            ".stage-1-nothex".to_owned(),
            ".probe-x-0123456789abcdef0123456789abcdef".to_owned(),
            ".stage-1-0123456789abcdef0123456789abcdef-renamed".to_owned(),
            ".probe-1-0123456789abcdef0123456789abcdef-other".to_owned(),
            ".stage-abc".to_owned(),
            ".stage-99999999999-0123456789abcdef0123456789abcdef".to_owned(),
            "release-debt.json.bak".to_owned(),
        ];
        for name in &others {
            fs::write(dir.join(name), b"x").unwrap();
        }
        symlink(
            "elsewhere",
            dir.join(".stage-2-0123456789abcdef0123456789abcdef"),
        )
        .unwrap();
        fs::create_dir(dir.join(".stage-3-0123456789abcdef0123456789abcdef")).unwrap();
        drop(Journal::open(home.path()).unwrap());
        let mut left = fs::read_dir(&dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect::<Vec<_>>();
        left.sort();
        let mut expected = others.to_vec();
        expected.extend([
            LOCK.to_owned(),
            format!(".stage-{mine}-0123456789abcdef0123456789abcdef"),
            ".stage-2-0123456789abcdef0123456789abcdef".to_owned(),
            ".stage-3-0123456789abcdef0123456789abcdef".to_owned(),
        ]);
        expected.sort();
        assert_eq!(left, expected);
    }

    #[test]
    fn a_contended_open_leaves_another_helpers_staging_files_alone() {
        let home = tempfile::tempdir().unwrap();
        let holder = Journal::open(home.path()).unwrap();
        let name = ".stage-1-0123456789abcdef0123456789abcdef";
        let path = home.path().join(DIR).join(name);
        fs::write(&path, b"x").unwrap();
        assert!(Journal::open(home.path()).is_err());
        assert!(path.exists());
        drop(holder);
    }
}
