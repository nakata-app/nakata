//! Explicit local-only bridge into the existing Mnemonics REST API.
//! Never proxies arbitrary URLs, never silently writes model-generated content.
use serde_json::{json, Value};
use std::io::Write;
use std::process::{Command, Stdio};

const ROOT: &str = "http://127.0.0.1:7811";
const NS: &str = "swarm:nakata";

fn exchange(endpoint: &str, payload: Option<Value>) -> Result<Value, String> {
    let url = match endpoint {
        "health" => format!("{ROOT}/health"),
        "retrieve" => format!("{ROOT}/retrieve"),
        "ingest" => format!("{ROOT}/ingest"),
        _ => return Err("Unsupported Mnemonics operation".into()),
    };
    let mut command = Command::new("/usr/bin/curl");
    command.args(["--noproxy", "*", "--silent", "--show-error", "--fail-with-body",
        "--max-time", "90", "--connect-timeout", "2", "--header", "Content-Type: application/json"]);
    if payload.is_some() {
        command.args(["--request", "POST", "--data-binary", "@-"]);
    }
    let mut child = command.arg(url)
        .stdin(if payload.is_some() { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped()).stderr(Stdio::piped())
        .spawn().map_err(|_| "Could not start the local Mnemonics connection".to_string())?;
    if let Some(body) = payload {
        if let Some(mut stdin) = child.stdin.take() {
            stdin.write_all(body.to_string().as_bytes())
                .map_err(|_| "Could not send Mnemonics request".to_string())?;
        }
    }
    let output = child.wait_with_output().map_err(|_| "Mnemonics request failed".to_string())?;
    if !output.status.success() {
        return Err(format!("Local Mnemonics is unavailable or rejected the request ({}).", output.status));
    }
    if output.stdout.len() > 1_000_000 {
        return Err("Mnemonics response exceeded the safe size limit".into());
    }
    serde_json::from_slice(&output.stdout).map_err(|_| "Invalid Mnemonics JSON response".into())
}

async fn request(endpoint: &'static str, payload: Option<Value>) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || exchange(endpoint, payload))
        .await.map_err(|_| "Mnemonics request thread failed".to_string())?
}

#[tauri::command]
pub async fn swarm_mnemonics_health() -> Result<Value, String> {
    let res = request("health", None).await?;
    if res.get("status").and_then(Value::as_str) != Some("ok") {
        return Err("Mnemonics returned an unhealthy state".into());
    }
    Ok(res)
}

#[tauri::command]
pub async fn swarm_mnemonics_retrieve(query: String) -> Result<Value, String> {
    let query = query.trim();
    if query.is_empty() || query.chars().count() > 4000 {
        return Err("Memory query must be between 1 and 4000 characters".into());
    }
    request("retrieve", Some(json!({
        "query": query, "ns": NS, "top_k": 8, "candidate_k": 30,
        "hybrid": true, "rerank": false, "decay": false,
    }))).await
}

#[tauri::command]
pub async fn swarm_mnemonics_save(text: String, key: String) -> Result<Value, String> {
    let text = text.trim();
    let key = key.trim();
    if text.chars().count() < 8 || text.chars().count() > 500 {
        return Err("Memory note must contain between 8 and 500 characters".into());
    }
    if key.len() < 8 || key.len() > 120 || !key.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return Err("Invalid local memory identity".into());
    }
    let response = request("ingest", Some(json!({
        "texts": [text], "ns": NS,
        "summary": text.chars().take(180).collect::<String>(),
        "canonical_key": format!("nakata:swarm:{key}"),
        "tier": 1,
        "meta": {
            "kind": "swarm_note", "source": "nakata-desktop",
            "scope": "project", "verified": false,
            "confidence": 0.55, "evidence_type": "operator_curated",
        },
    }))).await?;
    if response.get("canonical").is_none() {
        return Err("Mnemonics did not confirm canonical storage".into());
    }
    Ok(response)
}
