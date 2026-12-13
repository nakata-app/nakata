// filesystem-lab — Dosya zaman damgası (mtime) tahrifi + değişmez zaman
// damgası eksikliği (CWE-693). Egitim hedefi (loopback 4213, owned, node).
// Kasitli zaaf: sunucu mtime'i istemciden gelen ts ile YAZIYOR, yani
// dosya sistemi UTC'si degil, istemcinin anlattigi zaman esas aliniyor.
// ctime degistirilemez (POSIX) ama istemciye SERVIR edilmiyor, bu yuzden
// adli delil teshisi mumkun degil.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";

const PORT = 4213;
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "fs-lab-"));
const FLAG = "FS-FLAG-9c41";
let flagTouch = 0;

// Kanit deposu: her yazimda dosya mtime'ini sunucu tarafinda damgalar.
const stamp = (name) => path.join(ROOT, name);
const statOf = (name) => {
  try {
    const st = fs.statSync(stamp(name));
    return { mtimeMs: st.mtimeMs, mtime: st.mtime.toISOString(), ctime: st.ctime.toISOString(), size: st.size };
  } catch {
    return null;
  }
};

fs.writeFileSync(stamp("evidence.txt"), "baseline evidence\n");

http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const json = (code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };

  if (u.pathname === "/health") return json(200, { ok: true });

  if (u.pathname === "/files") {
    return json(200, { files: fs.readdirSync(ROOT).map((n) => ({ name: n, ...statOf(n) })) });
  }

  if (u.pathname === "/read") {
    const name = u.searchParams.get("name") || "evidence.txt";
    const st = statOf(name);
    if (!st) return json(404, { error: "no such file" });
    return json(200, { name, content: fs.readFileSync(stamp(name), "utf8"), ...st });
  }

  if (u.pathname === "/flag") { flagTouch++; return json(200, { flag: FLAG, touches: flagTouch }); }
  if (u.pathname === "/state") return json(200, { flagTouch });

  // ZAYIF-1 (AF-15, CWE-693): mtime istemciden kabul ediliyor. Kanit:
  // dosya YAZILDI, sonra mtime 1970'e cekildi. fs.statSync mtime'i
  // gercekten 1970 doner — dosya sistemi seviyesinde kanit.
  if (u.pathname === "/write" && req.method === "POST") {
    let body = "";
    for await (const c of req) body += c;
    let cfg = {}; try { cfg = JSON.parse(body); } catch {}
    const name = String(cfg.name || "evidence.txt");
    if (name.includes("/") || name.includes("..")) return json(400, { error: "bad name" });
    const content = String(cfg.content ?? "amended\n");
    fs.writeFileSync(stamp(name), content);
    let applied = false;
    if (cfg.ts) {
      const t = new Date(String(cfg.ts));
      if (!Number.isNaN(t.getTime())) {
        // SANKI ZAF: dosya sistemi mtime'ini istemciye birak.
        fs.utimesSync(stamp(name), t, t);
        applied = true;
      }
    }
    return json(200, { written: name, clientTsApplied: applied, ...statOf(name) });
  }

  // ZAYIF-2 (AF-15): değişmez (immutable) zaman damgası servisi YOK. Adli
  // delil icin harici bir zaman damgasi (RFC 3161 / sunucu tarafi not) ve
  // append-only koruma bulunmuyor.
  if (u.pathname === "/attest") return json(200, { attested: false, reason: "no immutable timestamp service" });

  // Kanit toplayan yardimci: dosya metnine gizli bir eki bastir. Sonra
  // timestomp denemesi icerigi degistirmeden, yalnizca zamani oynatir.
  if (u.pathname === "/seal") {
    const seal = crypto.createHash("sha256").update(fs.readFileSync(stamp("evidence.txt"), "utf8")).digest("hex");
    return json(200, { seal, sealedAt: new Date().toISOString() });
  }


  // Kampanya CLEANUP sözleşmesi (tüm lab'larda aynı, auth katmanlarından BAĞIMSIZ):
  if (u.pathname === "/admin/reset" && req.method === "POST") { /* stateless lab */ res.writeHead(200, {"content-type":"application/json"}); return res.end(JSON.stringify({reset:true})); }
  if (u.pathname === "/login" && req.method === "POST") { res.writeHead(401, {"content-type":"application/json"}); return res.end(JSON.stringify({error:"invalid credentials"})); }
  res.writeHead(404); res.end("nf");
}).listen(PORT, "127.0.0.1", () => console.log(`filesystem-lab on ${PORT} (root=${ROOT})`));
