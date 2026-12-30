//! Explicit local-only bridge into the existing Mnemonics REST API.
//! Never proxies arbitrary URLs, never silently writes model-generated content.
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

const DEFAULT_ADDR: &str = "127.0.0.1:7811";
const NS: &str = "swarm:nakata";
const MAX_RESPONSE_BYTES: usize = 1_000_000;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(2);
const IO_TIMEOUT: Duration = Duration::from_secs(90);
const MAX_POOLED_CONNS: usize = 4;

struct PooledConn {
    addr: SocketAddr,
    reader: BufReader<TcpStream>,
}

static POOL: OnceLock<Mutex<Vec<PooledConn>>> = OnceLock::new();

fn pool() -> &'static Mutex<Vec<PooledConn>> {
    POOL.get_or_init(|| Mutex::new(Vec::new()))
}

fn take_conn(addr: SocketAddr) -> Option<BufReader<TcpStream>> {
    let mut guard = pool().lock().unwrap();
    if let Some(pos) = guard.iter().rposition(|c| c.addr == addr) {
        return Some(guard.swap_remove(pos).reader);
    }
    None
}

fn return_conn(addr: SocketAddr, reader: BufReader<TcpStream>) {
    let mut guard = pool().lock().unwrap();
    if guard.len() < MAX_POOLED_CONNS {
        guard.push(PooledConn { addr, reader });
    }
}

fn connect(addr: SocketAddr) -> Result<BufReader<TcpStream>, String> {
    let stream = TcpStream::connect_timeout(&addr, CONNECT_TIMEOUT)
        .map_err(|_| "Could not start the local Mnemonics connection".to_string())?;
    let _ = stream.set_nodelay(true);
    let _ = stream.set_read_timeout(Some(IO_TIMEOUT));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));
    Ok(BufReader::new(stream))
}

fn send_and_read(
    reader: &mut BufReader<TcpStream>,
    addr: SocketAddr,
    method: &str,
    path: &str,
    body_bytes: Option<&[u8]>,
) -> Result<(u16, bool, Vec<u8>), (bool, String)> {
    let mut req = Vec::with_capacity(192 + body_bytes.map_or(0, <[u8]>::len));
    let _ = write!(
        req,
        "{method} {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: keep-alive\r\n"
    );
    if let Some(bytes) = body_bytes {
        let _ = write!(
            req,
            "Content-Type: application/json\r\nContent-Length: {}\r\n\r\n",
            bytes.len()
        );
        req.extend_from_slice(bytes);
    } else {
        req.extend_from_slice(b"\r\n");
    }

    if reader.get_mut().write_all(&req).is_err() || reader.get_mut().flush().is_err() {
        return Err((true, "Could not send Mnemonics request".into()));
    }

    let mut status_line = String::new();
    let n = reader
        .read_line(&mut status_line)
        .map_err(|_| (true, "Mnemonics request failed".into()))?;
    if n == 0 {
        return Err((true, "Mnemonics connection closed".into()));
    }
    let mut parts = status_line.split_whitespace();
    let version = parts.next().unwrap_or("");
    let status: u16 = parts
        .next()
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| (false, "Invalid Mnemonics HTTP status".to_string()))?;

    let mut content_length: Option<usize> = None;
    let mut chunked = false;
    let mut close = version.eq_ignore_ascii_case("HTTP/1.0");

    loop {
        let mut line = String::new();
        let read = reader
            .read_line(&mut line)
            .map_err(|_| (false, "Mnemonics request failed".into()))?;
        if read == 0 || line == "\r\n" || line == "\n" {
            break;
        }
        if let Some((name, val)) = line.split_once(':') {
            let val = val.trim();
            if name.eq_ignore_ascii_case("content-length") {
                if let Ok(len) = val.parse::<usize>() {
                    content_length = Some(len);
                }
            } else if name.eq_ignore_ascii_case("transfer-encoding") {
                if val.to_ascii_lowercase().contains("chunked") {
                    chunked = true;
                }
            } else if name.eq_ignore_ascii_case("connection") {
                if val.eq_ignore_ascii_case("close") {
                    close = true;
                } else if val.eq_ignore_ascii_case("keep-alive") {
                    close = false;
                }
            }
        }
    }

    let mut body = Vec::new();
    let mut framed = false;
    if chunked {
        framed = true;
        loop {
            let mut size_line = String::new();
            if reader.read_line(&mut size_line).unwrap_or(0) == 0 {
                return Err((false, "Mnemonics response truncated".into()));
            }
            let hex = size_line.split(';').next().unwrap_or("").trim();
            let chunk_len = usize::from_str_radix(hex, 16)
                .map_err(|_| (false, "Invalid Mnemonics chunked response".to_string()))?;
            if chunk_len == 0 {
                // Drain optional trailing headers until empty line.
                loop {
                    let mut tr = String::new();
                    if reader.read_line(&mut tr).unwrap_or(0) == 0 || tr == "\r\n" || tr == "\n" {
                        break;
                    }
                }
                break;
            }
            if body.len().saturating_add(chunk_len) > MAX_RESPONSE_BYTES {
                return Err((false, "Mnemonics response exceeded the safe size limit".into()));
            }
            let start = body.len();
            body.resize(start + chunk_len, 0);
            reader
                .read_exact(&mut body[start..])
                .map_err(|_| (false, "Mnemonics response truncated".into()))?;
            let mut crlf = [0u8; 2];
            reader
                .read_exact(&mut crlf)
                .map_err(|_| (false, "Invalid Mnemonics chunk framing".into()))?;
        }
    } else if let Some(len) = content_length {
        framed = true;
        if len > MAX_RESPONSE_BYTES {
            return Err((false, "Mnemonics response exceeded the safe size limit".into()));
        }
        body.resize(len, 0);
        reader
            .read_exact(&mut body)
            .map_err(|_| (false, "Mnemonics response truncated".into()))?;
    } else {
        close = true;
        let mut buf = [0u8; 8192];
        loop {
            let n = reader
                .read(&mut buf)
                .map_err(|_| (false, "Mnemonics request failed".into()))?;
            if n == 0 {
                break;
            }
            if body.len().saturating_add(n) > MAX_RESPONSE_BYTES {
                return Err((false, "Mnemonics response exceeded the safe size limit".into()));
            }
            body.extend_from_slice(&buf[..n]);
        }
    }

    let reusable = framed && !close && (200..300).contains(&status);
    Ok((status, reusable, body))
}

fn exchange_at(addr: SocketAddr, endpoint: &str, payload: Option<Value>) -> Result<Value, String> {
    let path = match endpoint {
        "health" => "/health",
        "retrieve" => "/retrieve",
        "ingest" => "/ingest",
        _ => return Err("Unsupported Mnemonics operation".into()),
    };
    let method = if payload.is_some() { "POST" } else { "GET" };
    let serialized = payload.map(|v| v.to_string());
    let body_bytes = serialized.as_deref().map(str::as_bytes);

    let mut reader = match take_conn(addr) {
        Some(r) => r,
        None => connect(addr)?,
    };

    let (status, reusable, body) = match send_and_read(&mut reader, addr, method, path, body_bytes) {
        Ok(res) => res,
        Err((true, _)) => {
            // Reused idle keep-alive socket may have been closed by the server; retry once on a fresh socket.
            reader = connect(addr)?;
            send_and_read(&mut reader, addr, method, path, body_bytes).map_err(|(_, e)| e)?
        }
        Err((false, e)) => return Err(e),
    };

    if reusable {
        return_conn(addr, reader);
    }

    if !(200..300).contains(&status) {
        return Err(format!(
            "Local Mnemonics is unavailable or rejected the request (HTTP {status})."
        ));
    }
    serde_json::from_slice(&body).map_err(|_| "Invalid Mnemonics JSON response".into())
}

fn exchange(endpoint: &str, payload: Option<Value>) -> Result<Value, String> {
    let addr: SocketAddr = DEFAULT_ADDR.parse().expect("valid mnemonics socket addr");
    exchange_at(addr, endpoint, payload)
}

async fn request(endpoint: &'static str, payload: Option<Value>) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || exchange(endpoint, payload))
        .await
        .map_err(|_| "Mnemonics request thread failed".to_string())?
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
    request(
        "retrieve",
        Some(json!({
            "query": query, "ns": NS, "top_k": 8, "candidate_k": 30,
            "hybrid": true, "rerank": false, "decay": false,
        })),
    )
    .await
}

#[tauri::command]
pub async fn swarm_mnemonics_save(text: String, key: String) -> Result<Value, String> {
    let text = text.trim();
    let key = key.trim();
    if text.chars().count() < 8 || text.chars().count() > 500 {
        return Err("Memory note must contain between 8 and 500 characters".into());
    }
    if key.len() < 8
        || key.len() > 120
        || !key
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err("Invalid local memory identity".into());
    }
    let response = request(
        "ingest",
        Some(json!({
            "texts": [text], "ns": NS,
            "summary": text.chars().take(180).collect::<String>(),
            "canonical_key": format!("nakata:swarm:{key}"),
            "tier": 1,
            "meta": {
                "kind": "swarm_note", "source": "nakata-desktop",
                "scope": "project", "verified": false,
                "confidence": 0.55, "evidence_type": "operator_curated",
            },
        })),
    )
    .await?;
    if response.get("canonical").is_none() {
        return Err("Mnemonics did not confirm canonical storage".into());
    }
    Ok(response)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    #[test]
    fn keepalive_reuses_connection_and_recovers_on_stale_drop() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let connections = Arc::new(AtomicUsize::new(0));
        let conns_clone = Arc::clone(&connections);
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let id = conns_clone.fetch_add(1, Ordering::SeqCst);
                std::thread::spawn(move || {
                    let mut stream = stream;
                    let _ = stream.set_nodelay(true);
                    let mut reader = BufReader::new(stream.try_clone().unwrap());
                    let mut handled = 0;
                    loop {
                        let mut line = String::new();
                        if reader.read_line(&mut line).unwrap_or(0) == 0 {
                            break;
                        }
                        let mut content_len = 0usize;
                        loop {
                            let mut h = String::new();
                            if reader.read_line(&mut h).unwrap_or(0) == 0 || h == "\r\n" {
                                break;
                            }
                            if let Some(v) = h.to_ascii_lowercase().strip_prefix("content-length:") {
                                content_len = v.trim().parse().unwrap_or(0);
                            }
                        }
                        if content_len > 0 {
                            let mut body = vec![0u8; content_len];
                            if reader.read_exact(&mut body).is_err() {
                                break;
                            }
                        }
                        // On connection 0, drop after 2 requests so request 3 tests stale-socket recovery.
                        if id == 0 && handled == 2 {
                            break;
                        }
                        handled += 1;
                        let body = r#"{"status":"ok"}"#;
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        if stream.write_all(resp.as_bytes()).is_err() {
                            break;
                        }
                    }
                });
            }
        });

        assert_eq!(exchange_at(addr, "health", None).unwrap()["status"], "ok");
        assert_eq!(
            exchange_at(addr, "retrieve", Some(json!({"query": "x"}))).unwrap()["status"],
            "ok"
        );
        // Should still have used only 1 TCP connection across first 2 calls.
        assert_eq!(connections.load(Ordering::SeqCst), 1);
        // Third call hits EOF on stale conn 0 and transparently reconnects.
        assert_eq!(exchange_at(addr, "health", None).unwrap()["status"], "ok");
        assert_eq!(connections.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn rejects_oversize_and_chunked_and_closed_server() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            for (idx, stream) in listener.incoming().flatten().enumerate() {
                let mut stream = stream;
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut line = String::new();
                while reader.read_line(&mut line).unwrap_or(0) > 0 && line != "\r\n" {
                    line.clear();
                }
                if idx == 0 {
                    // Chunked valid response
                    let _ = stream.write_all(
                        b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\nf\r\n{\"status\":\"ok\"}\r\n0\r\n\r\n",
                    );
                } else {
                    // Oversize Content-Length (> 1MB)
                    let _ = stream.write_all(
                        b"HTTP/1.1 200 OK\r\nContent-Length: 2000000\r\n\r\n",
                    );
                }
            }
        });

        assert_eq!(exchange_at(addr, "health", None).unwrap()["status"], "ok");
        let err = exchange_at(addr, "health", None).unwrap_err();
        assert!(err.contains("size limit"), "unexpected err: {err}");

        // Closed port fails fast cleanly
        let closed_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let closed_addr = closed_listener.local_addr().unwrap();
        drop(closed_listener);
        assert!(exchange_at(closed_addr, "health", None).is_err());
    }
}
