// Bots page: run history, live runs, the approval queue and the plan.
// Reads go straight to the files the CLI writes (src/bots/runs.ts,
// approvals.ts) so the page stays fast while polling; anything that needs
// validation or launchd (plan, start, scheduler) goes through `nakata bot`.

use std::io::Write;
use std::path::PathBuf;
use std::process::Command;

use tauri::State;

use crate::{bots_dir, resolve_executable, run_bot_cli, valid_bot_name, RunRegistry};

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
    pid > 0
        && Command::new("kill")
            .args(["-0", &pid.to_string()])
            .stderr(std::process::Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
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

fn read_json(path: &std::path::Path) -> Option<serde_json::Value> {
    serde_json::from_str(&std::fs::read_to_string(path).ok()?).ok()
}

/// Newest first.
#[tauri::command]
pub fn bot_runs(name: String, limit: Option<usize>) -> Result<Vec<serde_json::Value>, String> {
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

fn read_approvals(filter: impl Fn(&serde_json::Value) -> bool) -> Result<Vec<serde_json::Value>, String> {
    let dir = approvals_dir()?;
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return Ok(Vec::new());
    };
    let now = crate::now_iso();
    let mut out: Vec<serde_json::Value> = Vec::new();
    for entry in entries.flatten() {
        let file = entry.file_name().to_string_lossy().to_string();
        let Some(id) = file.strip_suffix(".json") else { continue };
        if !valid_approval_id(id) {
            continue;
        }
        let Some(mut a) = read_json(&entry.path()) else { continue };
        // A decision the waiting run has not consumed yet already settles it.
        if a.get("status").and_then(|s| s.as_str()) == Some("pending") {
            if let Some(d) = read_json(&dir.join(format!("{id}.decision"))) {
                let approved = d.get("decision").and_then(|x| x.as_str()) == Some("approve");
                a["status"] = serde_json::json!(if approved { "approved" } else { "denied" });
                a["decidedAt"] = d.get("at").cloned().unwrap_or_default();
            } else if a.get("expiresAt").and_then(|x| x.as_str()).is_some_and(|e| e < now.as_str()) {
                a["status"] = serde_json::json!("expired");
            }
        }
        if filter(&a) {
            out.push(a);
        }
    }
    out.sort_by(|x, y| {
        let k = |v: &serde_json::Value| v.get("createdAt").and_then(|c| c.as_str()).unwrap_or("").to_string();
        k(y).cmp(&k(x))
    });
    Ok(out)
}

/// The approval queue: pending only, or the recent history with `all`.
#[tauri::command]
pub fn bot_approvals(all: Option<bool>, bot: Option<String>) -> Result<Vec<serde_json::Value>, String> {
    let all = all.unwrap_or(false);
    let mut list = read_approvals(|a| {
        (all || a.get("status").and_then(|s| s.as_str()) == Some("pending"))
            && bot.as_deref().is_none_or(|b| a.get("bot").and_then(|x| x.as_str()) == Some(b))
    })?;
    list.truncate(100);
    Ok(list)
}

/// Approve or deny one queued call. First decision wins (create_new).
#[tauri::command]
pub fn bot_decide(id: String, decision: String, note: Option<String>) -> Result<(), String> {
    if !valid_approval_id(&id) {
        return Err(format!("Invalid approval id: {id}"));
    }
    if decision != "approve" && decision != "deny" {
        return Err("decision must be approve or deny".into());
    }
    let dir = approvals_dir()?;
    let pending = read_approvals(|a| a.get("id").and_then(|x| x.as_str()) == Some(id.as_str()))?;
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

/// One run with its raw events from line `from` and its approvals, for the live view.
#[tauri::command]
pub fn bot_run_detail(name: String, id: String, from: Option<usize>) -> Result<serde_json::Value, String> {
    if !valid_run_id(&id) {
        return Err(format!("Invalid run id: {id}"));
    }
    let dir = runs_dir(&name)?;
    let record = read_json(&dir.join(format!("{id}.json"))).map(settle_run).ok_or("No such run.")?;
    let from = from.unwrap_or(0);
    let text = std::fs::read_to_string(dir.join(format!("{id}.events.jsonl"))).unwrap_or_default();
    let events: Vec<serde_json::Value> = text
        .lines()
        .filter(|l| !l.trim().is_empty())
        .skip(from)
        .take(500)
        .filter_map(|l| serde_json::from_str(l).ok())
        .collect();
    let next = from + events.len();
    let approvals = read_approvals(|a| a.get("runId").and_then(|x| x.as_str()) == Some(id.as_str()))?;
    Ok(serde_json::json!({ "record": record, "events": events, "next": next, "approvals": approvals }))
}

/// Stop a live run: the `nakata bot run` process forwards it to the agent's group.
#[tauri::command]
pub fn bot_run_stop(name: String, id: String) -> Result<(), String> {
    if !valid_run_id(&id) {
        return Err(format!("Invalid run id: {id}"));
    }
    let record = read_json(&runs_dir(&name)?.join(format!("{id}.json"))).ok_or("No such run.")?;
    if record.get("status").and_then(|s| s.as_str()) != Some("running") {
        return Err("That run is not running.".into());
    }
    let pid = record.get("pid").and_then(|p| p.as_u64()).filter(|p| *p > 1).ok_or("The run has no process.")?;
    let ok = Command::new("kill").args(["-TERM", &pid.to_string()]).status().is_ok_and(|s| s.success());
    if ok { Ok(()) } else { Err("Could not stop the run (it may have just finished).".into()) }
}

fn cli(state: &State<'_, RunRegistry>, args: Vec<String>) -> impl FnOnce() -> Result<String, String> {
    let executable = resolve_executable(state);
    let shell_env = state.shell_env();
    move || {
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
        let runs = bot_runs(bot.clone(), Some(50)).unwrap();
        assert!(!runs.is_empty(), "no runs for {bot}");
        let ids: Vec<&str> = runs.iter().filter_map(|r| r["id"].as_str()).collect();
        let mut sorted = ids.clone();
        sorted.sort_unstable_by(|a, b| b.cmp(a));
        assert_eq!(ids, sorted, "newest first");
        for run in &runs {
            assert!(run["status"].is_string() && run["tools"].is_array() && run["files"].is_array(), "{run}");
            let detail = bot_run_detail(bot.clone(), run["id"].as_str().unwrap().into(), Some(0)).unwrap();
            assert_eq!(detail["record"]["id"], run["id"]);
            assert_eq!(detail["next"].as_u64().unwrap() as usize, detail["events"].as_array().unwrap().len());
        }
        let all = bot_approvals(Some(true), Some(bot.clone())).unwrap();
        assert!(all.iter().all(|a| a["bot"] == bot.as_str()));
        let pending = bot_approvals(None, None).unwrap();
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
}
