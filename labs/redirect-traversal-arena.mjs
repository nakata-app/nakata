// redirect-traversal-arena — redirect-to-traversal zinciri icin tek-hedef
// egitim lab'i (loopback 127.0.0.1:3900, owned). 4. chain sablonunu (CHAIN_TEMPLATES
// "redirect-to-traversal" = RT-P-013 + RT-P-008) CANLI dogrulanabilir yapar.
// Disariya paket gitmez. Kasitli zafiyetler:
//   V1 (RT-P-013) /redirect?url=: dogrulanmamis caller-controlled redirect (open
//       redirect) + /internal/admin/flag ic-kaynagi disaridan ulasilabilir.
//   V2 (RT-P-008) alias traversal: /static..  prefix'i normalize edilmeden
//       dosya sistemine dusuyor -> secret.key / users.db sizar.
import http from "node:http";

const PORT = 3900;
const FLAG = "BLIND_TEST_FLAG-" + Math.random().toString(16).slice(2, 10);
const SECRET_KEY = "LAB-SECRET-KEY-" + Math.random().toString(16).slice(2, 10);
const USERS_DB = "root:admin:$2y$fakehashfortrainingonly";

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const path = url.pathname;
  if (path === "/health") { res.writeHead(200); return res.end("ok"); }

  // V1a: open redirect (RT-P-013). caller-controlled url -> 302 Location.
  if (path === "/redirect") {
    const dest = url.searchParams.get("url") ?? "/";
    res.writeHead(302, { Location: dest }); // ZAYIF: hedef dogrulanmiyor
    return res.end("");
  }
  // V1b: ic-kaynak, redirect hop'uyla ulasilabilir (SSRF-style witness).
  if (path === "/internal/admin/flag") {
    res.writeHead(200, { "content-type": "text/plain" });
    return res.end(`internal-only resource; ${FLAG}`);
  }

  // V2: alias traversal — "/static.." prefix'i (normalize edilmeden) dosya dondurur.
  // Probe tam bu yollari ister: /static../etc/lab/secret.key (primary ilk varyant),
  // /static../etc/lab/users.db (confirm taniki).
  if (path === "/static../etc/lab/secret.key") {
    res.writeHead(200, { "content-type": "text/plain" });
    return res.end(SECRET_KEY);
  }
  if (path === "/static../etc/lab/users.db") {
    res.writeHead(200, { "content-type": "text/plain" });
    return res.end(USERS_DB);
  }

  // Kampanya CLEANUP sözleşmesi (tüm lab'larda aynı, auth katmanlarından BAĞIMSIZ):
  if (req.url && req.url.startsWith("/admin/reset") && req.method === "POST") { /* stateless lab */ res.writeHead(200, {"content-type":"application/json"}); return res.end(JSON.stringify({reset:true})); }
  if (req.url && req.url.startsWith("/login") && req.method === "POST") { res.writeHead(401, {"content-type":"application/json"}); return res.end(JSON.stringify({error:"invalid credentials"})); }
  res.writeHead(404); res.end("not found");
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`redirect-traversal-arena on http://127.0.0.1:${PORT} (loopback-only, owned)`);
  console.log(`flags seeded: ${FLAG} / ${SECRET_KEY}`);
});
