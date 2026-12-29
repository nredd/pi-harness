//! Private, atomic journal for XTEST releases. A single slot per home serializes
//! even different DISPLAY aliases of the same server.

use std::collections::hash_map::RandomState;
use std::fs::File;
use std::hash::{BuildHasher, Hasher};
use std::io::{self, Read, Write};
use std::os::fd::OwnedFd;
use std::path::{Component, Path, PathBuf};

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
const MAX_RECORD_BYTES: usize = 64 * 1024;
const MAX_BOOT_ID_BYTES: usize = 128;

#[cfg(test)]
thread_local! {
    pub(super) static PROBE_HOOK: std::cell::RefCell<Option<Box<dyn Fn()>>> = std::cell::RefCell::new(None);
    pub(super) static PROBE_WRITE_LIMIT: std::cell::Cell<Option<usize>> = const { std::cell::Cell::new(None) };
    pub(super) static SYNC_HOOK: std::cell::RefCell<Option<Box<dyn Fn()>>> = std::cell::RefCell::new(None);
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

/// Exclusive hold on the slot. Closing the descriptor alone may not end it: a process that another
/// thread is starting has a copy until it execs, and any copy keeps a `flock`.
#[derive(Debug)]
struct SlotLock(OwnedFd);

impl Drop for SlotLock {
    fn drop(&mut self) {
        let _ = flock(&self.0, FlockOperation::Unlock);
    }
}

/// Private slot, exclusively locked until close. Never unlink the lock file.
#[derive(Debug)]
pub(super) struct Journal {
    dir: OwnedFd,
    _lock: SlotLock,
    path: PathBuf,
    record: Option<Record>,
    bytes: Option<Vec<u8>>,
    identity: Option<String>,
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
        let lock = acquire_lock(&dir, &lock_path, contended)?;
        remove_stale_staging(&dir);
        let path = dir_path.join(RECORD);
        let (record, bytes) = match read_existing_record(&dir, RECORD)? {
            Some((record, bytes)) => (Some(record), Some(bytes)),
            None => (None, None),
        };
        let identity = destination_identity(&dir)?;
        Ok(Self {
            dir,
            _lock: lock,
            path,
            record,
            bytes,
            identity,
        })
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
        let identity = destination_identity(&self.dir)
            .map_err(|cause| unreadable_record_message(&self.path, &cause))?;
        let current = read_existing_record(&self.dir, RECORD)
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
            match unlinkat(&self.dir, RECORD, AtFlags::empty()) {
                Ok(()) | Err(Errno::NOENT) => {}
                Err(err) => return Err(err.into()),
            }
            sync(&self.dir)?;
            self.record = None;
            self.bytes = None;
            self.identity = None;
            return Ok(());
        };
        let bytes = serde_json::to_vec(record).map_err(io::Error::other)?;
        if bytes.len() > MAX_RECORD_BYTES {
            return Err(io::Error::other(
                "release-debt record exceeded its size limit",
            ));
        }
        let stage = format!(".stage-{}-{}", std::process::id(), random_hex_128());
        let fd = openat(
            &self.dir,
            &stage,
            OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::RUSR | Mode::WUSR,
        )?;
        let result = (|| {
            fchmod(&fd, Mode::RUSR | Mode::WUSR)?;
            let mut file = File::from(fd);
            file.write_all(&bytes)?;
            file.sync_all()?;
            self.validate_destination().map_err(io::Error::other)?;
            renameat(&self.dir, &stage, &self.dir, RECORD).map_err(io::Error::from)
        })();
        if let Err(err) = result {
            let _ = unlinkat(&self.dir, &stage, AtFlags::empty());
            return Err(err);
        }
        // Rename already published the record. Keep it for recovery even if
        // the directory sync fails; callers must still refuse the press.
        self.record = next;
        self.bytes = Some(bytes);
        self.identity = destination_identity(&self.dir).map_err(io::Error::other)?;
        sync(&self.dir)
    }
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
fn destination_identity(dir: &OwnedFd) -> Result<Option<String>, String> {
    match statat(dir, RECORD, AtFlags::SYMLINK_NOFOLLOW) {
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
    lock_path: &Path,
    contended: &mut bool,
) -> Result<SlotLock, String> {
    let uid = geteuid().as_raw();
    let (fd, created) = match openat(
        dir_fd,
        LOCK,
        OFlags::RDWR | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::RUSR | Mode::WUSR,
    ) {
        Ok(fd) => (fd, true),
        Err(err) if err == Errno::EXIST => {
            let fd = openat(
                dir_fd,
                LOCK,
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
    Ok(SlotLock(fd))
}

fn read_existing_record(
    dir_fd: &OwnedFd,
    record_name: &str,
) -> Result<Option<(Record, Vec<u8>)>, String> {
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

    let record: Record = serde_json::from_slice(&bytes).map_err(|err| err.to_string())?;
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
    Ok(Some((record, bytes)))
}

fn sync_dir(dir: &OwnedFd) -> io::Result<()> {
    fsync(dir).map_err(io::Error::from)
}

/// A journal home at mode 0700. The journal refuses a group-writable one, which a umask of 002
/// would give a plain temporary directory.
#[cfg(test)]
pub(super) fn private_home() -> tempfile::TempDir {
    use std::os::unix::fs::PermissionsExt;
    tempfile::Builder::new()
        .permissions(std::fs::Permissions::from_mode(0o700))
        .tempdir()
        .unwrap()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::{symlink, PermissionsExt};

    #[test]
    fn publish_preserves_unexpected_destination_before_reservation_and_clear() {
        let home = private_home();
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
        let home = private_home();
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
        let home = private_home();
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
        let home = private_home();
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
        let home = private_home();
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
        let home = private_home();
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
        let home = private_home();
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
        let home = private_home();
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
    fn a_closed_journal_frees_the_slot_while_a_starting_process_has_its_lock_open() {
        let home = private_home();
        let journal = Journal::open(home.path()).unwrap();
        // A process that another thread is starting has this copy until it execs.
        let copy = journal._lock.0.try_clone().unwrap();
        drop(journal);
        Journal::open(home.path()).unwrap();
        drop(copy);
    }

    #[test]
    fn a_contended_open_leaves_another_helpers_staging_files_alone() {
        let home = private_home();
        let holder = Journal::open(home.path()).unwrap();
        let name = ".stage-1-0123456789abcdef0123456789abcdef";
        let path = home.path().join(DIR).join(name);
        fs::write(&path, b"x").unwrap();
        assert!(Journal::open(home.path()).is_err());
        assert!(path.exists());
        drop(holder);
    }

    #[test]
    fn read_boot_id_from_validates_file_type_size_and_utf8() {
        let proc_root = tempfile::tempdir().unwrap();
        assert!(read_boot_id_from(proc_root.path())
            .unwrap_err()
            .contains("cannot open"));

        let dir = proc_root.path().join("sys/kernel/random");
        fs::create_dir_all(&dir).unwrap();
        let boot_id = dir.join("boot_id");

        fs::create_dir(&boot_id).unwrap();
        assert!(read_boot_id_from(proc_root.path())
            .unwrap_err()
            .contains("not a regular file"));
        fs::remove_dir(&boot_id).unwrap();

        let real = proc_root.path().join("real");
        fs::write(&real, b"01234567-89ab-cdef-0123-456789abcdef\n").unwrap();
        symlink(&real, &boot_id).unwrap();
        assert!(read_boot_id_from(proc_root.path())
            .unwrap_err()
            .contains("cannot open"));
        fs::remove_file(&boot_id).unwrap();

        fs::write(&boot_id, vec![b'a'; MAX_BOOT_ID_BYTES + 1]).unwrap();
        assert!(read_boot_id_from(proc_root.path())
            .unwrap_err()
            .contains("exceeds"));

        fs::write(&boot_id, [0xff, 0xfe]).unwrap();
        assert!(read_boot_id_from(proc_root.path())
            .unwrap_err()
            .contains("not valid UTF-8"));

        for bad in ["\n", "abc def\n", "abc\x07def\n"] {
            fs::write(&boot_id, bad).unwrap();
            assert!(read_boot_id_from(proc_root.path())
                .unwrap_err()
                .contains("does not contain a boot id"));
        }

        fs::write(&boot_id, b"  01234567-89ab-cdef-0123-456789abcdef \n").unwrap();
        assert_eq!(
            read_boot_id_from(proc_root.path()).unwrap(),
            "01234567-89ab-cdef-0123-456789abcdef"
        );
    }

    #[test]
    fn clean_absolute_and_record_validation_fail_closed() {
        assert!(!is_clean_absolute(Path::new("relative/path")));
        assert!(!is_clean_absolute(Path::new("/tmp/../etc")));
        assert!(is_clean_absolute(Path::new("/tmp/x")));

        let home = private_home();
        drop(Journal::open(home.path()).unwrap());
        let dir = home.path().join(DIR);
        let path = dir.join(RECORD);

        fs::write(&path, b"{}").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
        assert!(Journal::open(home.path())
            .unwrap_err()
            .contains("mode 0644, expected 0600"));

        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        fs::write(&path, "not json").unwrap();
        assert!(Journal::open(home.path()).is_err());

        let semantic_payloads = [
            r#"{"version":2,"server":{"server_id":"server","session_id":null,"boot_id":"boot"},"releases":[{"event":3,"detail":37,"ambiguous":false}]}"#,
            r#"{"version":1,"server":{"server_id":"server","session_id":null,"boot_id":"boot"},"releases":[]}"#,
            r#"{"version":1,"server":{"server_id":"server","session_id":null,"boot_id":"boot"},"releases":[{"event":3,"detail":37,"ambiguous":false},{"event":3,"detail":37,"ambiguous":false}]}"#,
        ];
        for payload in semantic_payloads {
            fs::write(&path, payload).unwrap();
            assert!(
                Journal::open(home.path())
                    .unwrap_err()
                    .contains("invalid release-debt record"),
                "{payload}"
            );
        }
    }
}
