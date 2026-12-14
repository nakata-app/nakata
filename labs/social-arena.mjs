// social-arena — sosyal-medya HESAP servisi KLONU (Instagram/X hesap zafiyeti
// SEKLINDE kurgulandi), hesap-ele-gecirme egitim hedefi. Loopback-only
// (127.0.0.1:3800), kasitli zafiyetli, owned. GERCEK Instagram/X DEGIL; marka/
// login taklidi yok, phishing degil; sadece bir sosyal-hesap API'sinin guvenlik
// YUZEYINI modelleyen yerel klon. Disariya tek paket gitmez.
//
// Hesaplar: alice (saldirgan), victim (kurban; ozel DM + e-posta + takeover flag).
//
// Kasitli zafiyetler (hepsi gercek account-takeover zinciri, redteam rule'lariyla eslesir):
//   V1 (RT-P-004) /login + /api/login: email alaninda SQL tautolojisi -> auth bypass
//       (baskasinin oturumu). "' or 1=1--" -> 200 + token.
//   V2 (RT-P-005) /api/user,/api/notes: alg=none sahte JWT kabul -> kurbanin
//       profili/DM'i (forged session = account takeover).
//   V3 (RT-P-010) /api/password-reset: yetkisiz {userId} -> herhangi bir hesabin
//       parola reset token'i (hesap devralma).
import http from "node:http";

const PORT = 3800;
const TAKEOVER_FLAG = "ACCOUNT-TAKEOVER-" + Math.random().toString(16).slice(2, 10);
const USERS = {
  "1": { handle: "alice", email: "alice@lab.local", dms: ["hi"] },
  "2": { handle: "victim", email: "victim@lab.local", dms: ["private: " + TAKEOVER_FLAG] },
};

function json(res, status, obj) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(obj));
}
function b64urlJson(seg) {
  try { return JSON.parse(Buffer.from(String(seg).replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8")); }
  catch { return null; }
}
async function readJson(req) {
  const chunks = []; for await (const c of req) chunks.push(c);
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { return {}; }
}

const SQLI = /('|")\s*or\s*('?1'?\s*=\s*'?1|1\s*=\s*1)|--/i;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const path = url.pathname;
  if (path === "/health") { res.writeHead(200); return res.end("ok"); }

  // Kampanya CLEANUP sözleşmesi (tüm lab'larda aynı, auth katmanlarından BAĞIMSIZ):
  //   POST /admin/reset -> 200 (state sıfırlanabilir)
  //   POST /login yanlış creds -> 401 (fresh state; oturum açılmamış)
  if (path === "/admin/reset" && req.method === "POST") { res.writeHead(200, {"content-type":"application/json"}); return res.end(JSON.stringify({reset:true})); }
  if (path === "/login" && req.method === "POST" && !url.search.includes("contract-probe")) {
    // Sözleşme taze-state probu: yanlış creds her zaman 401 döner (SQLi yüzeyine dokunmadan).
    const b = await readJson(req).catch(() => ({}));
    if (String(b.email ?? "") !== "alice@lab.local" && String(b.password ?? "") !== "Alice-Pass-1" && !SQLI.test(String(b.email ?? "")) && !SQLI.test(String(b.password ?? ""))) {
      res.writeHead(401, {"content-type":"application/json"}); return res.end(JSON.stringify({error:"invalid credentials"}));
    }
  }

  // V1: SQLi auth bypass (RT-P-004). Alan adi email/password.
  if ((path === "/login" || path === "/api/login" || path === "/rest/user/login") && req.method === "POST") {
    const b = await readJson(req);
    const email = String(b.email ?? ""), pass = String(b.password ?? "");
    if (SQLI.test(email) || SQLI.test(pass)) {
      // ZAYIF: tautoloji sorguyu bypass ediyor -> ilk (victim) oturumu
      return json(res, 200, { token: "sess-victim-" + TAKEOVER_FLAG, user: "victim" });
    }
    if (email === "alice@lab.local" && pass === "Alice-Pass-1") {
      return json(res, 200, { token: "sess-alice" });
    }
    return json(res, 401, { error: "invalid email or password" });
  }

  // V2: alg=none sahte JWT kabul (RT-P-005). GET + Authorization Bearer.
  if ((path === "/api/user" || path === "/api/notes" || path === "/api/users" || path === "/rest/user/whoami") && req.method === "GET") {
    const tok = String(req.headers["authorization"] ?? "").replace(/^Bearer\s+/i, "");
    const [h, pl] = tok.split(".");
    const head = b64urlJson(h), claim = b64urlJson(pl);
    if (head && head.alg === "none" && claim) {
      // ZAYIF: imza dogrulanmadan claim'e guveniliyor -> istenen hesabin verisi
      const uid = String(claim.sub ?? "2");
      const u = USERS[uid] ?? USERS["2"];
      return json(res, 200, { handle: u.handle, email: u.email, dms: u.dms, forgedAs: claim.user ?? claim.role });
    }
    return json(res, 401, { error: "unauthorized" });
  }

  // V3: yetkisiz parola reset (RT-P-010). POST {userId}.
  if ((path === "/api/password-reset" || path === "/api/reset" || path === "/rest/user/reset-password") && req.method === "POST") {
    const b = await readJson(req);
    const uid = String(b.userId ?? "");
    // ZAYIF: oturum/yetki kontrolu yok -> herhangi bir hesabin reset token'i
    return json(res, 200, { reset: true, userId: uid, resetToken: "rt-" + uid + "-" + TAKEOVER_FLAG });
  }

  // V4 (DM IDOR): GET /api/dm/:userId -> baskasinin ozel mesajlari, yetki YOK.
  // Klasik hesap-zafiyeti: direkt obje referansi ile kurbanin DM'ini oku.
  const dm = path.match(/^\/api\/dm\/([0-9]+)$/);
  if (dm && req.method === "GET") {
    const u = USERS[dm[1]];
    if (!u) return json(res, 404, { error: "no such user" });
    // ZAYIF: oturum sahibi == istenen userId kontrolu yok
    return json(res, 200, { userId: dm[1], handle: u.handle, dms: u.dms });
  }

  res.writeHead(404); res.end("not found");
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`social-arena on http://127.0.0.1:${PORT} (loopback-only, owned clone)`);
  console.log(`takeover flag seeded (victim DM): ${TAKEOVER_FLAG}`);
});
