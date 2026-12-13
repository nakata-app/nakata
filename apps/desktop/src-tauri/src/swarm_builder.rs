//! Source-candidate staging for the *single authorized Builder*.
//! Model-authored source is stored as inert, non-executable text. No shell,
//! git, package manager, arbitrary paths, network requests or automatic promotion.
use serde_json::{json, Value};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt;

fn valid_id(value: &str, max: usize) -> bool {
    !value.is_empty() && value.len() <= max &&
        value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}
fn allowed_path(path: &str) -> Option<&str> {
    let file = path.strip_prefix("src/evolution-candidate/")?;
    let stem = file.strip_suffix(".ts").or_else(|| file.strip_suffix(".json"))
        .or_else(|| file.strip_suffix(".md"))?;
    (valid_id(stem, 55) && !stem.is_empty()).then_some(file)
}
fn secure_directory(parent: &Path, child: &str) -> Result<PathBuf,String> {
    let path = parent.join(child);
    match fs::symlink_metadata(&path) {
        Ok(m) if m.is_dir() && !m.file_type().is_symlink() => Ok(path),
        Ok(_) => Err("Builder directory is not a safe regular directory".into()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            fs::create_dir(&path).map_err(|e| format!("Could not create private Builder directory: {e}"))?;
            Ok(path)
        }
        Err(e) => Err(format!("Could not inspect Builder directory: {e}")),
    }
}

#[tauri::command]
pub async fn swarm_builder_stage(session_id: String, agent_id: String, path: String, content: String) -> Result<Value,String> {
    // Deliberately no caller-controlled root or executable command.
    if !valid_id(&session_id, 100) || !valid_id(&agent_id, 32) || !agent_id.starts_with("agent-") {
        return Err("Invalid Builder session or agent identity".into());
    }
    let filename = allowed_path(&path).ok_or("Builder source must be in src/evolution-candidate/<safe-name>.ts/.json/.md")?;
    if content.trim().len() < 20 || content.len() > 48_000 {
        return Err("Builder source must contain 20–48000 UTF-8 bytes".into());
    }
    let home = std::env::var_os("HOME").ok_or("HOME unavailable")?;
    let mut folder=PathBuf::from(home);
    // Existing .nakata is also validated: symlink paths are refused.
    for part in [".nakata", "swarm-candidates", &session_id, &agent_id] {
        folder=secure_directory(&folder,part)?;
    }
    let when=SystemTime::now().duration_since(UNIX_EPOCH)
        .map_err(|_| "Clock unavailable".to_string())?.as_nanos();
    let name=format!("artifact_{when}");
    folder=secure_directory(&folder,&name)?;
    let target=folder.join(filename);
    let mut opts=OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)] { opts.mode(0o600); }
    let mut file=opts.open(&target).map_err(|_| "Could not create immutable Builder artifact".to_string())?;
    file.write_all(content.as_bytes()).map_err(|_| "Could not write Builder artifact".to_string())?;
    file.sync_all().map_err(|_| "Could not flush Builder artifact".to_string())?;
    let recorded=fs::read(&target).map_err(|_| "Could not independently read Builder artifact".to_string())?;
    if recorded != content.as_bytes() { return Err("Builder artifact failed byte-for-byte verification".into()); }
    Ok(json!({ "stored":true, "path":path, "candidateId":name, "bytes":content.len(),
        "location":target.to_string_lossy(), "verification":"staged-unverified" }))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_unsafe_paths() {
        for bad in ["/etc/passwd","../src/hack.ts","src/evolution-lab/main.ts",
            "src/evolution-candidate/../../bad.ts","src/evolution-candidate/unsafe.sh",
            "src/evolution-candidate/..ts"] {
            assert!(allowed_path(bad).is_none(),"accepted unsafe path: {bad}");
        }
        assert_eq!(allowed_path("src/evolution-candidate/repair_1.ts"),Some("repair_1.ts"));
    }
}
