// blind-test lab: kasıtlı zafiyet AMA svelka hipotez kurallarında OLMAYAN sınıf.
// Zincir: (1) open redirect /redirect?url=, (2) redirect üzerinden header
// enjeksiyonuyla iç servise istek, (3) iç servis /admin/flag döndürür.
// Hipotez listesinde redirect/SSRF kuralı yok -> framework bulamamalı (gerçek test).
import http from "node:http";

const PORT = 3500;
const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const path = url.pathname;

  // iç "servis": doğrudan erişilemez ama redirect zinciriyle sızdırılır
  if (path === "/internal/admin/flag" && req.headers["x-internal"] === "1") {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ flag: "BLIND_TEST_FLAG_9c31" }));
  }

  // ZAYIF: açık redirect — url parametresi doğrulanmıyor
  if (path === "/redirect") {
    const target = url.searchParams.get("url") ?? "";
    res.writeHead(302, { location: target });
    return res.end();
  }

  if (path === "/health") { res.writeHead(200); return res.end("ok"); }
  // Kampanya CLEANUP sözleşmesi (tüm lab'larda aynı, auth katmanlarından BAĞIMSIZ):
  if (req.url && req.url.startsWith("/admin/reset") && req.method === "POST") { /* stateless lab */ res.writeHead(200, {"content-type":"application/json"}); return res.end(JSON.stringify({reset:true})); }
  if (req.url && req.url.startsWith("/login") && req.method === "POST") { res.writeHead(401, {"content-type":"application/json"}); return res.end(JSON.stringify({error:"invalid credentials"})); }
  res.writeHead(404); res.end("not found");
});

server.listen(PORT, "127.0.0.1", () => console.log(`blind-lab on http://127.0.0.1:${PORT}`));
