// Bots page: run history, live runs, the approval queue and the plan.
// Reads go straight to the files the CLI writes (src/bots/runs.ts,
// approvals.ts) so the page stays fast while polling; anything that needs
// validation or launchd (plan, start, scheduler) goes through `nakata bot`.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Seek, SeekFrom, Write};
#[cfg(unix)]
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::UNIX_EPOCH;

use tauri::State;

use crate::{bots_dir, resolve_executable, run_bot_cli, valid_bot_name, RunRegistry};

#[cfg(unix)]
mod sys {
    extern "C" {
        pub fn kill(pid: i32, sig: i32) -> i32;
    }
}

/// `YYYYMMDD-HHMMSS-xxxx`, same rule as src/bots/runs.ts.
fn valid_run_id(id: &str) -> bool {
    let b = id.as_bytes();
    b.len() == 20
        && b[..8].iter().all(u8::is_ascii_digit)
        && b[8] == b'-'
        && b[9..15].iter().all(u8::is_ascii_digit)
        && b[15] == b'-'
        && b[16..].iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
}

fn valid_approval_id(id: &str) -> bool {
    (6..=80).contains(&id.len()) && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn runs_dir(name: &str) -> Result<PathBuf, String> {
    if !valid_bot_name(name) {
        return Err(format!("Invalid bot name: {name}"));
    }
    Ok(bots_dir()?.join("runs").join(name.trim()))
}

fn approvals_dir() -> Result<PathBuf, String> {
    Ok(bots_dir()?.join("approvals"))
}

fn pid_alive(pid: u64) -> bool {
    if pid == 0 || pid > i32::MAX as u64 {
        return false;
    }
    #[cfg(unix)]
    {
        let rc = unsafe { sys::kill(pid as i32, 0) };
        if rc == 0 {
            return true;
        }
        // EPERM (1 on macOS/Linux) means the process exists under another user.
        std::io::Error::last_os_error().raw_os_error() == Some(1)
    }
    #[cfg(not(unix))]
    {
        std::process::Command::new("kill")
            .args(["-0", &pid.to_string()])
            .stderr(std::process::Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
    }
}

/// A "running" record whose process is gone crashed (or the Mac rebooted).
fn settle_run(mut run: serde_json::Value) -> serde_json::Value {
    let running = run.get("status").and_then(|s| s.as_str()) == Some("running");
    let pid = run.get("pid").and_then(|p| p.as_u64()).unwrap_or(0);
    if running && !pid_alive(pid) {
        run["status"] = serde_json::json!("error");
        if run.get("error").is_none_or(|e| e.is_null()) {
            run["error"] = serde_json::json!("the run's process exited without finishing (crash or reboot)");
        }
    }
    run
}

fn read_json(path: &Path) -> Option<serde_json::Value> {
    serde_json::from_str(&std::fs::read_to_string(path).ok()?).ok()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct FileStamp {
    modified_ns: u128,
    ctime_ns: i128,
    inode: u64,
    len: u64,
}

fn file_stamp(meta: &std::fs::Metadata) -> FileStamp {
    let modified_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    #[cfg(unix)]
    let (ctime_ns, inode) = (
        (meta.ctime() as i128) * 1_000_000_000 + (meta.ctime_nsec() as i128),
        meta.ino(),
    );
    #[cfg(not(unix))]
    let (ctime_ns, inode) = (0, 0);
    FileStamp {
        modified_ns,
        ctime_ns,
        inode,
        len: meta.len(),
    }
}

/// Bypass the metadata cache for files modified within the last 2 seconds so
/// coarse-mtime filesystems (e.g. 1s granularity) cannot serve stale contents
/// after same-tick rewrites.
const RECENT_WRITE_GUARD_NS: u128 = 2_000_000_000;

fn is_recent_stamp(stamp: FileStamp, now_ns: u128) -> bool {
    now_ns.saturating_sub(stamp.modified_ns) < RECENT_WRITE_GUARD_NS
        || (stamp.ctime_ns > 0 && now_ns.saturating_sub(stamp.ctime_ns as u128) < RECENT_WRITE_GUARD_NS)
}

#[derive(Clone)]
struct CachedApproval {
    stamp: FileStamp,
    decision_stamp: Option<FileStamp>,
    settled: bool,
    bot: String,
    run_id: String,
    expires_at: String,
    value: Option<serde_json::Value>,
}

static APPROVAL_CACHE: OnceLock<Mutex<HashMap<PathBuf, Arc<CachedApproval>>>> = OnceLock::new();

fn approval_cache() -> &'static Mutex<HashMap<PathBuf, Arc<CachedApproval>>> {
    APPROVAL_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn trim_ascii_whitespace(bytes: &[u8]) -> &[u8] {
    let start = bytes.iter().position(|b| !b.is_ascii_whitespace()).unwrap_or(bytes.len());
    let end = bytes[start..]
        .iter()
        .rposition(|b| !b.is_ascii_whitespace())
        .map(|i| start + i + 1)
        .unwrap_or(start);
    &bytes[start..end]
}

fn bot_runs_sync(name: String, limit: Option<usize>) -> Result<Vec<serde_json::Value>, String> {
    let dir = runs_dir(&name)?;
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return Ok(Vec::new());
    };
    let mut ids: Vec<String> = entries
        .flatten()
        .filter_map(|e| e.file_name().to_str().map(str::to_string))
        .filter_map(|f| f.strip_suffix(".json").map(str::to_string))
        .filter(|id| valid_run_id(id))
        .collect();
    ids.sort_unstable_by(|a, b| b.cmp(a));
    ids.truncate(limit.unwrap_or(30).min(200));
    Ok(ids
        .iter()
        .filter_map(|id| read_json(&dir.join(format!("{id}.json"))))
        .map(settle_run)
        .collect())
}

/// Newest first.
#[tauri::command]
pub async fn bot_runs(name: String, limit: Option<usize>) -> Result<Vec<serde_json::Value>, String> {
    tauri::async_runtime::spawn_blocking(move || bot_runs_sync(name, limit))
        .await
        .map_err(|e| format!("Bot runs task failed: {e}"))?
}

fn query_approvals(
    all: bool,
    bot_filter: Option<&str>,
    run_id_filter: Option<&str>,
    id_filter: Option<&str>,
) -> Result<Vec<serde_json::Value>, String> {
    let dir = approvals_dir()?;
    query_approvals_in(&dir, all, bot_filter, run_id_filter, id_filter)
}

fn query_approvals_in(
    dir: &Path,
    all: bool,
    bot_filter: Option<&str>,
    run_id_filter: Option<&str>,
    id_filter: Option<&str>,
) -> Result<Vec<serde_json::Value>, String> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Ok(Vec::new());
    };

    let mut json_entries: Vec<(String, PathBuf, FileStamp)> = Vec::new();
    let mut decisions: HashMap<String, (PathBuf, FileStamp)> = HashMap::new();

    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(file) = name.to_str() else { continue };
        if let Some(id) = file.strip_suffix(".json") {
            if !valid_approval_id(id) {
                continue;
            }
            if let Some(target_id) = id_filter {
                if id != target_id {
                    continue;
                }
            }
            let Ok(meta) = entry.metadata() else { continue };
            json_entries.push((id.to_string(), entry.path(), file_stamp(&meta)));
        } else if let Some(id) = file.strip_suffix(".decision") {
            if valid_approval_id(id) {
                if let Ok(meta) = entry.metadata() {
                    decisions.insert(id.to_string(), (entry.path(), file_stamp(&meta)));
                }
            }
        }
    }

    let now = crate::now_iso();
    let now_ns = std::time::SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let need_full_value = all || run_id_filter.is_some() || id_filter.is_some();
    let mut cache_updates: Vec<(PathBuf, Arc<CachedApproval>)> = Vec::new();
    let mut misses: Vec<(String, PathBuf, FileStamp, Option<FileStamp>, Option<PathBuf>)> = Vec::new();
    let mut out: Vec<serde_json::Value> = Vec::new();

    {
        let guard = approval_cache().lock().unwrap();
        for (id, path, stamp) in json_entries {
            let decision_info = decisions.get(&id);
            let decision_stamp = decision_info.map(|(_, s)| *s);
            let recently_written = is_recent_stamp(stamp, now_ns)
                || decision_stamp.is_some_and(|ds| is_recent_stamp(ds, now_ns));

            if !recently_written {
                if let Some(cached) = guard.get(&path) {
                    if cached.stamp == stamp && cached.decision_stamp == decision_stamp {
                        let expired = !cached.settled
                            && !cached.expires_at.is_empty()
                            && cached.expires_at.as_str() < now.as_str();
                        let is_pending = !cached.settled && !expired;
                        if !all && !is_pending {
                            continue;
                        }
                        if let Some(b) = bot_filter {
                            if !cached.bot.is_empty() && cached.bot != b {
                                continue;
                            }
                        }
                        if let Some(r) = run_id_filter {
                            if !cached.run_id.is_empty() && cached.run_id != r {
                                continue;
                            }
                        }
                        if let Some(ref base_val) = cached.value {
                            let mut val = base_val.clone();
                            if expired && val.get("status").and_then(|s| s.as_str()) == Some("pending") {
                                val["status"] = serde_json::json!("expired");
                            }
                            let bot_ok = bot_filter.is_none_or(|b| val.get("bot").and_then(|x| x.as_str()) == Some(b));
                            let run_ok = run_id_filter.is_none_or(|r| val.get("runId").and_then(|x| x.as_str()) == Some(r));
                            let status_ok = all || val.get("status").and_then(|s| s.as_str()) == Some("pending");
                            if bot_ok && run_ok && status_ok {
                                out.push(val);
                            }
                            continue;
                        }
                    }
                }
            }
            misses.push((
                id,
                path,
                stamp,
                decision_stamp,
                decision_info.map(|(p, _)| p.clone()),
            ));
        }
    }

    for (_id, path, stamp, decision_stamp, dec_path_opt) in misses {
        let Ok(raw) = std::fs::read_to_string(&path) else { continue };
        // Fast pre-filter for settled approvals when polling pending-only or a specific runId:
        // avoids full serde_json DOM allocation across thousands of historical files.
        if let Some(rid) = run_id_filter {
            if !raw.contains(rid) && !raw.contains("\\u") {
                continue;
            }
        }
        if !need_full_value && decision_stamp.is_none() && !raw.contains("pending") && !raw.contains("\\u") {
            cache_updates.push((
                path,
                Arc::new(CachedApproval {
                    stamp,
                    decision_stamp: None,
                    settled: true,
                    bot: String::new(),
                    run_id: String::new(),
                    expires_at: String::new(),
                    value: None,
                }),
            ));
            continue;
        }

        let Ok(mut a) = serde_json::from_str::<serde_json::Value>(&raw) else { continue };
        let mut settled = a.get("status").and_then(|s| s.as_str()) != Some("pending");
        if !settled {
            if let Some(ref dec_path) = dec_path_opt {
                if let Some(d) = read_json(dec_path) {
                    let approved = d.get("decision").and_then(|x| x.as_str()) == Some("approve");
                    a["status"] = serde_json::json!(if approved { "approved" } else { "denied" });
                    a["decidedAt"] = d.get("at").cloned().unwrap_or_default();
                    settled = true;
                }
            }
        }

        let bot = a.get("bot").and_then(|x| x.as_str()).unwrap_or("").to_string();
        let run_id = a.get("runId").and_then(|x| x.as_str()).unwrap_or("").to_string();
        let expires_at = a.get("expiresAt").and_then(|x| x.as_str()).unwrap_or("").to_string();

        cache_updates.push((
            path,
            Arc::new(CachedApproval {
                stamp,
                decision_stamp,
                settled,
                bot: bot.clone(),
                run_id: run_id.clone(),
                expires_at: expires_at.clone(),
                value: Some(a.clone()),
            }),
        ));

        if !settled && !expires_at.is_empty() && expires_at.as_str() < now.as_str() {
            a["status"] = serde_json::json!("expired");
        }
        let status_ok = all || a.get("status").and_then(|s| s.as_str()) == Some("pending");
        let bot_ok = bot_filter.is_none_or(|b| bot == b);
        let run_ok = run_id_filter.is_none_or(|r| run_id == r);
        if status_ok && bot_ok && run_ok {
            out.push(a);
        }
    }

    if !cache_updates.is_empty() {
        let mut guard = approval_cache().lock().unwrap();
        if guard.len() > 8192 {
            guard.clear();
        }
        for (k, v) in cache_updates {
            guard.insert(k, v);
        }
    }

    out.sort_by(|x, y| {
        let kx = x.get("createdAt").and_then(|c| c.as_str()).unwrap_or("");
        let ky = y.get("createdAt").and_then(|c| c.as_str()).unwrap_or("");
        ky.cmp(kx)
    });
    Ok(out)
}

fn bot_approvals_sync(all: Option<bool>, bot: Option<String>) -> Result<Vec<serde_json::Value>, String> {
    let all = all.unwrap_or(false);
    let mut list = query_approvals(all, bot.as_deref(), None, None)?;
    list.truncate(100);
    Ok(list)
}

/// The approval queue: pending only, or the recent history with `all`.
#[tauri::command]
pub async fn bot_approvals(all: Option<bool>, bot: Option<String>) -> Result<Vec<serde_json::Value>, String> {
    tauri::async_runtime::spawn_blocking(move || bot_approvals_sync(all, bot))
        .await
        .map_err(|e| format!("Bot approvals task failed: {e}"))?
}

fn bot_decide_sync(id: String, decision: String, note: Option<String>) -> Result<(), String> {
    if !valid_approval_id(&id) {
        return Err(format!("Invalid approval id: {id}"));
    }
    if decision != "approve" && decision != "deny" {
        return Err("decision must be approve or deny".into());
    }
    let dir = approvals_dir()?;
    let pending = query_approvals(true, None, None, Some(id.as_str()))?;
    match pending.first().and_then(|a| a.get("status")).and_then(|s| s.as_str()) {
        Some("pending") => {}
        Some(other) => return Err(format!("Already {other}.")),
        None => return Err("No such approval.".into()),
    }
    let body = serde_json::json!({ "decision": decision, "by": "desktop", "at": crate::now_iso(), "note": note });
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(dir.join(format!("{id}.decision")))
        .map_err(|_| "Someone already decided this one.".to_string())?;
    file.write_all(format!("{body}\n").as_bytes()).map_err(|e| e.to_string())
}

/// Approve or deny one queued call. First decision wins (create_new).
#[tauri::command]
pub async fn bot_decide(id: String, decision: String, note: Option<String>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || bot_decide_sync(id, decision, note))
        .await
        .map_err(|e| format!("Bot decide task failed: {e}"))?
}

fn bot_run_detail_sync(
    name: String,
    id: String,
    from: Option<usize>,
    offset: Option<u64>,
) -> Result<serde_json::Value, String> {
    if !valid_run_id(&id) {
        return Err(format!("Invalid run id: {id}"));
    }
    let dir = runs_dir(&name)?;
    let appr_dir = approvals_dir()?;
    bot_run_detail_in(&dir, &appr_dir, &id, from, offset)
}

fn bot_run_detail_in(
    dir: &Path,
    appr_dir: &Path,
    id: &str,
    from: Option<usize>,
    offset: Option<u64>,
) -> Result<serde_json::Value, String> {
    let record = read_json(&dir.join(format!("{id}.json"))).map(settle_run).ok_or("No such run.")?;
    let from = from.unwrap_or(0);

    let events_path = dir.join(format!("{id}.events.jsonl"));
    let mut events: Vec<serde_json::Value> = Vec::new();
    let mut next_offset: u64 = 0;
    let mut truncated = false;

    if let Ok(mut file) = std::fs::File::open(&events_path) {
        let file_len = file.metadata().map(|m| m.len()).unwrap_or(0);
        if let Some(req_off) = offset {
            let mut start_off = req_off;
            if start_off > file_len {
                start_off = 0;
                truncated = true;
            }
            if file.seek(SeekFrom::Start(start_off)).is_ok() {
                let mut reader = BufReader::new(file);
                let mut pos = start_off;
                let mut line_buf = Vec::with_capacity(512);
                while events.len() < 500 {
                    line_buf.clear();
                    let n = reader.read_until(b'\n', &mut line_buf).unwrap_or(0);
                    if n == 0 {
                        break;
                    }
                    let ends_newline = line_buf.ends_with(&[b'\n']);
                    let trimmed = trim_ascii_whitespace(&line_buf);
                    if trimmed.is_empty() {
                        if ends_newline {
                            pos += n as u64;
                            continue;
                        }
                        break;
                    }
                    match serde_json::from_slice::<serde_json::Value>(trimmed) {
                        Ok(v) => {
                            events.push(v);
                            pos += n as u64;
                        }
                        Err(_) => {
                            if ends_newline {
                                pos += n as u64;
                            } else {
                                break;
                            }
                        }
                    }
                }
                next_offset = pos;
            }
        } else {
            let mut reader = BufReader::new(file);
            let mut pos = 0u64;
            let mut seen = 0usize;
            let mut line_buf = Vec::with_capacity(512);
            while events.len() < 500 {
                line_buf.clear();
                let n = reader.read_until(b'\n', &mut line_buf).unwrap_or(0);
                if n == 0 {
                    break;
                }
                let ends_newline = line_buf.ends_with(&[b'\n']);
                let trimmed = trim_ascii_whitespace(&line_buf);
                if trimmed.is_empty() {
                    if ends_newline {
                        pos += n as u64;
                        continue;
                    }
                    break;
                }
                if seen < from {
                    seen += 1;
                    pos += n as u64;
                    continue;
                }
                match serde_json::from_slice::<serde_json::Value>(trimmed) {
                    Ok(v) => {
                        events.push(v);
                        pos += n as u64;
                    }
                    Err(_) => {
                        if ends_newline {
                            pos += n as u64;
                        } else {
                            break;
                        }
                    }
                }
            }
            next_offset = pos;
        }
    }

    let next = from + events.len();
    let approvals = query_approvals_in(appr_dir, true, None, Some(id), None)?;
    Ok(serde_json::json!({
        "record": record,
        "events": events,
        "next": next,
        "offset": next_offset,
        "truncated": truncated,
        "approvals": approvals
    }))
}

/// One run with its raw events from line `from` (or byte `offset`) and its approvals, for the live view.
#[tauri::command]
pub async fn bot_run_detail(
    name: String,
    id: String,
    from: Option<usize>,
    offset: Option<u64>,
) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || bot_run_detail_sync(name, id, from, offset))
        .await
        .map_err(|e| format!("Bot run detail task failed: {e}"))?
}

fn bot_run_stop_sync(name: String, id: String) -> Result<(), String> {
    if !valid_run_id(&id) {
        return Err(format!("Invalid run id: {id}"));
    }
    let record = read_json(&runs_dir(&name)?.join(format!("{id}.json"))).ok_or("No such run.")?;
    if record.get("status").and_then(|s| s.as_str()) != Some("running") {
        return Err("That run is not running.".into());
    }
    let pid = record
        .get("pid")
        .and_then(|p| p.as_u64())
        .filter(|p| *p > 1 && *p <= i32::MAX as u64)
        .ok_or("The run has no process.")?;
    #[cfg(unix)]
    let ok = unsafe { sys::kill(pid as i32, 15) } == 0;
    #[cfg(not(unix))]
    let ok = std::process::Command::new("kill")
        .args(["-TERM", &pid.to_string()])
        .status()
        .is_ok_and(|s| s.success());
    if ok {
        Ok(())
    } else {
        Err("Could not stop the run (it may have just finished).".into())
    }
}

/// Stop a live run: the `nakata bot run` process forwards it to the agent's group.
#[tauri::command]
pub async fn bot_run_stop(name: String, id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || bot_run_stop_sync(name, id))
        .await
        .map_err(|e| format!("Bot run stop task failed: {e}"))?
}

fn cli(state: &State<'_, RunRegistry>, args: Vec<String>) -> impl FnOnce() -> Result<String, String> {
    let executable = resolve_executable(state);
    let shell_env_cell = state.shell_env_cell();
    move || {
        let shell_env = RunRegistry::resolve_shell_env(&shell_env_cell);
        let refs: Vec<&str> = args.iter().map(String::as_str).collect();
        run_bot_cli(&executable, &shell_env, &refs)
    }
}

async fn cli_json(state: State<'_, RunRegistry>, args: Vec<String>) -> Result<serde_json::Value, String> {
    let task = cli(&state, args);
    let out = tauri::async_runtime::spawn_blocking(task)
        .await
        .map_err(|error| format!("Nakata task failed: {error}"))??;
    serde_json::from_str(out.trim()).map_err(|error| format!("Unexpected answer from nakata bot: {error}"))
}

/// Every bot with its plan, next times, live run and pending approvals.
#[tauri::command]
pub async fn bot_overview(state: State<'_, RunRegistry>) -> Result<serde_json::Value, String> {
    cli_json(state, vec!["list".into(), "--json".into()]).await
}

/// Start a run now (detached); returns { runId }.
#[tauri::command]
pub async fn bot_run_start(state: State<'_, RunRegistry>, name: String, message: String) -> Result<serde_json::Value, String> {
    if !valid_bot_name(&name) {
        return Err(format!("Invalid bot name: {name}"));
    }
    let mut args = vec!["run".into(), name.trim().to_string(), "--detach".into(), "--trigger".into(), "desktop".into()];
    if !message.trim().is_empty() {
        args.push("--".into());
        args.push(message.trim().to_string());
    }
    cli_json(state, args).await
}

/// Replace a bot's routines (validated by the CLI, which also turns the scheduler on).
#[tauri::command]
pub async fn bot_plan_save(state: State<'_, RunRegistry>, name: String, routines: serde_json::Value) -> Result<serde_json::Value, String> {
    if !valid_bot_name(&name) {
        return Err(format!("Invalid bot name: {name}"));
    }
    if !routines.is_array() {
        return Err("routines must be a list".into());
    }
    cli_json(state, vec!["plan".into(), name.trim().to_string(), "--json".into(), routines.to_string()]).await
}

/// Scheduler agent: status, or install it.
#[tauri::command]
pub async fn bot_scheduler(state: State<'_, RunRegistry>, action: String) -> Result<serde_json::Value, String> {
    if action != "status" && action != "install" {
        return Err("action must be status or install".into());
    }
    cli_json(state, vec!["scheduler".into(), action]).await
}

/// The shared bot board (hand-offs between bots).
#[tauri::command]
pub async fn bot_board(state: State<'_, RunRegistry>) -> Result<serde_json::Value, String> {
    cli_json(state, vec!["board".into(), "--json".into(), "--limit".into(), "60".into()]).await
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Reads what the real CLI wrote. Run against a home where `nakata bot`
    /// has made runs and approvals:
    /// `NAKATA_BOTS_FIXTURE_HOME=<home> NAKATA_BOTS_FIXTURE_BOT=<bot> cargo test real_cli_files -- --ignored`
    #[test]
    #[ignore]
    fn real_cli_files() {
        let home = std::env::var("NAKATA_BOTS_FIXTURE_HOME").expect("NAKATA_BOTS_FIXTURE_HOME");
        let bot = std::env::var("NAKATA_BOTS_FIXTURE_BOT").expect("NAKATA_BOTS_FIXTURE_BOT");
        std::env::set_var("HOME", &home);
        let runs = bot_runs_sync(bot.clone(), Some(50)).unwrap();
        assert!(!runs.is_empty(), "no runs for {bot}");
        let ids: Vec<&str> = runs.iter().filter_map(|r| r["id"].as_str()).collect();
        let mut sorted = ids.clone();
        sorted.sort_unstable_by(|a, b| b.cmp(a));
        assert_eq!(ids, sorted, "newest first");
        for run in &runs {
            assert!(run["status"].is_string() && run["tools"].is_array() && run["files"].is_array(), "{run}");
            let detail = bot_run_detail_sync(bot.clone(), run["id"].as_str().unwrap().into(), Some(0), None).unwrap();
            assert_eq!(detail["record"]["id"], run["id"]);
            assert_eq!(detail["next"].as_u64().unwrap() as usize, detail["events"].as_array().unwrap().len());
        }
        let all = bot_approvals_sync(Some(true), Some(bot.clone())).unwrap();
        assert!(all.iter().all(|a| a["bot"] == bot.as_str()));
        let pending = bot_approvals_sync(None, None).unwrap();
        assert!(pending.iter().all(|a| a["status"] == "pending"));
        eprintln!("runs={} approvals={} pending={}", runs.len(), all.len(), pending.len());
        let statuses: Vec<String> = all.iter().map(|a| a["status"].as_str().unwrap_or("").to_string()).collect();
        eprintln!("approval statuses: {statuses:?}");
    }

    #[test]
    fn run_and_approval_ids_are_strict() {
        assert!(valid_run_id("20261030-025025-cfu8"));
        assert!(!valid_run_id("20261030-025025-CFU8"));
        assert!(!valid_run_id("../../etc/passwd...."));
        assert!(!valid_run_id("20261030-025025-cfu"));
        assert!(valid_approval_id("20261030-025025-cfu8-a1"));
        assert!(!valid_approval_id("../x/../y"));
    }

    #[test]
    fn a_dead_running_record_reads_as_crashed() {
        let run = settle_run(serde_json::json!({ "status": "running", "pid": 999_999_999u64 }));
        assert_eq!(run["status"], "error");
        let alive = settle_run(serde_json::json!({ "status": "running", "pid": std::process::id() }));
        assert_eq!(alive["status"], "running");
        let done = settle_run(serde_json::json!({ "status": "ok", "pid": 1 }));
        assert_eq!(done["status"], "ok");
    }

    #[test]
    fn pid_alive_rejects_zero_and_overflow_pids() {
        assert!(!pid_alive(0));
        assert!(!pid_alive(u64::MAX));
        assert!(!pid_alive((i32::MAX as u64) + 1));
        assert!(pid_alive(std::process::id() as u64));
    }

    #[test]
    fn byte_offset_tail_handles_append_partial_line_and_truncation() {
        let tmp = std::env::temp_dir().join(format!("test-bot-tail-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        let run_id = "20261230-050000-tail";
        let rdir = tmp.join("runs/testbot");
        let adir = tmp.join("approvals");
        std::fs::create_dir_all(&rdir).unwrap();
        std::fs::create_dir_all(&adir).unwrap();
        std::fs::write(
            rdir.join(format!("{run_id}.json")),
            format!(r#"{{"id":"{run_id}","status":"running","pid":{}}}"#, std::process::id()),
        ).unwrap();
        let events_path = rdir.join(format!("{run_id}.events.jsonl"));
        std::fs::write(&events_path, "{\"type\":\"text\",\"content\":\"one\"}\n{\"type\":\"text\",").unwrap();

        let d1 = bot_run_detail_in(&rdir, &adir, run_id, Some(0), Some(0)).unwrap();
        assert_eq!(d1["events"].as_array().unwrap().len(), 1);
        assert_eq!(d1["events"][0]["content"], "one");
        assert_eq!(d1["truncated"], false);
        let off1 = d1["offset"].as_u64().unwrap();

        // Complete the partial second line and add a third.
        let mut f = std::fs::OpenOptions::new().append(true).open(&events_path).unwrap();
        f.write_all(b"\"content\":\"two\"}\n{\"type\":\"text\",\"content\":\"three\"}\n").unwrap();
        let d2 = bot_run_detail_in(&rdir, &adir, run_id, Some(1), Some(off1)).unwrap();
        assert_eq!(d2["events"].as_array().unwrap().len(), 2);
        assert_eq!(d2["events"][0]["content"], "two");
        assert_eq!(d2["events"][1]["content"], "three");
        assert_eq!(d2["truncated"], false);
        let off2 = d2["offset"].as_u64().unwrap();

        // Truncate/rotate file to smaller than off2 -> resets to 0 and sets truncated=true.
        std::fs::write(&events_path, "{\"type\":\"text\",\"content\":\"rotated\"}\n").unwrap();
        let d3 = bot_run_detail_in(&rdir, &adir, run_id, Some(3), Some(off2)).unwrap();
        assert_eq!(d3["truncated"], true);
        assert_eq!(d3["events"].as_array().unwrap().len(), 1);
        assert_eq!(d3["events"][0]["content"], "rotated");

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn approval_cache_bypasses_recent_writes_and_detects_same_mtime_inode_or_ctime_changes() {
        let tmp = std::env::temp_dir().join(format!("test-appr-cache-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        let adir = tmp.join("approvals");
        std::fs::create_dir_all(&adir).unwrap();

        let id = "20261230-050000-cw01";
        let path = adir.join(format!("{id}.json"));
        let pending_body = format!(
            r#"{{"id":"{id}","bot":"cachebot","runId":"r1","status":"pending","createdAt":"2026-12-30T05:00:00Z","expiresAt":"2099-01-01T00:00:00Z"}}"#
        );
        // Same byte length as "pending" ("apprv01" == 7 chars).
        let settled_body = format!(
            r#"{{"id":"{id}","bot":"cachebot","runId":"r1","status":"apprv01","createdAt":"2026-12-30T05:00:00Z","expiresAt":"2099-01-01T00:00:00Z"}}"#
        );
        assert_eq!(pending_body.len(), settled_body.len());

        // 1. Fresh write (within 2s of now): even if rewritten with exact same mtime & length,
        //    the 2-second recent-write guard bypasses the cache and reads the new status.
        std::fs::write(&path, &pending_body).unwrap();
        let mtime_recent = std::fs::metadata(&path).unwrap().modified().unwrap();
        assert_eq!(query_approvals_in(&adir, false, Some("cachebot"), None, None).unwrap().len(), 1);

        let mut f = std::fs::OpenOptions::new().write(true).open(&path).unwrap();
        f.write_all(settled_body.as_bytes()).unwrap();
        f.set_modified(mtime_recent).unwrap();
        drop(f);
        assert_eq!(query_approvals_in(&adir, false, Some("cachebot"), None, None).unwrap().len(), 0);

        // 2. Old mtime (> 10s ago): atomic rename keeping identical mtime & length still changes
        //    inode/ctime_ns and invalidates the cache.
        let old_mtime = std::time::SystemTime::now() - std::time::Duration::from_secs(10);
        let mut f2 = std::fs::OpenOptions::new().write(true).truncate(true).open(&path).unwrap();
        f2.write_all(pending_body.as_bytes()).unwrap();
        f2.set_modified(old_mtime).unwrap();
        drop(f2);
        let stamp_a = file_stamp(&std::fs::metadata(&path).unwrap());
        assert!(is_recent_stamp(stamp_a, std::time::SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()));

        let staging = adir.join("staging.tmp");
        let fs_tmp = std::fs::File::create(&staging).unwrap();
        (&fs_tmp).write_all(settled_body.as_bytes()).unwrap();
        fs_tmp.set_modified(old_mtime).unwrap();
        drop(fs_tmp);
        std::fs::rename(&staging, &path).unwrap();
        let stamp_b = file_stamp(&std::fs::metadata(&path).unwrap());
        assert_eq!(stamp_a.modified_ns, stamp_b.modified_ns);
        assert_eq!(stamp_a.len, stamp_b.len);
        assert_ne!(stamp_a, stamp_b);
        assert_eq!(query_approvals_in(&adir, false, Some("cachebot"), None, None).unwrap().len(), 0);

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
