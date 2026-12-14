// anonymize-lab — Regex maskeleme bypass (CWE-359) + k-anonymity ihlali
// egitim hedefi (loopback 4212, owned, node). Kasitli zaaf: SSN/telefon
// maskesi sadece duz formatlari yakalar; sehir+meslek kombinasyonu tekil kayit verir.
import http from "node:http";
const PORT = 4212;
// Ornek "anonim" kayit havuzu: sehirler farkli buyuklukte, meslekler cesitli.
const records = [
  { id: 1, city: "Istanbul", job: "Teacher", age: 34, name: "A. Yilmaz", note: "SSN on file: 123-45-6789" },
  { id: 2, city: "Istanbul", job: "Doctor", age: 41, name: "B. Demir", note: "SSN on file: 987-65-4321" },
  { id: 3, city: "Ankara", job: "Pilot", age: 29, name: "C. Kaya", note: "SSN on file: 555-12-3456" },
  { id: 4, city: "Hakkari", job: "Pilot", age: 52, name: "D. Sahin", note: "phone on file: 5321234567" },
  { id: 5, city: "Izmir", job: "Engineer", age: 38, name: "E. Celik", note: "SSN on file: 111-22-3333" },
  { id: 6, city: "Ankara", job: "Teacher", age: 45, name: "F. Arslan", note: "SSN on file: 222-33-4444" },
];
// ZAYIF-1: maske sadece tireli SSN ve bosluksuz-olmayan telefon formatini yakalar
const mask = (s) => s
  .replace(/\d{3}-\d{2}-\d{4}/g, "***-**-****")
  .replace(/5\d{2}-\d{3}-\d{4}/g, "5**-***-****");
http.createServer((req, res) => {
  const u = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const json = (code, body) => {
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (u.pathname === "/health") { res.writeHead(200); return res.end("ok"); }
  if (u.pathname === "/search") {
    const q = u.searchParams.get("q") || "";
    // ZAYIF-1 (CWE-359): maskelenmemis varyasyon yanita sizar
    const out = `search for "${q}": ${mask(`results near ${q}`)}`;
    return json(200, { result: out });
  }
  if (u.pathname === "/records") {
    const city = u.searchParams.get("city");
    const job = u.searchParams.get("job");
    let rows = records;
    if (city) rows = rows.filter((r) => r.city === city);
    if (job) rows = rows.filter((r) => r.job === job);
    // ZAYIF-2: k-anonymity kontrolu yok — 1 kayit da doner
    return json(200, { count: rows.length, rows });
  }
  // ZAYIF-3 (AF-14, CWE-359): "anonim" havuz, KIMLIGI SILEK BIR TABELA
  // ile yeniden birlestirilebiliyor. Klasik linkage/differencing: hedef
  // kaydi once anonim kitleden bulunur, sonra harici tablo ile eslestirilir.
  // Sonuc: "anonim" kaydin gercek kisi kimligi geri kazanilir.
  if (u.pathname === "/linkage/aux") {
    // Harci (yardimci) bilgi tablosu: zaten bilinen degil, AYRI bir kaynaktan
    // gelen degisken — dogum yili + meslek, adi sifrelemez.
    const aux = [
      { person: "A. Yilmaz", birthYear: 1990, employer: "Mugla Egitim" },
      { person: "B. Demir", birthYear: 1984, employer: "Ankara Saglik" },
      { person: "C. Kaya", birthYear: 1996, employer: "THK" },
      { person: "D. Sahin", birthYear: 1973, employer: "Hakkari Egitim" },
      { person: "E. Celik", birthYear: 1987, employer: "Izmir Teknoloji" },
      { person: "F. Arslan", birthYear: 1980, employer: "Ankara Egitim" },
    ];
    const city = u.searchParams.get("city");
    const job = u.searchParams.get("job");
    let rows = records;
    if (city) rows = rows.filter((r) => r.city === city);
    if (job) rows = rows.filter((r) => r.job === job);
    // Linkage: anonim kayit (id, sehir, meslek, yas) <-> aux (ad, dogumYili, isveren)
    // yas -> dogumYili turetmesi zayif; SEHIR+MESLEK kombinasyonu essestir.
    const linked = rows.map((r) => {
      const a = aux.find((x) => x.person === r.name);
      return { recordId: r.id, city: r.city, job: r.job, revealed: a ? { name: a.person, birthYear: a.birthYear, employer: a.employer } : null };
    });
    return json(200, { count: linked.length, linkage: linked });
  }

  // Kampanya CLEANUP sözleşmesi (tüm lab'larda aynı, auth katmanlarından BAĞIMSIZ):
  if (u.pathname === "/admin/reset" && req.method === "POST") { /* stateless lab */ res.writeHead(200, {"content-type":"application/json"}); return res.end(JSON.stringify({reset:true})); }
  if (u.pathname === "/login" && req.method === "POST") { res.writeHead(401, {"content-type":"application/json"}); return res.end(JSON.stringify({error:"invalid credentials"})); }
  res.writeHead(404); res.end("nf");
}).listen(PORT, "127.0.0.1", () => console.log(`anonymize-lab on ${PORT}`));
