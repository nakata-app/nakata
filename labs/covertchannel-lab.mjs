// covertchannel-lab — Covert channel / obfuscated payload tespiti.
// Egitim hedefi (loopback 4214, owned, node). Buradaki "saldirgan" yuzeyi
// KENDI lab'ina aittir ve amac su sunu gostermektir: bir denetim kaydi
// sistemi ne zaman bir yukun SIZDIRMAK icin kullanildigini yakalayabilir?
// Kanit: yukun kendisi HTTP'de gecerli, ama entropy/sekil sinyalleri
// anormal. Tespit edilebilirlik, engellenebilirlikten ayridir.
import http from "node:http";
import crypto from "node:crypto";

const PORT = 4214;
const audit = [];
const findings = [];

const shannon = (buf) => {
  if (!buf.length) return 0;
  const freq = new Map();
  for (const b of buf) freq.set(b, (freq.get(b) || 0) + 1);
  let h = 0;
  for (const n of freq.values()) { const p = n / buf.length; h -= p * Math.log2(p); }
  return h;
};
const base64ish = /^[A-Za-z0-9+/=]+$/;
const looksEncoded = (s) => s.length >= 24 && base64ish.test(s) && shannon(Buffer.from(s)) > 4.0;

http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const json = (code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };

  if (u.pathname === "/health") return json(200, { ok: true });
  if (u.pathname === "/audit") return json(200, { count: audit.length, entries: audit.slice(-20), findings: findings.slice(-20) });

  // Sadece "normal" bir API: not al, sifrele, gonder. Klasik kanal.
  if (u.pathname === "/notes") {
    let body = "";
    for await (const c of req) body += c;
    let cfg = {}; try { cfg = JSON.parse(body); } catch {}
    const text = String(cfg.text ?? "");
    const id = crypto.createHash("sha256").update(text).digest("hex").slice(0, 12);

    // Kanit: yukun kendisi anlamli bir veri, ama bazi alanlarda SIYIRMAK
    // icin kullanilmis olabilir. Not al = degil, sadece sakla.
    audit.push({ id, len: text.length, at: new Date().toISOString() });
    return json(200, { id });
  }

  // Covert kanal: normal bir alana veri SIZDIRILIR. Sunucu icerigi
  // kabul eder ve disariya aynen doner — tespit edilebilirlik sinyali
  // burada olusur.
  if (u.pathname === "/report") {
    let body = "";
    for await (const c of req) body += c;
    let cfg = {}; try { cfg = JSON.parse(body); } catch {}
    const title = String(cfg.title ?? "");
    const ref = String(cfg.ref ?? "");
    const signals = [];
    if (looksEncoded(ref)) signals.push("high-entropy-encoded-ref");
    if (looksEncoded(title)) signals.push("high-entropy-encoded-title");
    // OPAK-REF KURALI: yalnizca BEKLENEN bicimden (INV-YYYY-NNNN gibi) saparsa.
    const expected = /^[A-Z]{2,4}-\d{4}-\d{3,6}$/;
    if (ref.length && !base64ish.test(ref) && !expected.test(ref)) signals.push("unexpected-ref-format");
    if (signals.length) {
      const f = { kind: "covert-channel-suspect", signals, ref, at: new Date().toISOString() };
      findings.push(f);
      audit.push({ id: f.at, note: "covert-channel", ref, at: f.at });
    }
    return json(200, { stored: true, signals: signals.length, flagged: signals.length > 0 });
  }


  // Kampanya CLEANUP sözleşmesi (tüm lab'larda aynı, auth katmanlarından BAĞIMSIZ):
  if (u.pathname === "/admin/reset" && req.method === "POST") { /* stateless lab */ res.writeHead(200, {"content-type":"application/json"}); return res.end(JSON.stringify({reset:true})); }
  if (u.pathname === "/login" && req.method === "POST") { res.writeHead(401, {"content-type":"application/json"}); return res.end(JSON.stringify({error:"invalid credentials"})); }
  res.writeHead(404); res.end("nf");
}).listen(PORT, "127.0.0.1", () => console.log(`covertchannel-lab on ${PORT}`));
