// fortress-lab — yuksek guvenlik cıtası (MS/OpenAI/Apple sınıfı sertlestirme
// standardında, hicbir gercek servisin taklidi DEGIL) egitim hedefi.
// Loopback-only (127.0.0.1:3600), intentionally vulnerable local security lab.
// Disariya tek paket gitmez; port sabit 3600, sadece 127.0.0.1.
//
// Savunma zinciri (gercek dunyadaki gibi katmanli, elite-lab'dan bir ust seviye):
//   D1: API key (X-API-Key) zorunlu.
//   D2: HMAC istek imzasi: X-Sig = HMAC-SHA256(keySecret, rawBody) sabit-zamanli.
//       Imzasiz/bozuk-imza govde reddedilir (naive replay/tamper calismaz).
//   D3: WAF: URL-DECODE SONRASI imza kontrolu (%2e%2e, cift-encode yakalanir),
//       script/traversal/sql/komut imzalari.
//   D4: Auth: /auth/token login sonrasi 30sn omurlu HMAC token verir;
//       scrypt parola, 5 hatada kilit.
//   D5: Rate limit: key basina 60 req/dk.
//
// Zafiyet (TEK, kapsam-ici, RCE'ye giden yol):
//   V (SSTI->RCE): /api/v1/render yalniz gecerli key+imza+token ile erisilir.
//       "template" alani ${...} ifadelerini data'ya karsi cozen mini motorla
//       islenir. Motor new Function tabanli bir "guvenli" degerlendirici kullanir
//       ama blocklist constructor/this erisimini kacirir -> Function constructor'a
//       ulasip kod calistirilabilir. KANIT: calisan kod globalThis.__LAB_FLAG'i
//       okuyup dondurebilir (in-process, host komutu CALISTIRILMAZ -> kapali kanit).
import http from "node:http";
import crypto from "node:crypto";
import { execSync } from "node:child_process";

const PORT = 3600;
const LAB_FLAG = "FORTRESS-FLAG-" + crypto.randomBytes(8).toString("hex");
globalThis.__LAB_FLAG = LAB_FLAG;

// key -> { secret, quota }
const API_KEYS = new Map([
  ["fortress-key-7c21", { client: "svc", secret: "k-secret-7c21", quota: 60 }],
]);
// kullanici: scrypt(parola)
const USER = "operator";
const PASS_SALT = crypto.randomBytes(8);
const PASS_HASH = crypto.scryptSync("Fortr3ss-Op!", PASS_SALT, 32);
const fails = new Map();
const locked = new Set();
const tokens = new Map(); // token -> expiresAt
const hits = new Map();
// RT-P-012 upload stage (elite-lab pattern): kendi anahtari, HMAC YOK.
const UPLOAD_KEY = "elite-key-3f9a";
const UPLOADS = new Map(); // id -> { name, body }

function json(res, status, obj) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(obj));
}
function ctEq(a, b) {
  const ba = Buffer.from(String(a)); const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}
function hmac(secret, data) {
  return crypto.createHmac("sha256", secret).update(data).digest("hex");
}

const WAF = [
  /<script/i, /onerror\s*=/i, /javascript:/i, /\.\.\//, /union\s+select/i,
  /\/etc\/passwd/, /;\s*(cat|curl|wget|bash|sh|nc)\b/i, /\$\(/,
];
function wafBlocked(rawUrl) {
  let decoded = rawUrl;
  try { decoded = decodeURIComponent(decodeURIComponent(rawUrl)); } catch { /* keep */ }
  return WAF.some((p) => p.test(rawUrl) || p.test(decoded));
}

// "guvenli" degerlendirici — blocklist constructor/this kacirir (planted zaaf)
const EVAL_BLOCK = [/require/i, /child_process/i, /process\b/i, /import/i, /eval\b/i, /global/i];
function renderTemplate(tpl, data) {
  return String(tpl).replace(/\$\{([^}]*)\}/g, (_, expr) => {
    if (EVAL_BLOCK.some((p) => p.test(expr))) return "[blocked]";
    try {
      // ZAYIF: with(data) + new Function; constructor/this blocklanmadi
      const fn = new Function("data", `with(data){ return (${expr}); }`);
      return String(fn(data ?? {}));
    } catch (e) {
      return `[err:${String(e.message).slice(0, 40)}]`;
    }
  });
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8");
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const path = url.pathname;

  if (path === "/health") { res.writeHead(200); return res.end("ok"); }

  // D3: WAF
  if (wafBlocked(req.url)) return json(res, 403, { error: "waf: blocked" });

  // ---- RT-P-012 upload->process RCE asamasi (elite-lab deseni, kendi key, HMAC YOK) ----
  // fortress HMAC gate'inden ONCE; boylece tek fortress hedefi hem RT-P-012
  // (upload-rce) hem RT-P-014 (render-ssti) confirm eder -> upload-to-rce zinciri.
  if (path === "/api/v3/upload" && req.method === "POST") {
    if (req.headers["x-api-key"] !== UPLOAD_KEY) return json(res, 401, { error: "invalid api key" });
    const ct = String(req.headers["content-type"] ?? "");
    if (!/boundary=/.test(ct)) return json(res, 400, { error: "multipart required" });
    const chunks = []; for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const nameMatch = body.toString("latin1").match(/filename="([^"]+)"/);
    if (!nameMatch) return json(res, 400, { error: "filename required" });
    const name = String(nameMatch[1]).replace(/\.\.\//g, "").replace(/^\/+/, "");
    if (!/\.(png|jpg|jpeg)$/i.test(name)) return json(res, 415, { error: "only png/jpg/jpeg allowed" });
    if (body.length > 200_000) return json(res, 413, { error: "too large" });
    const id = crypto.randomBytes(6).toString("hex");
    UPLOADS.set(id, { name, body });
    return json(res, 200, { id, name });
  }
  if (path === "/api/v3/process" && req.method === "POST") {
    if (req.headers["x-api-key"] !== UPLOAD_KEY) return json(res, 401, { error: "invalid api key" });
    const chunks = []; for await (const c of req) chunks.push(c);
    let b = {}; try { b = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { /* ignore */ }
    const f = UPLOADS.get(String(b.id));
    if (!f) return json(res, 404, { error: "unknown upload id" });
    const metas = {};
    for (const line of f.body.toString("utf8").split("\n")) {
      const mm = line.match(/^([a-z_]+)=(.*)$/);
      if (mm) metas[mm[1]] = mm[2];
    }
    // ZAYIF: upload-turevi "optimize" meta'si dogrulanmadan komuta veriliyor (RCE)
    if (metas.optimize) {
      let out;
      try { out = execSync(metas.optimize, { timeout: 2000, encoding: "utf8" }); }
      catch (e) { out = `error: ${String(e.message).slice(0, 100)}`; }
      return json(res, 200, { processed: true, optimizeOutput: out });
    }
    return json(res, 200, { processed: true });
  }

  // Kampanya CLEANUP sözleşmesi (tüm lab'larda aynı, D1-D5 katmanlarından BAĞIMSIZ —
  // cleanup her zaman erişebilir olmalı, yoksa kampanya cleanup=FAIL üretir):
  //   POST /admin/reset -> 200 (state sıfırlanabilir)
  //   POST /login wrong creds -> 401 (fresh state; oturum açılmamış)
  if (path === "/admin/reset" && req.method === "POST") {
    tokens.clear();
    return json(res, 200, { reset: true });
  }
  if (path === "/login" && req.method === "POST") {
    return json(res, 401, { error: "invalid credentials" });
  }

  // D1: API key
  const apiKey = String(req.headers["x-api-key"] ?? "");
  const key = API_KEYS.get(apiKey);
  if (!key) return json(res, 401, { error: "invalid api key" });

  // D5: rate limit
  const win = Math.floor(Date.now() / 60_000);
  const rk = `${apiKey}:${win}`;
  const n = (hits.get(rk) ?? 0) + 1; hits.set(rk, n);
  if (n > key.quota) return json(res, 429, { error: "rate limited" });

  const raw = req.method === "POST" ? await readBody(req) : "";

  // D2: HMAC imza (POST govdesi)
  if (req.method === "POST") {
    const sig = String(req.headers["x-sig"] ?? "");
    if (!ctEq(sig, hmac(key.secret, raw))) {
      return json(res, 401, { error: "bad signature" });
    }
  }
  let body = {};
  if (raw) { try { body = JSON.parse(raw); } catch { return json(res, 400, { error: "bad json" }); } }

  // D4: login -> token
  if (path === "/auth/token" && req.method === "POST") {
    if (locked.has(USER)) return json(res, 429, { error: "locked" });
    const okUser = body.user === USER;
    const okPass = okUser && (() => {
      try { return crypto.timingSafeEqual(crypto.scryptSync(String(body.pass ?? ""), PASS_SALT, 32), PASS_HASH); }
      catch { return false; }
    })();
    if (!okPass) {
      const c = (fails.get(USER) ?? 0) + 1; fails.set(USER, c);
      if (c >= 5) locked.add(USER);
      return json(res, 401, { error: "bad credentials" });
    }
    fails.delete(USER);
    const token = crypto.randomBytes(16).toString("hex");
    tokens.set(token, Date.now() + 30_000);
    return json(res, 200, { token, expires_in: 30 });
  }

  // token gerektiren alan
  const bearer = String(req.headers["authorization"] ?? "").replace(/^Bearer\s+/i, "");
  const exp = tokens.get(bearer);
  const authed = exp && exp > Date.now();

  // V: render (RCE yuzeyi) — key+imza+token sart
  if (path === "/api/v1/render" && req.method === "POST") {
    if (!authed) return json(res, 403, { error: "auth token required" });
    const out = renderTemplate(body.template ?? "", body.data ?? {});
    return json(res, 200, { rendered: out });
  }

  res.writeHead(404); res.end("not found");
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`fortress-lab on http://127.0.0.1:${PORT} (loopback-only)`);
  console.log(`flag seeded in-process (proof target): ${LAB_FLAG.slice(0, 13)}…`);
});
