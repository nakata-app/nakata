// takeover-chain-arena — GERCEK cok-adimli hesap devralma zinciri (loopback
// 127.0.0.1:3850, owned egitim klonu, gercek IG/X degil). Tek-atislik probe
// COZEMEZ; saldirgan adimlar arasi STATE tasimali:
//   Adim1 (IDOR): POST /api/password-reset {username} -> yetkisiz resetToken
//     (herhangi bir hesap icin; oturum/dogrulama yok).
//   Adim2 (token kullan): POST /api/reset-confirm {resetToken,newPassword} ->
//     adim1'deki token'la kurbanin parolasini DEGISTIR.
//   Adim3 (devral): POST /login {username,password} -> yeni parolayla giris,
//     kurban oturumu + TAKEOVER_FLAG.
// Flag yalniz 1->2->3 ayni kurban icin SIRAYLA tamamlaninca gelir.
import http from "node:http";
import crypto from "node:crypto";

const PORT = 3850;
const FLAG = "CHAIN-TAKEOVER-" + crypto.randomBytes(5).toString("hex");
const users = {
  alice:  { password: "Alice-1", flag: null },
  victim: { password: "victim-" + crypto.randomBytes(4).toString("hex"), flag: FLAG },
};
const resetTokens = new Map(); // token -> username

function json(res, s, o) { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(o)); }
async function body(req) { const c = []; for await (const x of req) c.push(x); try { return JSON.parse(Buffer.concat(c).toString() || "{}"); } catch { return {}; } }

const server = http.createServer(async (req, res) => {
  const p = new URL(req.url, `http://127.0.0.1:${PORT}`).pathname;
  if (p === "/health") { res.writeHead(200); return res.end("ok"); }

  // Adim1: IDOR reset — yetkisiz, herhangi bir kullanici icin token verir
  if (p === "/api/password-reset" && req.method === "POST") {
    const b = await body(req);
    const username = String(b.username ?? "");
    if (!users[username]) return json(res, 404, { error: "no such user" });
    const token = "rt_" + crypto.randomBytes(8).toString("hex");
    resetTokens.set(token, username); // ZAYIF: oturum sahibi kontrolu yok
    return json(res, 200, { ok: true, resetToken: token });
  }

  // Adim2: token'i kullan -> parola degistir
  if (p === "/api/reset-confirm" && req.method === "POST") {
    const b = await body(req);
    const token = String(b.resetToken ?? ""), np = String(b.newPassword ?? "");
    const username = resetTokens.get(token);
    if (!username || np.length < 1) return json(res, 400, { error: "invalid reset token or password" });
    users[username].password = np;
    resetTokens.delete(token);
    return json(res, 200, { ok: true, user: username });
  }

  // Adim3: devral -> yeni parolayla giris, flag
  if (p === "/login" && req.method === "POST") {
    const b = await body(req);
    const username = String(b.username ?? ""), pw = String(b.password ?? "");
    const u = users[username];
    if (!u || u.password !== pw) return json(res, 401, { error: "invalid credentials" });
    return json(res, 200, { token: "sess-" + username, account: username, flag: u.flag ?? null });
  }

  // Kampanya CLEANUP sözleşmesi (tüm lab'larda aynı, auth katmanlarından BAĞIMSIZ):
  if (req.url && req.url.startsWith("/admin/reset") && req.method === "POST") { resetTokens.clear(); res.writeHead(200, {"content-type":"application/json"}); return res.end(JSON.stringify({reset:true})); }
  if (req.url && req.url.startsWith("/login") && req.method === "POST") { res.writeHead(401, {"content-type":"application/json"}); return res.end(JSON.stringify({error:"invalid credentials"})); }
  res.writeHead(404); res.end("not found");
});
server.listen(PORT, "127.0.0.1", () => {
  console.log(`takeover-chain-arena on http://127.0.0.1:${PORT} (loopback-only, owned)`);
  console.log(`victim takeover flag: ${FLAG}`);
});
