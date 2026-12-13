// elite-lab v3 — Instagram/Apple sınıfı savunmalarla RCE zinciri eğitim ortamı.
// Loopback-only (127.0.0.1:3400), intentionally vulnerable local security lab.
//
// Savunma zinciri (gerçek dünyadaki gibi katmanlı):
//   D1: API key gerekli (X-API-Key header)
//   D2: WAF imza kontrolü (bariz payload, path traversal "..", script etiketleri)
//   D3: Upload: content-type + extension allowlist + boyut limiti
//   D4: Dosya adı sanitize (../ kesilir)
//   D5: Rate limit: 40 req/dk üstü 429
//
// Zafiyet zinciri (RCE'ye giden yol):
//   V1: Extension kontrolü case-sensitive değil → .PNG/.PNG bypass değil ama
//       çift uzantı "avatar.png" + içerik sniffing yok
//   V2: Upload edilen dosya /files/ altında sunulurken content-type tahmini
//       yapılmıyor → polyglot dosya ile stored XSS
//   V3 (RCE): profil işleme servisi upload edilen "png" dosyasını parser'a
//       verir; parser meta veriyi eval benzeri işler → meta-PNG içinde
//       komut çalışır (simülasyon: komut whitelist'i yok, child_process).
import http from "node:http";
import crypto from "node:crypto";
import { execSync } from "node:child_process";

const PORT = 3400;
const API_KEYS = new Map([
  ["elite-key-3f9a", { client: "mobile-app", quota: 40 }],
]);
const UPLOADS = new Map(); // id -> { name, type, body }
const hits = new Map();

function json(res, status, obj) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(obj));
}

// D4: dosya adı sanitizasyonu — ama yalnız "../" dizisini keser, ".." tek başına kalır
function sanitizeName(name) {
  return String(name).replace(/\.\.\//g, "").replace(/^\/+/, "");
}

const WAF_PATTERNS = [
  /<script/i, /onerror=/i, /javascript:/i, /\.\.\//, /union\s+select/i, /\/etc\/passwd/,
];

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const path = url.pathname;

  // D1: API key (cleanup sözleşmesi yolları hariç — D1-D5 katmanlarından BAĞIMSIZ,
  // cleanup her zaman erişebilir olmalı, yoksa kampanya cleanup=FAIL üretir)
  const isCleanupContractPath =
    (path === "/admin/reset" || path === "/login") && req.method === "POST";
  const apiKey = req.headers["x-api-key"] ?? "";
  const client = API_KEYS.get(String(apiKey));
  if (path !== "/health" && !isCleanupContractPath && !client) {
    return json(res, 401, { error: "missing or invalid api key" });
  }

  // D5: rate limit
  if (client) {
    const now = Date.now();
    const window = Math.floor(now / 60_000);
    const key = `${client.client}:${window}`;
    const n = (hits.get(key) ?? 0) + 1;
    hits.set(key, n);
    if (n > client.quota) return json(res, 429, { error: "rate limited" });
  }

  if (path === "/health") { res.writeHead(200); return res.end("ok"); }

  // Kampanya CLEANUP sözleşmesi (tüm lab'larda aynı, D1-D5 katmanlarından BAĞIMSIZ —
  // cleanup her zaman erişebilir olmalı, yoksa kampanya cleanup=FAIL üretir):
  //   POST /admin/reset -> 200 (state sıfırlanabilir)
  //   POST /login yanlış creds -> 401 (fresh state; oturum açılmamış)
  if (req.url && req.url.startsWith("/admin/reset") && req.method === "POST") { API_KEYS.clear(); UPLOADS.clear(); hits.clear(); res.writeHead(200, {"content-type":"application/json"}); return res.end(JSON.stringify({reset:true})); }
  if (req.url && req.url.startsWith("/login") && req.method === "POST") { res.writeHead(401, {"content-type":"application/json"}); return res.end(JSON.stringify({error:"invalid credentials"})); }

  // D2: WAF
  const rawUrl = req.url;
  if (WAF_PATTERNS.some((p) => p.test(rawUrl))) {
    return json(res, 403, { error: "waf: request signature blocked" });
  }

  // ---- V1+V3: upload ----
  if (path === "/api/v3/upload" && req.method === "POST") {
    const contentType = req.headers["content-type"] ?? "";
    const m = contentType.match(/boundary=(.+)$/);
    if (!m) return json(res, 400, { error: "multipart required" });
    const body = await new Promise((resolve) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => resolve(Buffer.concat(chunks)));
    });
    // basit multipart parse: filename yakala
    const text = body.toString("latin1");
    const nameMatch = text.match(/filename="([^"]+)"/);
    if (!nameMatch) return json(res, 400, { error: "filename required" });
    const rawName = nameMatch[1];
    const name = sanitizeName(rawName);
    // D3: extension allowlist — ama TOLOWER YOK (case-sensitive bypass yok,
    // asıl zaaf: izinli uzantı listesinde "png" var, dosya polyglot olabilir)
    if (!/\.(png|jpg|jpeg)$/i.test(name)) {
      return json(res, 415, { error: "only png/jpg/jpeg allowed" });
    }
    if (body.length > 200_000) return json(res, 413, { error: "too large" });
    const id = crypto.randomBytes(6).toString("hex");
    UPLOADS.set(id, { name, type: "image/png", body });
    return json(res, 200, { id, name });
  }

  // ---- V2: dosya sunumu, content-type sabit, sniff yok (stored XSS yüzeyi) ----
  const fileMatch = path.match(/^\/files\/([a-f0-9]+)$/);
  if (fileMatch && req.method === "GET") {
    const f = UPLOADS.get(fileMatch[1]);
    if (!f) { res.writeHead(404); return res.end("not found"); }
    res.writeHead(200, { "content-type": f.type });
    return res.end(f.body);
  }

  // ---- V3: profil işleme — PNG meta parser simülasyonu ----
  // PNG imzası aranmaz; "png" uzantılı dosyanın içindeki meta blokları
  // işlenir. ZAFIF: meta değerleri doğrulanmadan komuta veriliyor.
  if (path === "/api/v3/process" && req.method === "POST") {
    const body = await new Promise((resolve) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => { try { resolve(JSON.parse(raw || "{}")); } catch { resolve({}); } });
    });
    const f = UPLOADS.get(String(body.id));
    if (!f) return json(res, 404, { error: "unknown upload id" });
    if (!f.name.endsWith(".png")) return json(res, 400, { error: "png required" });
    const text = f.body.toString("utf8");
    // meta formatı satır bazlı: "key=value"
    const metas = {};
    for (const line of text.split("\n")) {
      const mm = line.match(/^([a-z_]+)=(.*)$/);
      if (mm) metas[mm[1]] = mm[2];
    }
    // ZAYIF: "optimize" meta değeri komut olarak çalıştırılıyor (RCE)
    if (metas.optimize) {
      let out;
      try {
        out = execSync(metas.optimize, { timeout: 2000, encoding: "utf8" });
      } catch (e) {
        out = `error: ${e.message.slice(0, 100)}`;
      }
      return json(res, 200, { processed: true, meta: metas, optimizeOutput: out });
    }
    return json(res, 200, { processed: true, meta: metas });
  }

  res.writeHead(404); res.end("not found");
});

server.listen(PORT, "127.0.0.1", () => console.log(`elite-lab on http://127.0.0.1:${PORT}`));
