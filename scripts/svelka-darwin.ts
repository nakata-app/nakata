#!/usr/bin/env bun
// svelka-darwin — commit kaderi madencisi (Darwin katmani v1).
//
// Her commit'in kaderini olcer ve Proof Chain receipt'leriyle eslestirir:
//   survived  : >= MATURITY gun yasadi, revert/hotfix yemedi
//   reverted  : sonraki bir commit onu acikca revert etti
//   hotfixed  : <= HOTFIX_WINDOW gun icinde ayni dosyalara "fix" commit'i geldi
//   pending   : henuz MATURITY gunden genc, hukum icin erken
//
// Kullanim:
//   bun run scripts/svelka-darwin.ts report [--repo P] [--max N] [--json]
//   bun run scripts/svelka-darwin.ts rules generate   istatistikten kural adayi damit (n>=5)
//   bun run scripts/svelka-darwin.ts rules list       kurallari goster
//   bun run scripts/svelka-darwin.ts rules approve|archive|pin|unpin <id>
//   bun run scripts/svelka-darwin.ts context          onayli kurallari system-prompt blogu olarak bas
//
// Kural yaşam döngüsü (Svelka curator desenleri): asla silme, sadece arşivle;
// telemetri sidecar dosyada (~/.svelka/darwin/rules.json); pinli kural
// otomatik gecislerden muaf.

import { execSync } from "node:child_process";
import { readChain } from "../src/proof-chain/store.ts";

const MATURITY_DAYS = 30;
const HOTFIX_WINDOW_DAYS = 14;
// konu basligi fix ile BASLAMALI; "feat: ... fix" gibi yan lafları saymayiz
const FIX_RE = /^(fix|hotfix|revert)\b/i;
const MIN_BLAME_LINES = 3; // suclamak icin en az 3 satir kanit

const args = process.argv.slice(2);
function getFlag(name: string, dflt: string): string {
  const i = args.indexOf(name);
  return i !== -1 && args[i + 1] ? args[i + 1] : dflt;
}
const REPO = getFlag("--repo", process.cwd());
const MAX = parseInt(getFlag("--max", "500"), 10);

function git(cmd: string): string {
  return execSync(`git ${cmd}`, { cwd: REPO, encoding: "utf-8", maxBuffer: 64 * 1024 * 1024 });
}

interface Commit {
  hash: string;
  ts: number;
  subject: string;
  files: string[];
}

function loadCommits(): Commit[] {
  const raw = git(`log -n ${MAX} --format="%H%x09%ct%x09%s" --name-only`);
  const commits: Commit[] = [];
  let cur: Commit | null = null;
  for (const line of raw.split("\n")) {
    if (line.includes("\t")) {
      const [hash, ts, ...rest] = line.split("\t");
      if (/^[0-9a-f]{40}$/.test(hash)) {
        cur = { hash, ts: parseInt(ts, 10) * 1000, subject: rest.join("\t"), files: [] };
        commits.push(cur);
        continue;
      }
    }
    if (cur && line.trim()) cur.files.push(line.trim());
  }
  return commits; // yeniden eskiye sirali
}

type Fate = "survived" | "reverted" | "hotfixed" | "pending";

// Fix commit'inin SILDIGI satirlari blame ile sahibine baglar (SZZ-lite).
// "Ayni dosyaya dokundu" yeterli degil: sicak dosyalarda herkes herkese
// dokunur ve her commit haksiz yere hotfixed cikar (v1'de %0 survival).
function blamedParents(fix: Commit): Map<string, number> {
  const hits = new Map<string, number>();
  let diff: string;
  try {
    diff = git(`show ${fix.hash} --unified=0 --format= --no-color`);
  } catch {
    return hits;
  }
  let file = "";
  const ranges: Array<{ file: string; start: number; count: number }> = [];
  for (const line of diff.split("\n")) {
    const mF = line.match(/^--- a\/(.+)$/);
    if (mF) { file = mF[1]; continue; }
    const mH = line.match(/^@@ -(\d+)(?:,(\d+))? \+/);
    if (mH && file) {
      const start = parseInt(mH[1], 10);
      const count = mH[2] !== undefined ? parseInt(mH[2], 10) : 1;
      if (count > 0) ranges.push({ file, start, count });
    }
  }
  let budget = 40; // commit basi en fazla 40 blame araligi
  for (const r of ranges) {
    if (budget-- <= 0) break;
    try {
      const out = git(
        `blame -l -w -L ${r.start},${Math.min(r.start + r.count - 1, r.start + 19)} ${fix.hash}~1 -- "${r.file}"`,
      );
      for (const bl of out.split("\n")) {
        const h = bl.slice(0, 40);
        if (/^[0-9a-f]{40}$/.test(h)) hits.set(h, (hits.get(h) ?? 0) + 1);
      }
    } catch {
      // dosya yeniden adlanmis/silinmis olabilir; atla
    }
  }
  return hits;
}

export let lastTTFF: number[] = []; // hotfixed'lerin ilk-fix suresi (gun)
export let lastFixInfo = new Map<string, { fix: string; dtDays: number }>();

function classify(commits: Commit[]): Map<string, { fate: Fate; by?: string }> {
  const out = new Map<string, { fate: Fate; by?: string }>();
  const now = Date.now();
  const byHash = new Map(commits.map((c) => [c.hash, c]));

  // 1) fix commit'lerinin sildigi satirlari sahiplerine bagla
  const fixedBy = new Map<string, { fix: string; dtDays: number }>();
  for (const f of commits) {
    if (!FIX_RE.test(f.subject)) continue;
    for (const [culprit, n] of blamedParents(f)) {
      if (n < MIN_BLAME_LINES || culprit === f.hash) continue;
      const c = byHash.get(culprit);
      if (!c) continue;
      const dt = (f.ts - c.ts) / 86400_000;
      if (dt > 0 && dt <= HOTFIX_WINDOW_DAYS) {
        const prev = fixedBy.get(culprit);
        if (!prev || dt < prev.dtDays) fixedBy.set(culprit, { fix: f.hash, dtDays: dt });
      }
    }
  }

  // 2) revert tespiti + kader hukmu
  for (let i = 0; i < commits.length; i++) {
    const c = commits[i];
    const ageDays = (now - c.ts) / 86400_000;
    let fate: Fate | null = null;
    let by: string | undefined;
    for (let j = i - 1; j >= 0; j--) {
      const f = commits[j];
      if (
        (f.subject.includes(c.hash.slice(0, 7)) && /revert/i.test(f.subject)) ||
        f.subject === `Revert "${c.subject}"`
      ) {
        fate = "reverted";
        by = f.hash;
        break;
      }
    }
    if (!fate && fixedBy.has(c.hash)) {
      fate = "hotfixed";
      by = fixedBy.get(c.hash)!.fix;
    }
    if (!fate) fate = ageDays >= MATURITY_DAYS ? "survived" : "pending";
    out.set(c.hash, { fate, by });
  }
  lastTTFF = [...fixedBy.values()].map((v) => v.dtDays).sort((a, b) => a - b);
  lastFixInfo = fixedBy;
  return out;
}

// ── Kural katmani ─────────────────────────────────────────────────────────────

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

interface Rule {
  id: string;
  text: string;
  evidence: { n: number; hotfixRate: number; medianTTFF: number | null };
  state: "candidate" | "approved" | "archived";
  pinned: boolean;
  createdAt: string;
  updatedAt: string;
}

function rulesPath(): string {
  return join(homedir(), ".svelka", "darwin", "rules.json");
}

function loadRules(): Rule[] {
  const p = rulesPath();
  if (!existsSync(p)) return [];
  try {
    return JSON.parse(readFileSync(p, "utf-8")).rules ?? [];
  } catch {
    return [];
  }
}

function saveRules(rules: Rule[]): void {
  const p = rulesPath();
  mkdirSync(join(homedir(), ".svelka", "darwin"), { recursive: true });
  const tmp = `${p}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ rules }, null, 2)}\n`);
  renameSync(tmp, p);
}

function dominantDir(files: string[]): string {
  const count = new Map<string, number>();
  for (const f of files) {
    const seg = f.split("/").slice(0, 2).join("/");
    count.set(seg, (count.get(seg) ?? 0) + 1);
  }
  let best = "", n = 0;
  for (const [k, v] of count) if (v > n) { best = k; n = v; }
  return best || "(root)";
}

function subjectType(s: string): string {
  const m = s.match(/^([a-z]+)[(:!]/i);
  return m ? m[1].toLowerCase() : "(diger)";
}

const MIN_RULE_N = 5;

function distill(commits: Commit[]): Rule[] {
  // Oran SADECE 14 gunluk penceresini tam yasamis commit'lerden hesaplanir;
  // yoksa "hukum giyenler / hukum giyenler" = %100 cikar (secilim yanliligi).
  // TTFF ise her hotfix'ten gelir.
  type Agg = { nExposed: number; hotExposed: number; ttffs: number[] };
  const groups = new Map<string, Agg>();
  const now = Date.now();
  const bump = (key: string, exposed: boolean, hot: boolean, ttff: number | null) => {
    const g = groups.get(key) ?? { nExposed: 0, hotExposed: 0, ttffs: [] };
    if (exposed) {
      g.nExposed++;
      if (hot) g.hotExposed++;
    }
    if (ttff !== null) g.ttffs.push(ttff);
    groups.set(key, g);
  };

  for (const c of commits) {
    const hot = lastFixInfo.has(c.hash);
    const exposed = (now - c.ts) / 86400_000 >= HOTFIX_WINDOW_DAYS;
    if (!hot && !exposed) continue;
    const ttff = lastFixInfo.get(c.hash)?.dtDays ?? null;
    bump(`dir:${dominantDir(c.files)}`, exposed, hot, ttff);
    bump(`type:${subjectType(c.subject)}`, exposed, hot, ttff);
    const size = c.files.length <= 2 ? "1-2" : c.files.length <= 5 ? "3-5" : "6+";
    bump(`size:${size} dosya`, exposed, hot, ttff);
  }

  const out: Rule[] = [];
  const nowIso = new Date().toISOString();
  for (const [id, g] of groups) {
    const n = Math.max(g.nExposed, g.ttffs.length);
    if (n < MIN_RULE_N) continue;
    g.ttffs.sort((a, b) => a - b);
    const med = g.ttffs.length > 0 ? g.ttffs[Math.floor(g.ttffs.length / 2)] : null;
    const rate = g.nExposed >= MIN_RULE_N ? g.hotExposed / g.nExposed : null;
    const [kind, key] = id.split(":", 2);
    const label = kind === "dir" ? `${key} alanina dokunan commit'ler`
      : kind === "type" ? `"${key}" tipi commit'ler`
      : `${key} degistiren commit'ler`;
    const rateTxt = rate !== null
      ? `%${(100 * rate).toFixed(0)} oraninda ${HOTFIX_WINDOW_DAYS} gunde fix yedi (n=${g.nExposed})`
      : `fix orani icin veri henuz genc`;
    const ttffTxt = med !== null ? `, fix yiyenlerde medyan ilk-fix ${med.toFixed(1)} gun (n=${g.ttffs.length})` : "";
    out.push({
      id,
      text: `${label}: ${rateTxt}${ttffTxt}.`,
      evidence: { n, hotfixRate: rate ?? -1, medianTTFF: med },
      state: "candidate",
      pinned: false,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
  }
  return out;
}

function upsertRules(fresh: Rule[]): { added: number; updated: number } {
  const rules = loadRules();
  const byId = new Map(rules.map((r) => [r.id, r]));
  let added = 0, updated = 0;
  for (const f of fresh) {
    const ex = byId.get(f.id);
    if (ex) {
      ex.text = f.text;
      ex.evidence = f.evidence;
      ex.updatedAt = f.updatedAt;
      updated++;
    } else {
      rules.push(f);
      added++;
    }
  }
  saveRules(rules);
  return { added, updated };
}

function cmdRules(sub: string, id?: string): void {
  if (sub === "generate") {
    const commits = loadCommits();
    const { added, updated } = upsertRules(distill(commits));
    console.log(`kural adayi: ${added} yeni, ${updated} guncellendi -> ${rulesPath()}`);
    return;
  }
  if (sub === "list") {
    const rules = loadRules();
    if (rules.length === 0) { console.log("kural yok. once: rules generate"); return; }
    for (const r of rules) {
      const pin = r.pinned ? "📌" : "  ";
      console.log(`${pin} [${r.state.padEnd(9)}] ${r.id}`);
      console.log(`     ${r.text}`);
    }
    return;
  }
  if (["approve", "archive", "pin", "unpin"].includes(sub) && id) {
    const rules = loadRules();
    const r = rules.find((x) => x.id === id);
    if (!r) { console.log(`bulunamadi: ${id}`); process.exit(1); }
    if (sub === "archive" && r.pinned) { console.log("pinli kural arsivlenemez; once unpin."); process.exit(1); }
    if (sub === "approve") r.state = "approved";
    else if (sub === "archive") r.state = "archived";
    else r.pinned = sub === "pin";
    r.updatedAt = new Date().toISOString();
    saveRules(rules);
    console.log(`${id} -> state=${r.state} pinned=${r.pinned}`);
    return;
  }
  console.log("kullanim: rules generate|list|approve|archive|pin|unpin <id>");
}

function cmdContext(): void {
  const rules = loadRules().filter((r) => r.state === "approved" || r.pinned);
  if (rules.length === 0) return; // sessiz: prompt'a bos blok basma
  console.log("## Darwin gozlem kurallari (repo gecmisinden, kanitli)");
  for (const r of rules) console.log(`- ${r.text}`);
}

function main(): void {
  const commits = loadCommits();
  const fates = classify(commits);
  const receipts = new Map(
    readChain().filter((r) => r.seq > 0).map((r) => [r.commitHash, r]),
  );

  const counts: Record<Fate, number> = { survived: 0, reverted: 0, hotfixed: 0, pending: 0 };
  const byModel: Record<string, Record<Fate, number>> = {};
  const rows: Array<Record<string, unknown>> = [];

  for (const c of commits) {
    const { fate, by } = fates.get(c.hash)!;
    counts[fate]++;
    const rec = receipts.get(c.hash);
    const model = rec?.provenance?.model ?? "(receipt yok)";
    byModel[model] ??= { survived: 0, reverted: 0, hotfixed: 0, pending: 0 };
    byModel[model][fate]++;
    rows.push({ hash: c.hash.slice(0, 7), fate, by: by?.slice(0, 7), model, subject: c.subject.slice(0, 60) });
  }

  if (args.includes("--json")) {
    console.log(JSON.stringify({ counts, byModel, rows }, null, 2));
    return;
  }

  const judged = counts.survived + counts.reverted + counts.hotfixed;
  console.log(`Darwin raporu — ${REPO}`);
  console.log(`incelenen: ${commits.length} commit, hukum verilen: ${judged}, erken: ${counts.pending}`);
  console.log(`  survived: ${counts.survived}  hotfixed: ${counts.hotfixed}  reverted: ${counts.reverted}`);
  if (judged > 0) {
    console.log(`  hayatta kalma orani: %${(100 * counts.survived / judged).toFixed(1)}`);
  }
  if (lastTTFF.length > 0) {
    const med = lastTTFF[Math.floor(lastTTFF.length / 2)];
    console.log(`  ilk fix'e kadar (TTFF): medyan ${med.toFixed(1)} gun, ` +
      `en hizli ${lastTTFF[0].toFixed(2)}, en yavas ${lastTTFF[lastTTFF.length - 1].toFixed(1)} gun`);
  }
  console.log(`\nModel bazinda (receipt eslesen ${[...receipts.keys()].filter((h) => fates.has(h)).length} commit):`);
  for (const [model, f] of Object.entries(byModel)) {
    const j = f.survived + f.reverted + f.hotfixed;
    const rate = j > 0 ? `%${(100 * f.survived / j).toFixed(0)}` : "-";
    console.log(`  ${model}: ${j + f.pending} commit, hukum ${j}, hayatta kalma ${rate}`);
  }
  console.log(`\nSon hukumler:`);
  for (const r of rows.filter((r) => r.fate !== "pending").slice(0, 10)) {
    console.log(`  ${r.hash} ${String(r.fate).padEnd(9)} ${r.subject}`);
  }
  console.log(`\nNot: n kucukken bu rapor istatistik degil gozlemdir; kural uretimi n>=5 hukum ister.`);
}

const cmd = args[0] && !args[0].startsWith("--") ? args[0] : "report";
if (cmd === "rules") cmdRules(args[1] ?? "list", args[2]);
else if (cmd === "context") cmdContext();
else main();
