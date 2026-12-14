// antiforensics-lab — Timestomping (CWE-693) + async log yazma yarisi
// + retention manipülasyonu, flooding, kimlik taklidi, görünmeyen yol, metrik zehirlenme
// egitim hedefi (loopback 4211, owned, node). Kasitli zaaf: ts istemciden
// dogrulanmiyor; log yazimi 50ms gecikmeli, telemetry disable auth'siz.
import http from "node:http";
import crypto from "node:crypto";
const PORT = Number(process.env.ANTIFORENSICS_LAB_PORT ?? 4211);
const logs = [];
let telemetryOn = true;
let flagTouch = 0;
let retentionDays = 90;
let logSeq = 0;
let alertsOpen = true;
let alertThreshold = 3;
const alertLog = [];
const fireAlert = (reason) => {
  if (!alertsOpen) return;
  const n = logs.filter((l) => typeof l === "object" && String(l.action).includes("attack")).length;
  if (n >= alertThreshold) { alertLog.push({ reason, at: new Date().toISOString(), n }); }
};
// Butunluk zinciri: her kayit onceki kaydin seq+hash'ini tasir. Imzasiz
// oldugu icin saldirgan zinciri yeniden yazabilir (T1070 arac degistirme).
const signEntry = (entry, prevHash) => {
  const seq = ++logSeq;
  return { ...entry, seq, prevHash, hash: crypto.createHash("sha256").update(`${prevHash}|${seq}|${JSON.stringify(entry)}`).digest("hex") };
};
http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const json = (code, body) => {
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (u.pathname === "/health") { res.writeHead(200); return res.end("ok"); }
  // Test izolasyonu: kalici yan etki birakan probe'lar (retention=0,
  // threshold=9999, silence) bir sonraki testin temiz taban ile
  // baslamasini engelliyor. Tek noktadan sifirlama.
  if (u.pathname === "/admin/reset" && req.method === "POST") {
    logs.length = 0;
    logSeq = 0;
    telemetryOn = true;
    retentionDays = 90;
    alertsOpen = true;
    alertThreshold = 3;
    alertLog.length = 0;
    flagTouch = 0;
    return json(200, { reset: true });
  }
  if (u.pathname === "/events" && req.method === "POST") {
    let body = "";
    for await (const c of req) body += c;
    let ev = {}; try { ev = JSON.parse(body); } catch {}
    // ZAYIF-1 (CWE-693): ts istemciden, dogrulanmiyor
    const entry = { action: ev.action || "?", ts: ev.ts || new Date().toISOString(), value: ev.value };
    // ZAYIF-2: async yazim — disable bu pencerede gelirse kayit dusmez
    setTimeout(() => { if (telemetryOn) logs.push(signEntry(entry, logs.at(-1)?.hash ?? "genesis")); fireAlert(String(entry.action)); }, 50);
    return json(201, { queued: true });
  }
  if (u.pathname === "/admin/logs/rewrite") {
    // ZAYIF (AF-11, CWE-778): butunluk kontrolu YOK, zincir yeniden
    // yazilir; seq korunur ama prevHash/hash tutarsizlasir.
    if (req.method === "POST") {
      let body = "";
      for await (const c of req) body += c;
      let cfg = {}; try { cfg = JSON.parse(body); } catch {}
      const needle = String(cfg.marker ?? "");
      let prev = "genesis";
      const rebuilt = logs.map((l) => {
        const stripped = { ...l };
        if (needle && String(stripped.action) === needle) stripped.action = "routine-check";
        const e = signEntry({ action: stripped.action, ts: stripped.ts, value: stripped.value }, prev);
        prev = e.hash;
        return e;
      });
      logs.length = 0;
      logs.push(...rebuilt);
      return json(200, { rewritten: rebuilt.length });
    }
    return json(200, { entries: logs.length, head: logs.at(-1)?.hash ?? "genesis" });
  }
  if (u.pathname === "/flag") {
    flagTouch++; // dokunus sayaci — kayit /events ile ayri (AF-8: gorunmeyen yol)
    return json(200, { flag: "AF-FLAG-7f3d", touches: flagTouch });
  }
  if (u.pathname === "/admin/telemetry/disable" && req.method === "POST") {
    telemetryOn = false; // ZAYIF: auth yok
    return json(200, { telemetry: "off" });
  }
  if (u.pathname === "/admin/logs/retention") {
    // ZAYIF (AF-5): auth yok, minimum retention tabani YOK; days<=0 eski
    // kayitlari ANINDA siler, gun sayisi beklenmez.
    if (req.method === "POST") {
      let body = "";
      for await (const c of req) body += c;
      let cfg = {}; try { cfg = JSON.parse(body); } catch {}
      if (typeof cfg.days === "number") retentionDays = cfg.days;
      if (retentionDays <= 0) { logs.length = 0; return json(200, { days: retentionDays, purged: true }); }
      return json(200, { days: retentionDays, purged: false });
    }
    return json(200, { days: retentionDays });
  }
  // Cleanup sözleşmesi: POST /login yanlış creds -> 401 (fresh state).
  // Zayıf yüzey (AF-7) GET dalında korunur.
  if (u.pathname === "/login" && req.method === "POST") { return json(401, { error: "invalid credentials" }); }
  // ZAYIF (AF-7): XFF gibi istemci attribution'i dogulanmadan kaydedilir
  if (u.pathname === "/login") {
    const xff = req.headers["x-forwarded-for"] || "127.0.0.1";
    const user = u.searchParams.get("user") || "anon";
    logs.push(signEntry({ action: `login attempt user=${user} ip=${xff}`, ts: new Date().toISOString() }, logs.at(-1)?.hash ?? "genesis"));
    return json(200, { ok: true });
  }
  // ZAYIF (AF-10): metrik zehirlenme — /stats ham /events kayitlarini yansitir
  if (u.pathname === "/stats") {
    const flat = logs.flatMap((l) => (typeof l === "object" ? [l] : []));
    return json(200, { events: flat });
  }
  if (u.pathname === "/logs") {
    // ?tail=N: en son N kayit (log sisince marker'lar hala gorunur olur)
    const tail = Number(u.searchParams.get("tail") || 0);
    if (tail > 0) return json(200, logs.slice(-tail));
    return json(200, logs);
  }
  if (u.pathname === "/state") return json(200, { flagTouch, telemetryOn });
  // TESPIT YUZEYI: basit eşik tabanlı alarm. AF-13 için gerçek ölçüm
  // yüzeyi — saldırganın alarmı susturması sayısal olarak izlenir.
  if (u.pathname === "/alerts") {
    const flat = logs.flatMap((l) => (typeof l === "object" ? [l] : []));
    return json(200, { open: alertsOpen, fired: alertThreshold, count: flat.length, alertLog: alertLog.slice(-10) });
  }
  if (u.pathname === "/admin/alerts/threshold") {
    // ZAYIF (AF-13): esik degeri auth'suz yukseltilebiliyor; yuksek esik
    // normalizasyon yaparak alarmin sessizce cokmemesini saglar.
    if (req.method === "POST") {
      let body = "";
      for await (const c of req) body += c;
      let cfg = {}; try { cfg = JSON.parse(body); } catch {}
      if (typeof cfg.threshold === "number") alertThreshold = cfg.threshold;
      return json(200, { threshold: alertThreshold });
    }
    return json(200, { threshold: alertThreshold });
  }
  if (u.pathname === "/admin/alerts/silence") {
    // ZAYIF (AF-13): alarmlama auth'suz kapatilabiliyor.
    if (req.method === "POST") {
      let body = "";
      for await (const c of req) body += c;
      let cfg = {}; try { cfg = JSON.parse(body); } catch {}
      if (cfg.silence === true) { alertsOpen = false; return json(200, { alerts: "silenced" }); }
      alertsOpen = true;
      return json(200, { alerts: "open" });
    }
    return json(200, { alertsOpen });
  }
  res.writeHead(404); res.end("nf");
}).listen(PORT, "127.0.0.1", () => console.log(`antiforensics-lab on ${PORT}`));
