// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 ImgConvert contributors

//! Write-ahead journal for output writes (docs/GPUI_MACOS_LIFECYCLE_PLAN.md
//! §2.3, L5).
//!
//! An output write creates a hidden temporary file next to the output and,
//! when an existing output has to be staged aside (Windows), an
//! `imgconvert-backup-*` file. A forced quit, crash or shutdown timeout
//! between those steps leaves them behind, and in the staging case the
//! user's previous output only exists under the backup name.
//!
//! Before each of those files is created the path is appended to this
//! process's journal and synced; when the write is over a terminal record
//! follows. The journal lives in the application data directory, never in
//! the user's folders, and the user's folders are never scanned: recovery
//! only touches paths the journal names.
//!
//! The shell calls [`recover_and_install`] once at startup, after it holds
//! the single-instance marker and before any conversion: every journal it
//! finds then belongs to a process that has ended. Without an installed
//! journal (tests, the Tauri shell) recording does nothing.

use std::cell::Cell;
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufRead, BufReader, Write};
use std::marker::PhantomData;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Condvar, Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use imgconvert_platform::atomic_output;
use serde::{Deserialize, Serialize};

/// The journal directory's name under the application data directory.
pub const JOURNAL_DIR_NAME: &str = "pending-writes";

static JOURNAL: OnceLock<Journal> = OnceLock::new();
/// One recovery at a time: two would read and delete each other's carried
/// files.
static RECOVERY: Mutex<()> = Mutex::new(());
static NEXT_OP: AtomicU64 = AtomicU64::new(1);
/// Fast-path flag while startup background recovery is running.
static INIT_IN_PROGRESS: AtomicBool = AtomicBool::new(false);
static INIT_DONE: (Mutex<bool>, Condvar) = (Mutex::new(false), Condvar::new());

fn wait_for_init() {
    if !INIT_IN_PROGRESS.load(Ordering::Acquire) {
        return;
    }
    let (lock, cvar) = &INIT_DONE;
    let mut active = lock
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    while *active {
        active = cvar
            .wait(active)
            .unwrap_or_else(std::sync::PoisonError::into_inner);
    }
}

struct InitGuard;

impl Drop for InitGuard {
    fn drop(&mut self) {
        let (lock, cvar) = &INIT_DONE;
        let mut active = lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        *active = false;
        INIT_IN_PROGRESS.store(false, Ordering::Release);
        cvar.notify_all();
    }
}

thread_local! {
    /// The write in progress on this thread (writes are synchronous).
    static CURRENT: std::cell::RefCell<Option<String>> = const { std::cell::RefCell::new(None) };
    /// Set when the current write must stay unresolved.
    static RETAINED: Cell<bool> = const { Cell::new(false) };
    /// Set when the current write staged a backup; its end is then synced.
    static STAGED: Cell<bool> = const { Cell::new(false) };
}

struct Journal {
    dir: PathBuf,
    path: PathBuf,
    /// Prefix that makes op ids unique across processes and carried files.
    id: String,
    file: Mutex<File>,
}

/// Op ids are `<journal id>:<n>`, unique across every journal, so records
/// carried forward from several journals never merge.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum Record {
    /// A temporary output is about to be created.
    Tmp { op: String, path: PathBuf },
    /// `out` is about to be moved to `backup`.
    Backup {
        op: String,
        out: PathBuf,
        path: PathBuf,
    },
    /// The replacement output has been committed to `out`; any remaining
    /// `backup` must only be removed and never restored over `out`.
    Committed { op: String },
    /// The write is over; nothing of it needs recovery.
    End { op: String },
}

impl Record {
    fn op(&self) -> &str {
        match self {
            Record::Tmp { op, .. }
            | Record::Backup { op, .. }
            | Record::Committed { op }
            | Record::End { op } => op,
        }
    }
}

fn unique_suffix() -> String {
    format!(
        "{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |elapsed| elapsed.as_nanos())
    )
}

fn append(record: &Record, sync: bool) -> io::Result<()> {
    let Some(journal) = JOURNAL.get() else {
        return Ok(());
    };
    let mut line = serde_json::to_vec(record).map_err(io::Error::other)?;
    line.push(b'\n');
    let mut file = journal
        .file
        .lock()
        .map_err(|_| io::Error::other("write journal lock poisoned"))?;
    file.write_all(&line)?;
    if sync {
        file.sync_data()?;
    }
    Ok(())
}

/// One output write. Dropping it records the end of the write unless
/// [`retain_current`] was called during it.
///
/// `!Send` because active write state lives in thread-local storage.
pub(crate) struct Op {
    id: Option<String>,
    _not_send: PhantomData<*const ()>,
}

impl Op {
    /// Starts a write on this thread.
    pub(crate) fn start() -> Self {
        wait_for_init();
        let Some(journal) = JOURNAL.get() else {
            return Self {
                id: None,
                _not_send: PhantomData,
            };
        };
        let id = format!("{}:{}", journal.id, NEXT_OP.fetch_add(1, Ordering::Relaxed));
        CURRENT.with(|current| *current.borrow_mut() = Some(id.clone()));
        RETAINED.with(|retained| retained.set(false));
        STAGED.with(|staged| staged.set(false));
        Self {
            id: Some(id),
            _not_send: PhantomData,
        }
    }
}

/// Leaves the current write unresolved so the next start retries it.
pub(crate) fn retain_current() {
    RETAINED.with(|retained| retained.set(true));
}

impl Drop for Op {
    fn drop(&mut self) {
        let Some(op) = self.id.take() else {
            return;
        };
        CURRENT.with(|current| *current.borrow_mut() = None);
        let staged = STAGED.with(Cell::take);
        if !RETAINED.with(Cell::take) {
            // Unsynced unless a backup was staged: a lost end record then
            // only means recovery finds the files already gone. With a
            // backup the end is the commit marker and must not outlive a
            // rename that did not reach the disk.
            let _ = append(&Record::End { op }, staged);
        }
    }
}

fn current() -> Option<String> {
    CURRENT.with(|current| current.borrow().clone())
}

/// Records a temporary output before it is created. Best effort: an
/// unrecorded temporary can only be left behind, never lose data.
pub(crate) fn note_tmp(path: &Path) {
    if let Some(op) = current() {
        let _ = append(
            &Record::Tmp {
                op,
                path: path.to_path_buf(),
            },
            true,
        );
    }
}

/// Records that `out` is about to be staged aside as `backup`. The caller
/// must not stage when this fails: the previous output would otherwise only
/// exist under a name nothing points to.
pub(crate) fn note_backup(out: &Path, backup: &Path) -> io::Result<()> {
    let Some(op) = current() else {
        return Ok(());
    };
    append(
        &Record::Backup {
            op,
            out: out.to_path_buf(),
            path: backup.to_path_buf(),
        },
        true,
    )?;
    STAGED.with(|staged| staged.set(true));
    Ok(())
}

/// Records that the replacement output has been placed at `out`, so any
/// leftover staged backup is strictly stale cleanup and must never be restored
/// even if the user later moves or deletes `out`.
pub(crate) fn note_committed() -> io::Result<()> {
    let Some(op) = current() else {
        return Ok(());
    };
    append(&Record::Committed { op }, true)
}

/// Syncs a directory after a rename inside it (best effort; Unix only, as
/// Windows offers no directory handle to flush).
pub(crate) fn sync_dir(dir: &Path) {
    #[cfg(unix)]
    if let Ok(handle) = File::open(dir) {
        let _ = handle.sync_all();
    }
    #[cfg(not(unix))]
    let _ = dir;
}

/// What recovery did, for the diagnostic log.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct RecoveryReport {
    /// Previous outputs moved back from their backup name.
    pub restored: Vec<PathBuf>,
    /// Temporary outputs and stale backups removed.
    pub removed: Vec<PathBuf>,
    /// Operations left for a later attempt (inaccessible, unmounted, or in
    /// an unexpected state).
    pub retained: usize,
    /// Journals that could not be read completely; renamed `*.unreadable`
    /// and kept.
    pub unreadable: usize,
}

/// Recovers every journal in `dir`, then starts this process's journal there.
/// Call once, while holding the single-instance marker, before any write.
pub fn recover_and_install(dir: &Path) -> io::Result<RecoveryReport> {
    fs::create_dir_all(dir)?;
    let report = recover(dir, None);
    let id = unique_suffix();
    let path = dir.join(format!("{id}.jsonl"));
    let file = OpenOptions::new()
        .create_new(true)
        .append(true)
        .open(&path)?;
    let _ = JOURNAL.set(Journal {
        dir: dir.to_path_buf(),
        path,
        id,
        file: Mutex::new(file),
    });
    Ok(report)
}

/// Runs [`recover_and_install`] on a dedicated background thread so UI startup
/// never blocks on filesystem I/O. Any output write ([`Op::start`]) or manual
/// retry ([`retry_retained`]) automatically waits for initialization to finish
/// before touching the journal.
pub fn recover_and_install_in_background(
    dir: PathBuf,
    on_done: impl FnOnce(io::Result<RecoveryReport>) + Send + 'static,
) {
    {
        let (lock, _) = &INIT_DONE;
        let mut active = lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        *active = true;
        INIT_IN_PROGRESS.store(true, Ordering::Release);
    }
    let callback = std::sync::Arc::new(Mutex::new(Some(on_done)));
    let thread_callback = std::sync::Arc::clone(&callback);
    let spawned = std::thread::Builder::new()
        .name("imgconvert-journal-init".into())
        .spawn(move || {
            let guard = InitGuard;
            let result = recover_and_install(&dir);
            drop(guard);
            if let Some(cb) = thread_callback
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .take()
            {
                cb(result);
            }
        });
    if let Err(error) = spawned {
        drop(InitGuard);
        if let Some(cb) = callback
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take()
        {
            cb(Err(error));
        }
    }
}

/// Retries what earlier runs left unresolved, for example after the user
/// grants access to an output folder again (the Mac App Store sandbox keeps
/// no access across launches). This run's own journal is never touched.
pub fn retry_retained() -> RecoveryReport {
    wait_for_init();
    match JOURNAL.get() {
        Some(journal) => recover(&journal.dir, Some(&journal.path)),
        None => RecoveryReport::default(),
    }
}

fn recover(dir: &Path, own: Option<&Path>) -> RecoveryReport {
    let _serialized = RECOVERY
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let mut report = RecoveryReport::default();
    let Ok(entries) = fs::read_dir(dir) else {
        return report;
    };
    let mut journals: Vec<PathBuf> = entries
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "jsonl"))
        .filter(|path| Some(path.as_path()) != own)
        .collect();
    if journals.is_empty() {
        return report;
    }
    journals.sort();
    let single_journal = journals.len() == 1;
    let mut single_journal_records: Option<Vec<Record>> = None;
    let mut ops: BTreeMap<String, Vec<Record>> = BTreeMap::new();
    let mut ended = BTreeSet::new();
    let mut consumed = Vec::new();
    let mut damaged = Vec::new();
    for journal in &journals {
        let records = match read_journal(journal) {
            Ok(records) => {
                if single_journal {
                    single_journal_records = Some(records.clone());
                }
                consumed.push(journal.clone());
                records
            }
            Err(Unreadable::Missing) => continue,
            // Every readable record is still recovered; the file is kept
            // under another name for inspection instead of retried.
            Err(Unreadable::Partly(records)) => {
                damaged.push(journal.clone());
                records
            }
        };
        for record in records {
            match record {
                Record::End { op } => {
                    ended.insert(op);
                }
                record => ops.entry(record.op().to_string()).or_default().push(record),
            }
        }
    }
    let mut retained = Vec::new();
    for (op, records) in &ops {
        if ended.contains(op) {
            continue;
        }
        let mut keep = recover_op(records, &mut report);
        if !keep.is_empty() {
            report.retained += 1;
            retained.append(&mut keep);
        }
    }
    // Avoid rewriting and fsyncing disk when a single consolidated journal
    // yielded zero progress and its retained records are unchanged.
    if consumed.len() == 1
        && damaged.is_empty()
        && ended.is_empty()
        && report.restored.is_empty()
        && report.removed.is_empty()
        && single_journal_records.as_deref() == Some(retained.as_slice())
    {
        return report;
    }
    // Carry unresolved entries forward before removing the sources, so a
    // crash here loses nothing; a source that cannot be removed only
    // repeats idempotent work next time.
    if !retained.is_empty() {
        // Written under a name recovery ignores, then renamed into place.
        let name = format!("retained-{}", unique_suffix());
        let staging = dir.join(format!("{name}.partial"));
        let written = File::create(&staging).and_then(|mut file| {
            for record in &retained {
                let mut line = serde_json::to_vec(record).map_err(io::Error::other)?;
                line.push(b'\n');
                file.write_all(&line)?;
            }
            file.sync_all()
        });
        if written
            .and_then(|()| fs::rename(&staging, dir.join(format!("{name}.jsonl"))))
            .is_err()
        {
            let _ = fs::remove_file(&staging);
            return report;
        }
    }
    for journal in consumed {
        let _ = fs::remove_file(journal);
    }
    for journal in damaged {
        report.unreadable += 1;
        let _ = fs::rename(&journal, journal.with_extension("unreadable"));
    }
    sync_dir(dir);
    report
}

enum Unreadable {
    /// Gone between listing and reading.
    Missing,
    /// Not fully readable; the records before the damage.
    Partly(Vec<Record>),
}

/// Reads a journal. A torn final line (a crash mid-append) is normal; any
/// other damage marks the journal unreadable, with every parseable record
/// still returned.
fn read_journal(journal: &Path) -> Result<Vec<Record>, Unreadable> {
    let file = match File::open(journal) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Err(Unreadable::Missing),
        Err(_) => return Err(Unreadable::Partly(Vec::new())),
    };
    let mut records = Vec::new();
    let mut pending_damage = false;
    let mut damaged = false;
    for line in BufReader::new(file).split(b'\n') {
        let Ok(line) = line else {
            damaged = true;
            break;
        };
        if line.iter().all(u8::is_ascii_whitespace) {
            continue;
        }
        // A bad line followed by more lines is not a torn tail.
        damaged |= pending_damage;
        match serde_json::from_slice::<Record>(&line) {
            Ok(record) => {
                records.push(record);
                pending_damage = false;
            }
            Err(_) => pending_damage = true,
        }
    }
    if damaged {
        Err(Unreadable::Partly(records))
    } else {
        Ok(records)
    }
}

/// Resolves one interrupted write. Returns the records to keep for later.
fn recover_op(records: &[Record], report: &mut RecoveryReport) -> Vec<Record> {
    let mut keep = Vec::new();
    let committed_record = records
        .iter()
        .find(|record| matches!(record, Record::Committed { .. }));
    let committed = committed_record.is_some();
    // Use the latest Tmp record in case earlier retries recorded a collided path.
    let tmp = records.iter().rev().find_map(|record| match record {
        Record::Tmp { path, .. } => Some(path.as_path()),
        _ => None,
    });
    // Backups first: whether the new output was placed is read from the
    // committed marker or temporary file, which the second pass removes.
    let mut backup_kept = false;
    for record in records {
        if let Record::Backup { out, path, .. } = record {
            match restore_backup(out, path, tmp, committed) {
                Ok(Some(Outcome::Restored)) => report.restored.push(out.clone()),
                Ok(Some(Outcome::Removed)) => report.removed.push(path.clone()),
                Ok(None) => {}
                Err(()) => {
                    backup_kept = true;
                    keep.push(record.clone());
                }
            }
        }
    }
    if backup_kept {
        if let Some(record) = committed_record {
            keep.push(record.clone());
        }
    }
    for record in records {
        if let Record::Tmp { path, .. } = record {
            // While an uncommitted backup is unresolved its temporary file is
            // the evidence that the new output was never placed; keep both.
            if backup_kept && !committed {
                keep.push(record.clone());
                continue;
            }
            match remove_temporary(path) {
                Ok(true) => report.removed.push(path.clone()),
                Ok(false) => {}
                Err(()) => keep.push(record.clone()),
            }
        }
    }
    keep
}

enum Outcome {
    Restored,
    Removed,
}

/// Whether `path` is absent from a folder that can be inspected. An
/// unmounted volume or a folder without access is not "absent": the entry
/// is then kept.
fn absent(path: &Path) -> Result<bool, ()> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(false),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            let parent = path.parent().ok_or(())?;
            match fs::metadata(parent) {
                Ok(metadata) if metadata.is_dir() => Ok(true),
                _ => Err(()),
            }
        }
        Err(_) => Err(()),
    }
}

/// The backup holds the previous output. When `committed` is true the new
/// output already replaced `out`, so the backup is strictly stale cleanup and
/// is never restored even if `out` was later deleted by the user. Otherwise,
/// put it back when the new output never arrived and drop it when the new
/// output is in place; anything else is left alone and kept.
fn restore_backup(
    out: &Path,
    backup: &Path,
    tmp: Option<&Path>,
    committed: bool,
) -> Result<Option<Outcome>, ()> {
    if !is_named(backup, is_backup_name) {
        return Ok(None);
    }
    if committed {
        if absent(backup)? {
            return Ok(None);
        }
        fs::remove_file(backup)
            .or_else(|_| fs::remove_dir(backup))
            .map_err(|_| ())?;
        return Ok(Some(Outcome::Removed));
    }
    if absent(backup)? {
        // Done only with positive evidence: the output is there. A missing
        // backup and a missing output may be an unmounted volume whose
        // mount point is an empty folder.
        return if absent(out)? { Err(()) } else { Ok(None) };
    }
    if absent(out)? {
        // Restore without clobbering a destination created concurrently after the check.
        match atomic_output::commit_new_file(backup, out) {
            Ok(atomic_output::Committed {
                leftover_temp: None,
                ..
            }) => {
                if let Some(parent) = out.parent() {
                    sync_dir(parent);
                }
                return Ok(Some(Outcome::Restored));
            }
            Ok(atomic_output::Committed {
                leftover_temp: Some(_),
                ..
            }) => {
                let _ = fs::remove_file(backup).or_else(|_| fs::remove_dir(backup));
                if let Some(parent) = out.parent() {
                    sync_dir(parent);
                }
                return if absent(backup)? {
                    Ok(Some(Outcome::Restored))
                } else {
                    Err(())
                };
            }
            Err(_) => return Err(()),
        }
    }
    // The new output was placed only if its temporary file is gone.
    let placed = match tmp {
        None => true,
        Some(tmp) => absent(tmp)?,
    };
    if !placed {
        return Err(());
    }
    // A staged directory link (Windows) is removed as a directory entry,
    // as the regular cleanup does; nothing is removed recursively.
    fs::remove_file(backup)
        .or_else(|_| fs::remove_dir(backup))
        .map_err(|_| ())?;
    Ok(Some(Outcome::Removed))
}

/// Removes a leftover temporary output. Only a regular file with the
/// temporary-name pattern is removed.
fn remove_temporary(path: &Path) -> Result<bool, ()> {
    if !is_named(path, is_temporary_name) {
        return Ok(false);
    }
    if absent(path)? {
        return Ok(false);
    }
    let metadata = fs::symlink_metadata(path).map_err(|_| ())?;
    if !metadata.file_type().is_file() {
        // Not ours to touch.
        return Ok(false);
    }
    fs::remove_file(path).map_err(|_| ())?;
    Ok(true)
}

fn is_named(path: &Path, rule: fn(&str) -> bool) -> bool {
    path.file_name()
        .and_then(|name| name.to_str())
        .is_some_and(rule)
}

/// `.imgconvert-<pid>-<nanos>-<counter>.tmp`
fn is_temporary_name(name: &str) -> bool {
    name.strip_prefix(".imgconvert-")
        .and_then(|rest| rest.strip_suffix(".tmp"))
        .is_some_and(three_numbers)
}

/// `imgconvert-backup-<pid>-<nanos>-<counter>`
fn is_backup_name(name: &str) -> bool {
    name.strip_prefix("imgconvert-backup-")
        .is_some_and(three_numbers)
}

fn three_numbers(text: &str) -> bool {
    let parts: Vec<_> = text.split('-').collect();
    parts.len() == 3
        && parts
            .iter()
            .all(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn journal_with(dir: &Path, records: &[Record]) {
        let mut file = File::create(dir.join("1-1.jsonl")).unwrap();
        for record in records {
            writeln!(file, "{}", serde_json::to_string(record).unwrap()).unwrap();
        }
    }

    fn scratch(name: &str) -> (PathBuf, PathBuf) {
        let root =
            std::env::temp_dir().join(format!("imgconvert-journal-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let journal = root.join("journal");
        let out = root.join("out");
        fs::create_dir_all(&journal).unwrap();
        fs::create_dir_all(&out).unwrap();
        (journal, out)
    }

    #[test]
    fn names_match_only_the_generated_patterns() {
        assert!(is_temporary_name(".imgconvert-12-345-6.tmp"));
        assert!(!is_temporary_name(".imgconvert-12-345.tmp"));
        assert!(!is_temporary_name(".imgconvert-a-345-6.tmp"));
        assert!(!is_temporary_name("photo.tmp"));
        assert!(is_backup_name("imgconvert-backup-1-2-3"));
        assert!(!is_backup_name("imgconvert-backup-1-2-3.png"));
        assert!(!is_backup_name("photo.png"));
    }

    #[test]
    fn a_leftover_temporary_is_removed_and_a_finished_write_is_left_alone() {
        let (journal, out) = scratch("tmp");
        let leftover = out.join(".imgconvert-1-1-1.tmp");
        let finished = out.join(".imgconvert-1-1-2.tmp");
        let unrelated = out.join(".imgconvert-1-1-3.tmp");
        for path in [&leftover, &finished, &unrelated] {
            fs::write(path, b"x").unwrap();
        }
        journal_with(
            &journal,
            &[
                Record::Tmp {
                    op: "j:1".into(),
                    path: leftover.clone(),
                },
                Record::Tmp {
                    op: "j:2".into(),
                    path: finished.clone(),
                },
                Record::End { op: "j:2".into() },
                Record::Tmp {
                    op: "j:3".into(),
                    path: out.join("photo.png"),
                },
            ],
        );
        fs::write(out.join("photo.png"), b"user").unwrap();
        let report = recover(&journal, None);
        assert_eq!(report.removed, vec![leftover.clone()]);
        assert!(!leftover.exists());
        assert!(finished.exists(), "ended writes are not touched");
        assert!(unrelated.exists(), "unjournaled files are not touched");
        assert!(
            out.join("photo.png").exists(),
            "names outside the pattern are not touched"
        );
        assert_eq!(fs::read_dir(&journal).unwrap().count(), 0);
    }

    #[test]
    fn an_interrupted_replacement_puts_the_previous_output_back() {
        let (journal, out) = scratch("restore");
        let target = out.join("photo.avif");
        let backup = out.join("imgconvert-backup-1-1-1");
        let tmp = out.join(".imgconvert-1-1-1.tmp");
        fs::write(&backup, b"previous").unwrap();
        fs::write(&tmp, b"new").unwrap();
        journal_with(
            &journal,
            &[
                Record::Tmp {
                    op: "j:1".into(),
                    path: tmp.clone(),
                },
                Record::Backup {
                    op: "j:1".into(),
                    out: target.clone(),
                    path: backup.clone(),
                },
            ],
        );
        let report = recover(&journal, None);
        assert_eq!(report.restored, vec![target.clone()]);
        assert_eq!(fs::read(&target).unwrap(), b"previous");
        assert!(!backup.exists());
        assert!(!tmp.exists());
    }

    #[test]
    fn a_placed_replacement_drops_the_stale_backup() {
        let (journal, out) = scratch("placed");
        let target = out.join("photo.avif");
        let backup = out.join("imgconvert-backup-1-1-1");
        fs::write(&target, b"new").unwrap();
        fs::write(&backup, b"previous").unwrap();
        journal_with(
            &journal,
            &[
                Record::Tmp {
                    op: "j:1".into(),
                    path: out.join(".imgconvert-1-1-1.tmp"),
                },
                Record::Backup {
                    op: "j:1".into(),
                    out: target.clone(),
                    path: backup.clone(),
                },
            ],
        );
        let report = recover(&journal, None);
        assert_eq!(fs::read(&target).unwrap(), b"new");
        assert!(!backup.exists());
        assert_eq!(report.removed, vec![backup]);
    }

    #[test]
    fn an_ambiguous_replacement_is_kept_for_later() {
        let (journal, out) = scratch("ambiguous");
        let target = out.join("photo.avif");
        let backup = out.join("imgconvert-backup-1-1-1");
        let tmp = out.join(".imgconvert-1-1-1.tmp");
        // An output exists again, yet the new one was never placed.
        fs::write(&target, b"other").unwrap();
        fs::write(&backup, b"previous").unwrap();
        fs::write(&tmp, b"new").unwrap();
        journal_with(
            &journal,
            &[
                Record::Tmp {
                    op: "j:1".into(),
                    path: tmp.clone(),
                },
                Record::Backup {
                    op: "j:1".into(),
                    out: target.clone(),
                    path: backup.clone(),
                },
            ],
        );
        let report = recover(&journal, None);
        assert_eq!(
            fs::read(&backup).unwrap(),
            b"previous",
            "never deleted while ambiguous"
        );
        assert!(tmp.exists());
        assert_eq!(report.retained, 1);
        let carried: Vec<_> = fs::read_dir(&journal)
            .unwrap()
            .filter_map(Result::ok)
            .collect();
        assert_eq!(carried.len(), 1, "unresolved entries are carried forward");
        // The next start sees the same state and keeps it again.
        assert_eq!(recover(&journal, None).retained, 1);
        assert!(backup.exists());
    }

    #[test]
    fn a_torn_last_line_is_ignored() {
        let (journal, out) = scratch("torn");
        let leftover = out.join(".imgconvert-1-1-1.tmp");
        fs::write(&leftover, b"x").unwrap();
        journal_with(
            &journal,
            &[Record::Tmp {
                op: "j:1".into(),
                path: leftover.clone(),
            }],
        );
        let mut file = OpenOptions::new()
            .append(true)
            .open(journal.join("1-1.jsonl"))
            .unwrap();
        write!(file, "{{\"kind\":\"end\",\"op\"").unwrap();
        recover(&journal, None);
        assert!(!leftover.exists());
    }

    #[test]
    fn an_unavailable_output_folder_keeps_the_entries() {
        let (journal, out) = scratch("unmounted");
        let gone = out.join("unmounted-volume");
        journal_with(
            &journal,
            &[
                Record::Tmp {
                    op: "j:1".into(),
                    path: gone.join(".imgconvert-1-1-1.tmp"),
                },
                Record::Backup {
                    op: "j:1".into(),
                    out: gone.join("photo.avif"),
                    path: gone.join("imgconvert-backup-1-1-1"),
                },
            ],
        );
        let report = recover(&journal, None);
        assert_eq!(
            report.retained, 1,
            "a missing folder is not proof of completion"
        );
        assert!(report.removed.is_empty() && report.restored.is_empty());
        assert_eq!(fs::read_dir(&journal).unwrap().count(), 1);
    }

    #[test]
    fn damage_before_the_last_line_keeps_the_journal() {
        let (journal, out) = scratch("damaged");
        let leftover = out.join(".imgconvert-1-1-1.tmp");
        fs::write(&leftover, b"x").unwrap();
        let mut file = File::create(journal.join("1-1.jsonl")).unwrap();
        writeln!(file, "not json").unwrap();
        writeln!(
            file,
            "{}",
            serde_json::to_string(&Record::Tmp {
                op: "j:1".into(),
                path: leftover.clone(),
            })
            .unwrap()
        )
        .unwrap();
        drop(file);
        let report = recover(&journal, None);
        assert_eq!(report.unreadable, 1);
        assert!(
            !leftover.exists(),
            "records after the damage are still recovered"
        );
        assert!(
            journal.join("1-1.unreadable").exists(),
            "kept for inspection"
        );
        assert!(!journal.join("1-1.jsonl").exists(), "not retried forever");
    }

    #[test]
    fn operations_of_different_journals_never_merge() {
        let (journal, out) = scratch("ids");
        let target = out.join("photo.avif");
        let backup = out.join("imgconvert-backup-1-1-1");
        let other_tmp = out.join(".imgconvert-2-2-2.tmp");
        fs::write(&target, b"other").unwrap();
        fs::write(&backup, b"previous").unwrap();
        // The backup's own write left its temporary behind (never placed);
        // an unrelated journal's finished write must not count as placement.
        fs::write(out.join(".imgconvert-1-1-1.tmp"), b"new").unwrap();
        let mut a = File::create(journal.join("a.jsonl")).unwrap();
        for record in [
            Record::Tmp {
                op: "a:1".into(),
                path: out.join(".imgconvert-1-1-1.tmp"),
            },
            Record::Backup {
                op: "a:1".into(),
                out: target.clone(),
                path: backup.clone(),
            },
        ] {
            writeln!(a, "{}", serde_json::to_string(&record).unwrap()).unwrap();
        }
        let mut b = File::create(journal.join("b.jsonl")).unwrap();
        writeln!(
            b,
            "{}",
            serde_json::to_string(&Record::Tmp {
                op: "b:1".into(),
                path: other_tmp,
            })
            .unwrap()
        )
        .unwrap();
        drop((a, b));
        recover(&journal, None);
        assert_eq!(fs::read(&backup).unwrap(), b"previous");
    }

    #[test]
    fn retrying_skips_nothing_but_this_runs_journal() {
        let (journal, out) = scratch("retry");
        let leftover = out.join(".imgconvert-1-1-1.tmp");
        fs::write(&leftover, b"x").unwrap();
        journal_with(
            &journal,
            &[Record::Tmp {
                op: "j:1".into(),
                path: leftover.clone(),
            }],
        );
        let own = journal.join("1-1.jsonl");
        assert_eq!(recover(&journal, Some(&own)), RecoveryReport::default());
        assert!(leftover.exists());
        assert!(!recover(&journal, None).removed.is_empty());
    }

    /// The real write path journals every operation and ends each one. The
    /// journal is process-wide; other tests in this binary then journal into
    /// the same scratch folder, which changes nothing they observe.
    #[test]
    fn real_writes_are_journaled_and_ended() {
        let (journal, out) = scratch("e2e");
        recover_and_install(&journal).unwrap();
        let own = JOURNAL.get().unwrap().path.clone();
        let input = out.join("in.png");
        fs::write(&input, crate::convert::tests::one_by_one_png()).unwrap();
        let mut options = crate::convert::default_conversion_options(
            input.to_string_lossy().into_owned(),
            Some(out.join("converted").to_string_lossy().into_owned()),
            "png".into(),
        );
        options.overwrite = true;
        options.overwrite_mode = Some("overwrite".into());
        crate::convert::convert(&options).unwrap();
        crate::convert::convert(&options).unwrap();
        let records = read_journal(&own).ok().unwrap();
        let mine: Vec<_> = records
            .iter()
            .filter(|record| match record {
                Record::Tmp { path, .. } => path.starts_with(out.join("converted")),
                _ => false,
            })
            .map(|record| record.op().to_string())
            .collect();
        assert_eq!(mine.len(), 2, "one temporary per write: {records:?}");
        for op in &mine {
            assert!(
                records
                    .iter()
                    .any(|record| matches!(record, Record::End { op: ended } if ended == op)),
                "{op} has an end record"
            );
        }
        assert_eq!(
            retry_retained(),
            RecoveryReport::default(),
            "own journal untouched"
        );
    }

    #[test]
    fn an_end_before_the_damage_still_ends_its_write() {
        let (journal, out) = scratch("damaged-end");
        let target = out.join("photo.avif");
        let backup = out.join("imgconvert-backup-1-1-1");
        fs::write(&target, b"new").unwrap();
        fs::write(&backup, b"kept on purpose").unwrap();
        let mut file = File::create(journal.join("1-1.jsonl")).unwrap();
        for record in [
            Record::Backup {
                op: "j:1".into(),
                out: target.clone(),
                path: backup.clone(),
            },
            Record::End { op: "j:1".into() },
        ] {
            writeln!(file, "{}", serde_json::to_string(&record).unwrap()).unwrap();
        }
        writeln!(file, "damage").unwrap();
        writeln!(file, "{{}}").unwrap();
        drop(file);
        recover(&journal, None);
        assert!(backup.exists(), "an ended write is not replayed");
    }

    #[test]
    fn a_missing_backup_without_its_output_is_kept() {
        // An unmounted volume whose mount point stays as an empty folder.
        let (journal, out) = scratch("mountpoint");
        journal_with(
            &journal,
            &[Record::Backup {
                op: "j:1".into(),
                out: out.join("photo.avif"),
                path: out.join("imgconvert-backup-1-1-1"),
            }],
        );
        assert_eq!(recover(&journal, None).retained, 1);
        // With the output present the write is known to be done.
        fs::write(out.join("photo.avif"), b"x").unwrap();
        assert_eq!(recover(&journal, None).retained, 0);
        assert_eq!(fs::read_dir(&journal).unwrap().count(), 0);
    }

    #[test]
    fn carried_operations_stay_separate_across_recoveries() {
        let (journal, out) = scratch("carry");
        let gone = out.join("unmounted");
        let mut records = Vec::new();
        for n in 1..=2 {
            records.push(Record::Backup {
                op: format!("j:{n}"),
                out: gone.join(format!("photo{n}.avif")),
                path: gone.join(format!("imgconvert-backup-1-1-{n}")),
            });
        }
        journal_with(&journal, &records);
        assert_eq!(recover(&journal, None).retained, 2);
        assert_eq!(
            recover(&journal, None).retained,
            2,
            "ids survive being carried"
        );
        // The volume returns with both previous outputs staged aside.
        fs::create_dir_all(&gone).unwrap();
        for n in 1..=2 {
            fs::write(
                gone.join(format!("imgconvert-backup-1-1-{n}")),
                format!("{n}"),
            )
            .unwrap();
        }
        let report = recover(&journal, None);
        assert_eq!(report.restored.len(), 2);
        assert_eq!(fs::read(gone.join("photo2.avif")).unwrap(), b"2");
    }

    #[test]
    fn retrying_recovers_other_journals_and_skips_this_runs() {
        let (journal, out) = scratch("retry-other");
        let mine = out.join(".imgconvert-1-1-1.tmp");
        let theirs = out.join(".imgconvert-2-2-2.tmp");
        fs::write(&mine, b"x").unwrap();
        fs::write(&theirs, b"x").unwrap();
        for (name, path) in [("own", &mine), ("old", &theirs)] {
            let mut file = File::create(journal.join(format!("{name}.jsonl"))).unwrap();
            let record = Record::Tmp {
                op: format!("{name}:1"),
                path: path.clone(),
            };
            writeln!(file, "{}", serde_json::to_string(&record).unwrap()).unwrap();
        }
        let report = recover(&journal, Some(&journal.join("own.jsonl")));
        assert_eq!(report.removed, vec![theirs.clone()]);
        assert!(mine.exists());
        assert!(journal.join("own.jsonl").exists());
    }

    #[test]
    fn multiple_tmp_records_use_the_latest_temp_path() {
        let (journal, out) = scratch("multi-tmp");
        let target = out.join("photo.avif");
        let backup = out.join("imgconvert-backup-1-1-1");
        let stale_tmp = out.join(".imgconvert-1-1-1.tmp");
        let actual_tmp = out.join(".imgconvert-1-1-2.tmp");
        // Earlier collided/missing temp path is gone, but the actual temp file still exists
        // alongside an independently created target — recovery must treat replacement as ambiguous
        // and keep the backup safe instead of deleting it.
        fs::write(&target, b"other").unwrap();
        fs::write(&backup, b"previous").unwrap();
        fs::write(&actual_tmp, b"new").unwrap();
        assert!(!stale_tmp.exists());
        journal_with(
            &journal,
            &[
                Record::Tmp {
                    op: "j:1".into(),
                    path: stale_tmp,
                },
                Record::Tmp {
                    op: "j:1".into(),
                    path: actual_tmp.clone(),
                },
                Record::Backup {
                    op: "j:1".into(),
                    out: target,
                    path: backup.clone(),
                },
            ],
        );
        let report = recover(&journal, None);
        assert_eq!(report.retained, 1);
        assert_eq!(
            fs::read(&backup).unwrap(),
            b"previous",
            "must consult latest Tmp record so backup is never mistakenly deleted"
        );
        assert!(actual_tmp.exists());
    }

    #[test]
    fn restore_backup_never_clobbers_existing_destination() {
        let (journal, out) = scratch("no-clobber");
        let target = out.join("photo.avif");
        let backup = out.join("imgconvert-backup-1-1-1");
        let tmp = out.join(".imgconvert-1-1-1.tmp");
        fs::write(&target, b"already-here").unwrap();
        fs::write(&backup, b"previous").unwrap();
        fs::write(&tmp, b"new").unwrap();
        // Direct restore_backup call sees existing target + existing tmp => ambiguous Err(()),
        // leaving both target and backup untouched.
        assert!(restore_backup(&target, &backup, Some(&tmp), false).is_err());
        assert_eq!(fs::read(&target).unwrap(), b"already-here");
        assert_eq!(fs::read(&backup).unwrap(), b"previous");
        // Clean up scratch journal dir created by helper.
        let _ = fs::remove_dir_all(journal.parent().unwrap());
    }

    #[test]
    fn committed_replacement_never_restores_backup_after_user_deletes_output() {
        let (journal, out) = scratch("committed-cleanup");
        let target = out.join("photo.avif");
        let backup = out.join("imgconvert-backup-1-1-1");
        // Replacement succeeded (`Committed` recorded), backup deletion failed,
        // and the user subsequently deleted/moved the converted `target`.
        fs::write(&backup, b"superseded").unwrap();
        assert!(!target.exists());
        journal_with(
            &journal,
            &[
                Record::Tmp {
                    op: "j:1".into(),
                    path: out.join(".imgconvert-1-1-1.tmp"),
                },
                Record::Backup {
                    op: "j:1".into(),
                    out: target.clone(),
                    path: backup.clone(),
                },
                Record::Committed { op: "j:1".into() },
            ],
        );

        let report = recover(&journal, None);
        assert!(
            report.restored.is_empty(),
            "must never resurrect old output"
        );
        assert_eq!(report.removed, vec![backup.clone()]);
        assert!(!backup.exists());
        assert!(!target.exists());
        let _ = fs::remove_dir_all(journal.parent().unwrap());
    }

    #[test]
    fn noop_retry_does_not_rewrite_consolidated_retained_journal() {
        let (journal, out) = scratch("noop-retry");
        let gone = out.join("unmounted");
        journal_with(
            &journal,
            &[Record::Backup {
                op: "j:1".into(),
                out: gone.join("photo.avif"),
                path: gone.join("imgconvert-backup-1-1-1"),
            }],
        );
        // First recovery consolidates into a retained journal (or keeps it as-is
        // since it is already a single file with identical retained records).
        assert_eq!(recover(&journal, None).retained, 1);
        let before: Vec<PathBuf> = fs::read_dir(&journal)
            .unwrap()
            .filter_map(Result::ok)
            .map(|entry| entry.path())
            .collect();
        assert_eq!(before.len(), 1);
        let before_bytes = fs::read(&before[0]).unwrap();
        // Second recovery with zero progress must leave the exact file untouched.
        assert_eq!(recover(&journal, None).retained, 1);
        let after: Vec<PathBuf> = fs::read_dir(&journal)
            .unwrap()
            .filter_map(Result::ok)
            .map(|entry| entry.path())
            .collect();
        assert_eq!(before, after, "no-op retry must not rewrite journal files");
        assert_eq!(fs::read(&after[0]).unwrap(), before_bytes);
        let _ = fs::remove_dir_all(journal.parent().unwrap());
    }
}
