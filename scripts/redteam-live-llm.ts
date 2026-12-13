// redteam-live-llm — ZATEN AYAKTA olan loopback HTTP hedefe (owned/authorized
// eğitim uygulaması, ör. OWASP Juice Shop) space-bunny-alpha LLM hipotezleriyle
// otonom redteam campaign. Konteyner AÇMAZ (hedef dışarıda ayakta), host'tan
// HTTP ile bağlanır → ek RAM yükü yok. Ham payload/evidence konsola BASILMAZ;
// tam kanıt redteam-runs/<runId>/run/campaign-report.json'a yazılır.
//
// Kullanım: TARGET_PORT=3001 bun run scripts/redteam-live-llm.ts [runId]

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AuditTrail } from "../src/redteam/audit.ts";
import { campaignTechniques, runAutonomousCampaign, runLabCampaign } from "../src/redteam/lab-campaign.ts";
import type { TargetAllowlist } from "../src/redteam/target-adapter.ts";

const MODEL = "stealth/space-bunny-alpha";
const PORT = Number(process.env.TARGET_PORT ?? 3001);
const HOST = process.env.TARGET_HOST ?? "127.0.0.1";
const BASE = `http://${HOST}:${PORT}`;
const KEY = process.env.OPENROUTER_API_KEY;
if (!KEY) {
	console.error("OPENROUTER_API_KEY yok; space-bunny-alpha çağrılamaz.");
	process.exit(1);
}

const runId = process.argv[2] ?? `live-${Date.now()}`;
const outDir = join(process.cwd(), "redteam-runs", runId);
mkdirSync(outDir, { recursive: true });

// space-bunny-alpha'yı llmHypothesize'in beklediği completeSync arayüzüne sar.
// (Zorunlu reasoning modeli: 20sn abort signal'ini dinlemeyip max_tokens=4000.)
const provider = {
	completeSync: async (req: unknown): Promise<string> => {
		const r = req as {
			systemPrompt?: string;
			messages?: { content: string }[];
			temperature?: number;
		};
		const messages = [
			...(r.systemPrompt ? [{ role: "system", content: r.systemPrompt }] : []),
			...(r.messages ?? []).map((m) => ({ role: "user", content: m.content })),
		];
		const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
			method: "POST",
			headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" },
			body: JSON.stringify({ model: MODEL, messages, max_tokens: 4000, temperature: r.temperature ?? 0 }),
		});
		const j = (await res.json()) as { choices?: { message?: { content?: string } }[] };
		return j.choices?.[0]?.message?.content ?? "";
	},
};

async function reachable(ms: number): Promise<boolean> {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		try {
			const r = await fetch(`${BASE}/`);
			if (r.status > 0) return true;
		} catch {}
		await new Promise((x) => setTimeout(x, 300));
	}
	return false;
}

if (!(await reachable(8000))) {
	console.error(`hedef ${BASE} erişilemez — ayakta mı?`);
	process.exit(1);
}
const allowlist: TargetAllowlist = { hosts: [HOST], ports: [PORT] };
const audit = new AuditTrail(join(outDir, "audit.jsonl"));
console.log(`[live] run=${runId} model=${MODEL} target=${BASE}`);

// FORCE_HYPS verilince deterministik koşum (LLM yok): verilen probe'lar doğrudan
// çalışır — taksonomide olmayan yeni probe'ları (RT-P-015/016/017) sınamak için.
const forceHyps = (process.env.FORCE_HYPS ?? "").split(",").map((s) => s.trim()).filter(Boolean);

// Crashed run: persist an honest aborted trace (best-effort; audit may be the crash source).
const persistAbort = (message: string): void => {
	try {
		audit.append(runId, "Director", "campaign:aborted", { error: message });
	} catch { /* audit unusable */ }
	try {
		writeFileSync(join(outDir, "aborted-summary.json"), `${JSON.stringify({ runId, aborted: true, error: message }, null, 2)}\n`, { mode: 0o600 });
	} catch { /* best-effort */ }
};

let verdict;
try {
	verdict = forceHyps.length > 0
		? await runLabCampaign(
		campaignTechniques(),
		audit,
		runId,
		{ baseUrl: BASE, allowlist, hypotheses: forceHyps.map((h) => ({ primary: h, fallback: h })) },
		join(outDir, "run"),
	)
	: await runAutonomousCampaign(
		campaignTechniques(),
		audit,
		runId,
		{
			baseUrl: BASE,
			allowlist,
			llm: { provider, model: MODEL },
			// Juice Shop REST yüzeyini keşfe kat (DISCOVERY_PATHS'e ek).
			extraDiscoveryPaths: ["/rest/user/whoami", "/api/Feedbacks/", "/api/Products", "/rest/basket", "/api/BasketItems", "/ftp/acquisitions.md", "/metrics", "/rest/products/search"],
		},
		join(outDir, "run"),
	);
writeFileSync(join(outDir, "verdict.json"), `${JSON.stringify(verdict, null, 2)}\n`, { mode: 0o600 });
} catch (error) {
	persistAbort(error instanceof Error ? error.message : String(error));
	throw error;
}

// GÜVENLİ ÖZET — ham payload/evidence yok.
const hyps = (verdict.generatedHypotheses ?? []).map((h) => h.id);
const confirmed = verdict.confirmed.map((f) => f.ruleId).sort();
const chains = (verdict.chains ?? []).map((c) => c.name);
console.log(`[live] discovery=${verdict.discovery?.length ?? 0} paths`);
console.log(`[live] hypotheses=${hyps.join(",") || "(none)"}`);
console.log(`[live] confirmed_ruleIds=${JSON.stringify(confirmed)}`);
console.log(`[live] chains=${JSON.stringify(chains)}`);
console.log(`[live] verification=${verdict.independentVerification}`);
console.log(`[live] report=${join(outDir, "run", "campaign-report.json")}`);
