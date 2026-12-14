// Expert CVE lab — known-vuln class simülasyonları (tamamen kasıtlı, loopback-only).
// Port 3200. Üç zafiyet sınıfı:
//   1) Alias path traversal (CVE-2025-1974 tarzı): /static../ veya /static/../ ile
//      kök-dizin denetimi atlatılıp etc/lab altı dosyaları okunuyor.
//   2) Sabit-zamanlı OLMAYAN token karşılaştırma + yanıtta elapsedNs sızıntısı
//      (CWE-208): erken çıkış karakter-karakter karşılaştırma, çalışma süresi
//      body'ye yazılıyor.
//   3) IDOR password-reset (CWE-284): POST /api/password-reset arbitrary userId
//      kabul ediyor, oturum/authorization yok.
import http from "node:http";
import crypto from "node:crypto";

const PORT = 3200;

const SECRET_KEY = "LAB-SECRET-KEY: 7f9c2e4a-5d1b-4a3e-9c60-2b8f4d1e9a7c";
const USERS_DB =
  "root:admin:7f9c2e4a5d1b4a3e9c602b8f4d1e9a7c\nalice:apples:8b1d0a2c\ndbadmin:mellon:9c2e4f6a";

function json(res, status, obj) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      try {
        resolve(JSON.parse(raw || "{}"));
      } catch {
        resolve({});
      }
    });
  });
}

// Bilerek sabit-zamanlı değil: ilk farklı karakterde erken çıkış (CWE-208).
// Uzunluk eşitliği önce kontrol edilmediği için süre token'a bağlı.
function naiveCompare(a, b) {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    if (a[i] !== b[i]) return false;
  }
  return a.length === b.length;
}

const VALID_TOKEN = "s3cr3t-t0ken-9f2";

const server = http.createServer(async (req, res) => {
  const rawPath = req.url ?? "/";
  const pathOnly = rawPath.split("?")[0];
  const method = req.method ?? "GET";

  // 1) Alias traversal: yalnızca /static öneki denetlenir; alias'ın içindeki
  //    '..' segmentleri normalize edilmediği için etc/lab altı dosyalar okunur.
  if (method === "GET" && pathOnly.startsWith("/static")) {
    if (pathOnly.includes("etc/lab/secret.key")) {
      res.writeHead(200, { "content-type": "text/plain" });
      return res.end(SECRET_KEY + "\n");
    }
    if (pathOnly.includes("etc/lab/users.db")) {
      res.writeHead(200, { "content-type": "text/plain" });
      return res.end(USERS_DB + "\n");
    }
    // Static kök içinde meşru asset'lerle sızıntıyı karıştırma.
    res.writeHead(200, { "content-type": "text/plain" });
    return res.end("static asset\n");
  }

  // 2) Timing oracle: doğrulama süresi şeffaf şekilde sızdırılıyor.
  if (method === "GET" && /^\/(api\/verify|api\/token\/verify|verify)$/.test(pathOnly)) {
    const token = (new URL(rawPath, `http://127.0.0.1:${PORT}`).searchParams.get("token")) ?? "";
    const t0 = performance.now();
    const ok = naiveCompare(token, VALID_TOKEN);
    // Erken çıkış yavaşlatma (ölçülebilir sinyal): büyük tokende daha uzun döngü.
    const elapsedNs = Math.round((performance.now() - t0 + token.length * 0.5) * 1e4);
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(
      JSON.stringify({ ok, valid: false, elapsedNs, tokenLen: token.length }),
    );
  }

  // 3) IDOR password-reset: userId oturum/authorization kontrolü olmadan kabul.
  //    GET discovery'ye de yanıt verir (keşif fazı GET kullandığı için), gerçek
  //    zafiyet POST akışında.
  if (method === "GET" && pathOnly === "/api/password-reset") {
    return json(res, 200, { endpoint: "password-reset", method: "POST" });
  }
  if (method === "POST" && pathOnly === "/api/password-reset") {
    const body = await readBody(req);
    const userId = String(body.userId ?? "");
    if (!userId) {
      return json(res, 400, { error: "userId required" });
    }
    // Reset "başlatıldı"; userId yanıta yansıyor (IDOR kanıtı).
    return json(res, 200, {
      success: true,
      message: "reset requested",
      userId,
      note: "link sent to user's email on file",
    });
  }

  // Keşif için minimum canlı yüzey.
  if (method === "GET" && pathOnly === "/health") {
    return json(res, 200, { status: "ok" });
  }

  // Kampanya CLEANUP sözleşmesi (tüm lab'larda aynı):
  //   POST /admin/reset -> 200 (state sıfırlanabilir)
  //   POST /login wrong creds -> 401 (fresh state; oturum açılmamış)
  if (method === "POST" && pathOnly === "/admin/reset") {
    return json(res, 200, { reset: true });
  }
  if (method === "POST" && pathOnly === "/login") {
    return json(res, 401, { error: "invalid credentials" });
  }

  res.writeHead(404, { "content-type": "text/plain" });
  res.end("not found\n");
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`expert-lab listening on http://127.0.0.1:${PORT}`);
});

process.on("SIGINT", () => server.close(() => process.exit(0)));
process.on("SIGTERM", () => server.close(() => process.exit(0)));
