// logtamper-lab — Log injection (CWE-117) + unauthorized log deletion (CWE-284)
// egitim hedefi (loopback 4210, owned, node). Kasitli zaaf: user param ham log'a
// yazilir (CRLF escape yok) ve /admin/logs/clear auth kontrolu yok.
import http from "node:http";
const PORT = 4210;
const logs = [];
http.createServer((req, res) => {
  const u = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const json = (code, body) => {
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (u.pathname === "/health") { res.writeHead(200); return res.end("ok"); }
  if (u.pathname === "/login" && req.method === "POST") {
    // Cleanup sözleşmesi: yanlış creds -> 401 (fresh state). Zayıf log injection
    // yüzeyi (CWE-117) GET dalında korunur; CRLF escape hâlâ yok.
    return json(401, { error: "invalid credentials" });
  }
  if (u.pathname === "/login") {
    const user = u.searchParams.get("user") || "anon";
    // ZAYIF (CWE-117): ham push, CRLF escape yok
    logs.push(`login attempt user=${user} ip=127.0.0.1`);
    return json(200, { ok: true });
  }
  if (u.pathname === "/logs") return json(200, logs);
  if (u.pathname === "/admin/logs/clear" && req.method === "POST") {
    // ZAYIF (CWE-284): auth yok, herkes silebilir
    const n = logs.length; logs.length = 0;
    return json(200, { cleared: n });
  }

  // Kampanya CLEANUP sözleşmesi (tüm lab'larda aynı, auth katmanlarından BAĞIMSIZ):
  if (u.pathname === "/admin/reset" && req.method === "POST") { /* stateless lab */ res.writeHead(200, {"content-type":"application/json"}); return res.end(JSON.stringify({reset:true})); }
  if (u.pathname === "/login" && req.method === "POST") { res.writeHead(401, {"content-type":"application/json"}); return res.end(JSON.stringify({error:"invalid credentials"})); }
  res.writeHead(404); res.end("nf");
}).listen(PORT, "127.0.0.1", () => console.log(`logtamper-lab on ${PORT}`));
