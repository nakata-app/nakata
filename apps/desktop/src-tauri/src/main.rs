mod swarm_builder;
mod swarm_web_bridge;
mod bot_ops;
mod mnemonics_bridge;
mod cua;
use portable_pty::{native_pty_system, CommandBuilder, PtySize};
use serde::{Deserialize, Serialize};
use base64::Engine;
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{AppHandle, Emitter, Manager, RunEvent, State};

#[derive(Debug, Clone, Serialize, Deserialize)]
struct VerificationInfo {
    #[serde(default)]
    verdict: String,
    #[serde(default)]
    evidence: String,
}

#[derive(Debug, Deserialize)]
struct CliResult {
    #[serde(rename = "type", default)]
    kind: String,
    #[serde(default)]
    is_error: bool,
    #[serde(default)]
    result: serde_json::Value,
    session_id: Option<String>,
    #[serde(default)]
    verification: Option<VerificationInfo>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct RunResponse {
    is_error: bool,
    result: String,
    session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    verification: Option<VerificationInfo>,
    /// Mid-run messages the CLI folded into this run (`steered` lines), in
    /// order. Travels with the response because Tauri events and the command
    /// result use separate channels: the UI must not re-send a message whose
    /// `steered` event it has not processed yet.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    steered: Vec<String>,
}

/// One running CLI child, reachable by its run id. The inner Option lets the
/// reader thread and cancel_run race without a double-wait: whoever `take()`s
/// the child is responsible for wait()ing it (reaping the zombie); the other
/// side no-ops. Cancellation targets exactly this owned handle, never a PID or
/// process-name match.
type ChildSlot = Arc<Mutex<Option<Child>>>;

/// A spawned interactive terminal (real PTY), reachable by its terminal id.
/// The PTY master writer is kept so typed lines can be forwarded; merged
/// stdout/stderr chunks stream to the UI through `svelka://term-output`
/// events. The child is owned here so killing a terminal is exact (never a
/// PID/name match), mirroring run cancellation.
#[derive(Clone)]
struct TermSlot {
    child: Arc<Mutex<Option<Box<dyn portable_pty::Child + Send + Sync>>>>,
    writer: Arc<Mutex<Option<Box<dyn Write + Send>>>>,
}

impl TermSlot {
    fn write_line(&self, line: &str) -> Result<(), String> {
        let mut guard = self.writer.lock().unwrap();
        let writer = guard
            .as_mut()
            .ok_or_else(|| "Terminal is not running".to_string())?;
        // A terminal treats \r as Enter (canonical mode); \n alone would not
        // submit the line to the foreground program.
        writer
            .write_all(line.as_bytes())
            .and_then(|_| writer.write_all(b"\r"))
            .map_err(|error| format!("Could not write to terminal: {error}"))
    }
}

#[derive(Default)]
struct TermRegistry {
    terms: Arc<Mutex<HashMap<String, TermSlot>>>,
}

impl TermRegistry {
    fn reap_all(&self) {
        let slots: Vec<TermSlot> = self
            .terms
            .lock()
            .unwrap()
            .drain()
            .map(|(_, slot)| slot)
            .collect();
        for slot in slots {
            let mut guard = slot.child.lock().unwrap();
            if let Some(mut child) = guard.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }
}

/// The user's shell environment, captured lazily on first CLI spawn. GUI apps
/// launched from Finder/launchd inherit almost no env: API keys live in
/// ~/.zshrc, so the CLI would fatal with "Missing credentials" and produce no
/// structured output. We ask a login+interactive zsh for its env once and
/// apply it to every CLI child.
#[derive(Default)]
struct ShellEnv {
    vars: Vec<(String, String)>,
    captured: bool,
}

/// Run `zsh -lic env` (interactive login sources ~/.zshrc, which is where the
/// keys actually live) and parse KEY=VALUE lines. stdin/stderr are silenced so
/// interactive prompts or job-control warnings can never block or pollute.
fn capture_shell_env() -> Vec<(String, String)> {
    // App Store sandbox blocks login zsh rc files & external path probes and
    // triggers confusing startup stderr noise; rely on process env + keys.json.
    if is_app_sandbox() {
        return Vec::new();
    }
    let home = std::env::var_os("HOME").unwrap_or_default();
    let Ok(output) = Command::new("/bin/zsh")
        .args(["-lic", "env"])
        .env("HOME", &home)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
    else {
        return Vec::new();
    };
    if !output.status.success() {
        return Vec::new();
    }
    let mut vars = Vec::new();
    for line in String::from_utf8_lossy(&output.stdout).lines() {
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        // Keep only well-formed variable names; skip positional/malformed lines.
        if key.is_empty()
            || !key
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_')
        {
            continue;
        }
        vars.push((key.to_string(), value.to_string()));
    }
    vars
}

#[derive(Default)]
struct RunRegistry {
    children: Arc<Mutex<HashMap<String, ChildSlot>>>,
    /// UI-set override for the svelka binary path (Settings → Engine). Kept in
    /// the registry so run_svelka / list_sessions resolve the same executable
    /// the user pinned, without touching process env.
    bin_override: Arc<Mutex<Option<PathBuf>>>,
    shell_env: Arc<Mutex<ShellEnv>>,
    /// At most one kept-alive CLI child, reused across turns of the same
    /// session. A fresh `nakata -p` process pays a ~10s cold start every turn
    /// (connect + prompt-cache warm-up) before its first token; the interactive
    /// CLI pays it once and stays warm. Keeping the child alive between turns
    /// gives every turn after the first an instant first token too. Any
    /// mismatch (different session/model/effort) or mid-setup failure falls
    /// back to a fresh one-shot spawn, so this only removes cold starts when it
    /// safely can and never changes what a turn does.
    /// Kept-alive children, one per recent session (at most WARM_POOL_MAX),
    /// plus at most one "spare": a child started before any prompt
    /// (session = "") so a brand-new thread's first turn skips the cold start.
    warm: Arc<Mutex<Vec<WarmRun>>>,
}

/// Recent sessions kept warm. Switching between a few chats no longer kills
/// the other chat's child (the single slot used to evict it on every switch).
const WARM_POOL_MAX: usize = 3;

/// A CLI child kept alive between turns. Held out of `children` while idle, and
/// re-registered there under each turn's run id so cancel / steering / ask-stdin
/// target it exactly as they would a fresh spawn.
struct WarmRun {
    slot: ChildSlot,
    stdout: BufReader<std::process::ChildStdout>,
    stderr_tail: Arc<Mutex<std::collections::VecDeque<String>>>,
    /// Session id this child is resumed on (the previous turn's result id).
    session: String,
    model: Option<String>,
    permission: String,
    effort: Option<String>,
    persona: Option<String>,
    tools: Option<String>,
    workspace: PathBuf,
}

impl RunRegistry {
    /// The user's shell env, captured once on the first call (a spawned CLI
    /// command blocks ~200ms that one time). Later calls are instant.
    fn shell_env(&self) -> Vec<(String, String)> {
        let mut guard = self.shell_env.lock().unwrap();
        if !guard.captured {
            guard.vars = capture_shell_env();
            guard.captured = true;
        }
        let mut vars = guard.vars.clone();
        // Desktop agent turns may add account-wide Mnemonics from the same
        // authenticated Nakata session used by chat sync. A user can explicitly
        // opt out in their shell with NAKATA_CLOUD_MEMORY=0.
        if !vars.iter().any(|(key, _)| key == "NAKATA_CLOUD_MEMORY") {
            vars.push(("NAKATA_CLOUD_MEMORY".to_string(), "1".to_string()));
        }
        vars
    }
}

impl RunRegistry {
    /// Kill every owned child at app shutdown. Sessions themselves are persisted
    /// by the CLI in ~/.nakata; terminating the child never touches that data.
    fn reap_all(&self) {
        // Warm children sit outside `children` between turns, so reap them too.
        for warm in self.warm.lock().unwrap().drain(..) {
            cancel_slot(&warm.slot);
        }
        let slots: Vec<ChildSlot> = self
            .children
            .lock()
            .unwrap()
            .drain()
            .map(|(_, slot)| slot)
            .collect();
        for slot in slots {
            cancel_slot(&slot);
        }
    }
}

static RUN_COUNTER: AtomicU64 = AtomicU64::new(0);

fn new_run_id() -> String {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let n = RUN_COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("run-{nanos}-{n}")
}

/// Frontend-supplied run correlation id. The desktop UI generates one id per
/// run so concurrent runs can each subscribe to their own stream without a
/// first-event pinning race. Unsafe characters are folded to `_`; absent or
/// oversized values fall back to a locally generated id.
fn sanitized_run_id(requested: Option<&str>) -> Option<String> {
    let raw = requested?.trim();
    if raw.is_empty() || raw.len() > 128 {
        return None;
    }
    Some(
        raw.chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.') {
                    c
                } else {
                    '_'
                }
            })
            .collect(),
    )
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RunEventPayload {
    run_id: String,
    event: serde_json::Value,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TermOutputPayload {
    term_id: String,
    chunk: String,
}

/// Resolve a possibly relative/absolute path and verify it stays inside the
/// selected workspace root. Empty path means the root itself. Symlink escape
/// is blocked because the target is canonicalized before the prefix check.
fn resolve_target(root: &Path, path: &str) -> Result<PathBuf, String> {
    let value = path.trim();
    let target = if value.is_empty() {
        root.to_path_buf()
    } else {
        let raw = PathBuf::from(value);
        let joined = if raw.is_absolute() { raw } else { root.join(raw) };
        joined
            .canonicalize()
            .map_err(|_| format!("Path does not exist: {}", joined.display()))?
    };
    if !target.starts_with(root) {
        return Err(format!(
            "Path escapes the workspace: {}",
            target.display()
        ));
    }
    Ok(target)
}

/// Resolve a write destination inside the workspace for a file that may not
/// exist yet.
///
/// `resolve_target` canonicalizes the whole path, so it only accepts paths that
/// already exist. A freshly downloaded artifact does not, which made
/// `write_file_b64` reject every save with "Path does not exist". The parent
/// directory is canonicalized instead, so the workspace boundary and the
/// symlinked-directory escape check are unchanged while the final component may
/// be absent. A directory or symlink at the target is still refused, so a write
/// can never be redirected outside the workspace.
fn resolve_write_path(root: &Path, path: &str) -> Result<PathBuf, String> {
    let raw = PathBuf::from(path.trim());
    let joined = if raw.is_absolute() { raw } else { root.join(raw) };
    let parent = joined.parent().ok_or_else(|| "Invalid file path".to_string())?;
    let parent = parent
        .canonicalize()
        .map_err(|error| format!("Parent directory does not exist: {}", error))?;
    if !parent.starts_with(root) {
        return Err(format!(
            "Path escapes the workspace: {}",
            parent.display()
        ));
    }
    let target = parent.join(
        joined
            .file_name()
            .ok_or_else(|| "Invalid file name".to_string())?,
    );
    if target.is_dir() {
        return Err(format!("Cannot write over a directory: {}", target.display()));
    }
    if std::fs::symlink_metadata(&target)
        .map(|meta| meta.file_type().is_symlink())
        .unwrap_or(false)
    {
        return Err(format!(
            "Refusing to write through a symlink: {}",
            target.display()
        ));
    }
    Ok(target)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DirEntry {
    name: String,
    path: String,
    is_dir: bool,
}

/// List one directory inside the workspace. Directories first, then files,
/// each case-insensitively sorted — the stable order the file explorer shows.
#[tauri::command]
fn list_dir(cwd: String, path: String) -> Result<Vec<DirEntry>, String> {
    let root = resolve_workspace(&cwd)?;
    let dir = resolve_target(&root, &path)?;
    if !dir.is_dir() {
        return Err(format!("Not a directory: {}", dir.display()));
    }
    let mut entries = Vec::new();
    let read = std::fs::read_dir(&dir)
        .map_err(|error| format!("Could not read directory: {}", error))?;
    for entry in read {
        let entry = entry
            .map_err(|error| format!("Could not read directory entry: {}", error))?;
        let name = entry.file_name().to_string_lossy().into_owned();
        let path = entry.path();
        entries.push(DirEntry {
            name,
            path: path.to_string_lossy().into_owned(),
            is_dir: path.is_dir(),
        });
    }
    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(entries)
}

/// One file/dir name match from a workspace search.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SearchHit {
    name: String,
    /// Absolute path, usable directly with read_file / list_dir.
    path: String,
    /// Path relative to the workspace root, for display.
    rel_path: String,
    is_dir: bool,
}

const SEARCH_MAX_ENTRIES: usize = 20_000;
const SEARCH_MAX_HITS: usize = 200;

/// Recursively search the workspace for files/dirs whose name contains the
/// query (case-insensitive). Hidden dirs and noise dirs are skipped. Returns
/// matches ordered by relative path, capped at SEARCH_MAX_HITS.
fn search_files_blocking(cwd: String, query: String) -> Result<Vec<SearchHit>, String> {
    let root = resolve_workspace(&cwd)?;
    let needle = query.trim().to_lowercase();
    if needle.is_empty() {
        return Ok(Vec::new());
    }
    let mut hits = Vec::new();
    let mut visited = 0usize;
    let mut stack: Vec<PathBuf> = vec![root.clone()];
    while let Some(dir) = stack.pop() {
        visited += 1;
        if visited > SEARCH_MAX_ENTRIES {
            break;
        }
        let read = match std::fs::read_dir(&dir) {
            Ok(r) => r,
            Err(_) => continue,
        };
        let mut subdirs: Vec<PathBuf> = Vec::new();
        for entry in read.flatten() {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') {
                continue;
            }
            if matches!(
                name.as_str(),
                "node_modules" | "target" | "dist" | "build" | "vendor"
            ) {
                continue;
            }
            if name.to_lowercase().contains(&needle) {
                let rel = path
                    .strip_prefix(&root)
                    .unwrap_or(&path)
                    .to_string_lossy()
                    .into_owned();
                hits.push(SearchHit {
                    name,
                    path: path.to_string_lossy().into_owned(),
                    rel_path: rel,
                    is_dir: path.is_dir(),
                });
                if hits.len() >= SEARCH_MAX_HITS {
                    break;
                }
            }
            if path.is_dir() {
                subdirs.push(path);
            }
        }
        if hits.len() >= SEARCH_MAX_HITS {
            break;
        }
        subdirs.sort();
        for sub in subdirs.into_iter().rev() {
            stack.push(sub);
        }
    }
    hits.sort_by(|a, b| a.rel_path.to_lowercase().cmp(&b.rel_path.to_lowercase()));
    Ok(hits)
}

/// A git repository found under the search root.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProjectInfo {
    path: String,
    name: String,
}

const PROJECTS_MAX_DEPTH: usize = 4;
const PROJECTS_MAX_DIRS: usize = 4_000;

/// Scan `start` (default: the home dir) for git repositories, at most
/// PROJECTS_MAX_DEPTH levels deep. Hidden dirs are skipped except the home
/// dir itself, and the walk stops early once PROJECTS_MAX_DIRS dirs are
/// visited. Returns repo paths sorted by name.
/// Home subfolders macOS guards with a per-app privacy prompt. Reading one
/// blocks until the user answers that prompt, so a scan from HOME must not
/// walk into them (a project there is still reachable by picking it as the
/// workspace directly).
const PROTECTED_HOME_DIRS: &[&str] = &["Desktop", "Documents", "Downloads", "Pictures", "Movies", "Music"];

/// The scan runs off the UI thread: it touches the disk for up to
/// PROJECTS_MAX_DIRS directories, and on the main thread one blocked read_dir
/// (a privacy prompt) froze the whole window (observed, sampled in the app).
#[tauri::command]
async fn discover_projects(start: Option<String>) -> Result<Vec<ProjectInfo>, String> {
    tauri::async_runtime::spawn_blocking(move || discover_projects_walk(start))
        .await
        .map_err(|error| format!("Project scan failed: {error}"))?
}

fn discover_projects_walk(start: Option<String>) -> Result<Vec<ProjectInfo>, String> {
    let home_dir = std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_default();
    let root = match start {
        Some(raw) => expand_tilde(&raw, &home_dir),
        None => {
            if home_dir.as_os_str().is_empty() {
                return Err("HOME is not set".to_string());
            }
            home_dir.clone()
        }
    };
    if !root.is_dir() {
        return Err(format!("Not a directory: {}", root.display()));
    }

    let scanning_home = !home_dir.as_os_str().is_empty() && root == home_dir;
    let mut projects = Vec::new();
    let mut visited = 0usize;
    // Stack of (dir, depth); iterative walk avoids deep recursion.
    let mut stack: Vec<(PathBuf, usize)> = vec![(root.clone(), 0)];
    while let Some((dir, depth)) = stack.pop() {
        visited += 1;
        if visited > PROJECTS_MAX_DIRS {
            break;
        }
        if depth > PROJECTS_MAX_DEPTH {
            continue;
        }
        if dir.join(".git").is_dir() {
            projects.push(ProjectInfo {
                path: dir.to_string_lossy().into_owned(),
                name: dir
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_else(|| dir.to_string_lossy().into_owned()),
            });
            // Do not descend into a repo's own subdirs.
            continue;
        }
        let read = match std::fs::read_dir(&dir) {
            Ok(r) => r,
            Err(_) => continue,
        };
        let mut subdirs: Vec<PathBuf> = Vec::new();
        for entry in read.flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            // Skip hidden dirs (except when at depth 0 where the root itself
            // is the search start and was already checked).
            if name.starts_with('.') {
                continue;
            }
            if scanning_home && depth == 0 && PROTECTED_HOME_DIRS.contains(&name.as_str()) {
                continue;
            }
            // Skip common noise dirs.
            if matches!(
                name.as_str(),
                "node_modules" | "target" | "dist" | "build" | "vendor" | "Library"
            ) {
                continue;
            }
            subdirs.push(path);
        }
        // DFS: push deeper dirs first so shallower ones pop first.
        subdirs.sort();
        for sub in subdirs.into_iter().rev() {
            stack.push((sub, depth + 1));
        }
    }

    projects.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    Ok(projects)
}


/// Off the UI thread (Tauri runs non-async commands on the main thread, and
/// this touches the disk or spawns git, which can stall the window).
#[tauri::command]
async fn search_files(cwd: String, query: String) -> Result<Vec<SearchHit>, String> {
    tauri::async_runtime::spawn_blocking(move || search_files_blocking(cwd, query))
        .await
        .map_err(|error| format!("search_files failed: {error}"))?
}

/// Off the UI thread (Tauri runs non-async commands on the main thread, and
/// this touches the disk or spawns git, which can stall the window).
#[tauri::command]
async fn git_worktrees(cwd: String) -> Result<Vec<GitWorktree>, String> {
    tauri::async_runtime::spawn_blocking(move || git_worktrees_blocking(cwd))
        .await
        .map_err(|error| format!("git_worktrees failed: {error}"))?
}

/// Off the UI thread (Tauri runs non-async commands on the main thread, and
/// this touches the disk or spawns git, which can stall the window).
#[tauri::command]
async fn git_worktree_create(cwd: String,
    thread_id: String,
    title: Option<String>) -> Result<CreatedWorktree, String> {
    tauri::async_runtime::spawn_blocking(move || git_worktree_create_blocking(cwd, thread_id, title))
        .await
        .map_err(|error| format!("git_worktree_create failed: {error}"))?
}

/// Off the UI thread (Tauri runs non-async commands on the main thread, and
/// this touches the disk or spawns git, which can stall the window).
#[tauri::command]
async fn git_worktree_remove(cwd: String, path: String, force: Option<bool>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || git_worktree_remove_blocking(cwd, path, force))
        .await
        .map_err(|error| format!("git_worktree_remove failed: {error}"))?
}

/// Off the UI thread (Tauri runs non-async commands on the main thread, and
/// this touches the disk or spawns git, which can stall the window).
#[tauri::command]
async fn git_status(cwd: String, worktree: Option<String>) -> Result<Vec<GitChange>, String> {
    tauri::async_runtime::spawn_blocking(move || git_status_blocking(cwd, worktree))
        .await
        .map_err(|error| format!("git_status failed: {error}"))?
}

/// Off the UI thread (Tauri runs non-async commands on the main thread, and
/// this touches the disk or spawns git, which can stall the window).
#[tauri::command]
async fn git_diff(cwd: String, worktree: Option<String>, path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || git_diff_blocking(cwd, worktree, path))
        .await
        .map_err(|error| format!("git_diff failed: {error}"))?
}

/// Off the UI thread (Tauri runs non-async commands on the main thread, and
/// this touches the disk or spawns git, which can stall the window).
#[tauri::command]
async fn git_stage(cwd: String, worktree: Option<String>, path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || git_stage_blocking(cwd, worktree, path))
        .await
        .map_err(|error| format!("git_stage failed: {error}"))?
}

/// Off the UI thread (Tauri runs non-async commands on the main thread, and
/// this touches the disk or spawns git, which can stall the window).
#[tauri::command]
async fn git_unstage(cwd: String, worktree: Option<String>, path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || git_unstage_blocking(cwd, worktree, path))
        .await
        .map_err(|error| format!("git_unstage failed: {error}"))?
}

/// Off the UI thread (Tauri runs non-async commands on the main thread, and
/// this touches the disk or spawns git, which can stall the window).
#[tauri::command]
async fn git_revert(cwd: String, worktree: Option<String>, path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || git_revert_blocking(cwd, worktree, path))
        .await
        .map_err(|error| format!("git_revert failed: {error}"))?
}

/// Off the UI thread (Tauri runs non-async commands on the main thread, and
/// this touches the disk or spawns git, which can stall the window).
#[tauri::command]
async fn git_commit(cwd: String, worktree: Option<String>, message: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || git_commit_blocking(cwd, worktree, message))
        .await
        .map_err(|error| format!("git_commit failed: {error}"))?
}

/// Off the UI thread (Tauri runs non-async commands on the main thread, and
/// this touches the disk or spawns git, which can stall the window).
#[tauri::command]
async fn git_branch(cwd: String, worktree: Option<String>) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || git_branch_blocking(cwd, worktree))
        .await
        .map_err(|error| format!("git_branch failed: {error}"))?
}

const MAX_READ_BYTES: u64 = 8 * 1024 * 1024;

/// Read a text file inside the workspace for the editor. Binary/non-UTF-8
/// files and oversized files are rejected instead of rendering garbage.
#[tauri::command]
fn read_file(cwd: String, path: String) -> Result<String, String> {
    let root = resolve_workspace(&cwd)?;
    let target = resolve_target(&root, &path)?;
    if !target.is_file() {
        return Err(format!("Not a file: {}", target.display()));
    }
    let size = std::fs::metadata(&target)
        .map_err(|error| format!("Could not stat file: {}", error))?
        .len();
    if size > MAX_READ_BYTES {
        return Err(format!(
            "File too large to open in the editor ({} bytes): {}",
            size,
            target.display()
        ));
    }
    std::fs::read_to_string(&target)
        .map_err(|error| format!("Could not read file: {}", error))
}

/// Write UTF-8 text to a file inside the workspace. The parent directory must
/// already exist; the target must stay within the workspace root. Binary and
/// oversized content is rejected before any write happens.
#[tauri::command]
fn write_file(cwd: String, path: String, content: String) -> Result<(), String> {
    let root = resolve_workspace(&cwd)?;
    let target = resolve_write_path(&root, &path)?;
    if content.len() as u64 > MAX_READ_BYTES {
        return Err(format!(
            "Content too large to write ({} bytes)",
            content.len()
        ));
    }
    std::fs::write(&target, content)
        .map_err(|error| format!("Could not write file: {}", error))
}

const BASE64_ALPHABET: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// Encode bytes as standard base64 (RFC 4648) with padding. Dependency-free
/// on purpose: the only consumer is the image-thumbnail path, and a
/// hand-rolled encoder is trivially verifiable against known vectors.
fn base64_encode(input: &[u8]) -> String {
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = u32::from(chunk[0]);
        let b1 = u32::from(*chunk.get(1).unwrap_or(&0));
        let b2 = u32::from(*chunk.get(2).unwrap_or(&0));
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(BASE64_ALPHABET[(n >> 18) as usize & 63] as char);
        out.push(BASE64_ALPHABET[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 {
            BASE64_ALPHABET[(n >> 6) as usize & 63] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            BASE64_ALPHABET[n as usize & 63] as char
        } else {
            '='
        });
    }
    out
}

fn base64_decode(input: &str) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity(input.len() / 4 * 3);
    let mut buf = 0u32;
    let mut bits = 0u32;
    for byte in input.bytes() {
        if byte == b'=' {
            break;
        }
        if byte.is_ascii_whitespace() {
            continue;
        }
        let value = BASE64_ALPHABET
            .iter()
            .position(|&c| c == byte)
            .ok_or_else(|| "Attachment is not valid base64".to_string())? as u32;
        buf = (buf << 6) | value;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buf >> bits) as u8);
            buf &= (1 << bits) - 1;
        }
    }
    Ok(out)
}

/// Engine cap for one image sent to the model; other binaries get more room
/// because they travel as a path, not as pixels.
const MAX_IMAGE_ATTACHMENT_BYTES: usize = 5 * 1024 * 1024;
const MAX_FILE_ATTACHMENT_BYTES: usize = 25 * 1024 * 1024;
/// Saved attachments older than this are pruned on the next save.
const ATTACHMENT_RETENTION_SECS: u64 = 7 * 24 * 60 * 60;

fn is_image_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    [".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"]
        .iter()
        .any(|ext| lower.ends_with(ext))
}

/// A file name the CLI's `@path` syntax accepts: letters, digits, `.`, `-`.
fn attachment_file_name(name: &str, stamp: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or(name);
    let mut clean: String = base
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '.' || c == '-' { c } else { '-' })
        .collect();
    clean = clean.trim_matches(|c| c == '.' || c == '-').to_string();
    if clean.is_empty() {
        clean = "attachment".into();
    }
    if clean.len() > 80 {
        clean = clean[clean.len() - 80..].to_string();
    }
    format!("{stamp}-{clean}")
}

/// Save a composer attachment (an image or other binary file) under
/// ~/.nakata/attachments and return it as `~/.nakata/attachments/<file>`, the
/// form the CLI's `@path` mentions resolve. Images then reach the model as
/// pixels instead of being pasted into the prompt as text.
#[tauri::command]
fn save_attachment(name: String, data: String) -> Result<String, String> {
    let bytes = base64_decode(&data)?;
    let cap = if is_image_name(&name) { MAX_IMAGE_ATTACHMENT_BYTES } else { MAX_FILE_ATTACHMENT_BYTES };
    save_attachment_bytes(&name, &bytes, cap)
}

fn save_attachment_bytes(name: &str, bytes: &[u8], cap: usize) -> Result<String, String> {
    if bytes.is_empty() {
        return Err("Attachment is empty".into());
    }
    if bytes.len() > cap {
        return Err(format!("{name} is larger than {} MB", cap / (1024 * 1024)));
    }
    let home = std::env::var_os("HOME").map(PathBuf::from).ok_or("HOME is not set")?;
    let dir = home.join(".nakata").join("attachments");
    std::fs::create_dir_all(&dir).map_err(|error| format!("Could not create attachments folder: {error}"))?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let old = entry
                .metadata()
                .and_then(|m| m.modified())
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .is_some_and(|t| now.as_secs().saturating_sub(t.as_secs()) > ATTACHMENT_RETENTION_SECS);
            if old {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
    let file = attachment_file_name(name, &format!("{}{:03}", now.as_secs(), now.subsec_millis()));
    std::fs::write(dir.join(&file), bytes).map_err(|error| format!("Could not save {name}: {error}"))?;
    Ok(format!("~/.nakata/attachments/{file}"))
}

/// Video and audio travel as a path the agent opens with ffmpeg/whisper, so
/// they get far more room than other files; they are written in chunks so a
/// large clip never sits in memory as one base64 string.
const MAX_MEDIA_ATTACHMENT_BYTES: u64 = 500 * 1024 * 1024;

fn is_media_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    [".mp4", ".mov", ".m4v", ".webm", ".mkv", ".avi", ".mp3", ".m4a", ".wav", ".aac", ".ogg", ".flac"]
        .iter()
        .any(|ext| lower.ends_with(ext))
}

/// Resolve `~/.nakata/attachments/<file>` back to a real path, refusing
/// anything that is not a plain file name inside that folder.
fn attachment_target(path: &str) -> Result<PathBuf, String> {
    let file = path
        .strip_prefix("~/.nakata/attachments/")
        .ok_or("Not an attachment path")?;
    if file.is_empty() || !file.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-') || file.starts_with('.') {
        return Err("Not an attachment path".into());
    }
    let home = std::env::var_os("HOME").map(PathBuf::from).ok_or("HOME is not set")?;
    Ok(home.join(".nakata").join("attachments").join(file))
}

/// Chunked save for video/audio: the first call (path = None) creates the
/// file like save_attachment does; later calls append to the returned path.
#[tauri::command]
fn append_attachment(path: Option<String>, name: String, data: String) -> Result<String, String> {
    if !is_media_name(&name) {
        return Err(format!("{name} is not a video or audio file"));
    }
    let bytes = base64_decode(&data)?;
    if bytes.is_empty() {
        return Err("Attachment chunk is empty".into());
    }
    match path {
        None => {
            if bytes.len() as u64 > MAX_MEDIA_ATTACHMENT_BYTES {
                return Err(format!("{name} is larger than {} MB", MAX_MEDIA_ATTACHMENT_BYTES / (1024 * 1024)));
            }
            // Reuse the regular save (folder, naming, pruning) for the first chunk;
            // it accepts media up to the chunk size the frontend sends.
            save_attachment_bytes(&name, &bytes, MAX_MEDIA_ATTACHMENT_BYTES as usize)
        }
        Some(path) => {
            let target = attachment_target(&path)?;
            let current = std::fs::metadata(&target).map_err(|error| format!("Could not open {name}: {error}"))?.len();
            if current + bytes.len() as u64 > MAX_MEDIA_ATTACHMENT_BYTES {
                let _ = std::fs::remove_file(&target);
                return Err(format!("{name} is larger than {} MB", MAX_MEDIA_ATTACHMENT_BYTES / (1024 * 1024)));
            }
            use std::io::Write;
            let mut file = std::fs::OpenOptions::new()
                .append(true)
                .open(&target)
                .map_err(|error| format!("Could not open {name}: {error}"))?;
            file.write_all(&bytes).map_err(|error| format!("Could not save {name}: {error}"))?;
            Ok(path)
        }
    }
}

/// Read a file as base64 so image artifacts can render real thumbnails in the
/// gallery (data: URLs). Same workspace boundary and size cap as read_file;
/// binary content read_file would reject is fine here — that is the point of
/// the thumbnail path.
#[tauri::command]
fn read_file_b64(cwd: String, path: String) -> Result<String, String> {
    let root = resolve_workspace(&cwd)?;
    let target = resolve_target(&root, &path)?;
    if !target.is_file() {
        return Err(format!("Not a file: {}", target.display()));
    }
    let size = std::fs::metadata(&target)
        .map_err(|error| format!("Could not stat file: {}", error))?
        .len();
    if size > MAX_READ_BYTES {
        return Err(format!(
            "File too large to thumbnail ({} bytes): {}",
            size,
            target.display()
        ));
    }
    let bytes = std::fs::read(&target)
        .map_err(|error| format!("Could not read file: {}", error))?;
    Ok(base64_encode(&bytes))
}

/// Save a downloaded account-synced artifact into the selected workspace.
/// The same canonical workspace boundary and 8 MB cap as local file reads apply.
#[tauri::command]
fn write_file_b64(cwd: String, path: String, data: String) -> Result<String, String> {
    let root = resolve_workspace(&cwd)?;
    let target = resolve_write_path(&root, &path)?;
    let bytes = base64_decode(&data)?;
    if bytes.is_empty() { return Err("Artifact is empty".into()); }
    if bytes.len() as u64 > MAX_READ_BYTES {
        return Err(format!("Artifact is larger than {} MB", MAX_READ_BYTES / (1024 * 1024)));
    }
    std::fs::write(&target, &bytes).map_err(|error| format!("Could not save artifact: {error}"))?;
    Ok(target.to_string_lossy().into_owned())
}

/// Accept a URL only when it is an http(s) URL. Anything else (file:,
/// javascript:, data:, mailto:, custom schemes) is refused so a crafted
/// artifact link can never launch a local handler or exfiltrate through a
/// scheme. Returns the trimmed URL on success.
fn validate_http_url(url: &str) -> Result<String, String> {
    let trimmed = url.trim();
    let lower = trimmed.to_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) {
        return Err(format!("Refusing to open non-http(s) URL: {trimmed}"));
    }
    Ok(trimmed.to_string())
}

/// Hand the target to the OS default handler: `open` on macOS, `start` on
/// Windows (with the empty-title trick so a leading http: is not mistaken for
/// a window title), `xdg-open` on other unix. Surfaces failure as a plain
/// error string so the caller never launches something partial.
fn open_with_system(target: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    let status = Command::new("open").arg(target).status();
    #[cfg(target_os = "windows")]
    let status = Command::new("cmd")
        .args(["/C", "start", "", target])
        .status();
    #[cfg(all(unix, not(target_os = "macos")))]
    let status = Command::new("xdg-open").arg(target).status();
    status
        .map(|_| ())
        .map_err(|error| format!("Could not open: {}", error))
}

/// Open a link from the artifacts gallery in the user's default browser. Only
/// http(s) URLs pass validation; anything else is refused before the OS
/// opener is ever asked to do anything.
#[tauri::command]
fn open_url(url: String) -> Result<(), String> {
    let valid = validate_http_url(&url)?;
    open_with_system(&valid)
}

/// Open a file (or directory) from the artifacts gallery with the OS default
/// application. The target must resolve inside the selected workspace — the
/// same security boundary read_file and list_dir enforce — so an artifact
/// path can never hand the OS a file outside the project.
#[tauri::command]
fn open_file(cwd: String, path: String) -> Result<(), String> {
    let root = resolve_workspace(&cwd)?;
    let target = resolve_target(&root, &path)?;
    if !target.exists() {
        return Err(format!("Path does not exist: {}", target.display()));
    }
    open_with_system(&target.to_string_lossy())
}

/// Expand a workspace input to a path. A leading `~` always means the home
/// directory: `~` -> HOME, `~/Downloads` and `~Downloads` both -> HOME/Downloads
/// (a missing slash is tolerated), anything else stays literal (`. ` for empty).
fn expand_tilde(input: &str, home: &std::path::Path) -> PathBuf {
    let value = input.trim();
    if value.starts_with('~') {
        let mut path = home.to_path_buf();
        let rest = value[1..].strip_prefix('/').unwrap_or(&value[1..]);
        if !rest.is_empty() {
            path.push(rest);
        }
        path
    } else {
        PathBuf::from(if value.is_empty() { "." } else { value })
    }
}

fn resolve_workspace(input: &str) -> Result<PathBuf, String> {
    let home = std::env::var_os("HOME").ok_or_else(|| "HOME is not set".to_string())?;
    let path = expand_tilde(input, std::path::Path::new(&home));
    let workspace = path
        .canonicalize()
        .map_err(|_| format!("Workspace does not exist: {}", path.display()))?;
    if !workspace.is_dir() {
        return Err(format!("Workspace is not a directory: {}", workspace.display()));
    }
    Ok(workspace)
}

/// The bundled CLI sidecar (Tauri `externalBin`): it sits next to the app
/// binary inside the bundle (`Contents/MacOS/nakata` on macOS, `nakata.exe`
/// on Windows). Packaged builds must prefer it over any PATH/home copy so the
/// desktop always runs the CLI version it shipped with.
fn sidecar_executable() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let dir = exe.parent()?;
    #[cfg(target_os = "windows")]
    let candidate = dir.join("nakata.exe");
    #[cfg(not(target_os = "windows"))]
    let candidate = dir.join("nakata");
    candidate.is_file().then_some(candidate)
}

fn resolve_nakata_executable(
    sidecar: Option<PathBuf>,
    nakata_override: Option<std::ffi::OsString>,
    legacy_override: Option<std::ffi::OsString>,
    path_value: Option<std::ffi::OsString>,
    home: Option<PathBuf>,
) -> PathBuf {
    if let Some(sidecar) = sidecar {
        return sidecar;
    }
    for value in [nakata_override, legacy_override].into_iter().flatten() {
        if !value.is_empty() {
            return PathBuf::from(value);
        }
    }
    if let Some(path) = path_value {
        for directory in std::env::split_paths(&path) {
            for name in ["nakata", "svelka"] {
                let candidate = directory.join(name);
                if candidate.is_file() {
                    return candidate;
                }
            }
        }
    }
    if let Some(home) = home {
        for relative in [
            "bin/nakata",
            ".bun/bin/nakata",
            ".local/bin/nakata",
            ".npm-global/bin/nakata",
            "bin/svelka.bin",
            ".bun/bin/svelka",
            ".local/bin/svelka",
            ".npm-global/bin/svelka",
        ] {
            let candidate = home.join(relative);
            if candidate.is_file() {
                return candidate;
            }
        }
    }
    for candidate in [
        "/opt/homebrew/bin/nakata",
        "/usr/local/bin/nakata",
        "/opt/homebrew/bin/svelka",
        "/usr/local/bin/svelka",
    ] {
        let path = PathBuf::from(candidate);
        if path.is_file() {
            return path;
        }
    }
    PathBuf::from("nakata")
}

/// Desktop-only steering: ask for a TodoWrite list on multi-step work so the
/// Plan card has something to show.
const PLAN_HINT: &str = "For any task with three or more steps, call TodoWrite FIRST with the full step list, then keep it current: mark a step in_progress when you start it and completed the moment you finish. The desktop app shows this list as a live Plan card, so the user relies on it.";

// ---------------------------------------------------------------------------
// Bots: named chat personas the roster lists. Each is a `~/.nakata/bots/<name>.md`
// file — YAML frontmatter (model, tool allowlist) over a Markdown body that is
// the persona's system prompt. A chat with a bot passes its model + persona +
// tools to run_svelka; a dedicated dir keeps them out of the subagent namespace.
// ---------------------------------------------------------------------------
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct BotRules {
    #[serde(default)]
    r#do: Vec<String>,
    #[serde(default)]
    ask: Vec<String>,
    #[serde(default)]
    never: Vec<String>,
}

/// A rule the bot learned from feedback. Lessons are scored by later
/// feedback (wins/losses on turns where they were active) and retire
/// themselves when they keep hurting — the bot improves itself over time.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct BotLesson {
    text: String,
    #[serde(default)]
    source: String,
    #[serde(default, rename = "createdAt")]
    created_at: String,
    #[serde(default)]
    wins: u32,
    #[serde(default)]
    losses: u32,
    #[serde(default = "default_true")]
    active: bool,
}

fn default_true() -> bool {
    true
}

const MAX_BOT_LESSONS: usize = 24;

/// One bot as the desktop sees it. Stored in the CLI's format
/// (`~/.nakata/bots/<name>.json`: name, role, rules{do,ask,never}, model, and
/// optional schedule/task/at) so `nakata bot ...` and the app share one roster.
/// Legacy desktop `.md` bots are still read and migrate to JSON on save.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct DesktopBot {
    name: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    model: Option<String>,
    /// The persona / role text (the CLI's `role`).
    #[serde(default)]
    persona: String,
    #[serde(default)]
    rules: BotRules,
    /// Read-only: the bot has a CLI schedule / one-time run (LaunchAgent).
    #[serde(default)]
    scheduled: bool,
    /// Gallery look: an emoji avatar and an accent color (#rrggbb).
    #[serde(default)]
    emoji: Option<String>,
    #[serde(default)]
    color: Option<String>,
    /// Default orb expression (neutral, happy, curious, …).
    #[serde(default)]
    face: Option<String>,
    /// Starter prompts shown when a chat with the bot is empty.
    #[serde(default)]
    starters: Vec<String>,
    /// Self-improvement: learned rules, and whether learning is on.
    #[serde(default)]
    lessons: Vec<BotLesson>,
    #[serde(default)]
    learn: Option<bool>,
    /// Working on its own (src/bots): folder, hand-off peers, approval wait,
    /// and the plan (read-only here; saved through `nakata bot plan`).
    #[serde(default)]
    cwd: Option<String>,
    #[serde(default, rename = "talksTo")]
    talks_to: Vec<String>,
    #[serde(default, rename = "approvalTimeoutMin")]
    approval_timeout_min: Option<u32>,
    #[serde(default)]
    routines: Vec<serde_json::Value>,
}

fn bots_dir() -> Result<PathBuf, String> {
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .ok_or("HOME is not set")?;
    Ok(home.join(".nakata").join("bots"))
}

/// Same rule as the CLI (`src/bots/bot.ts` NAME_RE): 1-40 of [A-Za-z0-9_-].
fn valid_bot_name(name: &str) -> bool {
    let n = name.trim();
    !n.is_empty()
        && n.len() <= 40
        && n.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn split_tools(value: &str) -> Vec<String> {
    value
        .split(',')
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
        .collect()
}

fn clean_tools(list: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for tool in list.iter().flat_map(|t| split_tools(t)) {
        if !out.contains(&tool) {
            out.push(tool);
        }
    }
    out
}

fn parse_bot_json(content: &str) -> Option<DesktopBot> {
    let v: serde_json::Value = serde_json::from_str(content).ok()?;
    let name = v.get("name")?.as_str()?.to_string();
    let rules: BotRules = v
        .get("rules")
        .cloned()
        .and_then(|r| serde_json::from_value(r).ok())
        .unwrap_or_default();
    let has = |k: &str| v.get(k).and_then(|x| x.as_str()).is_some_and(|s| !s.trim().is_empty());
    let text = |k: &str| v.get(k).and_then(|x| x.as_str()).map(str::to_string).filter(|s| !s.trim().is_empty());
    Some(DesktopBot {
        emoji: text("emoji"),
        color: text("color").filter(|c| c.len() == 7 && c.starts_with('#')),
        face: text("face").filter(|f| f.len() <= 16 && f.chars().all(|c| c.is_ascii_lowercase())),
        starters: v
            .get("starters")
            .and_then(|x| x.as_array())
            .map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).take(4).collect())
            .unwrap_or_default(),
        lessons: v
            .get("lessons")
            .cloned()
            .and_then(|l| serde_json::from_value::<Vec<BotLesson>>(l).ok())
            .unwrap_or_default(),
        learn: v.get("learn").and_then(|x| x.as_bool()),
        cwd: text("cwd"),
        talks_to: v
            .get("talksTo")
            .and_then(|x| x.as_array())
            .map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect())
            .unwrap_or_default(),
        approval_timeout_min: v.get("approvalTimeoutMin").and_then(|x| x.as_u64()).map(|n| n as u32),
        routines: v.get("routines").and_then(|x| x.as_array()).cloned().unwrap_or_default(),
        name,
        description: text("description").or_else(|| text("task")).unwrap_or_default(),
        model: v.get("model").and_then(|x| x.as_str()).map(str::to_string).filter(|s| !s.trim().is_empty()),
        persona: v.get("role").and_then(|x| x.as_str()).unwrap_or("").to_string(),
        rules,
        scheduled: has("schedule")
            || has("at")
            || v.get("routines").and_then(|x| x.as_array()).is_some_and(|a| {
                a.iter().any(|r| r.get("enabled").and_then(|e| e.as_bool()) != Some(false))
            }),
    })
}

/// Legacy desktop format: YAML frontmatter (model, tools) over a persona body.
/// Its `tools` was meant as an allowlist, so it maps to `ask` (restricted to
/// those tools, still asking before each use).
fn parse_bot_md(name: &str, content: &str) -> DesktopBot {
    let mut description = String::new();
    let mut model: Option<String> = None;
    let mut ask: Vec<String> = Vec::new();
    let trimmed = content.trim_start();
    let mut persona = trimmed.to_string();
    if let Some(rest) = trimmed.strip_prefix("---") {
        if let Some(end) = rest.find("\n---") {
            persona = rest[end + 4..].trim_start_matches(['\n', '\r']).to_string();
            for line in rest[..end].lines() {
                let Some((key, value)) = line.split_once(':') else {
                    continue;
                };
                let value = value.trim().trim_matches('"').to_string();
                match key.trim() {
                    "description" => description = value,
                    "model" if !value.is_empty() => model = Some(value),
                    "tools" if !value.is_empty() => ask = split_tools(&value),
                    _ => {}
                }
            }
        }
    }
    DesktopBot {
        name: name.to_string(),
        description,
        model,
        persona: persona.trim().to_string(),
        rules: BotRules { r#do: Vec::new(), ask, never: Vec::new() },
        scheduled: false,
        emoji: None,
        color: None,
        face: None,
        starters: Vec::new(),
        lessons: Vec::new(),
        learn: None,
        cwd: None,
        talks_to: Vec::new(),
        approval_timeout_min: None,
        routines: Vec::new(),
    }
}

fn load_bot(name: &str) -> Option<DesktopBot> {
    let dir = bots_dir().ok()?;
    if let Ok(content) = std::fs::read_to_string(dir.join(format!("{name}.json"))) {
        if let Some(bot) = parse_bot_json(&content) {
            return Some(bot);
        }
    }
    let content = std::fs::read_to_string(dir.join(format!("{name}.md"))).ok()?;
    Some(parse_bot_md(name, &content))
}

/// A bot the gallery offers as a chat persona. A scheduled task (`task-*`,
/// made by ScheduleTask) is stored as a bot too, but it is not one: it lives
/// in the Scheduled list, not the gallery, @-mentions or the switch menu.
fn is_chat_bot(bot: &DesktopBot) -> bool {
    !bot.persona.trim().is_empty() && !(bot.scheduled && valid_task_name(&bot.name))
}

#[tauri::command]
fn list_bots() -> Result<Vec<DesktopBot>, String> {
    let dir = bots_dir()?;
    let mut bots: Vec<DesktopBot> = Vec::new();
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return Ok(bots); // no roster yet
    };
    let mut names: Vec<String> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let ext = path.extension().and_then(|e| e.to_str());
        if !matches!(ext, Some("json") | Some("md")) {
            continue;
        }
        let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        // Task state files (`<task>.json` without a role) are skipped by load.
        if !names.iter().any(|n| n == stem) {
            names.push(stem.to_string());
        }
    }
    for name in names {
        if let Some(bot) = load_bot(&name) {
            if is_chat_bot(&bot) {
                bots.push(bot);
            }
        }
    }
    bots.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    Ok(bots)
}

#[tauri::command]
fn get_bot(name: String) -> Result<DesktopBot, String> {
    if !valid_bot_name(&name) {
        return Err(format!("Invalid bot name: {name}"));
    }
    load_bot(name.trim()).ok_or_else(|| format!("No such bot: {name}"))
}

#[tauri::command]
fn save_bot(bot: DesktopBot) -> Result<(), String> {
    let name = bot.name.trim().to_string();
    if !valid_bot_name(&name) {
        return Err("Bot name: 1-40 letters, digits, - or _ (no spaces).".into());
    }
    if bot.persona.trim().is_empty() {
        return Err("A bot needs a persona (its instructions).".into());
    }
    let rules = BotRules {
        r#do: clean_tools(&bot.rules.r#do),
        ask: clean_tools(&bot.rules.ask),
        never: clean_tools(&bot.rules.never),
    };
    let overlap: Vec<&String> = rules
        .never
        .iter()
        .filter(|t| rules.r#do.contains(t) || rules.ask.contains(t))
        .collect();
    if !overlap.is_empty() {
        return Err(format!(
            "A tool can't be both allowed and never: {}",
            overlap.iter().map(|s| s.as_str()).collect::<Vec<_>>().join(", ")
        ));
    }
    let dir = bots_dir()?;
    std::fs::create_dir_all(&dir)
        .map_err(|e| format!("Could not create {}: {e}", dir.display()))?;
    let json_path = dir.join(format!("{name}.json"));
    // Keep fields the CLI owns (schedule, task, at, ...) when editing.
    let mut doc = std::fs::read_to_string(&json_path)
        .ok()
        .and_then(|c| serde_json::from_str::<serde_json::Value>(&c).ok())
        .filter(|v| v.is_object())
        .unwrap_or_else(|| serde_json::json!({}));
    let obj = doc.as_object_mut().unwrap();
    obj.insert("name".into(), serde_json::json!(name));
    obj.insert("role".into(), serde_json::json!(bot.persona.trim()));
    obj.insert(
        "rules".into(),
        serde_json::json!({ "do": rules.r#do, "ask": rules.ask, "never": rules.never }),
    );
    for (key, value) in [
        ("description", Some(bot.description.trim().to_string())),
        ("emoji", bot.emoji.as_deref().map(|e| e.trim().chars().take(4).collect::<String>())),
        ("color", bot.color.as_deref().map(str::trim).filter(|c| c.len() == 7 && c.starts_with('#')).map(str::to_string)),
        ("face", bot.face.as_deref().map(str::trim).filter(|f| f.len() <= 16 && f.chars().all(|c| c.is_ascii_lowercase())).map(str::to_string)),
    ] {
        match value.filter(|v| !v.is_empty()) {
            Some(v) => {
                obj.insert(key.into(), serde_json::json!(v));
            }
            None => {
                obj.remove(key);
            }
        }
    }
    let starters: Vec<String> = bot
        .starters
        .iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .take(4)
        .collect();
    if starters.is_empty() {
        obj.remove("starters");
    } else {
        obj.insert("starters".into(), serde_json::json!(starters));
    }
    let lessons = clean_lessons(bot.lessons.clone());
    obj.insert("lessons".into(), serde_json::json!(lessons));
    obj.insert("learn".into(), serde_json::json!(bot.learn.unwrap_or(true)));
    match bot.model.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(model) => {
            obj.insert("model".into(), serde_json::json!(model));
        }
        None => {
            obj.remove("model");
        }
    }
    let home_dir = std::env::var("HOME").unwrap_or_default();
    let cwd_expanded = bot.cwd.as_deref().map(|c| expand_home(c, &home_dir));
    match cwd_expanded.as_deref().filter(|s| !s.is_empty()) {
        Some(cwd) if !cwd.starts_with('/') => return Err("Working folder must be an absolute path.".into()),
        Some(cwd) if contains_state_dir(cwd, &home_dir) => {
            return Err("The working folder cannot contain ~/.nakata (a bot may write freely in its folder).".into())
        }
        Some(cwd) => {
            obj.insert("cwd".into(), serde_json::json!(cwd));
        }
        None => {
            obj.remove("cwd");
        }
    }
    let peers: Vec<String> = clean_tools(&bot.talks_to).into_iter().filter(|p| valid_bot_name(p) && *p != name).collect();
    if peers.is_empty() {
        obj.remove("talksTo");
    } else {
        obj.insert("talksTo".into(), serde_json::json!(peers));
    }
    match bot.approval_timeout_min.filter(|m| *m > 0) {
        Some(m) => {
            obj.insert("approvalTimeoutMin".into(), serde_json::json!(m.min(24 * 60)));
        }
        None => {
            obj.remove("approvalTimeoutMin");
        }
    }
    let text = serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())? + "\n";
    std::fs::write(&json_path, text).map_err(|e| format!("Could not save bot: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&json_path, std::fs::Permissions::from_mode(0o600));
    }
    // Migrated: the legacy .md copy would shadow nothing but confuse.
    let _ = std::fs::remove_file(dir.join(format!("{name}.md")));
    Ok(())
}

/// Same rule as the CLI (src/bots/bot.ts containsStateDir): a bot's folder
/// must not be ~/.nakata or an ancestor of it (~, /Users, /).
fn contains_state_dir(cwd: &str, home: &str) -> bool {
    let state = format!("{}/.nakata", home.trim_end_matches('/'));
    let dir = cwd.trim().trim_end_matches('/');
    dir.is_empty() || dir == state || state.starts_with(&format!("{dir}/"))
}

/// "~/Projects/site" is how people write folders; the CLI needs it absolute.
fn expand_home(path: &str, home: &str) -> String {
    let path = path.trim();
    match path.strip_prefix("~/") {
        Some(rest) if !home.is_empty() => format!("{}/{rest}", home.trim_end_matches('/')),
        _ if path == "~" && !home.is_empty() => home.to_string(),
        _ => path.to_string(),
    }
}

#[tauri::command]
fn delete_bot(name: String) -> Result<(), String> {
    if !valid_bot_name(&name) {
        return Err(format!("Invalid bot name: {name}"));
    }
    let name = name.trim();
    // Routines run from the shared scheduler (`nakata bot tick`), which simply
    // stops seeing a deleted bot. Only a pre-scheduler bot owns a LaunchAgent.
    let legacy_agent = std::env::var_os("HOME")
        .map(PathBuf::from)
        .map(|h| h.join("Library/LaunchAgents").join(format!("com.nakata.bot.{name}.plist")))
        .is_some_and(|p| p.exists());
    if legacy_agent {
        return Err(format!(
            "{name} has a schedule. Remove it with `nakata bot rm {name}` so its LaunchAgent is unloaded too."
        ));
    }
    let dir = bots_dir()?;
    for ext in ["json", "md"] {
        match std::fs::remove_file(dir.join(format!("{name}.{ext}"))) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(format!("Could not delete bot: {e}")),
        }
    }
    Ok(())
}

/// Move a bot to a new name inside `dir` (the bots folder): its definition,
/// log, last-run record, work and runs folders, the "name" (and a default
/// cwd) inside its JSON, and its routine keys in the scheduler state.
/// A case-only rename goes through a temporary name (macOS folders ignore case).
fn rename_bot_in(dir: &Path, from: &str, to: &str) -> Result<(), String> {
    if !valid_bot_name(from) || !valid_bot_name(to) {
        return Err("Bot name: 1-40 letters, digits, - or _ (no spaces).".into());
    }
    let (from, to) = (from.trim(), to.trim());
    if from == to {
        return Ok(());
    }
    let exists = |name: &str| ["json", "md"].iter().any(|ext| dir.join(format!("{name}.{ext}")).exists());
    if !exists(from) {
        return Err(format!("There is no bot called {from}."));
    }
    let case_only = from.eq_ignore_ascii_case(to);
    if !case_only {
        let taken = std::fs::read_dir(dir).ok().into_iter().flatten().flatten().any(|e| {
            let p = e.path();
            matches!(p.extension().and_then(|x| x.to_str()), Some("json") | Some("md"))
                && p.file_stem().and_then(|s| s.to_str()).is_some_and(|s| s.eq_ignore_ascii_case(to))
        });
        if taken {
            return Err(format!("A bot called {to} already exists."));
        }
    }
    let mv = |a: PathBuf, b: PathBuf| -> Result<(), String> {
        if !a.exists() {
            return Ok(());
        }
        if case_only {
            let tmp = a.with_file_name(format!(".rename-{}", std::process::id()));
            std::fs::rename(&a, &tmp).and_then(|_| std::fs::rename(&tmp, &b))
        } else {
            std::fs::rename(&a, &b)
        }
        .map_err(|e| format!("Could not rename {}: {e}", a.display()))
    };
    for ext in ["json", "md", "log", "last"] {
        mv(dir.join(format!("{from}.{ext}")), dir.join(format!("{to}.{ext}")))?;
    }
    for sub in ["work", "runs"] {
        mv(dir.join(sub).join(from), dir.join(sub).join(to))?;
    }
    let json_path = dir.join(format!("{to}.json"));
    if let Some(mut doc) = std::fs::read_to_string(&json_path)
        .ok()
        .and_then(|c| serde_json::from_str::<serde_json::Value>(&c).ok())
        .filter(|v| v.is_object())
    {
        let obj = doc.as_object_mut().unwrap();
        obj.insert("name".into(), serde_json::json!(to));
        let old_work = dir.join("work").join(from).to_string_lossy().to_string();
        if obj.get("cwd").and_then(|v| v.as_str()) == Some(old_work.as_str()) {
            obj.insert("cwd".into(), serde_json::json!(dir.join("work").join(to).to_string_lossy()));
        }
        let text = serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())?;
        std::fs::write(&json_path, format!("{text}\n")).map_err(|e| format!("Could not save {to}: {e}"))?;
    }
    let sched = dir.join("scheduler.json");
    if let Some(mut state) = std::fs::read_to_string(&sched)
        .ok()
        .and_then(|c| serde_json::from_str::<serde_json::Map<String, serde_json::Value>>(&c).ok())
    {
        let prefix = format!("{from}/");
        let keys: Vec<String> = state.keys().filter(|k| k.starts_with(&prefix)).cloned().collect();
        if !keys.is_empty() {
            for key in keys {
                if let Some(v) = state.remove(&key) {
                    state.insert(format!("{to}/{}", &key[prefix.len()..]), v);
                }
            }
            let text = serde_json::to_string_pretty(&state).map_err(|e| e.to_string())?;
            let _ = std::fs::write(&sched, format!("{text}\n"));
        }
    }
    Ok(())
}

fn adult_consent_path() -> Result<PathBuf, String> {
    let home = std::env::var_os("HOME").map(PathBuf::from).ok_or("HOME is not set")?;
    Ok(home.join(".nakata").join("adult-consent.json"))
}

/// Whether the user turned on uncensored mode after the 18+ confirmation.
#[tauri::command]
fn adult_consent_status() -> bool {
    adult_consent_path()
        .ok()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|c| serde_json::from_str::<serde_json::Value>(&c).ok())
        .is_some_and(|v| v["adult"] == serde_json::json!(true) && v["acceptedAt"].is_string())
}

/// Record (or withdraw) the 18+ consent the CLI checks before it serves an
/// uncensored model.
#[tauri::command]
fn set_adult_consent(on: bool) -> Result<bool, String> {
    let path = adult_consent_path()?;
    if !on {
        match std::fs::remove_file(&path) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(format!("Could not turn it off: {e}")),
        }
        return Ok(false);
    }
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let doc = serde_json::json!({ "adult": true, "acceptedAt": iso_utc(now), "terms": 1 });
    std::fs::write(&path, format!("{doc}\n")).map_err(|e| format!("Could not save: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(true)
}

/// Seconds since the epoch as an ISO-8601 UTC timestamp.
fn iso_utc(secs: u64) -> String {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    // Civil-from-days (Howard Hinnant).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z", rem / 3600, (rem % 3600) / 60, rem % 60)
}

#[tauri::command]
fn rename_bot(from: String, to: String) -> Result<(), String> {
    let from_name = from.trim();
    let legacy_agent = std::env::var_os("HOME")
        .map(PathBuf::from)
        .map(|h| h.join("Library/LaunchAgents").join(format!("com.nakata.bot.{from_name}.plist")))
        .is_some_and(|p| p.exists());
    if legacy_agent {
        return Err(format!(
            "{from_name} has an old-style schedule. Remove it with `nakata bot rm {from_name}` first."
        ));
    }
    rename_bot_in(&bots_dir()?, &from, &to)
}

fn lesson_score(l: &BotLesson) -> i64 {
    l.wins as i64 * 2 - l.losses as i64 * 3
}

/// Trim, de-duplicate (case-insensitive), cap length and count. When over the
/// cap, retired lessons go first, then the lowest-scoring, oldest ones.
fn clean_lessons(lessons: Vec<BotLesson>) -> Vec<BotLesson> {
    let mut out: Vec<BotLesson> = Vec::new();
    for mut l in lessons {
        l.text = l.text.trim().chars().take(240).collect::<String>().trim().to_string();
        if l.text.chars().count() < 4 {
            continue;
        }
        let key = l.text.to_lowercase();
        if out.iter().any(|o| o.text.to_lowercase() == key) {
            continue;
        }
        out.push(l);
    }
    while out.len() > MAX_BOT_LESSONS {
        let victim = out
            .iter()
            .enumerate()
            .min_by_key(|(i, l)| (l.active, lesson_score(l), *i as i64))
            .map(|(i, _)| i)
            .unwrap();
        out.remove(victim);
    }
    out
}

fn bot_json_path(name: &str) -> Result<PathBuf, String> {
    if !valid_bot_name(name) {
        return Err(format!("Invalid bot name: {name}"));
    }
    Ok(bots_dir()?.join(format!("{}.json", name.trim())))
}

/// Read-modify-write just the `lessons` of a bot's JSON, leaving every other
/// field (incl. CLI-owned schedule/task) untouched.
fn edit_bot_lessons(name: &str, f: impl FnOnce(&mut Vec<BotLesson>)) -> Result<Vec<BotLesson>, String> {
    let path = bot_json_path(name)?;
    if !path.exists() {
        // A legacy .md bot learns too: migrate it to the shared JSON format first.
        let legacy = load_bot(name.trim()).ok_or_else(|| format!("No such bot: {name}"))?;
        save_bot(legacy)?;
    }
    let text = std::fs::read_to_string(&path).map_err(|_| format!("No such bot: {name}"))?;
    let mut doc: serde_json::Value = serde_json::from_str(&text).map_err(|e| format!("Bad bot file: {e}"))?;
    let obj = doc.as_object_mut().ok_or("Bad bot file")?;
    let mut lessons: Vec<BotLesson> = obj
        .get("lessons")
        .cloned()
        .and_then(|l| serde_json::from_value(l).ok())
        .unwrap_or_default();
    f(&mut lessons);
    let lessons = clean_lessons(lessons);
    obj.insert("lessons".into(), serde_json::json!(lessons));
    let out = serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())? + "\n";
    std::fs::write(&path, out).map_err(|e| format!("Could not save bot: {e}"))?;
    Ok(lessons)
}

fn now_iso() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    // Civil date from unix seconds (UTC), no chrono dependency.
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let (h, m, sec) = (rem / 3600, (rem % 3600) / 60, rem % 60);
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let mo = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if mo <= 2 { y + 1 } else { y };
    format!("{y:04}-{mo:02}-{d:02}T{h:02}:{m:02}:{sec:02}Z")
}

/// Teach a bot one rule (from the user's /teach, a feedback note, or the
/// reflection pass). Re-teaching an existing rule revives and boosts it.
#[tauri::command]
fn bot_learn(name: String, text: String, source: String) -> Result<Vec<BotLesson>, String> {
    let text = text.trim().to_string();
    if text.chars().count() < 4 {
        return Err("A lesson needs a few words.".into());
    }
    let source = match source.as_str() {
        "teach" | "feedback" | "reflection" => source,
        _ => "feedback".to_string(),
    };
    edit_bot_lessons(&name, |lessons| {
        let key = text.to_lowercase();
        if let Some(existing) = lessons.iter_mut().find(|l| l.text.to_lowercase() == key) {
            existing.active = true;
            existing.wins += 1;
        } else {
            lessons.push(BotLesson { text, source, created_at: now_iso(), wins: 0, losses: 0, active: true });
        }
    })
}

/// Score the lessons that were active on a turn the user rated. A lesson that
/// keeps coinciding with bad answers retires itself (it stays visible, off).
#[tauri::command]
fn bot_lesson_feedback(name: String, texts: Vec<String>, outcome: String) -> Result<Vec<BotLesson>, String> {
    let up = outcome == "up";
    edit_bot_lessons(&name, |lessons| {
        for l in lessons.iter_mut() {
            if !texts.iter().any(|t| t.trim().eq_ignore_ascii_case(l.text.trim())) {
                continue;
            }
            if up {
                l.wins += 1;
            } else {
                l.losses += 1;
            }
            if l.losses >= 3 && l.losses > l.wins + 1 {
                l.active = false;
            }
        }
    })
}

/// Replace a bot's lessons wholesale (the editor's list: delete / toggle).
#[tauri::command]
fn bot_set_lessons(name: String, lessons: Vec<BotLesson>) -> Result<Vec<BotLesson>, String> {
    edit_bot_lessons(&name, |current| *current = lessons)
}

/// Reflection: ask the bot's own model to turn one unhelpful exchange (and the
/// user's optional note) into a single short rule. Returns None when the model
/// finds nothing worth learning. One turn, no tools, bounded in time.
/// The rule text from `nakata -p … --output-format json`. A failed run puts its
/// error in `result` ("402 Insufficient Balance …"); that must never be saved
/// as a lesson, so it comes back as an Err instead.
fn reflection_text(stdout: &str) -> Result<String, String> {
    let value = stdout
        .lines()
        .rev()
        .find_map(|line| serde_json::from_str::<serde_json::Value>(line.trim()).ok());
    let Some(value) = value else { return Ok(String::new()) };
    let result = value.get("result").and_then(|r| r.as_str()).unwrap_or("").to_string();
    if value.get("is_error").and_then(|v| v.as_bool()).unwrap_or(false) {
        return Err(format!("Reflection failed: {}", result.chars().take(200).collect::<String>()));
    }
    Ok(result)
}

#[tauri::command]
async fn bot_reflect(
    state: State<'_, RunRegistry>,
    name: String,
    user: String,
    reply: String,
    note: String,
    model: Option<String>,
) -> Result<Option<String>, String> {
    let bot = load_bot(name.trim()).ok_or_else(|| format!("No such bot: {name}"))?;
    let clip = |s: &str, n: usize| s.chars().take(n).collect::<String>();
    let prompt = format!(
        "You are improving a chat bot named {name}.\n\nIts instructions:\n{persona}\n\nThe user wrote:\n{user}\n\nThe bot replied:\n{reply}\n\nThe user marked this reply as NOT helpful.{note_part}\n\nWrite ONE short, concrete, imperative rule (max 20 words) that would make {name}'s next reply better. Write it in the user's language. Do not repeat the existing instructions. If nothing general can be learned, answer exactly NONE. Output only the rule.",
        name = bot.name,
        persona = clip(&bot.persona, 1500),
        user = clip(&user, 1500),
        reply = clip(&reply, 2500),
        note_part = if note.trim().is_empty() { String::new() } else { format!(" Their note: \"{}\"", clip(note.trim(), 400)) },
    );
    let executable = resolve_executable(&state);
    let shell_env = state.shell_env();
    let work = bots_dir()?.join("work").join(bot.name.trim());
    let _ = std::fs::create_dir_all(&work);
    // The bot's own model, else the model the chat is using (the CLI default
    // may be a provider that cannot answer right now).
    let model = bot.model.clone().filter(|m| !m.trim().is_empty()).or(model);
    let bot_name = bot.name.clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<Option<String>, String> {
        let mut cmd = Command::new(executable);
        cmd.args(["-p", &prompt, "--output-format", "json", "--max-turns", "1", "--max-time", "60", "--only-tools", "none"]);
        if let Some(m) = model.as_deref().filter(|m| !m.trim().is_empty()) {
            cmd.args(["--model", m]);
        }
        let output = cmd
            .envs(shell_env)
            .current_dir(&work)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .output()
            .map_err(|e| format!("Could not start Nakata: {e}"))?;
        let text = String::from_utf8_lossy(&output.stdout);
        let result = reflection_text(&text)?;
        let rule = result
            .trim()
            .trim_matches(|c| c == '"' || c == '`' || c == '*')
            .lines()
            .map(str::trim)
            .find(|l| !l.is_empty())
            .unwrap_or("")
            .trim_start_matches(['-', '•', ' '])
            .to_string();
        // The bot's own persona may make it prefix replies ("SCOUT: …").
        let rule = match rule.split_once(':') {
            Some((head, rest)) if head.trim().eq_ignore_ascii_case(&bot_name) && !rest.trim().is_empty() => rest.trim().to_string(),
            _ => rule,
        };
        if rule.is_empty() || rule.eq_ignore_ascii_case("none") || rule.chars().count() > 240 {
            return Ok(None);
        }
        Ok(Some(rule))
    })
    .await
    .map_err(|e| format!("Reflection failed: {e}"))?
}

/// The run-time tool spec the UI sends for a bot: `do=A,B;ask=C;never=D`.
/// A bare comma list (older UI) counts as `ask`.
fn parse_tool_spec(spec: &str) -> (Vec<String>, Vec<String>, Vec<String>) {
    let (mut d, mut a, mut n) = (Vec::new(), Vec::new(), Vec::new());
    if !spec.contains('=') {
        return (d, split_tools(spec), n);
    }
    for part in spec.split(';') {
        let Some((key, value)) = part.split_once('=') else { continue };
        match key.trim() {
            "do" => d = split_tools(value),
            "ask" => a = split_tools(value),
            "never" => n = split_tools(value),
            _ => {}
        }
    }
    (d, a, n)
}

/// SoundHound-style music identify: the UI records a short mic clip, sends it
/// here as base64, and we fingerprint it with Shazam (via the bundled Python
/// helper — no API key). Returns the matched song as JSON, or ok:false.
#[tauri::command]
async fn identify_music(audio_b64: String, ext: Option<String>) -> Result<serde_json::Value, String> {
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .ok_or("HOME is not set")?;
    let python = home.join(".nakata/music-venv/bin/python");
    let script = home.join(".nakata/music/identify.py");
    if !python.is_file() || !script.is_file() {
        return Err("Music identify is not set up on this machine yet.".into());
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(audio_b64.trim())
        .map_err(|error| format!("Bad audio data: {error}"))?;
    if bytes.is_empty() {
        return Err("No audio was captured.".into());
    }
    let ext: String = ext
        .unwrap_or_default()
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .take(5)
        .collect();
    let ext = if ext.is_empty() { "webm".to_string() } else { ext };
    let tmp = std::env::temp_dir().join(format!("nakata-music-{}.{ext}", new_run_id()));
    std::fs::write(&tmp, &bytes).map_err(|error| format!("Could not stage audio: {error}"))?;
    let clip = tmp.clone();
    let result = tauri::async_runtime::spawn_blocking(move || -> Result<serde_json::Value, String> {
        let output = Command::new(&python)
            .arg(&script)
            .arg(&clip)
            .output()
            .map_err(|error| format!("Could not run identify: {error}"))?;
        let stdout = String::from_utf8_lossy(&output.stdout);
        let line = stdout
            .lines()
            .rev()
            .find(|l| l.trim_start().starts_with('{'))
            .ok_or_else(|| {
                let err = String::from_utf8_lossy(&output.stderr);
                format!("No result. {}", err.chars().take(200).collect::<String>())
            })?;
        serde_json::from_str::<serde_json::Value>(line.trim())
            .map_err(|error| format!("Bad identify output: {error}"))
    })
    .await
    .map_err(|error| format!("Identify task failed: {error}"))?;
    let _ = std::fs::remove_file(&tmp);
    result
}

fn command_args(
    prompt: &str,
    permission_mode: &str,
    session_id: Option<&str>,
    model: Option<&str>,
    // Bot/agent persona: its instructions ride as an extra system prompt, and
    // its tool allowlist scopes the run. Both empty for a plain conversation.
    agent_persona: Option<&str>,
    agent_tools: Option<&str>,
) -> Result<Vec<String>, String> {
    if prompt.trim().is_empty() {
        return Err("Prompt cannot be empty".into());
    }
    if !matches!(permission_mode, "default" | "acceptEdits" | "plan" | "bypassPermissions" | "chat") {
        return Err(format!("Unsupported permission mode: {permission_mode}"));
    }
    let chat = permission_mode == "chat";
    // The prompt is not an argument: run_svelka writes it as the first stdin
    // line. Messages typed mid-run follow on the same channel and the CLI
    // folds them into the live run, echoing a `steered` line for each.
    let mut args: Vec<String> = vec![
        "--output-format".into(),
        "stream-json".into(),
        "--input-format".into(),
        "stream-json".into(),
        // Agent questions arrive as `ask_user` events and are answered through
        // the child's stdin (answer_question) instead of auto-picking option 1.
        // Without this flag the CLI never wires the question channel.
        "--ask-stdin".into(),
        "--permission-mode".into(),
        if chat { "default" } else { permission_mode }.into(),
    ];
    if chat {
        args.push("--only-tools".into());
        // Skill: chat can use the user's prompt skills (summarize, tweet,
        // research…); without it the model there never saw them.
        args.push("WebSearch,WebFetch,AskUserQuestion,ScheduleTask,Skill".into());
        args.push("--allowedTools".into());
        args.push("ScheduleTask".into());
    } else if std::env::var("NAKATA_PLAN_HINT").as_deref() == Ok("1") {
        // Off by default: the hint forces an extra TodoWrite round-trip so the
        // Plan card fills (6 of 6 calls vs 0 of 1), but it ran ~2.7x slower than
        // a plain terminal turn. Speed parity with the CLI wins; opt in with
        // NAKATA_PLAN_HINT=1 to get the always-on live Plan card back.
        args.push("--append-system-prompt".into());
        args.push(PLAN_HINT.into());
    }
    // A bot runs as itself, in every mode: its instructions as an extra system
    // prompt, and its rules mirror the CLI's bots: only `do`+`ask` tools exist,
    // `do` runs without asking, `never` is denied. Chat keeps its own pinned
    // toolset (only `never` narrows it further).
    if let Some(persona) = agent_persona.map(str::trim).filter(|s| !s.is_empty()) {
        args.push("--append-system-prompt".into());
        args.push(persona.into());
    }
    if let Some(spec) = agent_tools.map(str::trim).filter(|s| !s.is_empty()) {
        let (allow, ask, never) = parse_tool_spec(spec);
        if !chat {
            let mut only = allow.clone();
            only.extend(ask.iter().filter(|t| !allow.contains(t)).cloned());
            if !only.is_empty() {
                args.push("--only-tools".into());
                args.push(only.join(","));
            }
            if !allow.is_empty() {
                args.push("--allowedTools".into());
                args.push(allow.join(","));
            }
        }
        if !never.is_empty() {
            args.push("--disallowedTools".into());
            args.push(never.join(","));
        }
    }
    if let Some(id) = session_id.filter(|id| !id.trim().is_empty()) {
        args.push("--resume".into());
        args.push(id.into());
    }
    if let Some(model) = model.filter(|model| !model.trim().is_empty()) {
        args.push("--model".into());
        args.push(model.into());
    }
    Ok(args)
}

/// Parse one NDJSON stdout line. A malformed line is a hard error (never a
/// silent skip), so a corrupted stream surfaces instead of vanishing.
fn parse_stream_line(line: &str) -> Result<serde_json::Value, String> {
    serde_json::from_str(line).map_err(|error| format!("Invalid NDJSON line: {error}"))
}

/// The terminal `{ "type": "result", ... }` line carries the run verdict. Any
/// other terminator (or a malformed/missing one) is a protocol violation.
fn parse_result_line(line: &str, success: bool) -> Result<RunResponse, String> {
    let value = parse_stream_line(line)?;
    let parsed: CliResult = serde_json::from_value(value)
        .map_err(|error| format!("Nakata returned invalid structured output: {error}"))?;
    if parsed.kind != "result" {
        return Err(format!(
            "Nakata did not terminate with a result line (got '{}')",
            parsed.kind
        ));
    }
    // The stream-json result line never carries a `result` field (the final
    // answer streams as text/error events), so a missing field must map to an
    // empty string — never to the literal "null" that Value::Null to_string()
    // would produce, which the desktop would render into the conversation.
    let result = match parsed.result {
        serde_json::Value::String(value) => value,
        serde_json::Value::Null => String::new(),
        value => value.to_string(),
    };
    Ok(RunResponse {
        is_error: parsed.is_error || !success,
        result,
        session_id: parsed.session_id,
        verification: parsed.verification,
        steered: Vec::new(),
    })
}

/// One entry from the CLI's `/sessions --json` machine-readable list. Field
/// names match the CLI output so the desktop can forward them as-is.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionInfo {
    id: String,
    path: String,
    mtime_ms: f64,
    first_user_line: String,
    seq: Option<u64>,
    closed_at: Option<f64>,
    archived_at: Option<f64>,
}

/// Context-window breakdown returned by the CLI's `/ctx --json`. Field names
/// match the CLI output so the desktop can render the meter hover directly.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CtxBreakdown {
    total: f64,
    threshold: f64,
    pct: f64,
    source: String,
    categories: CtxCategories,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CtxCategories {
    system: f64,
    conversation: f64,
    tools: f64,
    total: f64,
}

/// Resolve the Nakata binary, honoring the UI override first.
fn resolve_executable(state: &State<'_, RunRegistry>) -> PathBuf {
    if let Some(override_path) = state.bin_override.lock().unwrap().clone() {
        return override_path;
    }
    resolve_nakata_executable(
        sidecar_executable(),
        std::env::var_os("NAKATA_BIN"),
        std::env::var_os("SVELKA_BIN"),
        std::env::var_os("PATH"),
        std::env::var_os("HOME").map(PathBuf::from),
    )
}

/// The CLI binary runs really use (the bundled sidecar unless overridden),
/// so Settings shows the truth instead of a hard-coded "nakata (PATH)".
#[tauri::command]
fn engine_path(state: State<'_, RunRegistry>) -> String {
    resolve_executable(&state).to_string_lossy().into_owned()
}

/// Auth state (signed in / expired / expiresAt) via the CLI's `/login status`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AuthStatus {
    signed_in: bool,
    expired: bool,
    expires_at: Option<f64>,
}

#[tauri::command]
async fn auth_status(state: State<'_, RunRegistry>, cwd: String) -> Result<AuthStatus, String> {
    let workspace = resolve_workspace(&cwd)?;
    let executable = resolve_executable(&state);
    let shell_env = state.shell_env();

    tauri::async_runtime::spawn_blocking(move || -> Result<AuthStatus, String> {
        let output = Command::new(executable)
            .args(["--output-format", "json", "-p", "/login status"])
            .envs(shell_env)
            .current_dir(&workspace)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .output()
            .map_err(|error| format!("Could not start Nakata: {error}"))?;
        let stdout = String::from_utf8_lossy(&output.stdout);
        let last = stdout
            .lines()
            .filter(|line| !line.trim().is_empty())
            .last()
            .ok_or_else(|| "Nakata produced no auth output".to_string())?;
        let value: serde_json::Value = serde_json::from_str(last)
            .map_err(|error| format!("Invalid auth output: {error}"))?;
        let encoded = value
            .get("result")
            .and_then(|v| v.as_str())
            .ok_or_else(|| "Auth output missing result payload".to_string())?;
        serde_json::from_str::<AuthStatus>(encoded)
            .map_err(|error| format!("Auth payload is invalid: {error}"))
    })
    .await
    .map_err(|error| format!("Nakata task failed: {error}"))?
}

/// Sign out through the CLI's own `/logout` (clears stored tokens and the
/// account cache), so the desktop never touches auth files itself.
#[tauri::command]
async fn auth_logout(state: State<'_, RunRegistry>, cwd: String) -> Result<(), String> {
    let workspace = resolve_workspace(&cwd)?;
    let executable = resolve_executable(&state);
    let shell_env = state.shell_env();

    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        let output = Command::new(executable)
            .args(["--output-format", "json", "-p", "/logout"])
            .envs(shell_env)
            .current_dir(&workspace)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .output()
            .map_err(|error| format!("Could not start Nakata: {error}"))?;
        if !output.status.success() {
            return Err("Logout failed".to_string());
        }
        Ok(())
    })
    .await
    .map_err(|error| format!("Nakata task failed: {error}"))?
}

/// Return the CLI's existing Nakata account token for the shared Chat API.
/// The CLI is asked for auth status first so its normal token-refresh path runs;
/// the token is returned only to the trusted local Tauri frontend (never logged
/// or persisted by the desktop UI).
#[tauri::command]
async fn chat_auth_token(state: State<'_, RunRegistry>, cwd: String) -> Result<Option<String>, String> {
    let shell_env = state.shell_env();
    let runtime_home = shell_env.iter().find(|(key, _)| key == "RUNTIME_HOME").map(|(_, value)| value.clone());
    let home = runtime_home.or_else(|| shell_env.iter().find(|(key, _)| key == "HOME").map(|(_, value)| value.clone()))
        .or_else(|| std::env::var("HOME").ok())
        .ok_or_else(|| "Home directory is unavailable".to_string())?;
    let status = auth_status(state, cwd).await?;
    if !status.signed_in || status.expired { return Ok(None); }
    let path = PathBuf::from(home).join(".svelka").join("auth.json");
    let raw = std::fs::read_to_string(&path)
        .map_err(|error| format!("Could not read Nakata auth state: {error}"))?;
    let value: serde_json::Value = serde_json::from_str(&raw)
        .map_err(|_| "Nakata auth state is invalid".to_string())?;
    let token = value.get("access_token").and_then(|v| v.as_str()).unwrap_or("");
    if !token.starts_with("pst_") { return Ok(None); }
    Ok(Some(token.to_string()))
}

/// Account row data (email, plan) from the CLI's `/whoami json`. Unlike
/// `/login status` this resolves through the gateway, so the frontend only
/// asks once signed in and treats any failure as "no plan info".
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AccountInfo {
    authenticated: bool,
    email: Option<String>,
    plan: Option<String>,
    status: Option<String>,
    entitled: Option<bool>,
}

#[tauri::command]
async fn account_info(state: State<'_, RunRegistry>, cwd: String) -> Result<AccountInfo, String> {
    let workspace = resolve_workspace(&cwd)?;
    let executable = resolve_executable(&state);
    let shell_env = state.shell_env();

    tauri::async_runtime::spawn_blocking(move || -> Result<AccountInfo, String> {
        let output = Command::new(executable)
            .args(["--output-format", "json", "-p", "/whoami json"])
            .envs(shell_env)
            .current_dir(&workspace)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .output()
            .map_err(|error| format!("Could not start Nakata: {error}"))?;
        let stdout = String::from_utf8_lossy(&output.stdout);
        let last = stdout
            .lines()
            .filter(|line| !line.trim().is_empty())
            .last()
            .ok_or_else(|| "Nakata produced no account output".to_string())?;
        let value: serde_json::Value = serde_json::from_str(last)
            .map_err(|error| format!("Invalid account output: {error}"))?;
        let encoded = value
            .get("result")
            .and_then(|v| v.as_str())
            .ok_or_else(|| "Account output missing result payload".to_string())?;
        serde_json::from_str::<AccountInfo>(encoded)
            .map_err(|error| format!("Account payload is invalid: {error}"))
    })
    .await
    .map_err(|error| format!("Nakata task failed: {error}"))?
}

/// Run `nakata --output-format json -p "<command>"` and return the inner
/// `result` payload (the command's own JSON string), shared by the usage and
/// credits readouts. Mirrors account_info's spawn/parse.
fn run_cli_json(
    executable: &std::path::Path,
    shell_env: &[(String, String)],
    workspace: &std::path::Path,
    command: &str,
) -> Result<String, String> {
    let output = Command::new(executable)
        .args(["--output-format", "json", "-p", command])
        .envs(shell_env.iter().cloned())
        .current_dir(workspace)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .map_err(|error| format!("Could not start Nakata: {error}"))?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    let last = stdout
        .lines()
        .filter(|line| !line.trim().is_empty())
        .last()
        .ok_or_else(|| {
            let err_line = stderr
                .lines()
                .rev()
                .find(|l| !l.trim().is_empty())
                .unwrap_or("Nakata produced no output");
            format!("Nakata produced no output: {err_line}")
        })?;
    let value: serde_json::Value =
        serde_json::from_str(last).map_err(|error| format!("Invalid output: {error}"))?;
    value
        .get("result")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .ok_or_else(|| "Output missing result payload".to_string())
}

/// Save a provider API key locally via `/key <provider> <apiKey>` without
/// posting the secret into a chat thread.
#[tauri::command]
async fn set_provider_key(
    state: State<'_, RunRegistry>,
    cwd: String,
    provider: String,
    api_key: String,
) -> Result<String, String> {
    let clean_provider = provider.trim().to_ascii_lowercase();
    if clean_provider.is_empty()
        || !clean_provider
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err("Invalid provider id".to_string());
    }
    let clean_key = api_key.trim().to_string();
    if clean_key.is_empty() || clean_key.chars().any(char::is_whitespace) {
        return Err("API key cannot be empty or contain spaces".to_string());
    }
    let workspace = resolve_workspace(&cwd)?;
    let executable = resolve_executable(&state);
    let shell_env = state.shell_env();
    tauri::async_runtime::spawn_blocking(move || {
        let command = format!("/key {clean_provider} {clean_key}");
        run_cli_json(&executable, &shell_env, &workspace, &command)
    })
    .await
    .map_err(|error| format!("Nakata task failed: {error}"))?
}

/// Rolling spend (all projects) plus the active session's tokens, for the
/// account menu's usage block. Secret-free: counts and dollar amounts only.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UsageInfo {
    turns: u64,
    input: u64,
    output: u64,
    cost_usd: f64,
    today_usd: f64,
    last7_usd: f64,
    last30_usd: f64,
}

#[tauri::command]
async fn session_usage(
    state: State<'_, RunRegistry>,
    cwd: String,
    session_id: Option<String>,
) -> Result<UsageInfo, String> {
    let workspace = resolve_workspace(&cwd)?;
    let executable = resolve_executable(&state);
    let shell_env = state.shell_env();
    tauri::async_runtime::spawn_blocking(move || -> Result<UsageInfo, String> {
        // With a live thread, resume it so the session tokens are its own;
        // the rolling totals are global either way.
        let command = match session_id.as_deref().filter(|id| !id.trim().is_empty()) {
            Some(id) => format!("/cost json --resume {id}"),
            None => "/cost json".to_string(),
        };
        let encoded = run_cli_json(&executable, &shell_env, &workspace, &command)?;
        serde_json::from_str::<UsageInfo>(&encoded)
            .map_err(|error| format!("Usage payload is invalid: {error}"))
    })
    .await
    .map_err(|error| format!("Nakata task failed: {error}"))?
}

/// Monthly image/video credit balance from `/credits json`. `available` is
/// false before /activate; `creditsRemaining` is a string ("unlimited") for
/// admin accounts, a number otherwise.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreditsInfo {
    available: bool,
    credits_remaining: Option<serde_json::Value>,
    images: Option<serde_json::Value>,
    video_seconds: Option<serde_json::Value>,
}

fn run_bot_cli(
    executable: &std::path::Path,
    shell_env: &[(String, String)],
    args: &[&str],
) -> Result<String, String> {
    let output = Command::new(executable)
        .arg("bot")
        .args(args)
        .envs(shell_env.iter().cloned())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .map_err(|error| format!("Could not start Nakata: {error}"))?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
    }
    Ok(String::from_utf8_lossy(&output.stdout).to_string())
}

fn valid_task_name(name: &str) -> bool {
    name.starts_with("task-")
        && name.len() <= 40
        && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

#[tauri::command]
async fn scheduled_tasks(state: State<'_, RunRegistry>) -> Result<Vec<serde_json::Value>, String> {
    let executable = resolve_executable(&state);
    let shell_env = state.shell_env();
    tauri::async_runtime::spawn_blocking(move || -> Result<Vec<serde_json::Value>, String> {
        let encoded = run_bot_cli(&executable, &shell_env, &["list", "--json"])?;
        let all: Vec<serde_json::Value> = serde_json::from_str(encoded.trim())
            .map_err(|error| format!("Task list is invalid: {error}"))?;
        Ok(all
            .into_iter()
            .filter(|bot| {
                bot.get("name").and_then(|n| n.as_str()).is_some_and(valid_task_name)
                    && (bot.get("schedule").is_some() || bot.get("at").is_some())
            })
            .collect())
    })
    .await
    .map_err(|error| format!("Nakata task failed: {error}"))?
}

#[tauri::command]
async fn scheduled_task_cancel(state: State<'_, RunRegistry>, name: String) -> Result<(), String> {
    if !valid_task_name(&name) {
        return Err(format!("Not a scheduled task: {name}"));
    }
    let executable = resolve_executable(&state);
    let shell_env = state.shell_env();
    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        run_bot_cli(&executable, &shell_env, &["rm", &name]).map(|_| ())
    })
    .await
    .map_err(|error| format!("Nakata task failed: {error}"))?
}

#[tauri::command]
async fn image_credits(state: State<'_, RunRegistry>, cwd: String) -> Result<CreditsInfo, String> {
    let workspace = resolve_workspace(&cwd)?;
    let executable = resolve_executable(&state);
    let shell_env = state.shell_env();
    tauri::async_runtime::spawn_blocking(move || -> Result<CreditsInfo, String> {
        let encoded = run_cli_json(&executable, &shell_env, &workspace, "/credits json")?;
        serde_json::from_str::<CreditsInfo>(&encoded)
            .map_err(|error| format!("Credits payload is invalid: {error}"))
    })
    .await
    .map_err(|error| format!("Nakata task failed: {error}"))?
}

/// One provider's status for Settings → Providers: label, endpoint, the env
/// var that holds its key, whether that key is present, and its model ids.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProviderStatus {
    provider: String,
    label: String,
    base_url: Option<String>,
    key_env: String,
    key_set: bool,
    models: Vec<String>,
}

/// A safe configured-MCP snapshot for Settings. The CLI deliberately omits
/// server commands, arguments, and environment values because those can hold
/// credentials; this is configuration visibility, not a connection diagnostic.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct McpStatus {
    name: String,
    lazy: bool,
    read_only: bool,
    tool_allowlist_count: Option<usize>,
}

/// Provider/credential status for Settings → Providers. Shells out to the
/// CLI's `/models --json` (a pure local read: catalog + env key presence, no
/// network, no model calls) so the desktop shows exactly what the CLI
/// reports. Same single-source rule as list_sessions: the CLI owns provider
/// config, the desktop only reads it.
#[tauri::command]
async fn provider_status(
    state: State<'_, RunRegistry>,
    cwd: String,
) -> Result<Vec<ProviderStatus>, String> {
    let workspace = resolve_workspace(&cwd)?;
    let executable = resolve_executable(&state);
    let shell_env = state.shell_env();

    tauri::async_runtime::spawn_blocking(move || -> Result<Vec<ProviderStatus>, String> {
        let output = Command::new(executable)
            .args(["--lean", "--output-format", "json", "-p", "/models --json"])
            .envs(shell_env)
            .current_dir(&workspace)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .output()
            .map_err(|error| format!("Could not start Nakata: {error}"))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            let msg = format!(
                "Nakata failed to list providers (exit {}): {}",
                output.status.code().unwrap_or(-1),
                stderr.trim()
            );
            eprintln!("[nakata-desktop] provider_status: {msg}");
            return Err(msg);
        }
        let stdout = String::from_utf8_lossy(&output.stdout);
        let last = stdout
            .lines()
            .filter(|line| !line.trim().is_empty())
            .last()
            .ok_or_else(|| {
                let err = format!(
                    "Nakata produced no provider output (stderr: {})",
                    String::from_utf8_lossy(&output.stderr).trim()
                );
                eprintln!("[nakata-desktop] provider_status: {err}");
                err
            })?;
        let value: serde_json::Value = serde_json::from_str(last)
            .map_err(|error| format!("Invalid provider output: {error}"))?;
        let encoded = value
            .get("result")
            .and_then(|v| v.as_str())
            .ok_or_else(|| "Provider output missing result payload".to_string())?;
        let providers: Vec<ProviderStatus> = serde_json::from_str(encoded)
            .map_err(|error| format!("Provider payload is not a list: {error}"))?;
        Ok(providers)
    })
    .await
    .map_err(|error| format!("Nakata task failed: {error}"))?
}

/// Read the CLI's sanitized configured-MCP snapshot. `--lean` guarantees this
/// Settings refresh cannot start eager MCP processes or make network requests.
#[tauri::command]
async fn mcp_status(
    state: State<'_, RunRegistry>,
    cwd: String,
) -> Result<Vec<McpStatus>, String> {
    let workspace = resolve_workspace(&cwd)?;
    let executable = resolve_executable(&state);
    let shell_env = state.shell_env();

    tauri::async_runtime::spawn_blocking(move || -> Result<Vec<McpStatus>, String> {
        let output = Command::new(executable)
            .args(["--lean", "--output-format", "json", "-p", "/mcp --json"])
            .envs(shell_env)
            .current_dir(&workspace)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .output()
            .map_err(|error| format!("Could not start Nakata: {error}"))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            let msg = format!(
                "Nakata failed to list MCP servers (exit {}): {}",
                output.status.code().unwrap_or(-1),
                stderr.trim()
            );
            eprintln!("[nakata-desktop] mcp_status: {msg}");
            return Err(msg);
        }
        let stdout = String::from_utf8_lossy(&output.stdout);
        let last = stdout
            .lines()
            .filter(|line| !line.trim().is_empty())
            .last()
            .ok_or_else(|| {
                let err = format!(
                    "Nakata produced no MCP output (stderr: {})",
                    String::from_utf8_lossy(&output.stderr).trim()
                );
                eprintln!("[nakata-desktop] mcp_status: {err}");
                err
            })?;
        let value: serde_json::Value = serde_json::from_str(last)
            .map_err(|error| format!("Invalid MCP output: {error}"))?;
        let encoded = value
            .get("result")
            .and_then(|v| v.as_str())
            .ok_or_else(|| "MCP output missing result payload".to_string())?;
        serde_json::from_str(encoded)
            .map_err(|error| format!("MCP payload is not a list: {error}"))
    })
    .await
    .map_err(|error| format!("Nakata task failed: {error}"))?
}

#[derive(Serialize)]
struct DesktopPluginStatus {
    index: usize,
    name: String,
    enabled: bool,
}

/// List user-level declarations without importing plugins or exposing options.
#[tauri::command]
fn configured_desktop_plugins(app: AppHandle) -> Result<Vec<DesktopPluginStatus>, String> {
    let home = app.path().home_dir().map_err(|error| error.to_string())?;
    let primary = home.join(".nakata/settings.json");
    let legacy = home.join(".svelka/settings.json");
    let mut file = match std::fs::File::open(primary) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => match std::fs::File::open(legacy) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            result => result,
        },
        result => result,
    }.map_err(|error| error.to_string())?;
    const MAX_BYTES: u64 = 4 * 1024 * 1024;
    if !file.metadata().map_err(|error| error.to_string())?.is_file() {
        return Err("Nakata settings must be a regular file".into());
    }
    let mut bytes = Vec::new();
    (&mut file).take(MAX_BYTES + 1).read_to_end(&mut bytes).map_err(|error| error.to_string())?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err("Nakata settings are too large".into());
    }
    let settings: serde_json::Value = serde_json::from_slice(&bytes).map_err(|_| "Invalid Nakata settings JSON".to_string())?;
    let Some(entries) = settings.get("plugins") else { return Ok(Vec::new()); };
    let entries = entries.as_array().ok_or("Plugins must be an array")?;
    Ok(entries.iter().enumerate().filter_map(|(index, entry)| {
        let name = entry.as_str()
            .or_else(|| entry.get("id").and_then(|id| id.as_str()))
            .or_else(|| entry.get("path").and_then(|path| path.as_str()))?;
        if name.trim().is_empty() { return None; }
        Some(DesktopPluginStatus {
            index,
            name: name.into(),
            enabled: entry.get("enabled").and_then(|value| value.as_bool()) != Some(false),
        })
    }).collect())
}

/// Toggle one existing user plugin declaration without executing plugin code.
#[tauri::command]
fn set_desktop_plugin_enabled(app: AppHandle, index: usize, expected_name: String, enabled: bool) -> Result<(), String> {
    let home = app.path().home_dir().map_err(|error| error.to_string())?;
    let primary = home.join(".nakata/settings.json");
    let legacy = home.join(".svelka/settings.json");
    let path = if primary.exists() { primary } else { legacy };
    let metadata = std::fs::symlink_metadata(&path).map_err(|error| error.to_string())?;
    if !metadata.file_type().is_file() || metadata.len() > 4 * 1024 * 1024 {
        return Err("Settings must be a regular file smaller than 4 MiB".into());
    }
    let bytes = std::fs::read(&path).map_err(|error| error.to_string())?;
    let mut settings: serde_json::Value = serde_json::from_slice(&bytes)
        .map_err(|_| "Invalid settings JSON".to_string())?;
    let entries = settings.get_mut("plugins").and_then(|value| value.as_array_mut())
        .ok_or("Plugins must be an array")?;
    let entry = entries.get_mut(index).ok_or("Plugin entry no longer exists")?;
    let name = entry.as_str().or_else(|| entry.get("id").and_then(|v| v.as_str()))
        .or_else(|| entry.get("path").and_then(|v| v.as_str()))
        .ok_or("Plugin declaration is invalid")?;
    if name.trim().is_empty() { return Err("Plugin name is empty".into()); }
    if name != expected_name { return Err("Plugin settings changed; refresh before updating".into()); }
    if let Some(path_value) = entry.as_str().map(str::to_owned) {
        *entry = serde_json::json!({ "path": path_value, "enabled": enabled });
    } else {
        entry.as_object_mut().ok_or("Plugin declaration is invalid")?
            .insert("enabled".into(), serde_json::Value::Bool(enabled));
    }
    let encoded = serde_json::to_vec_pretty(&settings).map_err(|error| error.to_string())?;
    use std::io::Write as _;
    let parent = path.parent().ok_or("Settings directory is missing")?;
    let temp_path = parent.join(format!(".settings-plugin-{}.tmp", std::process::id()));
    let result = (|| -> Result<(), String> {
        let mut temp = std::fs::OpenOptions::new().write(true).create_new(true)
            .open(&temp_path).map_err(|error| error.to_string())?;
        temp.set_permissions(metadata.permissions()).map_err(|error| error.to_string())?;
        temp.write_all(&encoded).map_err(|error| error.to_string())?;
        temp.sync_all().map_err(|error| error.to_string())?;
        std::fs::rename(&temp_path, &path).map_err(|error| error.to_string())
    })();
    if result.is_err() { let _ = std::fs::remove_file(&temp_path); }
    result?;
    Ok(())
}

/// Delete a persisted session by asking the CLI's `/sessions delete`. Same
/// single-source-of-truth rule as list_sessions: the store is only touched by
/// the CLI, never by the desktop directly.
#[tauri::command]
async fn delete_session(state: State<'_, RunRegistry>, cwd: String, id: String) -> Result<String, String> {
    let workspace = resolve_workspace(&cwd)?;
    let executable = resolve_executable(&state);
    let shell_env = state.shell_env();

    tauri::async_runtime::spawn_blocking(move || -> Result<String, String> {
        let output = Command::new(executable)
            .args(["--output-format", "json", "-p", "/sessions delete", &id])
            .envs(shell_env)
            .current_dir(&workspace)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .output()
            .map_err(|error| format!("Could not start Nakata: {error}"))?;
        let stdout = String::from_utf8_lossy(&output.stdout);
        let last = stdout
            .lines()
            .filter(|line| !line.trim().is_empty())
            .last()
            .ok_or_else(|| "Nakata produced no output".to_string())?;
        let value: serde_json::Value = serde_json::from_str(last)
            .map_err(|error| format!("Invalid output: {error}"))?;
        let encoded = value
            .get("result")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let is_error = value.get("is_error").and_then(|v| v.as_bool()).unwrap_or(false);
        if is_error || !output.status.success() {
            return Err(if encoded.trim().is_empty() {
                "Nakata could not delete the session".to_string()
            } else {
                encoded.trim().to_string()
            });
        }
        Ok(encoded.trim().to_string())
    })
    .await
    .map_err(|error| format!("Nakata task failed: {error}"))?
}

/// Archive or restore a persisted session through the CLI. Archive is
/// reversible metadata, so the desktop never moves or deletes history itself.
#[tauri::command]
async fn set_session_archived(
    state: State<'_, RunRegistry>,
    cwd: String,
    id: String,
    archived: bool,
) -> Result<String, String> {
    let workspace = resolve_workspace(&cwd)?;
    let executable = resolve_executable(&state);
    let shell_env = state.shell_env();
    let action = if archived { "archive" } else { "restore" };
    let prompt = format!("/sessions {action}");

    tauri::async_runtime::spawn_blocking(move || -> Result<String, String> {
        let output = Command::new(executable)
            .args(["--output-format", "json", "-p", &prompt, &id])
            .envs(shell_env)
            .current_dir(&workspace)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .output()
            .map_err(|error| format!("Could not start Nakata: {error}"))?;
        let stdout = String::from_utf8_lossy(&output.stdout);
        let last = stdout
            .lines()
            .filter(|line| !line.trim().is_empty())
            .last()
            .ok_or_else(|| "Nakata produced no output".to_string())?;
        let value: serde_json::Value = serde_json::from_str(last)
            .map_err(|error| format!("Invalid output: {error}"))?;
        let result = value.get("result").and_then(|v| v.as_str()).unwrap_or("");
        let is_error = value.get("is_error").and_then(|v| v.as_bool()).unwrap_or(false);
        if is_error || !output.status.success() {
            return Err(if result.trim().is_empty() {
                "Nakata could not update the session archive state".to_string()
            } else {
                result.trim().to_string()
            });
        }
        Ok(result.trim().to_string())
    })
    .await
    .map_err(|error| format!("Nakata task failed: {error}"))?
}

/// Persist a UI-chosen svelka binary path override (Settings → Engine). An
/// empty value clears the override and falls back to PATH resolution.
#[tauri::command]
fn set_svelka_bin(state: State<'_, RunRegistry>, path: String) -> Result<(), String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        *state.bin_override.lock().unwrap() = None;
        return Ok(());
    }
    let resolved = PathBuf::from(trimmed);
    if !resolved.is_file() {
        return Err(format!("No such file: {}", resolved.display()));
    }
    *state.bin_override.lock().unwrap() = Some(resolved);
    Ok(())
}

// ---------------------------------------------------------------------------
// Git review (M4b): the desktop shells out to `git` so the working-tree view
// is always the real repository state. No libgit2 dependency; commands run in
// the selected workspace and stream their stdout back.
// ---------------------------------------------------------------------------

/// One changed file from `git status --porcelain=v1`. `index`/`worktree` hold
/// the two-letter status codes (XY); `path` is repo-relative.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct GitChange {
    index: String,
    worktree: String,
    path: String,
}

/// A registered, usable Git worktree belonging to the current repository.
/// The desktop only offers these as review targets; arbitrary directories never
/// become a Git-action target merely because a renderer sends their path.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct GitWorktree {
    path: String,
    branch: String,
    head: String,
    detached: bool,
    locked: bool,
    current: bool,
}

fn run_git(workspace: &Path, args: &[&str]) -> Result<String, String> {
    let output = Command::new("git")
        .args(args)
        // A path received from the webview must remain a literal filename,
        // never a git pathspec expression such as `:(exclude)*`.
        .env("GIT_LITERAL_PATHSPECS", "1")
        .current_dir(workspace)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .map_err(|error| format!("Could not run git: {error}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!(
            "git {} failed: {}",
            args.first().copied().unwrap_or(""),
            stderr.trim()
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout).to_string())
}

#[derive(Debug, Clone)]
struct GitWorktreeRecord {
    path: PathBuf,
    branch: String,
    head: String,
    detached: bool,
    locked: bool,
    prunable: bool,
    bare: bool,
}

/// Parse `git worktree list --porcelain -z`. Unlike the human table, this
/// survives spaces/newlines in worktree names and localized Git output.
fn parse_git_worktrees(output: &str) -> Vec<GitWorktreeRecord> {
    let mut records = Vec::new();
    let mut current: Option<GitWorktreeRecord> = None;
    for field in output.split('\0') {
        if field.is_empty() {
            continue;
        }
        if let Some(path) = field.strip_prefix("worktree ") {
            if let Some(record) = current.take() {
                records.push(record);
            }
            current = Some(GitWorktreeRecord {
                path: PathBuf::from(path),
                branch: String::new(),
                head: String::new(),
                detached: false,
                locked: false,
                prunable: false,
                bare: false,
            });
            continue;
        }
        let Some(record) = current.as_mut() else {
            continue;
        };
        if let Some(head) = field.strip_prefix("HEAD ") {
            record.head = head.to_string();
        } else if let Some(branch) = field.strip_prefix("branch refs/heads/") {
            record.branch = branch.to_string();
        } else if field == "detached" {
            record.detached = true;
        } else if field.starts_with("locked") {
            record.locked = true;
        } else if field.starts_with("prunable") {
            record.prunable = true;
        } else if field == "bare" {
            record.bare = true;
        }
    }
    if let Some(record) = current {
        records.push(record);
    }
    records
}

fn registered_git_worktrees(workspace: &Path) -> Result<Vec<GitWorktreeRecord>, String> {
    Ok(parse_git_worktrees(&run_git(
        workspace,
        &["worktree", "list", "--porcelain", "-z"],
    )?))
}

fn git_common_dir(worktree: &Path) -> Result<PathBuf, String> {
    let common = run_git(worktree, &["rev-parse", "--path-format=absolute", "--git-common-dir"])?;
    let path = PathBuf::from(common.trim());
    path.canonicalize()
        .map_err(|error| format!("Could not resolve git common directory: {error}"))
}

/// Resolve an optional UI-selected worktree against Git's current registry.
/// Re-listing at action time prevents stale selectors from targeting a removed
/// directory. Linked worktrees may legally sit outside the workspace tree, so
/// exact registry membership is required instead of a prefix test.
fn resolve_git_worktree(cwd: &str, requested: Option<&str>) -> Result<PathBuf, String> {
    let workspace = resolve_workspace(cwd)?;
    let records = registered_git_worktrees(&workspace)?;
    let requested = requested.map(PathBuf::from);
    let target = match requested {
        Some(path) => path
            .canonicalize()
            .map_err(|_| "Selected Git worktree no longer exists".to_string())?,
        None => records
            .iter()
            .filter_map(|record| {
                let path = record.path.canonicalize().ok()?;
                workspace.starts_with(&path).then_some(path)
            })
            .max_by_key(|path| path.components().count())
            .ok_or_else(|| "Workspace is not inside a registered Git worktree".to_string())?,
    };
    let record = records.iter().find(|record| {
        record
            .path
            .canonicalize()
            .map(|path| path == target)
            .unwrap_or(false)
    });
    let Some(record) = record else {
        return Err("Selected directory is not a registered worktree for this repository".to_string());
    };
    if record.prunable || record.bare {
        return Err("Selected Git worktree is unavailable".to_string());
    }
    let workspace_common = git_common_dir(&workspace)?;
    let target_common = git_common_dir(&target)?;
    if workspace_common != target_common {
        return Err("Selected Git worktree belongs to another repository".to_string());
    }
    Ok(target)
}

fn validate_git_path(path: &str) -> Result<&str, String> {
    let value = path.trim();
    let parsed = Path::new(value);
    if value.is_empty()
        || value.contains('\0')
        || parsed.is_absolute()
        || parsed.components().any(|part| matches!(part, std::path::Component::ParentDir))
    {
        return Err("Git file path must be a repository-relative path".to_string());
    }
    Ok(value)
}

/// Parse `git status --porcelain=v1 -z`. Rename/copy records carry a second
/// NUL-delimited source path; consume it so a filename can never be mistaken
/// for another status record.
fn parse_git_status(output: &str) -> Vec<GitChange> {
    let mut changes = Vec::new();
    let mut fields = output.split('\0');
    while let Some(line) = fields.next() {
        if line.len() < 4 || !line.is_char_boundary(1) || !line.is_char_boundary(2) {
            continue;
        }
        let index = line[..1].to_string();
        let worktree = line[1..2].to_string();
        if matches!(index.as_str(), "R" | "C") || matches!(worktree.as_str(), "R" | "C") {
            let _ = fields.next();
        }
        changes.push(GitChange {
            index,
            worktree,
            path: line[3..].to_string(),
        });
    }
    changes
}

/// List usable worktrees for the repository containing `cwd`.
fn git_worktrees_blocking(cwd: String) -> Result<Vec<GitWorktree>, String> {
    let workspace = resolve_workspace(&cwd)?;
    Ok(registered_git_worktrees(&workspace)?
        .into_iter()
        .filter(|record| !record.prunable && !record.bare && record.path.is_dir())
        .map(|record| GitWorktree {
            current: record
                .path
                .canonicalize()
                .map(|path| workspace.starts_with(path))
                .unwrap_or(false),
            path: record.path.to_string_lossy().into_owned(),
            branch: if record.detached {
                "detached".to_string()
            } else if record.branch.is_empty() {
                "unborn".to_string()
            } else {
                record.branch
            },
            head: record.head,
            detached: record.detached,
            locked: record.locked,
        })
        .collect())
}

/// Lowercase ASCII slug for branch names: keep [a-z0-9], fold runs of any
/// other character to a single `-`, trim edges, cap at 40 chars.
fn worktree_branch_slug(name: &str) -> String {
    let mut slug = String::new();
    for ch in name.chars() {
        let lower = ch.to_ascii_lowercase();
        if lower.is_ascii_alphanumeric() {
            slug.push(lower);
        } else if !slug.ends_with('-') && !slug.is_empty() {
            slug.push('-');
        }
    }
    let trimmed = slug.trim_matches('-').to_string();
    let mut capped: String = trimmed.chars().take(40).collect();
    while capped.ends_with('-') {
        capped.pop();
    }
    capped
}

/// Directory name for an isolated worktree checkout: the sanitized thread id
/// is safe as-is (frontend ids are `thread-<n>`); anything else must survive
/// the same filter so a hostile label can never escape the worktree root.
fn worktree_dir_name(thread_id: &str) -> Result<String, String> {
    let mut dir = String::new();
    for ch in thread_id.chars() {
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
            dir.push(ch);
        } else if !dir.ends_with('-') && !dir.is_empty() {
            dir.push('-');
        }
    }
    let dir = dir.trim_matches('-').to_string();
    if dir.is_empty() {
        return Err("Thread id produced no usable worktree directory name".to_string());
    }
    Ok(dir)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct CreatedWorktree {
    path: String,
    branch: String,
}

/// Create an isolated linked worktree for a conversation thread. Checkouts
/// live under ~/.nakata/worktrees/<repo-hash>/<thread-id>, never inside the
/// repository (a nested checkout would pollute status, search and watchers).
/// The branch name carries a short ascii slug plus the thread id so two
/// threads started from the same title never collide.
fn git_worktree_create_blocking(
    cwd: String,
    thread_id: String,
    title: Option<String>,
) -> Result<CreatedWorktree, String> {
    let workspace = resolve_workspace(&cwd)?;
    let dir_name = worktree_dir_name(&thread_id)?;
    let repo_hash = {
        // Stable per-repository key: hash the resolved common git dir. A tiny
        // FNV-1a over the path keeps this dependency-free.
        let common = git_common_dir(&workspace)?;
        let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
        for byte in common.to_string_lossy().as_bytes() {
            hash ^= u64::from(*byte);
            hash = hash.wrapping_mul(0x100_0000_01b3);
        }
        format!("{hash:016x}")
    };
    let root = std::env::var_os("HOME")
        .ok_or_else(|| "HOME is not set".to_string())
        .map(PathBuf::from)?
        .join(".nakata")
        .join("worktrees")
        .join(&repo_hash)
        .join(&dir_name);

    let slug = worktree_branch_slug(title.as_deref().unwrap_or(""));
    let suffix: String = dir_name.chars().rev().take(12).collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    let branch = if slug.is_empty() {
        format!("svelka/{suffix}")
    } else {
        format!("svelka/{slug}-{suffix}")
    };
    run_git(
        &workspace,
        &[
            "worktree",
            "add",
            "-b",
            &branch,
            root.to_string_lossy().as_ref(),
        ],
    )?;

    // Re-list through Git's own registry so the UI gets the canonicalized
    // path exactly as every other worktree consumer sees it.
    let root_canonical = root.canonicalize().unwrap_or_else(|_| root.clone());
    let created = registered_git_worktrees(&workspace)?
        .into_iter()
        .find(|record| {
            record
                .path
                .canonicalize()
                .map(|p| p == root_canonical)
                .unwrap_or(false)
        })
        .ok_or_else(|| "Worktree was created but not registered".to_string())?;
    Ok(CreatedWorktree {
        path: created.path.to_string_lossy().into_owned(),
        branch: created.branch,
    })
}

/// Remove a linked worktree. Refuses unless the directory is one of this
/// repository's registered linked worktrees under the managed root, so an
/// arbitrary user path can never be deleted through this command. When the
/// working tree is dirty or its branch holds unmerged commits, removal fails
/// unless `force` is set; the UI asks before ever sending force.
fn git_worktree_remove_blocking(cwd: String, path: String, force: Option<bool>) -> Result<(), String> {
    let workspace = resolve_workspace(&cwd)?;
    let target = PathBuf::from(&path).canonicalize().map_err(|_| {
        "Worktree directory no longer exists".to_string()
    })?;
    let records = registered_git_worktrees(&workspace)?;
    let record = records
        .iter()
        .find(|record| record.path.canonicalize().map(|p| p == target).unwrap_or(false))
        .ok_or_else(|| {
            "Directory is not a registered worktree of this repository".to_string()
        })?;
    if record.bare || record.locked {
        return Err("Refusing to remove a bare or locked worktree".to_string());
    }
    // Managed-root membership: both the main checkout and foreign checkouts
    // are rejected before any destructive call happens. Both sides are
    // canonicalized so symlinked temp/home paths compare equal.
    let managed_root = std::env::var_os("HOME")
        .ok_or_else(|| "HOME is not set".to_string())
        .map(PathBuf::from)?
        .join(".nakata")
        .join("worktrees");
    let managed_root = managed_root.canonicalize().unwrap_or(managed_root);
    if !target.starts_with(&managed_root) {
        return Err("Refusing to remove a worktree outside the managed root".to_string());
    }

    let force = force.unwrap_or(false);
    if !force {
        let dirty = run_git(
            &target,
            &["status", "--porcelain=v1", "-z", "--untracked-files=all"],
        )?
        .split('\0')
        .any(|field| !field.is_empty());
        if dirty {
            return Err(
                "Worktree has uncommitted changes; nothing was deleted".to_string(),
            );
        }
        let branch = record.branch.clone();
        if !branch.is_empty() {
            let merged = run_git(
                &workspace,
                &["merge-base", "--is-ancestor", &branch, "HEAD"],
            )
            .is_ok();
            if !merged {
                return Err(format!(
                    "Branch {branch} has commits not on HEAD; nothing was deleted"
                ));
            }
        }
    }
    let mut remove_args = vec!["worktree".to_string(), "remove".to_string()];
    if force {
        remove_args.push("--force".to_string());
    }
    remove_args.push(target.to_string_lossy().into_owned());
    let remove_refs: Vec<&str> = remove_args.iter().map(String::as_str).collect();
    run_git(&workspace, &remove_refs)?;
    // The branch is only removed when Git considers it merged; --force skips
    // that guard entirely, so after a forced removal the branch stays.
    if !force {
        let branch = record.branch.clone();
        if !branch.is_empty() {
            let _ = run_git(&workspace, &["branch", "-d", &branch]);
        }
    }
    Ok(())
}

/// List changed files in the workspace working tree.
fn git_status_blocking(cwd: String, worktree: Option<String>) -> Result<Vec<GitChange>, String> {
    let workspace = resolve_git_worktree(&cwd, worktree.as_deref())?;
    let out = run_git(&workspace, &["status", "--porcelain=v1", "-z", "--untracked-files=all"])?;
    Ok(parse_git_status(&out))
}

/// Unified diff of a file against the index (staged) or HEAD (unstaged).
fn git_diff_blocking(cwd: String, worktree: Option<String>, path: String) -> Result<String, String> {
    let workspace = resolve_git_worktree(&cwd, worktree.as_deref())?;
    let path = validate_git_path(&path)?;
    let unstaged = run_git(&workspace, &["diff", "--", path])?;
    let staged = run_git(&workspace, &["diff", "--cached", "--", path])?;
    Ok(format!("{staged}{unstaged}"))
}

/// Stage a file (`git add`).
fn git_stage_blocking(cwd: String, worktree: Option<String>, path: String) -> Result<(), String> {
    let workspace = resolve_git_worktree(&cwd, worktree.as_deref())?;
    let path = validate_git_path(&path)?;
    run_git(&workspace, &["add", "--", path]).map(|_| ())
}

/// Unstage a file (`git restore --staged`).
fn git_unstage_blocking(cwd: String, worktree: Option<String>, path: String) -> Result<(), String> {
    let workspace = resolve_git_worktree(&cwd, worktree.as_deref())?;
    let path = validate_git_path(&path)?;
    run_git(&workspace, &["restore", "--staged", "--", path]).map(|_| ())
}

/// Revert working-tree changes for a file (`git restore`). Staged content is
/// left untouched so a revert never silently discards staged work.
fn git_revert_blocking(cwd: String, worktree: Option<String>, path: String) -> Result<(), String> {
    let workspace = resolve_git_worktree(&cwd, worktree.as_deref())?;
    let path = validate_git_path(&path)?;
    run_git(&workspace, &["restore", "--", path]).map(|_| ())
}

/// Commit the currently staged changes with a message.
fn git_commit_blocking(cwd: String, worktree: Option<String>, message: String) -> Result<(), String> {
    let workspace = resolve_git_worktree(&cwd, worktree.as_deref())?;
    run_git(&workspace, &["commit", "-m", &message]).map(|_| ())
}

/// Current branch name for the workspace, or the short HEAD SHA when
/// detached. Lets the review pane show which branch the changes belong to
/// ("Last turn" scope needs the branch context too). Uses `symbolic-ref`
/// first because it resolves the branch even in a fresh repo with no
/// commits yet (`rev-parse --abbrev-ref HEAD` errors on an unborn HEAD).
fn git_branch_blocking(cwd: String, worktree: Option<String>) -> Result<String, String> {
    let workspace = resolve_git_worktree(&cwd, worktree.as_deref())?;
    if let Ok(branch) = run_git(&workspace, &["symbolic-ref", "--short", "HEAD"]) {
        let branch = branch.trim();
        if !branch.is_empty() {
            return Ok(branch.to_string());
        }
    }
    // Detached HEAD (or an unborn HEAD that symbolic-ref could not name):
    // fall back to the short commit id when one exists.
    let sha = run_git(&workspace, &["rev-parse", "--short", "HEAD"])?;
    Ok(sha.trim().to_string())
}

/// List persisted sessions for a workspace by asking the CLI's `/sessions
/// --json` command. The CLI owns session storage (~/.nakata/sessions.db), so
/// the desktop never reads or writes that store directly — same state, one
/// source of truth, exactly like the Nakata desktop principle.
#[tauri::command]
async fn list_sessions(state: State<'_, RunRegistry>, cwd: String) -> Result<Vec<SessionInfo>, String> {
    let workspace = resolve_workspace(&cwd)?;
    let executable = resolve_executable(&state);
    let shell_env = state.shell_env();

    tauri::async_runtime::spawn_blocking(move || -> Result<Vec<SessionInfo>, String> {
        let output = Command::new(executable)
            .args(["--output-format", "json", "-p", "/sessions --json"])
            .envs(shell_env)
            .current_dir(&workspace)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .output()
            .map_err(|error| format!("Could not start Nakata: {error}"))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(format!(
                "Nakata failed to list sessions (exit {}): {}",
                output.status.code().unwrap_or(-1),
                stderr.trim()
            ));
        }
        // The CLI emits one JSON object per stdout line in json mode; the
        // terminal result line carries `result` as a JSON-encoded array string.
        let stdout = String::from_utf8_lossy(&output.stdout);
        let last = stdout
            .lines()
            .filter(|line| !line.trim().is_empty())
            .last()
            .ok_or_else(|| "Nakata produced no session output".to_string())?;
        let value: serde_json::Value = serde_json::from_str(last)
            .map_err(|error| format!("Invalid session output: {error}"))?;
        let encoded = value
            .get("result")
            .and_then(|v| v.as_str())
            .ok_or_else(|| "Session output missing result payload".to_string())?;
        let sessions: Vec<SessionInfo> = serde_json::from_str(encoded)
            .map_err(|error| format!("Session payload is not a list: {error}"))?;
        Ok(sessions)
    })
    .await
    .map_err(|error| format!("Nakata task failed: {error}"))?
}

/// Ask the CLI for the current context-window breakdown (`/ctx --json`) and
/// return it as a structured value for the status-bar hover.
#[tauri::command]
async fn ctx_breakdown(state: State<'_, RunRegistry>, cwd: String) -> Result<CtxBreakdown, String> {
    let workspace = resolve_workspace(&cwd)?;
    let executable = resolve_executable(&state);
    let shell_env = state.shell_env();

    tauri::async_runtime::spawn_blocking(move || -> Result<CtxBreakdown, String> {
        let output = Command::new(executable)
            .args(["--output-format", "json", "-p", "/ctx --json"])
            .envs(shell_env)
            .current_dir(&workspace)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .output()
            .map_err(|error| format!("Could not start Nakata: {error}"))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(format!(
                "Nakata failed to report context (exit {}): {}",
                output.status.code().unwrap_or(-1),
                stderr.trim()
            ));
        }
        let stdout = String::from_utf8_lossy(&output.stdout);
        let last = stdout
            .lines()
            .filter(|line| !line.trim().is_empty())
            .last()
            .ok_or_else(|| "Nakata produced no context output".to_string())?;
        let value: serde_json::Value = serde_json::from_str(last)
            .map_err(|error| format!("Invalid context output: {error}"))?;
        let encoded = value
            .get("result")
            .and_then(|v| v.as_str())
            .ok_or_else(|| "Context output missing result payload".to_string())?;
        serde_json::from_str(encoded)
            .map_err(|error| format!("Context payload is not a breakdown: {error}"))
    })
    .await
    .map_err(|error| format!("Nakata task failed: {error}"))?
}

/// Read a persisted session transcript file directly. Unlike read_file, the
/// session store lives outside the workspace (~/.nakata/projects/...), so this
/// command takes the absolute path returned by list_sessions and reads it with
/// a size cap. Pure local read; the CLI owns the store, the desktop only peeks
/// so the transcript panel can render past runs.
#[tauri::command]
fn read_session(path: String) -> Result<String, String> {
    let expanded = if let Some(rest) = path.strip_prefix("~/") {
        std::env::var("HOME").unwrap_or_default() + "/" + rest
    } else {
        path
    };
    let target = std::path::PathBuf::from(expanded);
    if !target.is_file() {
        return Err(format!("Not a file: {}", target.display()));
    }
    let size = std::fs::metadata(&target)
        .map_err(|error| format!("Could not stat file: {}", error))?
        .len();
    if size > MAX_READ_BYTES {
        return Err(format!(
            "Session file too large ({} bytes): {}",
            size,
            target.display()
        ));
    }
    std::fs::read_to_string(&target)
        .map_err(|error| format!("Could not read session: {}", error))
}

/// Full-text search over past conversations: which of these session files
/// mention `query` in a user or assistant message (case-insensitive). Only
/// `.jsonl` files under the size cap are read; tool output is ignored so a
/// match means something said in the chat. Runs off the UI thread.
#[tauri::command]
async fn search_sessions(paths: Vec<String>, query: String) -> Result<Vec<String>, String> {
    let needle = query.trim().to_lowercase();
    if needle.chars().count() < 2 {
        return Ok(Vec::new());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let home = std::env::var("HOME").unwrap_or_default();
        let mut hits = Vec::new();
        for path in paths.into_iter().take(2000) {
            let expanded = match path.strip_prefix("~/") {
                Some(rest) => format!("{home}/{rest}"),
                None => path.clone(),
            };
            let target = PathBuf::from(&expanded);
            if target.extension().and_then(|e| e.to_str()) != Some("jsonl") {
                continue;
            }
            let Ok(meta) = std::fs::metadata(&target) else { continue };
            if !meta.is_file() || meta.len() > MAX_READ_BYTES {
                continue;
            }
            let Ok(text) = std::fs::read_to_string(&target) else { continue };
            if !text.to_lowercase().contains(&needle) {
                continue; // cheap reject before parsing
            }
            let said = text.lines().any(|line| {
                let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else { return false };
                let role = v.get("type").or_else(|| v.get("role")).and_then(|r| r.as_str());
                if !matches!(role, Some("user") | Some("assistant")) {
                    return false;
                }
                let content = v.get("content").or_else(|| v.get("text")).and_then(|c| c.as_str()).unwrap_or("");
                // Ignore model-only context the CLI appends to stored user turns.
                let shown = content
                    .split("\n\n[compiled task context]")
                    .next()
                    .unwrap_or("")
                    .split("\n\n[dispatch hint]")
                    .next()
                    .unwrap_or("")
                    .split("\n\n[hook context]")
                    .next()
                    .unwrap_or("");
                shown.to_lowercase().contains(&needle)
            });
            if said {
                hits.push(path);
            }
        }
        hits
    })
    .await
    .map_err(|e| format!("Search failed: {e}"))
}

/// Kill and reap the child inside the slot, if any. Returns whether a child was
/// actually taken, so callers can distinguish "cancelled" from "already gone".
fn cancel_slot(slot: &ChildSlot) -> bool {
    let mut guard = slot.lock().unwrap();
    if let Some(mut child) = guard.take() {
        // SIGTERM first: the CLI's handler stops its background jobs (they
        // live in their own process groups, so a bare SIGKILL of the CLI left
        // them running after Stop). Escalate to SIGKILL after a short grace.
        #[cfg(unix)]
        {
            let _ = Command::new("kill")
                .args(["-TERM", &child.id().to_string()])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
            let deadline = std::time::Instant::now() + std::time::Duration::from_millis(1500);
            while std::time::Instant::now() < deadline {
                match child.try_wait() {
                    Ok(Some(_)) => return true,
                    Ok(None) => std::thread::sleep(std::time::Duration::from_millis(50)),
                    Err(_) => break,
                }
            }
        }
        let _ = child.kill();
        let _ = child.wait();
        true
    } else {
        false
    }
}

/// One `ask_answer` NDJSON line for the CLI's --ask-stdin channel.
fn answer_line(
    question_id: &str,
    answers: Option<Vec<String>>,
    dismissed: bool,
) -> Result<String, String> {
    let id = question_id.trim();
    if id.is_empty() || id.len() > 128 {
        return Err("Invalid question id".into());
    }
    let value = if dismissed {
        serde_json::json!({ "type": "ask_answer", "id": id, "dismissed": true })
    } else {
        let answers = answers.unwrap_or_default();
        if answers.iter().all(|a| a.trim().is_empty()) {
            return Err("Pick an option or dismiss the question".into());
        }
        serde_json::json!({ "type": "ask_answer", "id": id, "answers": answers })
    };
    Ok(format!("{value}\n"))
}

/// Answer (or dismiss) an agent question raised by an active run. The run's
/// child keeps its stdin open (`--ask-stdin`); the answer is written there.
#[tauri::command]
fn host_reply(
    state: State<'_, RunRegistry>,
    run_id: String,
    request_id: String,
    result: Option<serde_json::Value>,
    error: Option<String>,
) -> Result<(), String> {
    let id = request_id.trim();
    if id.is_empty() || id.len() > 128 {
        return Err("Invalid request id".into());
    }
    let value = match error {
        Some(error) => serde_json::json!({ "type": "host_reply", "id": id, "ok": false, "error": error }),
        None => serde_json::json!({ "type": "host_reply", "id": id, "ok": true, "result": result.unwrap_or(serde_json::Value::Null) }),
    };
    let line = format!("{value}\n");
    let slot = state
        .children
        .lock()
        .unwrap()
        .get(&run_id)
        .cloned()
        .ok_or_else(|| "That run is no longer active".to_string())?;
    let mut guard = slot.lock().unwrap();
    let stdin = guard
        .as_mut()
        .and_then(|child| child.stdin.as_mut())
        .ok_or_else(|| "That run is no longer accepting replies".to_string())?;
    stdin
        .write_all(line.as_bytes())
        .and_then(|_| stdin.flush())
        .map_err(|error| format!("Could not deliver the reply: {error}"))
}

#[tauri::command]
fn answer_question(
    state: State<'_, RunRegistry>,
    run_id: String,
    question_id: String,
    answers: Option<Vec<String>>,
    dismissed: Option<bool>,
) -> Result<(), String> {
    let line = answer_line(&question_id, answers, dismissed.unwrap_or(false))?;
    let slot = state
        .children
        .lock()
        .unwrap()
        .get(&run_id)
        .cloned()
        .ok_or_else(|| "That run is no longer active".to_string())?;
    let mut guard = slot.lock().unwrap();
    let stdin = guard
        .as_mut()
        .and_then(|child| child.stdin.as_mut())
        .ok_or_else(|| "That run is no longer accepting answers".to_string())?;
    stdin
        .write_all(line.as_bytes())
        .and_then(|_| stdin.flush())
        .map_err(|error| format!("Could not deliver the answer: {error}"))
}

/// Ask a running Bash/Monitor call of this run to keep going in the
/// background (the TUI's Ctrl+G): the CLI detaches it, the turn stops waiting
/// on it, and its tool result names the background process.
#[tauri::command]
fn background_tool(state: State<'_, RunRegistry>, run_id: String, tool_id: String) -> Result<(), String> {
    if tool_id.trim().is_empty() {
        return Err("No tool to move to the background".into());
    }
    let line = format!("{}\n", serde_json::json!({ "type": "background_tool", "id": tool_id }));
    let slot = state
        .children
        .lock()
        .unwrap()
        .get(&run_id)
        .cloned()
        .ok_or_else(|| "That run is no longer active".to_string())?;
    let mut guard = slot.lock().unwrap();
    let stdin = guard
        .as_mut()
        .and_then(|child| child.stdin.as_mut())
        .ok_or_else(|| "That run is no longer accepting input".to_string())?;
    stdin
        .write_all(line.as_bytes())
        .and_then(|_| stdin.flush())
        .map_err(|error| format!("Could not reach the run: {error}"))
}

fn user_message_line(content: &str) -> Result<String, String> {
    if content.trim().is_empty() {
        return Err("Message cannot be empty".into());
    }
    let value = serde_json::json!({ "type": "user", "content": content });
    Ok(format!("{value}\n"))
}

/// Hand a message typed mid-run to the active run's CLI (`--input-format
/// stream-json`). The CLI folds it in at its next safe point and echoes a
/// `steered` event. An error means the run is gone or its input is already
/// closed; the UI then keeps the message queued for the next run, so nothing
/// is lost.
#[tauri::command]
fn send_user_message(
    state: State<'_, RunRegistry>,
    run_id: String,
    content: String,
) -> Result<(), String> {
    let line = user_message_line(&content)?;
    let slot = state
        .children
        .lock()
        .unwrap()
        .get(&run_id)
        .cloned()
        .ok_or_else(|| "That run is no longer active".to_string())?;
    let mut guard = slot.lock().unwrap();
    let stdin = guard
        .as_mut()
        .and_then(|child| child.stdin.as_mut())
        .ok_or_else(|| "That run is no longer accepting messages".to_string())?;
    stdin
        .write_all(line.as_bytes())
        .and_then(|_| stdin.flush())
        .map_err(|error| format!("Could not deliver the message: {error}"))
}

/// True while the child is still running (not exited, not already reaped).
fn child_alive(slot: &ChildSlot) -> bool {
    let mut guard = slot.lock().unwrap();
    match guard.as_mut() {
        Some(child) => matches!(child.try_wait(), Ok(None)),
        None => false,
    }
}

/// Write one stream-json user line to the child's stdin. The handle is taken
/// out while writing (as the first-prompt path does) so a large line never
/// holds the slot lock against cancel_run. Err means stdin is gone or the
/// write failed — the caller then retires the child.
fn write_user_line(slot: &ChildSlot, line: &str) -> Result<(), ()> {
    let mut stdin = slot.lock().unwrap().as_mut().and_then(|child| child.stdin.take());
    let wrote = stdin
        .as_mut()
        .map(|pipe| pipe.write_all(line.as_bytes()).and_then(|_| pipe.flush()));
    match wrote {
        Some(Ok(())) => {
            if let Some(child) = slot.lock().unwrap().as_mut() {
                child.stdin = stdin.take();
            }
            Ok(())
        }
        _ => Err(()),
    }
}

/// Read NDJSON events off one turn's stdout, emitting each to the UI and
/// collecting `steered` lines, until the `result` event. Returns that raw
/// result line, or None if the stream ended first (the child exited/was killed).
/// Does not touch stdin or reap the child, so the child stays reusable.
fn pump_turn(
    app: &AppHandle,
    reader: &mut BufReader<std::process::ChildStdout>,
    run_id: &str,
    steered: &mut Vec<String>,
    // Warm reuse writes this turn's prompt to the kept-alive child's stdin; the
    // CLI then echoes it back as a `steered` line. That echo is the turn's own
    // prompt (already shown as `submitted`), not a mid-run message — swallow it
    // once so the chat never shows the user's message twice.
    mut own_prompt_echo: Option<&str>,
) -> Option<String> {
    let mut line = String::new();
    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) | Err(_) => return None,
            Ok(_) => {}
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Ok(event) = parse_stream_line(trimmed) {
            let typ = event.get("type").and_then(|t| t.as_str());
            if typ == Some("steered") {
                if let Some(content) = event.get("content").and_then(|c| c.as_str()) {
                    if own_prompt_echo.is_some_and(|p| p.trim() == content.trim()) {
                        own_prompt_echo = None;
                        continue;
                    }
                    steered.push(content.to_string());
                }
            }
            let result_line = (typ == Some("result")).then(|| trimmed.to_string());
            let _ = app.emit(
                "svelka://run-event",
                RunEventPayload {
                    run_id: run_id.to_string(),
                    event,
                },
            );
            if result_line.is_some() {
                return result_line;
            }
        }
    }
}

/// Park a child for reuse: it replaces any child parked for the same session
/// (or the old spare), dead children are dropped, and past WARM_POOL_MAX
/// sessions the least recently parked one is retired. The spare does not count
/// toward the limit.
fn store_warm(handle: &Arc<Mutex<Vec<WarmRun>>>, warm: WarmRun) {
    let mut pool = handle.lock().unwrap();
    let mut keep = Vec::with_capacity(pool.len() + 1);
    for old in pool.drain(..) {
        if old.session == warm.session || !child_alive(&old.slot) {
            cancel_slot(&old.slot);
        } else {
            keep.push(old);
        }
    }
    keep.push(warm);
    while keep.iter().filter(|w| !w.session.is_empty()).count() > WARM_POOL_MAX {
        let oldest = keep.iter().position(|w| !w.session.is_empty()).expect("counted above");
        let old = keep.remove(oldest);
        cancel_slot(&old.slot);
    }
    *pool = keep;
}

/// Take the parked child that can run this turn: the one resumed on the
/// requested session, or — for a brand-new thread — the spare. Everything
/// else stays parked.
fn take_warm(
    handle: &Arc<Mutex<Vec<WarmRun>>>,
    session: &str,
    model: &Option<String>,
    permission: &str,
    effort: &Option<String>,
    persona: &Option<String>,
    tools: &Option<String>,
    workspace: &PathBuf,
) -> Option<WarmRun> {
    let mut pool = handle.lock().unwrap();
    let pos = pool.iter().position(|w| {
        w.session == session
            && &w.model == model
            && w.permission == permission
            && &w.effort == effort
            && &w.persona == persona
            && &w.tools == tools
            && &w.workspace == workspace
    })?;
    let warm = pool.remove(pos);
    if child_alive(&warm.slot) {
        Some(warm)
    } else {
        cancel_slot(&warm.slot);
        None
    }
}

/// Start a spare CLI child for the next new thread: it boots and waits for
/// its first stdin line, so that first turn skips process start-up. Called by
/// the UI when an empty thread is open; a matching live spare is kept as is.
#[tauri::command]
async fn prewarm_run(
    state: State<'_, RunRegistry>,
    cwd: String,
    permission_mode: String,
    model: Option<String>,
    effort: Option<String>,
) -> Result<bool, String> {
    let workspace = run_workspace(&permission_mode, &cwd)?;
    let effort_env = effort_env_for(&effort)?;
    {
        let pool = state.warm.lock().unwrap();
        if pool.iter().any(|w| {
            w.session.is_empty()
                && w.model == model
                && w.permission == permission_mode
                && w.effort == effort
                && w.persona.is_none()
                && w.tools.is_none()
                && w.workspace == workspace
                && child_alive(&w.slot)
        }) {
            return Ok(false);
        }
    }
    // The prompt is never an argument (it goes over stdin), so any text works.
    let args = command_args("prewarm", &permission_mode, None, model.as_deref(), None, None)?;
    let executable = resolve_executable(&state);
    let shell_env = state.shell_env();
    let warm_handle = state.warm.clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<bool, String> {
        let mut child = Command::new(executable)
            .args(args)
            .envs(shell_env)
            .envs(effort_env)
            .current_dir(&workspace)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|error| format!("Could not start Nakata: {error}"))?;
        let stdout = child.stdout.take().expect("piped stdout");
        let stderr = child.stderr.take().expect("piped stderr");
        let stderr_tail = drain_stderr(stderr);
        let slot: ChildSlot = Arc::new(Mutex::new(Some(child)));
        store_warm(
            &warm_handle,
            WarmRun {
                slot,
                stdout: BufReader::new(stdout),
                stderr_tail,
                session: String::new(),
                model,
                permission: permission_mode,
                effort,
                persona: None,
                tools: None,
                workspace,
            },
        );
        Ok(true)
    })
    .await
    .map_err(|error| format!("Nakata task failed: {error}"))?
}

fn format_stderr_excerpt(tail: &[String], max_chars: usize) -> String {
    let meaningful: Vec<&str> = tail
        .iter()
        .map(String::as_str)
        .filter(|line| {
            !(line.starts_with("[nakata] Free coding:")
                || line.starts_with("[tiered] Tool surface")
                || line.starts_with("[lean] lean mode")
                || line.starts_with("[memory] Mnemonics unavailable"))
        })
        .collect();
    let joined = if meaningful.is_empty() {
        tail.join(" | ")
    } else {
        meaningful.join(" | ")
    };
    let count = joined.chars().count();
    if count > max_chars {
        joined.chars().skip(count - max_chars).collect()
    } else {
        joined
    }
}

/// Where a run executes: Chat mode keeps its own folder.
fn run_workspace(permission_mode: &str, cwd: &str) -> Result<PathBuf, String> {
    if permission_mode == "chat" {
        let home = std::env::var_os("HOME").ok_or_else(|| "HOME is not set".to_string())?;
        let dir = PathBuf::from(home).join("Nakata Chat");
        std::fs::create_dir_all(&dir).map_err(|e| format!("Could not create {}: {e}", dir.display()))?;
        Ok(dir)
    } else {
        resolve_workspace(cwd)
    }
}

/// Reasoning effort travels as the env var the CLI's /effort command sets.
/// Only known levels pass; anything else is rejected, never forwarded.
fn effort_env_for(effort: &Option<String>) -> Result<Vec<(&'static str, String)>, String> {
    match effort.as_deref().map(str::trim) {
        None | Some("") => Ok(Vec::new()),
        Some(level @ ("low" | "medium" | "high" | "max" | "ultracode")) => Ok(vec![("SVELKA_EFFORT", level.to_string())]),
        Some(other) => Err(format!("Unsupported effort level: {other}")),
    }
}

/// Keep the last few stderr lines of a child, draining the pipe for its whole
/// life so a noisy diagnostics stream can never block it.
fn drain_stderr(stderr: std::process::ChildStderr) -> Arc<Mutex<std::collections::VecDeque<String>>> {
    let tail = Arc::new(Mutex::new(std::collections::VecDeque::<String>::new()));
    let sink = tail.clone();
    std::thread::spawn(move || {
        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
            let mut tail = sink.lock().unwrap();
            tail.push_back(line);
            if tail.len() > 6 {
                tail.pop_front();
            }
        }
    });
    tail
}

#[tauri::command]
async fn run_svelka(
    app: AppHandle,
    state: State<'_, RunRegistry>,
    prompt: String,
    cwd: String,
    permission_mode: String,
    session_id: Option<String>,
    model: Option<String>,
    effort: Option<String>,
    agent_persona: Option<String>,
    agent_tools: Option<String>,
    request_id: Option<String>,
) -> Result<RunResponse, String> {
    let workspace = run_workspace(&permission_mode, &cwd)?;
    let effort_env = effort_env_for(&effort)?;
    let args = command_args(
        &prompt,
        &permission_mode,
        session_id.as_deref(),
        model.as_deref(),
        agent_persona.as_deref(),
        agent_tools.as_deref(),
    )?;
    let executable = resolve_executable(&state);
    let shell_env = state.shell_env();
    let run_id = sanitized_run_id(request_id.as_deref()).unwrap_or_else(new_run_id);
    {
        let children = state.children.lock().unwrap();
        if children.contains_key(&run_id) {
            return Err(format!("A run with id {run_id} is already active"));
        }
    }
    let children = state.children.clone();
    let warm_handle = state.warm.clone();

    tauri::async_runtime::spawn_blocking(move || -> Result<RunResponse, String> {
        // Two gates. Keeping a child warm only needs the result to carry a
        // session id — true even on the first turn, which creates the session —
        // so the SECOND turn is already warm. Reusing one needs a session id on
        // the request to resume. Chat mode has no durable session, so neither.
        // Chat sessions are durable too (they live in ~/Nakata Chat), so both
        // modes keep and reuse children. An empty session takes the spare.
        let req_session = session_id.clone().unwrap_or_default();
        let req_session = req_session.trim().to_string();

        // ---- Fast path: continue the kept-alive child for this session. ----
        // Commit to the warm turn only once the prompt is on the wire; before
        // that, any mismatch or failure yields None and falls through to a fresh
        // spawn, so a turn is never lost or run twice.
        let warm_outcome: Option<Result<RunResponse, String>> = (|| {
            let mut warm = take_warm(
                &warm_handle,
                &req_session,
                &model,
                &permission_mode,
                &effort,
                &agent_persona,
                &agent_tools,
                &workspace,
            )?;
            // A spare has never seen a prompt, so nothing will be echoed back.
            let spare = warm.session.is_empty();
            // Register under this turn's run id so cancel / steering / ask-stdin
            // reach the child exactly as they do for a fresh spawn.
            children.lock().unwrap().insert(run_id.clone(), warm.slot.clone());
            let line = match user_message_line(&prompt) {
                Ok(line) => line,
                Err(error) => {
                    children.lock().unwrap().remove(&run_id);
                    cancel_slot(&warm.slot);
                    return Some(Err(error));
                }
            };
            if write_user_line(&warm.slot, &line).is_err() {
                // Prompt never delivered: nothing ran, so fall back cleanly.
                children.lock().unwrap().remove(&run_id);
                cancel_slot(&warm.slot);
                return None;
            }
            let mut steered = Vec::new();
            match pump_turn(&app, &mut warm.stdout, &run_id, &mut steered, if spare { None } else { Some(prompt.as_str()) }) {
                Some(last) => {
                    children.lock().unwrap().remove(&run_id);
                    match parse_result_line(&last, true) {
                        Ok(mut response) => {
                            response.steered = steered;
                            match response.session_id.clone() {
                                Some(id) => {
                                    warm.session = id;
                                    store_warm(&warm_handle, warm);
                                }
                                // No session to resume next time: never park it
                                // as the spare (it has already run a turn).
                                None => {
                                    cancel_slot(&warm.slot);
                                }
                            }
                            Some(Ok(response))
                        }
                        Err(error) => {
                            cancel_slot(&warm.slot);
                            Some(Err(error))
                        }
                    }
                }
                None => {
                    // Delivered, but the stream ended (cancel or crash): a real
                    // turn end, never a silent re-run.
                    children.lock().unwrap().remove(&run_id);
                    cancel_slot(&warm.slot);
                    let tail: Vec<String> =
                        warm.stderr_tail.lock().unwrap().iter().cloned().collect();
                    eprintln!("[nakata-desktop] run_svelka(warm) no result, stderr={}", tail.join(" | "));
                    Some(Err(format!(
                        "Nakata ended the turn without a result. {}",
                        format_stderr_excerpt(&tail, 400)
                    )))
                }
            }
        })();
        if let Some(outcome) = warm_outcome {
            return outcome;
        }

        // ---- Fresh spawn: first turn of a session, or warm not usable. ----
        let child = Command::new(executable)
            .args(args)
            .envs(shell_env)
            .envs(effort_env)
            .current_dir(&workspace)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|error| format!("Could not start Nakata: {error}"))?;

        // Register the owned handle BEFORE any output is read so cancel_run can
        // target exactly this child; cancellation never matches PIDs or names.
        let slot: ChildSlot = Arc::new(Mutex::new(Some(child)));
        children.lock().unwrap().insert(run_id.clone(), slot.clone());

        // The prompt is the first stdin line (--input-format stream-json).
        let first_line = user_message_line(&prompt)?;
        if write_user_line(&slot, &first_line).is_err() {
            cancel_slot(&slot);
            children.lock().unwrap().remove(&run_id);
            return Err("Could not send the prompt to Nakata".into());
        }

        let stdout = slot
            .lock()
            .unwrap()
            .as_mut()
            .expect("child just inserted")
            .stdout
            .take()
            .expect("piped stdout");
        let stderr = slot
            .lock()
            .unwrap()
            .as_mut()
            .expect("child just inserted")
            .stderr
            .take()
            .expect("piped stderr");

        // Drain stderr for the child's whole life (it now outlives a single turn
        // when kept warm) so a noisy diagnostics pipe can never block it.
        let stderr_tail = drain_stderr(stderr);

        let mut reader = BufReader::new(stdout);
        let mut steered = Vec::new();
        match pump_turn(&app, &mut reader, &run_id, &mut steered, None) {
            Some(last) => {
                children.lock().unwrap().remove(&run_id);
                let mut response = parse_result_line(&last, true)?;
                response.steered = steered;
                // Keep the child warm so only this first turn pays the cold
                // start. No session id, or chat mode: retire it now, exactly
                // like the old one-shot behaviour.
                match response.session_id.clone() {
                    Some(session) => store_warm(
                        &warm_handle,
                        WarmRun {
                            slot,
                            stdout: reader,
                            stderr_tail,
                            session,
                            model,
                            permission: permission_mode,
                            effort,
                            persona: agent_persona,
                            tools: agent_tools,
                            workspace,
                        },
                    ),
                    _ => {
                        cancel_slot(&slot);
                    }
                }
                Ok(response)
            }
            None => {
                cancel_slot(&slot);
                children.lock().unwrap().remove(&run_id);
                let tail: Vec<String> = stderr_tail.lock().unwrap().iter().cloned().collect();
                eprintln!("[nakata-desktop] run_svelka no result, stderr={}", tail.join(" | "));
                let excerpt = format_stderr_excerpt(&tail, 500);
                Err(format!("Nakata produced no structured output. {excerpt}"))
            }
        }
    })
    .await
    .map_err(|error| format!("Nakata task failed: {error}"))?
}

/// Spawn a real interactive PTY in the workspace and stream its merged
/// output to the UI through `svelka://term-output` events (payload:
/// { termId, chunk }). A PTY (not piped stdio) is what lets interactive
/// programs — vim, htop, python REPLs — run at all, since they refuse to
/// start or misbehave when stdin is not a tty. The shell runs until killed
/// or exited; typed input goes back through term_input.
fn is_app_sandbox() -> bool {
    std::env::var_os("APP_SANDBOX_CONTAINER_ID").is_some()
}

/// Report to the webview whether it is running inside the macOS App Sandbox so
/// features blocked by sandbox policy (such as host-shell PTYs) stay hidden.
#[tauri::command]
fn is_sandboxed() -> bool {
    is_app_sandbox()
}

#[tauri::command]
async fn spawn_terminal(
    app: AppHandle,
    state: State<'_, TermRegistry>,
    cwd: String,
) -> Result<String, String> {
    if is_app_sandbox() {
        return Err("Embedded terminal is unavailable inside the App Store sandbox.".to_string());
    }
    let workspace = resolve_workspace(&cwd)?;
    let shell = std::env::var("SHELL")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "/bin/sh".to_string());
    let term_id = new_run_id(); // reuse: unique id generator
    let terms = state.terms.clone();

    tauri::async_runtime::spawn_blocking(move || -> Result<String, String> {
        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows: 24,
                cols: 100,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|error| format!("Could not open pty: {error}"))?;

        let mut cmd = CommandBuilder::new(&shell);
        cmd.cwd(&workspace);
        let child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|error| format!("Could not start shell {shell}: {error}"))?;
        // Dropping the slave closes the slave side; the master reader then
        // sees EOF when the child exits (PTY semantics, not pipe semantics).
        drop(pair.slave);

        let mut reader = pair
            .master
            .try_clone_reader()
            .map_err(|error| format!("Could not read pty: {error}"))?;
        let writer = pair
            .master
            .take_writer()
            .map_err(|error| format!("Could not write pty: {error}"))?;

        let slot = TermSlot {
            child: Arc::new(Mutex::new(Some(child))),
            writer: Arc::new(Mutex::new(Some(writer))),
        };
        terms.lock().unwrap().insert(term_id.clone(), slot);

        // Single master reader thread: a PTY merges stdout/stderr, and chunks
        // stream as they arrive so partial lines (prompts, progress) render
        // live instead of waiting for \n.
        let term_clone = term_id.clone();
        std::thread::spawn(move || {
            let mut buf = [0u8; 4096];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        let chunk = String::from_utf8_lossy(&buf[..n]).to_string();
                        let _ = app.emit(
                            "svelka://term-output",
                            TermOutputPayload {
                                term_id: term_clone.clone(),
                                chunk,
                            },
                        );
                    }
                    Err(_) => break,
                }
            }
            let ended = { terms.lock().unwrap().remove(&term_clone) };
            if let Some(slot) = ended {
                if let Some(mut child) = slot.child.lock().unwrap().take() {
                    let _ = child.wait();
                }
                let _ = app.emit(
                    "svelka://term-exit",
                    serde_json::json!({ "termId": term_clone }),
                );
            }
        });

        Ok(term_id)
    })
    .await
    .map_err(|error| format!("Terminal task failed: {error}"))?
}

/// Write one line of input to a running terminal.
#[tauri::command]
fn term_input(state: State<'_, TermRegistry>, term_id: String, line: String) -> Result<(), String> {
    let slot = state
        .terms
        .lock()
        .unwrap()
        .get(&term_id)
        .cloned()
        .ok_or_else(|| format!("No such terminal: {term_id}"))?;
    slot.write_line(&line)
}

/// Kill a running terminal and reap it. Idempotent: an already-dead terminal
/// reports success.
#[tauri::command]
fn term_kill(state: State<'_, TermRegistry>, term_id: String) -> Result<(), String> {
    let mut guard = state.terms.lock().unwrap();
    let slot = guard
        .remove(&term_id)
        .ok_or_else(|| format!("No such terminal: {term_id}"))?;
    let mut child_guard = slot.child.lock().unwrap();
    if let Some(mut child) = child_guard.take() {
        let _ = child.kill();
        let _ = child.wait();
    }
    Ok(())
}

#[tauri::command]
fn cancel_run(state: State<'_, RunRegistry>, run_id: String) -> Result<(), String> {
    let slot = state
        .children
        .lock()
        .unwrap()
        .remove(&run_id)
        .ok_or_else(|| format!("No active run: {run_id}"))?;
    // The graceful stop waits up to 1.5s for the CLI to clean up; never block
    // the UI thread on it. A child the reader thread already reaped is a no-op.
    std::thread::spawn(move || {
        cancel_slot(&slot);
    });
    Ok(())
}

/// Native menu bar. Every row maps to an action the frontend really runs
/// (APP_ACTIONS in app.js); rows for features Nakata does not have are left
/// out on purpose. The frontend gets the clicked item's id on "nakata://menu".
fn build_menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let item = |id: &str, label: &str, accel: Option<&str>| {
        MenuItem::with_id(app, id, label, true, accel)
    };
    let sep = || PredefinedMenuItem::separator(app);

    let app_menu = Submenu::with_items(
        app,
        "Nakata",
        true,
        &[
            &PredefinedMenuItem::about(app, Some("About Nakata"), None)?,
            &sep()?,
            &item("settings", "Settings…", Some("CmdOrCtrl+,"))?,
            &sep()?,
            &PredefinedMenuItem::services(app, None)?,
            &sep()?,
            &PredefinedMenuItem::hide(app, None)?,
            &PredefinedMenuItem::hide_others(app, None)?,
            &PredefinedMenuItem::show_all(app, None)?,
            &sep()?,
            &PredefinedMenuItem::quit(app, None)?,
        ],
    )?;
    let file_menu = Submenu::with_items(
        app,
        "File",
        true,
        &[
            &item("new", "New Session", Some("CmdOrCtrl+N"))?,
            &item("new-worktree", "New Session in Worktree", Some("CmdOrCtrl+Shift+N"))?,
            &sep()?,
            &item("save", "Save", Some("CmdOrCtrl+S"))?,
            &sep()?,
            &PredefinedMenuItem::close_window(app, None)?,
        ],
    )?;
    let edit_menu = Submenu::with_items(
        app,
        "Edit",
        true,
        &[
            &PredefinedMenuItem::undo(app, None)?,
            &PredefinedMenuItem::redo(app, None)?,
            &sep()?,
            &PredefinedMenuItem::cut(app, None)?,
            &PredefinedMenuItem::copy(app, None)?,
            &PredefinedMenuItem::paste(app, None)?,
            &PredefinedMenuItem::select_all(app, None)?,
            &sep()?,
            &item("find", "Find in Project", Some("CmdOrCtrl+F"))?,
        ],
    )?;
    let palette_item = item("palette", "Command Palette…", Some("CmdOrCtrl+K"))?;
    let sidebar_item = item("sidebar", "Toggle Sidebar", Some("CmdOrCtrl+B"))?;
    let sep1 = sep()?;
    let rail_item = item("rail", "Toggle Right Panel", Some("CmdOrCtrl+J"))?;
    let files_item = item("files", "Show Files", Some("CmdOrCtrl+Shift+F"))?;
    let changes_item = item("changes", "Show Changes", Some("CmdOrCtrl+Shift+D"))?;
    let preview_item = item("preview", "Show Preview", None)?;
    let terminal_item = item("terminal", "Show Terminal", None)?;
    let sep2 = sep()?;
    let zoom_reset_item = item("zoom-reset", "Actual Size", Some("CmdOrCtrl+0"))?;
    let zoom_in_item = item("zoom-in", "Zoom In", Some("CmdOrCtrl+="))?;
    let zoom_out_item = item("zoom-out", "Zoom Out", Some("CmdOrCtrl+-"))?;
    let sep3 = sep()?;
    let identify_song_item = item("identify-song", "Identify Song…", None)?;
    let reload_item = item("reload", "Reload", Some("CmdOrCtrl+R"))?;
    let fullscreen_item = PredefinedMenuItem::fullscreen(app, None)?;
    let mut view_items: Vec<&dyn tauri::menu::IsMenuItem<tauri::Wry>> = vec![
        &palette_item,
        &sidebar_item,
        &sep1,
        &rail_item,
        &files_item,
        &changes_item,
        &preview_item,
    ];
    if !is_app_sandbox() {
        view_items.push(&terminal_item);
    }
    view_items.extend_from_slice(&[
        &sep2,
        &zoom_reset_item,
        &zoom_in_item,
        &zoom_out_item,
        &sep3,
    ]);
    if !is_app_sandbox() {
        view_items.push(&identify_song_item);
    }
    view_items.extend_from_slice(&[&reload_item, &fullscreen_item]);
    let view_menu = Submenu::with_items(app, "View", true, &view_items)?;
    let window_menu = Submenu::with_items(
        app,
        "Window",
        true,
        &[
            &PredefinedMenuItem::minimize(app, None)?,
            &PredefinedMenuItem::maximize(app, None)?,
        ],
    )?;
    Menu::with_items(
        app,
        &[&app_menu, &file_menu, &edit_menu, &view_menu, &window_menu],
    )
}

fn web_main_window(app: &AppHandle) -> Result<tauri::Window, String> {
    app.get_window("main")
        .ok_or_else(|| "no main window".to_string())
}

// A child webview is placed relative to the window frame, while the DOM rect
// the frontend sends is relative to the content area. Shift by the title-bar /
// border thickness so the webview lands exactly over its panel slot.
fn web_offset(window: &tauri::Window) -> (f64, f64) {
    let scale = window.scale_factor().unwrap_or(1.0);
    match (window.inner_position(), window.outer_position()) {
        (Ok(inner), Ok(outer)) => (
            (inner.x - outer.x) as f64 / scale,
            (inner.y - outer.y) as f64 / scale,
        ),
        _ => (0.0, 0.0),
    }
}

// WKWebView child pages may receive dragover but not the final HTML5 drop
// from Finder. Handle only explicit, user-dropped image files via the native
// drag event, then forward an ordinary File/DataTransfer drop to the page.
// This is never exposed as a remote IPC command and does not read arbitrary paths.
fn relay_native_image_drop(webview: &tauri::webview::Webview, paths: &[PathBuf], position: tauri::PhysicalPosition<f64>) {
    const MAX_DROP_BYTES: u64 = 12 * 1024 * 1024;
    let mut payloads = Vec::new();
    for path in paths.iter().take(8) {
        let Some(ext) = path.extension().and_then(|s| s.to_str()).map(str::to_ascii_lowercase) else { continue };
        let mime = match ext.as_str() {
            "png" => "image/png", "jpg" | "jpeg" => "image/jpeg",
            "gif" => "image/gif", "webp" => "image/webp", _ => continue,
        };
        let Ok(meta) = std::fs::metadata(path) else { continue };
        if !meta.is_file() || meta.len() > MAX_DROP_BYTES { continue; }
        let Ok(bytes) = std::fs::read(path) else { continue };
        let Some(name) = path.file_name().and_then(|s| s.to_str()) else { continue };
        payloads.push(serde_json::json!({
            "name": name,
            "mime": mime,
            "data": base64::engine::general_purpose::STANDARD.encode(bytes),
        }));
    }
    if payloads.is_empty() { return; }
    let Ok(json) = serde_json::to_string(&payloads) else { return };
    let window = webview.window();
    let scale = window.scale_factor().unwrap_or(1.0);
    let origin = webview.position().unwrap_or(tauri::PhysicalPosition::new(0, 0));
    let child = webview.size().unwrap_or(tauri::PhysicalSize::new(0, 0));
    let parent = window.inner_size().unwrap_or(tauri::PhysicalSize::new(0, 0));
    // Wry's macOS drag coordinate is window-relative in X and computed as
    // childHeight - CocoaY in Y. Convert to the child page's top-left origin.
    let x = (position.x - f64::from(origin.x)) / scale;
    let y = (position.y + f64::from(parent.height) - f64::from(child.height) - f64::from(origin.y)) / scale;
    let script = format!(r#"(() => {{
        const files = {json};
        const transfer = new DataTransfer();
        for (const file of files) {{
            const binary = atob(file.data);
            const bytes = Uint8Array.from(binary, c => c.charCodeAt(0));
            transfer.items.add(new File([bytes], file.name, {{ type: file.mime }}));
        }}
        const target = document.elementFromPoint({x}, {y}) || document.body;
        for (const kind of ['dragenter', 'dragover', 'drop']) {{
            target.dispatchEvent(new DragEvent(kind, {{ bubbles: true, cancelable: true,
                dataTransfer: transfer, clientX: {x}, clientY: {y} }}));
        }}
    }})();"#);
    let _ = webview.eval(&script);
}

// Finder/Screenshot.app drops on the MAIN WKWebView arrive as a native
// DragDrop event, not necessarily as an HTML5 'drop'. Forward only images
// explicitly dropped onto the app into the existing composer File pipeline.
// No arbitrary frontend path reads or background filesystem scans.
fn native_composer_drop_files(paths: &[PathBuf]) -> Vec<serde_json::Value> {
    const MAX_BYTES: u64 = 5 * 1024 * 1024;
    let mut files = Vec::new();
    for path in paths {
        if files.len() == 8 { break; }
        if !path.is_absolute() { continue; }
        let Some(ext) = path.extension().and_then(|s| s.to_str()).map(str::to_ascii_lowercase) else { continue };
        let mime = match ext.as_str() {
            "png" => "image/png",
            "jpg" | "jpeg" => "image/jpeg",
            "gif" => "image/gif",
            "webp" => "image/webp",
            _ => continue,
        };
        let Ok(meta) = std::fs::symlink_metadata(path) else { continue };
        if !meta.file_type().is_file() || meta.len() == 0 || meta.len() > MAX_BYTES { continue; }
        let Ok(opened) = std::fs::File::open(path) else { continue };
        let Ok(opened_meta) = opened.metadata() else { continue };
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            if opened_meta.dev() != meta.dev() || opened_meta.ino() != meta.ino() { continue; }
        }
        if !opened_meta.is_file() || opened_meta.len() != meta.len() { continue; }
        let mut data = Vec::new();
        if opened.take(MAX_BYTES + 1).read_to_end(&mut data).is_err() { continue; }
        if data.len() as u64 != meta.len() || data.len() as u64 > MAX_BYTES { continue; }
        let valid = match mime {
            "image/png" => data.starts_with(b"\x89PNG\r\n\x1a\n"),
            "image/jpeg" => data.starts_with(&[0xff, 0xd8, 0xff]),
            "image/gif" => data.starts_with(b"GIF87a") || data.starts_with(b"GIF89a"),
            "image/webp" => data.starts_with(b"RIFF") && data.get(8..12) == Some(&b"WEBP"[..]),
            _ => false,
        };
        if !valid { continue; }
        let Some(name) = path.file_name().and_then(|p| p.to_str()) else { continue };
        files.push(serde_json::json!({
            "name": name, "mime": mime,
            "data": base64::engine::general_purpose::STANDARD.encode(data),
        }));
    }
    files
}

fn relay_native_composer_drop(webview: &tauri::webview::Webview, paths: &[PathBuf], position: tauri::PhysicalPosition<f64>) {
    let files = native_composer_drop_files(paths);
    if files.is_empty() { return; }
    let Ok(json) = serde_json::to_string(&files) else { return };
    let scale = webview.window().scale_factor().unwrap_or(1.0);
    let x = position.x / scale;
    let y = position.y / scale;
    let script = format!(r#"(() => {{
      const form = document.getElementById("prompt-form");
      const target = document.elementFromPoint({x}, {y});
      if (!form || !target || !form.contains(target)) return;
      const transfer = new DataTransfer();
      for (const file of {json}) {{
        const data = Uint8Array.from(atob(file.data), ch => ch.charCodeAt(0));
        transfer.items.add(new File([data], file.name, {{type:file.mime}}));
      }}
      form.dispatchEvent(new DragEvent("drop", {{
        bubbles:true, cancelable:true, dataTransfer:transfer,
        clientX:{x}, clientY:{y}
      }}));
    }})()"#);
    let _ = webview.eval(&script);
}

const WEB_CHILD_BG: tauri::webview::Color = tauri::webview::Color(20, 20, 19, 255);

#[tauri::command]
fn web_show(
    app: AppHandle,
    url: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<(), String> {
    let window = web_main_window(&app)?;
    let w = width.max(1.0);
    let h = height.max(1.0);
    let (ox, oy) = web_offset(&window);
    let px = x + ox;
    let py = y + oy;
    if let Some(wv) = window.webviews().into_iter().find(|v| v.label() == "browser") {
        // Atomic position + size: separate asynchronous calls can interleave
        // while dragging the divider, leaving a stale child-webview frame.
        wv.set_bounds(tauri::Rect {
            position: tauri::Position::Logical(tauri::LogicalPosition::new(px, py)),
            size: tauri::Size::Logical(tauri::LogicalSize::new(w, h)),
        }).map_err(|e| e.to_string())?;
        let _ = wv.set_background_color(Some(WEB_CHILD_BG));
        if !url.trim().is_empty() {
            let parsed = tauri::Url::parse(&url).map_err(|e| e.to_string())?;
            wv.navigate(parsed).map_err(|e| e.to_string())?;
        }
        return Ok(());
    }
    if url.trim().is_empty() {
        return Ok(());
    }
    let parsed = tauri::Url::parse(&url).map_err(|e| e.to_string())?;
    // Wry captures explicit Finder drops and forwards the file paths to
    // relay_native_image_drop, which reconstructs a web-page File drop.
    let bridge_app = app.clone();
    let builder = tauri::webview::WebviewBuilder::new("browser", tauri::WebviewUrl::External(parsed))
        .background_color(WEB_CHILD_BG)
        .on_navigation(move |url| swarm_web_bridge::on_bridge_navigation(&bridge_app, url));
    let browser = window
        .add_child(
            builder,
            tauri::LogicalPosition::new(px, py),
            tauri::LogicalSize::new(w, h),
        )
        .map_err(|e| e.to_string())?;
    let receiving = browser.clone();
    browser.on_webview_event(move |event| {
        if let tauri::WebviewEvent::DragDrop(tauri::DragDropEvent::Drop { paths, position }) = event {
            relay_native_image_drop(&receiving, paths, *position);
        }
    });
    Ok(())
}

#[tauri::command]
fn web_current_url(app: AppHandle) -> Result<Option<String>, String> {
    let window = web_main_window(&app)?;
    match window.webviews().into_iter().find(|v| v.label() == "browser") {
        Some(webview) => webview.url().map(|url| Some(url.to_string())).map_err(|e| e.to_string()),
        None => Ok(None),
    }
}

#[tauri::command]
fn web_hide(app: AppHandle) -> Result<(), String> {
    let window = web_main_window(&app)?;
    if let Some(wv) = window.webviews().into_iter().find(|v| v.label() == "browser") {
        let _ = wv.set_size(tauri::LogicalSize::new(1.0, 1.0));
        let _ = wv.set_position(tauri::LogicalPosition::new(-20000.0, -20000.0));
    }
    Ok(())
}

#[tauri::command]
fn web_back(app: AppHandle) -> Result<(), String> {
    let window = web_main_window(&app)?;
    if let Some(wv) = window.webviews().into_iter().find(|v| v.label() == "browser") {
        let _ = wv.eval("history.back()");
    }
    Ok(())
}

#[tauri::command]
fn web_forward(app: AppHandle) -> Result<(), String> {
    let window = web_main_window(&app)?;
    if let Some(wv) = window.webviews().into_iter().find(|v| v.label() == "browser") {
        let _ = wv.eval("history.forward()");
    }
    Ok(())
}

/// macOS turns typed " and ' into curly quotes and -- into an em dash in
/// every WebKit text field by default. In a prompt that carries shell
/// commands and code that silently breaks them (`echo “a $(date)"` fails with
/// "unexpected EOF"). Registered defaults only fill in when the user has not
/// set these keys for the app, so an explicit choice still wins, and nothing
/// is written to disk.
#[cfg(target_os = "macos")]
fn disable_smart_substitutions() {
    use objc2::runtime::AnyObject;
    use objc2_foundation::{NSDictionary, NSNumber, NSString, NSUserDefaults};
    let keys = [
        NSString::from_str("WebAutomaticQuoteSubstitutionEnabled"),
        NSString::from_str("WebAutomaticDashSubstitutionEnabled"),
    ];
    let off = NSNumber::numberWithBool(false);
    let key_refs: Vec<&NSString> = keys.iter().map(|k| &**k).collect();
    let value: &AnyObject = &off;
    let dict = NSDictionary::<NSString, AnyObject>::from_slices(&key_refs, &[value, value]);
    // SAFETY: a dictionary of NSString keys to NSNumber values, as
    // registerDefaults: expects.
    unsafe { NSUserDefaults::standardUserDefaults().registerDefaults(&dict) };
}

fn main() {
    #[cfg(target_os = "macos")]
    disable_smart_substitutions();
    let builder = tauri::Builder::default();
    #[cfg(feature = "updater")]
    let builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    builder
        .manage(RunRegistry::default())
        .manage(TermRegistry::default())
        .manage(swarm_web_bridge::SwarmWebBridge::default())
        // The window starts hidden (visible:false) so the user never sees a
        // blank or half-painted frame while the webview + bundle boot. Reveal
        // it here (native side) shortly after startup as a reliable fallback
        // independent of the frontend JS, which also calls show() once the
        // shell is interactive.
        // Set at build time: a menu set later from setup() is replaced by the
        // default one that macOS apps create at launch.
        .menu(|app| build_menu(app))
        .on_menu_event(|app, event| {
            // The frontend owns every action; tell it which row was clicked.
            let _ = app.emit("nakata://menu", event.id().0.as_str());
        })
        .setup(|app| {
            // The original desktop webview intercepts Finder drag events on
            // macOS. Bridge them to the existing frontend attachment pipeline.
            if let Some(main_webview) = app.get_webview("main") {
                let target = main_webview.clone();
                main_webview.on_webview_event(move |event| {
                    if let tauri::WebviewEvent::DragDrop(tauri::DragDropEvent::Drop { paths, position }) = event {
                        relay_native_composer_drop(&target, paths, *position);
                    }
                });
            }
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(900));
                if let Some(window) = handle.get_webview_window("main") {
                    let _ = window.show();
                }
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            run_svelka,
            answer_question,
            background_tool,
            engine_path,
            send_user_message,
            save_attachment,
            append_attachment,
            prewarm_run,
            cancel_run,
            list_dir,
            read_file,
            write_file,
            read_file_b64,
            write_file_b64,
            open_url,
            open_file,
            list_sessions,
            ctx_breakdown,
            discover_projects,
            search_files,
            spawn_terminal,
            term_input,
            term_kill,
            is_sandboxed,
            set_svelka_bin,
            delete_session,
            set_session_archived,
            read_session,
            search_sessions,
            bot_learn,
            bot_lesson_feedback,
            bot_set_lessons,
            bot_reflect,
            list_bots,
            get_bot,
            save_bot,
            delete_bot,
            rename_bot,
            adult_consent_status,
            set_adult_consent,
            identify_music,
            auth_status,
            chat_auth_token,
            account_info,
            session_usage,
            image_credits,
        scheduled_tasks,
        scheduled_task_cancel,
        bot_ops::bot_runs,
        bot_ops::bot_run_detail,
        bot_ops::bot_run_start,
        bot_ops::bot_run_stop,
        bot_ops::bot_approvals,
        bot_ops::bot_decide,
        bot_ops::bot_overview,
        bot_ops::bot_plan_save,
        bot_ops::bot_scheduler,
        bot_ops::bot_board,
            auth_logout,
            provider_status,
            set_provider_key,
            mcp_status,
            configured_desktop_plugins,
            set_desktop_plugin_enabled,
            git_worktrees,
            git_worktree_create,
            git_worktree_remove,
            git_status,
            git_diff,
            git_stage,
            git_unstage,
            git_revert,
            git_commit,
            git_branch,
            web_show,
            web_current_url,
            mnemonics_bridge::swarm_mnemonics_health,
            mnemonics_bridge::swarm_mnemonics_retrieve,
            mnemonics_bridge::swarm_mnemonics_save,
            swarm_web_bridge::swarm_web_probe,
            swarm_web_bridge::swarm_web_send,
            swarm_web_bridge::swarm_web_navigate,
            swarm_builder::swarm_builder_stage,
            web_hide,
            web_back,
            web_forward,
            cua::cua_permissions,
            cua::cua_screenshot,
            cua::cua_frontmost,
            cua::cua_input,
            host_reply
        ])
        .build(tauri::generate_context!())
        .expect("failed to build Nakata desktop")
        .run(|app_handle, event| {
            if let RunEvent::Exit = event {
                app_handle.state::<RunRegistry>().reap_all();
                app_handle.state::<TermRegistry>().reap_all();
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bot_folder_cannot_contain_nakata_state() {
        assert!(contains_state_dir("/Users/me", "/Users/me"));
        assert!(contains_state_dir("/", "/Users/me"));
        assert!(contains_state_dir("/Users/me/.nakata", "/Users/me"));
        assert!(!contains_state_dir("/Users/me/.nakata/bots/work/x", "/Users/me"));
        assert!(!contains_state_dir("/Users/me/Projects/site", "/Users/me"));
    }

    #[test]
    fn a_bot_folder_typed_with_tilde_becomes_absolute() {
        assert_eq!(expand_home("~/Projects/site", "/Users/me"), "/Users/me/Projects/site");
        assert_eq!(expand_home(" ~ ", "/Users/me/"), "/Users/me/");
        assert_eq!(expand_home("/abs/path", "/Users/me"), "/abs/path");
        assert_eq!(expand_home("~other/x", "/Users/me"), "~other/x");
        assert_eq!(expand_home("~/x", ""), "~/x");
    }
    use std::path::Path;

    #[test]
    fn bot_lessons_dedupe_cap_and_retire_by_feedback() {
        let mk = |t: &str, w: u32, l: u32, a: bool| BotLesson { text: t.into(), source: "feedback".into(), created_at: String::new(), wins: w, losses: l, active: a };
        // Duplicates (case-insensitive) and too-short rules are dropped.
        let cleaned = clean_lessons(vec![mk("Cite sources", 1, 0, true), mk("cite SOURCES", 0, 0, true), mk("ok", 0, 0, true)]);
        assert_eq!(cleaned.len(), 1);
        // Over the cap, retired and low-scoring lessons go first.
        let mut many: Vec<BotLesson> = (0..MAX_BOT_LESSONS).map(|i| mk(&format!("rule number {i}"), 5, 0, true)).collect();
        many.push(mk("bad retired rule", 0, 5, false));
        let capped = clean_lessons(many);
        assert_eq!(capped.len(), MAX_BOT_LESSONS);
        assert!(!capped.iter().any(|l| l.text == "bad retired rule"));
        // JSON lessons round-trip through the bot parser.
        let bot = parse_bot_json(r#"{"name":"x","role":"r","lessons":[{"text":"Be brief","wins":2}],"learn":true}"#).unwrap();
        assert_eq!(bot.lessons[0].text, "Be brief");
        assert!(bot.lessons[0].active);
        assert_eq!(bot.learn, Some(true));
        assert!(now_iso().ends_with('Z') && now_iso().len() == 20);
    }

    #[test]
    fn bots_read_cli_json_and_legacy_md_and_runs_enforce_rules() {
        // CLI-format bot (shared with `nakata bot`).
        let bot = parse_bot_json(
            r#"{"name":"asistan","role":"Kisa cevap ver.","rules":{"do":["WebSearch"],"ask":["Bash"],"never":["Read"]},"model":"m1","schedule":"0 9 * * *","task":"x"}"#,
        )
        .unwrap();
        assert_eq!(bot.persona, "Kisa cevap ver.");
        assert_eq!(bot.rules.r#do, vec!["WebSearch"]);
        assert!(bot.scheduled);
        // Task-state JSON without a role is not a bot.
        assert!(parse_bot_json(r#"{"name":"t","lastRun":1}"#).map_or(true, |b| b.persona.is_empty()));
        // Legacy .md: its tools become `ask` (restricted, still prompting).
        let legacy = parse_bot_md("Scout", "---\nmodel: m2\ntools: Read,Bash\n---\nBe terse.");
        assert_eq!(legacy.rules.ask, vec!["Read", "Bash"]);
        assert_eq!(legacy.persona, "Be terse.");
        // A run restricts to do+ask, auto-approves only do, denies never.
        let args = command_args("hi", "acceptEdits", None, Some("m1"), Some("P"), Some("do=WebSearch;ask=Bash;never=Read")).unwrap();
        let has = |k: &str, v: &str| args.windows(2).any(|w| w[0] == k && w[1] == v);
        assert!(has("--append-system-prompt", "P"));
        assert!(has("--only-tools", "WebSearch,Bash"));
        assert!(has("--allowedTools", "WebSearch"));
        assert!(has("--disallowedTools", "Read"));
        // Chat mode keeps its pinned toolset but still gets persona + never.
        let chat = command_args("hi", "chat", None, None, Some("P"), Some("do=Bash;never=WebFetch")).unwrap();
        assert!(chat.windows(2).any(|w| w[0] == "--append-system-prompt" && w[1] == "P"));
        assert!(chat.windows(2).any(|w| w[0] == "--disallowedTools" && w[1] == "WebFetch"));
        assert!(!chat.windows(2).any(|w| w[0] == "--allowedTools" && w[1] == "Bash"));
        // A scheduled `task-*` bot is not a chat persona; a scheduled persona is.
        let task = parse_bot_json(r#"{"name":"task-ipi","role":"You run a scheduled task.","at":"2026-10-16T20:00:00","task":"x"}"#).unwrap();
        assert!(!is_chat_bot(&task));
        assert!(is_chat_bot(&bot));
        // Names follow the CLI rule.
        assert!(valid_bot_name("My-Bot_1"));
        assert!(!valid_bot_name("My Bot"));
        assert!(!valid_bot_name("bad/name"));
    }

    #[test]
    fn builds_streaming_resumable_headless_command() {
        let args =
            command_args("hello", "acceptEdits", Some("session-1"), None, None, None).unwrap();

        assert_eq!(
            args,
            ["--output-format", "stream-json", "--input-format", "stream-json", "--ask-stdin", "--permission-mode", "acceptEdits", "--resume", "session-1"]
        );
        assert!(!args.iter().any(|arg| arg == "--json"));
        // The CLI rejects -p with stream input; the prompt goes over stdin.
        assert!(!args.iter().any(|arg| arg == "-p" || arg == "hello"));
        assert!(command_args("  ", "acceptEdits", None, None, None, None).is_err());
    }

    #[test]
    fn base64_round_trips_and_rejects_garbage() {
        for sample in [&b""[..], b"a", b"ab", b"abc", b"\x00\xff\x10png"] {
            assert_eq!(base64_decode(&base64_encode(sample)).unwrap(), sample);
        }
        assert!(base64_decode("not*base64").is_err());
    }

    fn parked(session: &str) -> WarmRun {
        let mut child = Command::new("sleep")
            .arg("30")
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let stdout = child.stdout.take().unwrap();
        let stderr = child.stderr.take().unwrap();
        WarmRun {
            slot: Arc::new(Mutex::new(Some(child))),
            stdout: BufReader::new(stdout),
            stderr_tail: drain_stderr(stderr),
            session: session.into(),
            model: Some("m".into()),
            permission: "default".into(),
            effort: None,
            persona: None,
            tools: None,
            workspace: PathBuf::from("/tmp"),
        }
    }

    #[test]
    fn warm_pool_keeps_recent_sessions_and_one_spare() {
        let pool: Arc<Mutex<Vec<WarmRun>>> = Arc::default();
        for s in ["a", "b", "c", "d"] {
            store_warm(&pool, parked(s));
        }
        store_warm(&pool, parked(""));
        let sessions: Vec<String> = pool.lock().unwrap().iter().map(|w| w.session.clone()).collect();
        assert_eq!(sessions, vec!["b", "c", "d", ""], "oldest session retired, spare kept outside the limit");
        let take = |session: &str| take_warm(&pool, session, &Some("m".into()), "default", &None, &None, &None, &PathBuf::from("/tmp"));
        // A different model does not match.
        assert!(take_warm(&pool, "c", &Some("other".into()), "default", &None, &None, &None, &PathBuf::from("/tmp")).is_none());
        let c = take("c").expect("c is parked");
        assert_eq!(c.session, "c");
        assert!(take("c").is_none(), "taken once");
        let spare = take("").expect("new thread takes the spare");
        assert!(spare.session.is_empty());
        // A dead child is never handed out.
        cancel_slot(&pool.lock().unwrap()[0].slot);
        assert!(take("b").is_none());
        for w in [c, spare] {
            cancel_slot(&w.slot);
        }
        for w in pool.lock().unwrap().drain(..) {
            cancel_slot(&w.slot);
        }
    }

    #[test]
    fn media_attachments_append_only_inside_the_attachments_folder() {
        assert!(is_media_name("clip.MP4") && is_media_name("voice.m4a") && !is_media_name("doc.pdf"));
        assert!(attachment_target("~/.nakata/attachments/123-clip.mp4").is_ok());
        assert!(attachment_target("~/.nakata/attachments/../../.ssh/id_rsa").is_err());
        assert!(attachment_target("/etc/passwd").is_err());
        assert!(attachment_target("~/.nakata/attachments/.hidden").is_err());
        assert!(append_attachment(None, "notes.pdf".into(), "AAAA".into()).is_err());
    }

    #[test]
    fn consent_timestamps_are_iso_utc() {
        assert_eq!(iso_utc(0), "1970-01-01T00:00:00Z");
        assert_eq!(iso_utc(1_793_376_805), "2026-10-30T16:13:25Z");
        assert_eq!(iso_utc(951_782_400), "2000-02-29T00:00:00Z");
    }

    #[test]
    fn renaming_a_bot_moves_its_files_folders_and_routine_state() {
        let dir = std::env::temp_dir().join(format!("nk-rename-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("work/asistan")).unwrap();
        std::fs::create_dir_all(dir.join("runs/asistan")).unwrap();
        std::fs::write(dir.join("asistan.json"), r#"{"name":"asistan","role":"x","model":"m"}"#).unwrap();
        std::fs::write(dir.join("asistan.log"), "log").unwrap();
        std::fs::write(dir.join("Scout.json"), r#"{"name":"Scout","role":"y"}"#).unwrap();
        std::fs::write(dir.join("scheduler.json"), r#"{"asistan/daily":{"through":"t"},"Scout/x":{}}"#).unwrap();

        assert!(rename_bot_in(&dir, "asistan", "scout").unwrap_err().contains("already exists"));
        assert!(rename_bot_in(&dir, "nobody", "Agent").is_err());
        assert!(rename_bot_in(&dir, "asistan", "bad name").is_err());
        rename_bot_in(&dir, "asistan", "Agent").unwrap();

        let doc: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(dir.join("Agent.json")).unwrap()).unwrap();
        assert_eq!(doc["name"], "Agent");
        assert_eq!(doc["model"], "m");
        assert!(dir.join("Agent.log").exists() && dir.join("work/Agent").is_dir() && dir.join("runs/Agent").is_dir());
        assert!(!dir.join("asistan.json").exists() && !dir.join("work/asistan").exists());
        let sched = std::fs::read_to_string(dir.join("scheduler.json")).unwrap();
        assert!(sched.contains("Agent/daily") && !sched.contains("asistan/") && sched.contains("Scout/x"));
        // A case-only rename works on a case-insensitive disk too.
        rename_bot_in(&dir, "Agent", "agent").unwrap();
        let names: Vec<String> = std::fs::read_dir(&dir).unwrap().flatten().map(|e| e.file_name().to_string_lossy().to_string()).collect();
        assert!(names.contains(&"agent.json".to_string()), "{names:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn attachment_names_fit_the_cli_mention_syntax() {
        assert_eq!(attachment_file_name("Screen Shot 2026_10.PNG", "17"), "17-Screen-Shot-2026-10.PNG");
        assert_eq!(attachment_file_name("../../etc/passwd", "1"), "1-passwd");
        assert_eq!(attachment_file_name("___", "1"), "1-attachment");
        assert!(is_image_name("a.JPeG") && !is_image_name("a.pdf"));
    }

    #[test]
    fn native_composer_drop_accepts_only_explicit_small_png_and_jpeg_files() {
        let dir = std::env::current_dir().unwrap().join(format!(
            "native-drop-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
        ));
        std::fs::create_dir(&dir).unwrap();
        let png = dir.join("image.png");
        let jpeg = dir.join("photo.jpeg");
        let disguised = dir.join("text.png");
        let oversized = dir.join("large.jpg");
        let exact = dir.join("exact.PNG");
        let other = dir.join("notes.txt");
        std::fs::write(&png, b"\x89PNG\r\n\x1a\nbody").unwrap();
        std::fs::write(&jpeg, b"\xff\xd8\xffbody").unwrap();
        std::fs::write(&disguised, b"private text").unwrap();
        std::fs::write(&oversized, vec![0xff; 5 * 1024 * 1024 + 1]).unwrap();
        let mut exact_bytes = vec![0; 5 * 1024 * 1024];
        exact_bytes[..8].copy_from_slice(b"\x89PNG\r\n\x1a\n");
        std::fs::write(&exact, exact_bytes).unwrap();
        std::fs::write(&other, b"private text").unwrap();
        let paths = vec![PathBuf::from("image.png"), disguised, oversized, other, png.clone(), jpeg.clone(), exact];
        let files = native_composer_drop_files(&paths);
        assert_eq!(files.len(), 3);
        assert_eq!(files[0]["name"], "image.png");
        assert_eq!(files[1]["mime"], "image/jpeg");
        assert_eq!(files[2]["name"], "exact.PNG");
        #[cfg(unix)] {
            let link = dir.join("link.png");
            std::os::unix::fs::symlink(&png, &link).unwrap();
            assert!(native_composer_drop_files(&[link]).is_empty());
        }
        let copies: Vec<_> = (0..9).map(|_| png.clone()).collect();
        assert_eq!(native_composer_drop_files(&copies).len(), 8);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn user_message_line_is_one_ndjson_line() {
        let line = user_message_line("also check \"b.txt\"\nthanks").unwrap();
        assert!(line.ends_with('\n'));
        assert_eq!(line.matches('\n').count(), 1, "embedded newlines must stay escaped");
        let value: serde_json::Value = serde_json::from_str(line.trim_end()).unwrap();
        assert_eq!(
            value,
            serde_json::json!({ "type": "user", "content": "also check \"b.txt\"\nthanks" })
        );
        assert!(user_message_line("   ").is_err());
    }

    #[test]
    fn answer_line_carries_the_choice_or_the_dismissal() {
        let line = answer_line("q1", Some(vec!["No".into()]), false).unwrap();
        let value: serde_json::Value = serde_json::from_str(line.trim_end()).unwrap();
        assert_eq!(value, serde_json::json!({ "type": "ask_answer", "id": "q1", "answers": ["No"] }));
        assert!(line.ends_with('\n'));

        let line = answer_line("q1", None, true).unwrap();
        let value: serde_json::Value = serde_json::from_str(line.trim_end()).unwrap();
        assert_eq!(value, serde_json::json!({ "type": "ask_answer", "id": "q1", "dismissed": true }));

        assert!(answer_line("", Some(vec!["No".into()]), false).is_err());
        assert!(answer_line("q1", Some(vec!["  ".into()]), false).is_err());
        assert!(answer_line("q1", None, false).is_err());
    }

    #[test]
    fn forwards_an_explicit_model_override() {
        let args =
            command_args("hello", "default", None, Some("deepseek-v4-pro"), None, None).unwrap();

        assert!(
            args.windows(2).any(|pair| pair == ["--model", "deepseek-v4-pro"]),
            "expected --model deepseek-v4-pro in {args:?}"
        );
    }

    #[test]
    fn omits_the_model_flag_when_unset_or_blank() {
        let args = command_args("hello", "default", None, None, None, None).unwrap();
        assert!(!args.iter().any(|arg| arg == "--model"));

        let args = command_args("hello", "default", None, Some("  "), None, None).unwrap();
        assert!(!args.iter().any(|arg| arg == "--model"));
    }

    #[test]
    fn parses_a_terminal_result_line() {
        let response = parse_result_line(
            r#"{"type":"result","is_error":false,"result":"Current model: sonnet","session_id":"abc"}"#,
            true,
        )
        .unwrap();

        assert!(!response.is_error);
        assert_eq!(response.result, "Current model: sonnet");
        assert_eq!(response.session_id.as_deref(), Some("abc"));
    }

    #[test]
    fn missing_result_field_never_becomes_the_string_null() {
        // The stream-json terminal result line carries no `result` field; a
        // missing field must map to an empty string, never "null" (which the
        // desktop would render into the conversation as the error text).
        let response = parse_result_line(
            r#"{"type":"result","session_id":"abc","is_error":true}"#,
            true,
        )
        .unwrap();

        assert!(response.is_error);
        assert_eq!(response.result, "");
    }

    #[test]
    fn rejects_malformed_ndjson_lines() {
        let error = parse_stream_line("this is not json\n").unwrap_err();
        assert!(error.contains("Invalid NDJSON line"), "got: {error}");

        let error = parse_result_line("{\"type\":\"text\",\"content\":\"hi\"}", true).unwrap_err();
        assert!(error.contains("did not terminate with a result"), "got: {error}");
    }

    #[test]
    fn run_ids_are_unique_and_isolated() {
        assert_ne!(new_run_id(), new_run_id());
    }

    #[test]
    fn request_id_sanitizer_keeps_safe_tokens_and_folds_the_rest() {
        assert_eq!(
            sanitized_run_id(Some("run-abc_123.x")),
            Some("run-abc_123.x".to_string())
        );
        assert_eq!(
            sanitized_run_id(Some("a b/c")),
            Some("a_b_c".to_string())
        );
        assert_eq!(sanitized_run_id(None), None);
        assert_eq!(sanitized_run_id(Some("   ")), None);
        assert_eq!(sanitized_run_id(Some(&"x".repeat(129))), None);
    }

    #[test]
    fn cancelling_an_unknown_run_is_an_error() {
        let registry = RunRegistry::default();
        let state = registry;
        // cancel_run is a tauri command; its core lookup logic is exercised via
        // the registry: an unknown id must not match any broad PID/name scan.
        assert!(state.children.lock().unwrap().get("nope").is_none());
    }

    #[cfg(unix)]
    #[test]
    fn cancel_slot_kills_exactly_the_owned_child_and_is_idempotent() {
        let child = Command::new("sh")
            .arg("-c")
            .arg("sleep 30")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn sh");
        let slot: ChildSlot = Arc::new(Mutex::new(Some(child)));

        assert!(cancel_slot(&slot), "first cancel takes the owned child");
        assert!(
            !cancel_slot(&slot),
            "second cancel no-ops: the handle is already gone"
        );
    }

    #[test]
    fn rejects_unknown_permission_modes() {
        assert!(command_args("hello", "dontAsk", None, None, None, None).is_err());
    }

    #[test]
    fn tilde_selects_the_home_workspace() {
        let home = std::env::var("HOME").expect("HOME should be set");

        assert_eq!(resolve_workspace("~").unwrap(), Path::new(&home).canonicalize().unwrap());
    }

    #[test]
    fn lists_directories_first_then_files_case_insensitively() {
        let dir = std::env::temp_dir().join(format!("svelka-list-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("zeta")).unwrap();
        std::fs::create_dir_all(dir.join("Alpha")).unwrap();
        std::fs::write(dir.join("beta.txt"), "b").unwrap();
        std::fs::write(dir.join("Gem.txt"), "g").unwrap();

        let entries = list_dir(dir.to_string_lossy().into(), String::new()).unwrap();
        let names: Vec<(&str, bool)> = entries
            .iter()
            .map(|entry| (entry.name.as_str(), entry.is_dir))
            .collect();

        assert_eq!(
            names,
            [("Alpha", true), ("zeta", true), ("beta.txt", false), ("Gem.txt", false)]
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn listing_a_file_or_unknown_path_is_an_error() {
        let dir = std::env::temp_dir().join(format!("svelka-listfile-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("a.txt"), "a").unwrap();

        let not_a_dir =
            list_dir(dir.to_string_lossy().into(), "a.txt".into()).unwrap_err();
        assert!(not_a_dir.contains("Not a directory"), "got: {not_a_dir}");

        let missing =
            list_dir(dir.to_string_lossy().into(), "nope".into()).unwrap_err();
        assert!(missing.contains("does not exist"), "got: {missing}");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn expand_tilde_handles_bare_home_missing_slash_and_absolute() {
        let home = std::path::Path::new("/Users/tester");
        assert_eq!(expand_tilde("~", home), home.to_path_buf());
        assert_eq!(
            expand_tilde("~/Downloads", home),
            home.join("Downloads")
        );
        // A missing slash after the tilde must still land inside home.
        assert_eq!(expand_tilde("~Downloads", home), home.join("Downloads"));
        assert_eq!(expand_tilde("  ~/a/b ", home), home.join("a/b"));
        assert_eq!(expand_tilde("/abs/path", home), PathBuf::from("/abs/path"));
        assert_eq!(expand_tilde("", home), PathBuf::from("."));
    }

    #[test]
    fn read_session_returns_text_and_caps_oversize() {
        let base = std::env::temp_dir().join(format!("svelka-sess-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        std::fs::write(base.join("s.jsonl"), "{\"type\":\"user\",\"text\":\"hi\"}\n").unwrap();
        std::fs::write(base.join("big.jsonl"), vec![b'y'; (MAX_READ_BYTES + 1) as usize])
            .unwrap();

        let content = read_session(base.join("s.jsonl").to_string_lossy().into()).unwrap();
        assert!(content.contains("\"hi\""), "got: {content}");

        let oversize =
            read_session(base.join("big.jsonl").to_string_lossy().into()).unwrap_err();
        assert!(oversize.contains("too large"), "got: {oversize}");

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn reflection_never_turns_a_failed_run_into_a_rule() {
        let failed = r#"{"type":"result","is_error":true,"result":"402 Insufficient Balance (request_id: x)"}"#;
        assert!(reflection_text(failed).is_err());
        let ok = "[mcp] noise\n{\"type\":\"result\",\"is_error\":false,\"result\":\"Keep replies short.\"}";
        assert_eq!(reflection_text(ok).unwrap(), "Keep replies short.");
        assert_eq!(reflection_text("").unwrap(), "");
    }

    #[test]
    fn read_file_returns_text_and_rejects_escape_and_oversize() {
        let base = std::env::temp_dir().join(format!("svelka-read-{}", std::process::id()));
        let dir = base.join("workspace");
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("hi.txt"), "hello").unwrap();
        std::fs::write(dir.join("big.bin"), vec![b'x'; (MAX_READ_BYTES + 1) as usize]).unwrap();
        // A real file OUTSIDE the workspace: escaping must be blocked even when
        // the target exists, not merely because the path is missing.
        std::fs::write(base.join("secret.txt"), "outside").unwrap();

        let content = read_file(dir.to_string_lossy().into(), "hi.txt".into()).unwrap();
        assert_eq!(content, "hello");

        let oversize =
            read_file(dir.to_string_lossy().into(), "big.bin".into()).unwrap_err();
        assert!(oversize.contains("too large"), "got: {oversize}");

        let escape =
            read_file(dir.to_string_lossy().into(), "../secret.txt".into()).unwrap_err();
        assert!(escape.contains("escapes"), "got: {escape}");

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn base64_encoder_matches_known_vectors() {
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
        assert_eq!(base64_encode(b"foob"), "Zm9vYg==");
        assert_eq!(base64_encode(b"fooba"), "Zm9vYmE=");
        assert_eq!(base64_encode(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn read_file_b64_encodes_within_workspace_and_blocks_escape() {
        let base = std::env::temp_dir().join(format!("svelka-b64-{}", std::process::id()));
        let dir = base.join("workspace");
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("dot.png"), b"PNG\x1a\x00\x00").unwrap();
        std::fs::write(base.join("secret.png"), b"secret").unwrap();

        let encoded =
            read_file_b64(dir.to_string_lossy().into(), "dot.png".into()).unwrap();
        assert_eq!(encoded, base64_encode(b"PNG\x1a\x00\x00"));

        let escape =
            read_file_b64(dir.to_string_lossy().into(), "../secret.png".into())
                .unwrap_err();
        assert!(escape.contains("escapes"), "got: {escape}");

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn open_url_refuses_non_http_schemes() {
        assert!(validate_http_url("https://example.com").is_ok());
        assert!(validate_http_url("  http://example.com/path  ").is_ok());
        for bad in [
            "javascript:alert(1)",
            "file:///etc/passwd",
            "data:text/html,<script>alert(1)</script>",
            "mailto:a@b.co",
            "ftp://files.example.com",
            "",
        ] {
            let error = validate_http_url(bad).unwrap_err();
            assert!(error.contains("non-http(s)"), "got: {error}");
        }
    }

    #[test]
    fn write_file_b64_saves_a_new_artifact_and_keeps_the_workspace_boundary() {
        let base = std::env::temp_dir().join(format!("svelka-artifact-{}", std::process::id()));
        let dir = base.join("workspace");
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(base.join("secret.bin"), b"keep").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(base.join("secret.bin"), dir.join("link.bin")).unwrap();

        // The whole point of the command: the target does not exist yet. A
        // canonicalizing resolver rejected this with "Path does not exist".
        let saved = write_file_b64(
            dir.to_string_lossy().into(),
            "trip.png".into(),
            base64_encode(b"PNG\x1a\x00\x00"),
        )
        .unwrap();
        assert_eq!(std::fs::read(dir.join("trip.png")).unwrap(), b"PNG\x1a\x00\x00");
        assert!(saved.ends_with("trip.png"), "got: {saved}");

        // Overwriting an existing artifact stays allowed.
        write_file_b64(
            dir.to_string_lossy().into(),
            "trip.png".into(),
            base64_encode(b"second"),
        )
        .unwrap();
        assert_eq!(std::fs::read(dir.join("trip.png")).unwrap(), b"second");

        let escape = write_file_b64(
            dir.to_string_lossy().into(),
            "../escape.png".into(),
            base64_encode(b"x"),
        )
        .unwrap_err();
        assert!(escape.contains("escapes"), "got: {escape}");

        let missing_dir = write_file_b64(
            dir.to_string_lossy().into(),
            "nope/trip.png".into(),
            base64_encode(b"x"),
        )
        .unwrap_err();
        assert!(missing_dir.contains("Parent directory"), "got: {missing_dir}");

        let empty = write_file_b64(
            dir.to_string_lossy().into(),
            "empty.png".into(),
            String::new(),
        )
        .unwrap_err();
        assert!(empty.contains("empty"), "got: {empty}");

        #[cfg(unix)]
        {
            let symlink = write_file_b64(
                dir.to_string_lossy().into(),
                "link.bin".into(),
                base64_encode(b"evil"),
            )
            .unwrap_err();
            assert!(symlink.contains("symlink"), "got: {symlink}");
            assert_eq!(std::fs::read(base.join("secret.bin")).unwrap(), b"keep");
        }

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn write_file_creates_content_and_rejects_escape_and_symlink() {
        let base = std::env::temp_dir().join(format!("svelka-write-{}", std::process::id()));
        let dir = base.join("workspace");
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(base.join("secret.txt"), "keep").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(base.join("secret.txt"), dir.join("link.txt")).unwrap();

        write_file(dir.to_string_lossy().into(), "out.txt".into(), "hello".into()).unwrap();
        assert_eq!(std::fs::read_to_string(dir.join("out.txt")).unwrap(), "hello");

        // Parent outside the workspace must be rejected even if it exists.
        let escape = write_file(
            dir.to_string_lossy().into(),
            "../escape.txt".into(),
            "x".into(),
        )
        .unwrap_err();
        assert!(escape.contains("escapes"), "got: {escape}");

        #[cfg(unix)]
        {
            let symlink = write_file(
                dir.to_string_lossy().into(),
                "link.txt".into(),
                "evil".into(),
            )
            .unwrap_err();
            assert!(symlink.contains("symlink"), "got: {symlink}");
        }

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn sidecar_wins_over_override_and_path() {
        let base = std::env::temp_dir().join(format!("nakata-sidecar-{}", std::process::id()));
        let sidecar = base.join("nakata");
        std::fs::create_dir_all(sidecar.parent().unwrap()).unwrap();
        std::fs::write(&sidecar, "#!/bin/sh\n").unwrap();

        // The bundled sidecar must beat NAKATA_BIN, legacy SVELKA_BIN, PATH and home fallbacks.
        assert_eq!(
            resolve_nakata_executable(
                Some(sidecar.clone()),
                Some("ignored-nakata-override".into()),
                Some("ignored-legacy-override".into()),
                Some("/nonexistent".into()),
                None
            ),
            sidecar
        );

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn finds_a_bun_installed_nakata_without_shell_path() {
        let home = std::env::temp_dir().join(format!("nakata-test-home-{}", std::process::id()));
        let bin = home.join(".bun/bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::write(bin.join("nakata"), "#!/bin/sh\n").unwrap();

        assert_eq!(
            resolve_nakata_executable(None, None, None, None, Some(home.clone())),
            home.join(".bun/bin/nakata")
        );

        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn pty_runs_a_command_and_reaches_eof_on_exit() {
        // Smoke-test the PTY plumbing TermSlot builds on: a real master/slave
        // pair, a spawned child on the slave, and the master reader hitting
        // EOF once the slave side is dropped and the child exits.
        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows: 24,
                cols: 100,
                pixel_width: 0,
                pixel_height: 0,
            })
            .unwrap();

        let mut cmd = CommandBuilder::new("sh");
        cmd.args(["-c", "printf 'hello-pty\\n'"]);
        let mut child = pair.slave.spawn_command(cmd).unwrap();
        drop(pair.slave); // close slave: master must EOF when the child exits

        let mut reader = pair.master.try_clone_reader().unwrap();
        let mut output = String::new();
        reader.read_to_string(&mut output).unwrap();
        let _ = child.wait();

        assert!(output.contains("hello-pty"), "got: {output}");
    }

    #[test]
    fn discover_projects_finds_nested_repos_and_skips_noise() {
        let base = std::env::temp_dir().join(format!(
            "svelka-projects-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(base.join("repo-a/.git")).unwrap();
        std::fs::create_dir_all(base.join("deep/nested/repo-b/.git")).unwrap();
        // A repo with a git repo inside should not double-report the inner one.
        std::fs::create_dir_all(base.join("repo-a/inner/.git")).unwrap();
        // Noise dirs are skipped even if they contain a repo.
        std::fs::create_dir_all(base.join("node_modules/fake/.git")).unwrap();

        let projects = discover_projects_walk(Some(base.to_string_lossy().into()))
            .expect("discovery should succeed");
        let names: Vec<&str> = projects.iter().map(|p| p.name.as_str()).collect();
        assert!(
            names.contains(&"repo-a"),
            "repo-a missing: {names:?}"
        );
        assert!(
            names.contains(&"repo-b"),
            "nested repo-b missing: {names:?}"
        );
        assert!(
            !names.contains(&"inner"),
            "inner repo of a repo must not be reported: {names:?}"
        );
        assert!(
            !names.contains(&"fake"),
            "repo inside node_modules must be skipped: {names:?}"
        );
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn search_files_finds_by_name_case_insensitively() {
        let base = std::env::temp_dir().join(format!(
            "svelka-search-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(base.join("src/components")).unwrap();
        std::fs::create_dir_all(base.join("node_modules/pkg")).unwrap();
        std::fs::create_dir_all(base.join(".hidden/deep")).unwrap();
        std::fs::write(base.join("src/Button.tsx"), "x").unwrap();
        std::fs::write(base.join("src/components/ButtonBar.tsx"), "x").unwrap();
        std::fs::write(base.join("src/util.ts"), "x").unwrap();
        std::fs::write(base.join("node_modules/pkg/Button.tsx"), "x").unwrap();
        std::fs::write(base.join(".hidden/deep/Button.tsx"), "x").unwrap();
        // Canonicalize: on macOS the temp dir is a symlink (/var → /private/var)
        // and resolve_workspace canonicalizes the cwd before walking.
        let base = base.canonicalize().unwrap();

        let hits = search_files_blocking(base.to_string_lossy().into(), "button".into())
            .expect("search should succeed");
        let rels: Vec<&str> = hits.iter().map(|h| h.rel_path.as_str()).collect();
        assert_eq!(
            rels,
            vec!["src/Button.tsx", "src/components/ButtonBar.tsx"],
            "hidden/noise dirs must be skipped, case-insensitive match"
        );
        assert!(
            hits.iter().all(|h| std::path::Path::new(&h.path).starts_with(&base)),
            "hits must carry absolute paths"
        );
        // Empty query returns no hits without erroring.
        let none = search_files_blocking(base.to_string_lossy().into(), "  ".into())
            .expect("empty search should succeed");
        assert!(none.is_empty(), "empty query must return no hits");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn git_branch_reports_current_branch_name() {
        let dir = std::env::temp_dir().join(format!("svelka-git-branch-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let init = std::process::Command::new("git")
            .args(["init", "-b", "feature-x"])
            .current_dir(&dir)
            .output()
            .expect("git init should run");
        assert!(init.status.success(), "git init failed");

        let branch = git_branch_blocking(dir.to_string_lossy().into(), None).unwrap();
        assert_eq!(branch, "feature-x");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn git_branch_falls_back_to_short_sha_when_detached() {
        let dir = std::env::temp_dir().join(format!("svelka-git-detached-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let init = std::process::Command::new("git")
            .args(["init", "-b", "main"])
            .current_dir(&dir)
            .output()
            .expect("git init should run");
        assert!(init.status.success(), "git init failed");
        // A commit is required for a detached-HEAD fallback to a SHA.
        let _ = std::fs::write(dir.join("f.txt"), "x\n");
        std::process::Command::new("git")
            .args(["add", "f.txt"])
            .current_dir(&dir)
            .status()
            .unwrap();
        let commit = std::process::Command::new("git")
            .args(["commit", "-m", "seed"])
            .env("GIT_AUTHOR_NAME", "t")
            .env("GIT_AUTHOR_EMAIL", "t@t")
            .env("GIT_COMMITTER_NAME", "t")
            .env("GIT_COMMITTER_EMAIL", "t@t")
            .current_dir(&dir)
            .output()
            .expect("git commit should run");
        assert!(commit.status.success(), "git commit failed");
        std::process::Command::new("git")
            .args(["checkout", "--detach"])
            .current_dir(&dir)
            .status()
            .unwrap();

        let branch = git_branch_blocking(dir.to_string_lossy().into(), None).unwrap();
        // Detached HEAD yields a short SHA, not "HEAD".
        assert_eq!(branch.len(), 7, "expected short sha, got: {branch}");
        assert!(branch.chars().all(|c| c.is_ascii_hexdigit()));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn worktree_branch_slug_folds_and_caps_names() {
        assert_eq!(worktree_branch_slug("Fix: the UI Bug!!"), "fix-the-ui-bug");
        assert_eq!(worktree_branch_slug("  --  "), "");
        assert_eq!(worktree_branch_slug("ÇÖZÜM yolu"), "z-m-yolu");
        let long = worktree_branch_slug(&"a".repeat(100));
        assert_eq!(long.len(), 40);
        assert!(!long.ends_with('-'));
    }

    #[test]
    fn worktree_dir_name_rejects_empty_and_sanitizes() {
        assert_eq!(worktree_dir_name("thread-7").unwrap(), "thread-7");
        assert_eq!(
            worktree_dir_name("../escape/attempt").unwrap(),
            "escape-attempt"
        );
        assert!(worktree_dir_name("///").is_err());
    }

    #[test]
    fn git_worktree_create_then_remove_roundtrip() {
        let base = std::env::temp_dir().join(format!(
            "svelka-wt-create-main-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        std::process::Command::new("git")
            .args(["init", "-b", "main"])
            .current_dir(&base)
            .status()
            .unwrap();
        std::fs::write(base.join("seed.txt"), "seed\n").unwrap();
        std::process::Command::new("git")
            .args(["add", "."])
            .current_dir(&base)
            .status()
            .unwrap();
        std::process::Command::new("git")
            .args(["commit", "-m", "seed"])
            .env("GIT_AUTHOR_NAME", "t")
            .env("GIT_AUTHOR_EMAIL", "t@t")
            .env("GIT_COMMITTER_NAME", "t")
            .env("GIT_COMMITTER_EMAIL", "t@t")
            .current_dir(&base)
            .status()
            .unwrap();

        // HOME is overridden so the managed root lands in a temp dir.
        let fake_home = std::env::temp_dir().join(format!("svelka-wt-home-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&fake_home);
        std::fs::create_dir_all(&fake_home).unwrap();
        std::env::set_var("HOME", &fake_home);

        let created = git_worktree_create_blocking(
            base.to_string_lossy().into(),
            "thread-42".to_string(),
            Some("Fix: The UI!".to_string()),
        )
        .unwrap();
        let home_canonical = fake_home.canonicalize().unwrap();
        assert!(PathBuf::from(&created.path).starts_with(&home_canonical));
        assert!(created.branch.starts_with("svelka/fix-the-ui-"));
        let created_path = PathBuf::from(&created.path);
        assert!(created_path.is_dir());
        assert!(created_path.join(".git").exists());

        // Duplicate thread id for another create must fail cleanly (branch
        // already exists), never silently reusing the old checkout.
        let dup = git_worktree_create_blocking(
            base.to_string_lossy().into(),
            "thread-42".to_string(),
            Some("Fix: The UI!".to_string()),
        );
        assert!(dup.is_err());

        // Dirty checkout blocks removal.
        std::fs::write(created_path.join("seed.txt"), "dirty\n").unwrap();
        let dirty_remove =
            git_worktree_remove_blocking(base.to_string_lossy().into(), created.path.clone(), None);
        assert!(dirty_remove.is_err(), "dirty worktree must not be removed");
        assert!(created_path.is_dir(), "worktree survived failed remove");

        // Clean + merged branch removes both checkout and branch.
        std::fs::write(created_path.join("seed.txt"), "seed\n").unwrap();
        git_worktree_remove_blocking(base.to_string_lossy().into(), created.path.clone(), None).unwrap();
        assert!(!created_path.exists());
        let branches = run_git(&base, &["branch", "--list", &created.branch]).unwrap();
        assert!(!branches.contains(&created.branch));

        let _ = std::fs::remove_dir_all(&base);
        let _ = std::fs::remove_dir_all(&fake_home);
        std::env::remove_var("HOME");
    }

    #[test]
    fn porcelain_z_parsers_keep_special_paths_and_rename_records_intact() {
        let status = parse_git_status(" M space name.txt\0R  renamed.txt\0old name.txt\0?? :(literal)*.ts\0");
        assert_eq!(status.len(), 3);
        assert_eq!(status[0].path, "space name.txt");
        assert_eq!(status[1].path, "renamed.txt");
        assert_eq!(status[2].path, ":(literal)*.ts");

        let worktrees = parse_git_worktrees(
            "worktree /tmp/main\0HEAD abcdef\0branch refs/heads/main\0\0worktree /tmp/review tree\0HEAD 123456\0detached\0locked reason\0\0",
        );
        assert_eq!(worktrees.len(), 2);
        assert_eq!(worktrees[0].branch, "main");
        assert!(worktrees[1].detached);
        assert!(worktrees[1].locked);
        assert_eq!(worktrees[1].path, PathBuf::from("/tmp/review tree"));
    }

    #[test]
    fn git_worktree_selection_is_registered_and_index_isolated() {
        let base = std::env::temp_dir().join(format!(
            "svelka-git-worktree-main-{}",
            std::process::id()
        ));
        let linked = std::env::temp_dir().join(format!(
            "svelka-git-worktree-linked-{}",
            std::process::id()
        ));
        let unrelated = std::env::temp_dir().join(format!(
            "svelka-git-worktree-unrelated-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&base);
        let _ = std::fs::remove_dir_all(&linked);
        let _ = std::fs::remove_dir_all(&unrelated);
        std::fs::create_dir_all(&base).unwrap();
        std::process::Command::new("git")
            .args(["init", "-b", "main"])
            .current_dir(&base)
            .status()
            .unwrap();
        std::fs::write(base.join("seed.txt"), "seed\n").unwrap();
        std::process::Command::new("git")
            .args(["add", "seed.txt"])
            .current_dir(&base)
            .status()
            .unwrap();
        let committed = std::process::Command::new("git")
            .args(["commit", "-m", "seed"])
            .env("GIT_AUTHOR_NAME", "t")
            .env("GIT_AUTHOR_EMAIL", "t@t")
            .env("GIT_COMMITTER_NAME", "t")
            .env("GIT_COMMITTER_EMAIL", "t@t")
            .current_dir(&base)
            .status()
            .unwrap();
        assert!(committed.success());
        let created = std::process::Command::new("git")
            .args(["worktree", "add", "-b", "review", linked.to_str().unwrap()])
            .current_dir(&base)
            .status()
            .unwrap();
        assert!(created.success());

        let worktrees = git_worktrees_blocking(base.to_string_lossy().into()).unwrap();
        let linked_canonical = linked.canonicalize().unwrap();
        assert!(worktrees.iter().any(|item| {
            PathBuf::from(&item.path)
                .canonicalize()
                .map(|path| path == linked_canonical)
                .unwrap_or(false)
        }));
        let resolved = resolve_git_worktree(
            &base.to_string_lossy(),
            Some(linked.to_string_lossy().as_ref()),
        )
        .unwrap();
        assert_eq!(resolved, linked_canonical);

        std::fs::write(linked.join("review.txt"), "review\n").unwrap();
        git_stage_blocking(
            base.to_string_lossy().into(),
            Some(linked.to_string_lossy().into()),
            "review.txt".into(),
        )
        .unwrap();
        assert!(run_git(&linked, &["diff", "--cached", "--name-only"])
            .unwrap()
            .contains("review.txt"));
        assert!(!run_git(&base, &["diff", "--cached", "--name-only"])
            .unwrap()
            .contains("review.txt"));

        std::fs::create_dir_all(&unrelated).unwrap();
        std::process::Command::new("git")
            .args(["init"])
            .current_dir(&unrelated)
            .status()
            .unwrap();
        assert!(resolve_git_worktree(
            &base.to_string_lossy(),
            Some(unrelated.to_string_lossy().as_ref()),
        )
        .is_err());
        assert!(validate_git_path("../outside").is_err());
        assert!(validate_git_path(":(exclude)*").is_ok());

        let _ = std::fs::remove_dir_all(&base);
        let _ = std::fs::remove_dir_all(&linked);
        let _ = std::fs::remove_dir_all(&unrelated);
    }

    #[test]
    fn capture_shell_env_reads_user_shell_vars() {
        let vars = capture_shell_env();
        assert!(!vars.is_empty(), "shell env should capture variables");
        // Every entry must be a well-formed KEY=VALUE pair.
        assert!(vars.iter().all(|(k, _)| {
            !k.is_empty()
                && k.chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '_')
        }));
        // The essentials must be present so CLI children can resolve paths and
        // (via the user's shell) provider credentials.
        let keys: std::collections::HashSet<&str> =
            vars.iter().map(|(k, _)| k.as_str()).collect();
        assert!(keys.contains("HOME"), "HOME missing: {keys:?}");
        assert!(keys.contains("PATH"), "PATH missing: {keys:?}");
    }
}
