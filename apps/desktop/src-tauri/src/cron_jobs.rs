// Persistent Nakata cron jobs created by the CLI's CronCreate tool.
//
// The CLI stores them as launchd agents (macOS: ~/Library/LaunchAgents/
// com.nakata.cron.<label>.plist, plus legacy com.svelka.cron.*) or as crontab
// lines writing to ~/.nakata/cron-<label>.log (Linux). This module mirrors the
// CLI tools' CronList/CronDelete behaviour so the desktop's Scheduled card can
// show and remove them without an LLM round-trip.

use serde::Serialize;
use std::fs;
use std::path::PathBuf;
use std::process::Command;

const CRON_PREFIX: &str = "com.nakata.cron.";
const LEGACY_CRON_PREFIX: &str = "com.svelka.cron.";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CronJob {
    /// Short label without the launchd prefix (what CronDelete takes).
    pub label: String,
    /// Full launchd label (macOS) or the raw line label on Linux.
    pub agent_label: String,
    pub schedule: CronSchedule,
    pub prompt: String,
    pub loaded: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum CronSchedule {
    Interval { seconds: u64 },
    Calendar { entries: Vec<CalendarEntry> },
    Raw { expr: String },
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CalendarEntry {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub minute: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hour: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub weekday: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub day: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub month: Option<u32>,
}

fn valid_label(label: &str) -> bool {
    !label.is_empty()
        && label.len() <= 64
        && label
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn launch_agents_dir() -> Option<PathBuf> {
    let home = std::env::var_os("HOME")?;
    Some(PathBuf::from(home).join("Library").join("LaunchAgents"))
}

fn xml_unescape(text: &str) -> String {
    text.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
}

/// Integer value right after `<key>{key}</key>` within `xml`.
fn plist_int(xml: &str, key: &str) -> Option<u64> {
    let marker = format!("<key>{key}</key>");
    let start = xml.find(&marker)? + marker.len();
    let rest = &xml[start..];
    let open = rest.find("<integer>")? + "<integer>".len();
    let rest = &rest[open..];
    let close = rest.find("</integer>")?;
    rest[..close].trim().parse().ok()
}

fn parse_calendar_dict(dict_xml: &str) -> CalendarEntry {
    CalendarEntry {
        minute: plist_int(dict_xml, "Minute").map(|v| v as u32),
        hour: plist_int(dict_xml, "Hour").map(|v| v as u32),
        weekday: plist_int(dict_xml, "Weekday").map(|v| v as u32),
        day: plist_int(dict_xml, "Day").map(|v| v as u32),
        month: plist_int(dict_xml, "Month").map(|v| v as u32),
    }
}

fn parse_schedule(xml: &str) -> CronSchedule {
    if let Some(seconds) = plist_int(xml, "StartInterval") {
        return CronSchedule::Interval { seconds };
    }
    let Some(key_at) = xml.find("<key>StartCalendarInterval</key>") else {
        return CronSchedule::Raw {
            expr: String::new(),
        };
    };
    let after_key = &xml[key_at + "<key>StartCalendarInterval</key>".len()..];
    if let Some(array_at) = after_key.find("<array>") {
        let array_rest = &after_key[array_at..];
        let end = array_rest
            .find("</array>")
            .unwrap_or(array_rest.len());
        let array_body = &array_rest[..end];
        let entries: Vec<CalendarEntry> = array_body
            .match_indices("<dict>")
            .filter_map(|(idx, _)| {
                let rest = &array_body[idx..];
                let close = rest.find("</dict>")?;
                Some(parse_calendar_dict(&rest[..close]))
            })
            .collect();
        if !entries.is_empty() {
            return CronSchedule::Calendar { entries };
        }
    }
    if let Some(dict_at) = after_key.find("<dict>") {
        let rest = &after_key[dict_at..];
        if let Some(close) = rest.find("</dict>") {
            return CronSchedule::Calendar {
                entries: vec![parse_calendar_dict(&rest[..close])],
            };
        }
    }
    CronSchedule::Raw {
        expr: String::new(),
    }
}

/// The prompt CronCreate stored: the `<string>` right after the `-p` argument.
fn plist_prompt(xml: &str, label: &str) -> String {
    let marker = "<string>-p</string>";
    let Some(pos) = xml.find(marker) else {
        return String::new();
    };
    let after = &xml[pos + marker.len()..];
    let Some(open) = after.find("<string>") else {
        eprintln!("cron job {label}: missing prompt argument");
        return String::new();
    };
    let rest = &after[open + "<string>".len()..];
    let Some(close) = rest.find("</string>") else {
        return String::new();
    };
    xml_unescape(rest[..close].trim())
}

fn launchctl_loaded(labels: &[String]) -> Vec<bool> {
    if labels.is_empty() {
        return Vec::new();
    }
    let Ok(output) = Command::new("launchctl").arg("list").output() else {
        return vec![false; labels.len()];
    };
    let text = String::from_utf8_lossy(&output.stdout);
    labels
        .iter()
        .map(|label| {
            text.lines()
                .any(|line| line.trim_end().ends_with(&format!("\t{label}")))
        })
        .collect()
}

fn list_macos() -> Result<Vec<CronJob>, String> {
    let Some(dir) = launch_agents_dir() else {
        return Ok(Vec::new());
    };
    list_macos_in(&dir)
}

fn list_macos_in(dir: &PathBuf) -> Result<Vec<CronJob>, String> {
    let Ok(read) = fs::read_dir(dir) else {
        return Ok(Vec::new());
    };
    let mut found: Vec<(String, String, PathBuf)> = Vec::new();
    for entry in read.flatten() {
        let file_name = entry.file_name().to_string_lossy().to_string();
        let Some(label) = file_name.strip_suffix(".plist") else {
            continue;
        };
        let prefix = if label.starts_with(CRON_PREFIX) {
            CRON_PREFIX
        } else if label.starts_with(LEGACY_CRON_PREFIX) {
            LEGACY_CRON_PREFIX
        } else {
            continue;
        };
        found.push((
            label[prefix.len()..].to_string(),
            label.to_string(),
            entry.path(),
        ));
    }
    found.sort_by(|a, b| a.0.cmp(&b.0));
    let labels: Vec<String> = found.iter().map(|(_, agent, _)| agent.clone()).collect();
    let loaded = launchctl_loaded(&labels);
    Ok(found
        .into_iter()
        .enumerate()
        .map(|(idx, (short, agent_label, path))| {
            let xml = fs::read_to_string(&path).unwrap_or_default();
            CronJob {
                label: short,
                schedule: parse_schedule(&xml),
                prompt: plist_prompt(&xml, &agent_label),
                loaded: loaded.get(idx).copied().unwrap_or(false),
                agent_label,
            }
        })
        .collect())
}

#[cfg(not(target_os = "macos"))]
fn list_linux() -> Result<Vec<CronJob>, String> {
    let Ok(output) = Command::new("crontab").arg("-l").output() else {
        return Ok(Vec::new());
    };
    if !output.status.success() {
        return Ok(Vec::new());
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let mut jobs = Vec::new();
    for line in text.lines() {
        if !line.contains(".nakata/cron-") && !line.contains(".svelka/cron-") {
            continue;
        }
        let expr = line.split_whitespace().take(5).collect::<Vec<_>>().join(" ");
        let label = line
            .split("cron-")
            .nth(1)
            .and_then(|rest| rest.split(".log").next())
            .unwrap_or("")
            .to_string();
        let prompt = line
            .split_whitespace()
            .skip_while(|part| *part != "-p")
            .nth(1)
            .map(|part| part.trim_matches('\'').to_string())
            .unwrap_or_default();
        jobs.push(CronJob {
            agent_label: label.clone(),
            label,
            schedule: CronSchedule::Raw { expr },
            prompt,
            loaded: true,
        });
    }
    Ok(jobs)
}

pub fn list_cron_jobs() -> Result<Vec<CronJob>, String> {
    #[cfg(target_os = "macos")]
    {
        list_macos()
    }
    #[cfg(not(target_os = "macos"))]
    {
        list_linux()
    }
}

fn delete_macos(label: &str) -> Result<(), String> {
    let Some(dir) = launch_agents_dir() else {
        return Err("HOME is not set".into());
    };
    for prefix in [CRON_PREFIX, LEGACY_CRON_PREFIX] {
        let agent_label = format!("{prefix}{label}");
        let path = dir.join(format!("{agent_label}.plist"));
        if !path.exists() {
            continue;
        }
        // Unload first so launchd forgets it; an already-unloaded agent gives a
        // non-zero status that is not a failure here.
        let _ = Command::new("launchctl")
            .arg("unload")
            .arg(&path)
            .status();
        fs::remove_file(&path)
            .map_err(|error| format!("Unloaded {agent_label} but failed to delete the plist: {error}"))?;
        return Ok(());
    }
    Err(format!(
        "No Nakata cron job named \"{label}\". Use the Scheduled list to see the installed jobs."
    ))
}

#[cfg(not(target_os = "macos"))]
fn delete_linux(label: &str) -> Result<(), String> {
    let output = Command::new("crontab")
        .arg("-l")
        .output()
        .map_err(|error| format!("Could not read crontab: {error}"))?;
    if !output.status.success() {
        return Err(format!("No crontab to remove \"{label}\" from."));
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let markers = [
        format!(".nakata/cron-{label}.log"),
        format!(".svelka/cron-{label}.log"),
    ];
    let kept: Vec<&str> = text
        .lines()
        .filter(|line| !markers.iter().any(|marker| line.contains(marker)))
        .collect();
    if kept.len() == text.lines().count() {
        return Err(format!("No crontab line found for \"{label}\"."));
    }
    let mut updated = kept.join("\n");
    updated.push('\n');
    use std::io::Write;
    let mut child = Command::new("crontab")
        .arg("-")
        .stdin(std::process::Stdio::piped())
        .spawn()
        .map_err(|error| format!("Could not rewrite crontab: {error}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(updated.as_bytes())
            .map_err(|error| format!("Could not write crontab: {error}"))?;
    }
    let status = child
        .wait()
        .map_err(|error| format!("Could not rewrite crontab: {error}"))?;
    if !status.success() {
        return Err("Failed to rewrite crontab".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn cron_jobs() -> Result<Vec<CronJob>, String> {
    tauri::async_runtime::spawn_blocking(list_cron_jobs)
        .await
        .map_err(|error| format!("Cron job list failed: {error}"))?
}

#[tauri::command]
pub async fn cron_job_delete(label: String) -> Result<(), String> {
    let label = label.trim().to_string();
    if !valid_label(&label) {
        return Err("label is required and must be filename-safe".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(target_os = "macos")]
        {
            delete_macos(&label)
        }
        #[cfg(not(target_os = "macos"))]
        {
            delete_linux(&label)
        }
    })
    .await
    .map_err(|error| format!("Cron job delete failed: {error}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    // Shape written by src/tools/cron-create.ts buildPlist for a 0 9 * * * job.
    const PLIST_DAILY: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>com.nakata.cron.daily-news</string>
	<key>ProgramArguments</key>
	<array>
		<string>/opt/nakata</string>
		<string>-p</string>
		<string>Summarize &amp; send the news</string>
		<string>--output-format</string>
		<string>json</string>
	</array>
	<key>EnvironmentVariables</key>
	<dict>
		<key>NAKATA_CRON</key>
		<string>1</string>
	</dict>
	<key>StartCalendarInterval</key>
	<dict>
		<key>Hour</key>
		<integer>9</integer>
		<key>Minute</key>
		<integer>0</integer>
	</dict>
	<key>StandardOutPath</key>
	<string>/Users/x/.nakata/cron-com.nakata.cron.daily-news.log</string>
	<key>RunAtLoad</key>
	<false/>
</dict>
</plist>
"#;

    const PLIST_STEPPED: &str = r#"<dict>
	<key>StartCalendarInterval</key>
	<array>
		<dict>
			<key>Minute</key>
			<integer>0</integer>
		</dict>
		<dict>
			<key>Minute</key>
			<integer>5</integer>
		</dict>
		<dict>
			<key>Minute</key>
			<integer>10</integer>
		</dict>
	</array>
</dict>"#;

    const PLIST_INTERVAL: &str = r#"<dict>
	<key>StartInterval</key>
	<integer>900</integer>
</dict>"#;

    #[test]
    fn parses_single_calendar_dict_and_prompt() {
        match parse_schedule(PLIST_DAILY) {
            CronSchedule::Calendar { entries } => {
                assert_eq!(entries.len(), 1);
                assert_eq!(entries[0].hour, Some(9));
                assert_eq!(entries[0].minute, Some(0));
                assert_eq!(entries[0].weekday, None);
            }
            other => panic!("expected calendar, got {other:?}"),
        }
        assert_eq!(plist_prompt(PLIST_DAILY, "x"), "Summarize & send the news");
    }

    #[test]
    fn parses_calendar_array_and_interval() {
        match parse_schedule(PLIST_STEPPED) {
            CronSchedule::Calendar { entries } => {
                let minutes: Vec<Option<u32>> = entries.iter().map(|e| e.minute).collect();
                assert_eq!(minutes, vec![Some(0), Some(5), Some(10)]);
            }
            other => panic!("expected calendar, got {other:?}"),
        }
        match parse_schedule(PLIST_INTERVAL) {
            CronSchedule::Interval { seconds } => assert_eq!(seconds, 900),
            other => panic!("expected interval, got {other:?}"),
        }
    }


    #[test]
    fn lists_jobs_from_a_launch_agents_directory() {
        let dir = std::env::temp_dir().join(format!("nakata-cron-test-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("com.nakata.cron.daily-news.plist"), PLIST_DAILY).unwrap();
        // Non-cron and disabled files must be ignored.
        fs::write(dir.join("com.example.other.plist"), PLIST_DAILY).unwrap();
        fs::write(dir.join("com.nakata.cron.t.plist.disabled"), PLIST_DAILY).unwrap();
        let jobs = list_macos_in(&dir).unwrap();
        let _ = fs::remove_dir_all(&dir);
        assert_eq!(jobs.len(), 1);
        assert_eq!(jobs[0].label, "daily-news");
        assert_eq!(jobs[0].agent_label, "com.nakata.cron.daily-news");
        assert_eq!(jobs[0].prompt, "Summarize & send the news");
        match &jobs[0].schedule {
            CronSchedule::Calendar { entries } => {
                assert_eq!(entries.len(), 1);
                assert_eq!(entries[0].hour, Some(9));
                assert_eq!(entries[0].minute, Some(0));
            }
            other => panic!("expected calendar, got {other:?}"),
        }
    }

    #[test]
    fn rejects_unsafe_labels() {
        assert!(valid_label("daily-news_2"));
        assert!(!valid_label(""));
        assert!(!valid_label("../evil"));
        assert!(!valid_label("a/b"));
        assert!(!valid_label(&"x".repeat(65)));
    }
}
