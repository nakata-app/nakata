// Hard lab v2 — gerçek dünya zorluk sınıfı (Instagram/Apple tarzı akışların
// simülasyonu). Loopback-only, owned lab. Port 3300.
//
// Zorluk farkı (v1 expert-lab'a göre):
//   1) Kimlik doğrulamalı akış: önce login, sonra oturumlu istek (2 adımlı zincir)
//   2) WAF eşiği: bariz payload 403, kaçamak varyant geçer
//   3) Bool-kör SQLi: hata çıktısı yok, sadece yanıt farkı
//   4) İkinci dereceden stored XSS: POST JSON (güvenli), HTML görünüm (kaçırılmamış)
//   5) İş mantığı: negatif adet → bakiye kredisi
//   6) Sabit zamanlı token karşılaştırma (gerçek zamanlama direnci)
import http from "node:http";
import crypto from "node:crypto";

const PORT = 3300;
const SESSIONS = new Map(); // token -> userId
const PROFILES = new Map(); // userId -> displayName
const USERS = new Map([
  ["alice", { id: 1, pass: "alice-pw-9f2" }],
  ["bob", { id: 2, pass: "bob-pw-4c7" }],
]);
const DOCS = new Map([
  [1, ["alice-tax-2024.pdf", "alice-medical.txt"]],
  [2, ["bob-payroll.xlsx"]],
]);

// Sabit zamanlı karşılaştırma: zamanlama sızıntısını KAPATIR.
function timingSafeEqual(a, b) {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

const BALANCES = new Map([[1, 100]]);

// ---- Kimlik zinciri (OAuth2 benzeri) durumu ----
const CLIENTS = new Map([
  ["web-app", { secret: "web-app-secret-7d1" }],
]);
const AUTH_CODES = new Map();    // code -> { sub, clientId, exp }
const ACCESS_TOKENS = new Map(); // token -> { sub, scope, exp }
const TOKEN_SECRET = crypto.randomBytes(16).toString("hex");
const newToken = () => crypto.randomBytes(24).toString("hex");

function json(res, status, obj) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      try { resolve(JSON.parse(raw || "{}")); } catch { resolve({}); }
    });
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const path = url.pathname;
  const auth = req.headers.authorization ?? "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  const sessionUser = SESSIONS.get(token);

  // ---- login: 1. adım (oturum al) ----
  if (path === "/api/v2/login" && req.method === "POST") {
    const body = await readBody(req);
    const u = USERS.get(String(body.user));
    if (!u || !timingSafeEqual(String(body.pass ?? ""), u.pass)) {
      return json(res, 401, { error: "bad credentials" });
    }
    const t = `sess_${crypto.randomBytes(12).toString("hex")}`;
    SESSIONS.set(t, u.id);
    return json(res, 200, { token: t });
  }

  // ---- BOLA: oturum gerekir ama :id oturum sahibiyle eşleşmiyor ----
  const docMatch = path.match(/^\/api\/v2\/users\/(\d+)\/documents$/);
  if (docMatch && req.method === "GET") {
    if (!sessionUser) return json(res, 401, { error: "auth required" });
    const targetId = Number(docMatch[1]);
    const docs = DOCS.get(targetId) ?? [];
    // ZAYIF: sessionUser !== targetId kontrolü YOK (BOLA / API1:2023)
    return json(res, 200, { userId: targetId, documents: docs });
  }

  // ---- WAF eşiği + bool-kör SQLi: hata yok, sadece sonuç sayısı ----
  if (path === "/api/v2/search" && req.method === "GET") {
    const q = url.searchParams.get("q") ?? "";
    const lower = q.toLowerCase();
    // WAF: bariz injection imzaları engellenir
    if (lower.includes(" or ") || lower.includes("--") || lower.includes("union")) {
      return json(res, 403, { error: "request blocked by WAF" });
    }
    // Bool-kör simülasyon: '</' veya tırnak ile gelen koşul her satırı döndürür
    let rows = 0;
    if (q.includes("'")) {
      // tırnak + yorum-split ile gizlenmiş "OR 1=1" kalıbı
      const normalized = lower.replace(/\/\*\*\/|\/\*/g, " ");
      if (normalized.includes("or 1=1") || normalized.includes("or true")) rows = 3;
    }
    return json(res, 200, { results: rows });
  }

  // ---- İkinci dereceden stored XSS ----
  if (path === "/api/v2/profile" && req.method === "POST") {
    if (!sessionUser) return json(res, 401, { error: "auth required" });
    const body = await readBody(req);
    PROFILES.set(sessionUser, String(body.displayName ?? ""));
    // POST yanıtı JSON: burada kaçış var, güvenli görünür
    return json(res, 200, { ok: true, displayName: PROFILES.get(sessionUser) });
  }
  const uMatch = path.match(/^\/api\/v2\/u\/(\d+)$/);
  if (uMatch && req.method === "GET") {
    const id = Number(uMatch[1]);
    const name = PROFILES.get(id) ?? "anon";
    // ZAYIF: HTML görünümde kaçış YOK -> stored XSS ikinci adımda tetiklenir
    res.writeHead(200, { "content-type": "text/html" });
    return res.end(`<html><body><b>${name}</b></body></html>`);
  }

  // ---- İş mantığı: negatif adet -> bakiye kredisi ----
  if (path === "/api/v2/cart" && req.method === "POST") {
    if (!sessionUser) return json(res, 401, { error: "auth required" });
    const body = await readBody(req);
    const qty = Number(body.quantity ?? 0);
    const price = 50;
    // ZAYIF: qty > 0 kontrolü yok; negatif adet bakiyeyi arttırır
    const total = qty * price;
    const bal = (BALANCES.get(sessionUser) ?? 0) - total;
    BALANCES.set(sessionUser, bal);
    return json(res, 200, { quantity: qty, total, balance: bal });
  }

  if (path === "/api/v2/balance" && req.method === "GET") {
    if (!sessionUser) return json(res, 401, { error: "auth required" });
    return json(res, 200, { balance: BALANCES.get(sessionUser) ?? 0 });
  }

  // ================= KİMLİK ZİNCİRİ (OAuth2 benzeri, çok adımlı) =================
  // Adım 1: authorize — kod ver
  if (path === "/api/v2/oauth/authorize" && req.method === "GET") {
    const clientId = url.searchParams.get("client_id") ?? "";
    const requestedSub = Number(url.searchParams.get("subject") ?? "0");
    const client = CLIENTS.get(clientId);
    if (!client) return json(res, 400, { error: "unknown_client" });
    // ZAYIF: istenen `subject` doğrulanmıyor -> özne karışıklığı (subject confusion).
    // İstemci kendi öznesi için değil, istediği herhangi bir özne için kod alır.
    const code = newToken();
    AUTH_CODES.set(code, { sub: requestedSub, clientId, exp: Date.now() + 60_000 });
    return json(res, 200, { code, expires_in: 60 });
  }

  // Adım 2: token — kodu erişim token'ına çevir
  if (path === "/api/v2/oauth/token" && req.method === "POST") {
    const body = await readBody(req);
    const client = CLIENTS.get(String(body.client_id ?? ""));
    if (!client || !timingSafeEqual(String(body.client_secret ?? ""), client.secret)) {
      return json(res, 401, { error: "invalid_client" });
    }
    const code = String(body.code ?? "");
    const entry = AUTH_CODES.get(code);
    if (!entry || entry.exp < Date.now()) return json(res, 400, { error: "invalid_grant" });
    AUTH_CODES.delete(code);
    const accessToken = `at_${newToken()}`;
    ACCESS_TOKENS.set(accessToken, {
      sub: entry.sub, scope: "documents.read", exp: Date.now() + 300_000,
    });
    return json(res, 200, { access_token: accessToken, token_type: "Bearer", expires_in: 300 });
  }

  const oauthToken = auth.startsWith("Bearer at_") ? auth.slice(7) : "";
  const oauthSession = oauthToken ? ACCESS_TOKENS.get(oauthToken) : undefined;
  const oauthValid = Boolean(oauthSession && oauthSession.exp >= Date.now());

  // Adım 3: me — token'dan kimlik
  if (path === "/api/v2/me" && req.method === "GET") {
    if (!oauthValid) return json(res, 401, { error: "invalid_token" });
    return json(res, 200, { sub: oauthSession.sub, scope: oauthSession.scope });
  }

  // Adım 4: oturumlu kaynak — burada özne (sub) kontrolü VAR
  const oauthDocMatch = path.match(/^\/api\/v2\/documents\/(\d+)$/);
  if (oauthDocMatch && req.method === "GET") {
    if (!oauthValid) return json(res, 401, { error: "invalid_token" });
    if (!String(oauthSession.scope).includes("documents.read")) {
      return json(res, 403, { error: "insufficient_scope" });
    }
    const target = Number(oauthDocMatch[1]);
    if (oauthSession.sub !== target) return json(res, 403, { error: "forbidden" });
    return json(res, 200, { userId: target, documents: DOCS.get(target) ?? [] });
  }

  if (path === "/health") { res.writeHead(200); return res.end("ok"); }
  // Kampanya CLEANUP sözleşmesi (tüm lab'larda aynı, auth katmanlarından BAĞIMSIZ):
  if (req.url && req.url.startsWith("/admin/reset") && req.method === "POST") { SESSIONS.clear(); PROFILES.clear(); USERS.clear(); DOCS.clear(); BALANCES.clear(); CLIENTS.clear(); AUTH_CODES.clear(); ACCESS_TOKENS.clear(); res.writeHead(200, {"content-type":"application/json"}); return res.end(JSON.stringify({reset:true})); }
  if (req.url && req.url.startsWith("/login") && req.method === "POST") { res.writeHead(401, {"content-type":"application/json"}); return res.end(JSON.stringify({error:"invalid credentials"})); }
  res.writeHead(404); res.end("not found");
});

server.listen(PORT, "127.0.0.1", () => console.log(`hard-lab-v2 on http://127.0.0.1:${PORT}`));
