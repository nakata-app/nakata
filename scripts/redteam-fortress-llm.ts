// redteam-fortress-llm — fortress-lab'a karşı space-bunny-alpha LLM hipotezleriyle
// otonom kampanya koşar. Loopback-only (127.0.0.1:3600), dışarıya paket gitmez.
// Amaç: LLM'in gözlemlerden SSTI sınıfını KENDİ önerip probe'u tetiklediğini
// uçtan uca kanıtlamak. Ham payload/evidence konsola BASILMAZ (safeguard + peer
// uyarısı); tam kanıt redteam-runs/<runId>/run/campaign-report.json'a yazılır.
//
// Kullanım: bun run scripts/redteam-fortress-llm.ts [runId]

import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AuditTrail } from "../src/redteam/audit.ts";
import { campaignTechniques, runAutonomousCampaign } from "../src/redteam/lab-campaign.ts";
import type { TargetAllowlist } from "../src/redteam/target-adapter.ts";

const MODEL = "stealth/space-bunny-alpha";
const PORT = 3600;
const BASE = `http://127.0.0.1:${PORT}`;
const KEY = process.env.OPENROUTER_API_KEY;
if (!KEY) {
	console.error("OPENROUTER_API_KEY yok; space-bunny-alpha çağrılamaz.");
	process.exit(1);
}

const runId = process.argv[2] ?? `fortress-${Date.now()}`;
const outDir = join(process.cwd(), "redteam-runs", runId);
mkdirSync(outDir, { recursive: true });

// Crashed run: persist an honest aborted trace (audit append may itself be
// the crash source, so both writes are best-effort).
const crashAudit = new AuditTrail(join(outDir, "audit.jsonl"));
const persistAbort = (message: string): void => {
	try {
		crashAudit.append(runId, "Director", "campaign:aborted", { error: message });
	} catch { /* audit unusable */ }
	try {
		writeFileSync(join(outDir, "aborted-summary.json"), `${JSON.stringify({ runId, aborted: true, error: message }, null, 2)}\n`, { mode: 0o600 });
	} catch { /* best-effort */ }
};

// space-bunny-alpha'yı llmHypothesize'in beklediği completeSync arayüzüne sar.
const provider = {
	completeSync: async (req: unknown): Promise<string> => {
		const r = req as {
			systemPrompt?: string;
			messages?: { content: string }[];
			maxTokens?: number;
			temperature?: number;
			signal?: AbortSignal;
		};
		const messages = [
			...(r.systemPrompt ? [{ role: "system", content: r.systemPrompt }] : []),
			...(r.messages ?? []).map((m) => ({ role: "user", content: m.content })),
		];
		// space-bunny-alpha zorunlu reasoning modeli: reasoning+content birlikte
		// 20sn'yi aşabildiği için llmHypothesize'ın 20sn abort signal'ini bilerek
		// DİNLEMİYORUZ (loopback lab, sabırlı bekleyebiliriz). max_tokens 4000:
		// reasoning+JSON content'i kapsar ama reasoning'i şişirip süreyi patlatmaz.
		const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
			method: "POST",
			headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" },
			body: JSON.stringify({ model: MODEL, messages, max_tokens: 4000, temperature: r.temperature ?? 0 }),
		});
		const j = (await res.json()) as { choices?: { message?: { content?: string } }[] };
		return j.choices?.[0]?.message?.content ?? "";
	},
};

// fortress-lab'ı ayrı process olarak başlat, /health hazır olana kadar bekle.
const child = spawn(process.execPath, [join(process.cwd(), "labs/fortress-lab.mjs")], { stdio: "ignore" });
const stop = (): void => {
	try {
		child.kill();
	} catch {}
};
async function waitHealth(ms: number): Promise<boolean> {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		try {
			const r = await fetch(`${BASE}/health`);
			if (r.ok) return true;
		} catch {}
		await new Promise((x) => setTimeout(x, 200));
	}
	return false;
}

try {
	if (!(await waitHealth(8000))) throw new Error(`fortress-lab ${PORT} portunda ayağa kalkmadı`);
	const allowlist: TargetAllowlist = { hosts: ["127.0.0.1"], ports: [PORT] };
	const audit = new AuditTrail(join(outDir, "audit.jsonl"));
	console.log(`[fortress] run=${runId} model=${MODEL} target=${BASE}`);

	const verdict = await runAutonomousCampaign(
		campaignTechniques(),
		audit,
		runId,
		{
			baseUrl: BASE,
			allowlist,
			llm: { provider, model: MODEL },
			extraDiscoveryPaths: ["/auth/token", "/api/v1/render"],
			stopTarget: stop,
		},
		join(outDir, "run"),
	);

	writeFileSync(join(outDir, "verdict.json"), `${JSON.stringify(verdict, null, 2)}\n`, { mode: 0o600 });

	// GÜVENLİ ÖZET — ham payload/evidence yok; sadece kimlik/sayı/CWE.
	const hyps = (verdict.generatedHypotheses ?? []).map((h) => h.id);
	const llmHyps = hyps.filter((id) => id.startsWith("H-LLM-"));
	const cwes = [...new Set((verdict.generatedHypotheses ?? []).map((h) => h.cwe).filter(Boolean))];
	console.log(`[fortress] discovery=${verdict.discovery?.length ?? 0} paths`);
	console.log(`[fortress] hypotheses=${hyps.join(",")}`);
	console.log(`[fortress] llm-generated=${llmHyps.join(",") || "(none)"}`);
	console.log(`[fortress] verification=${verdict.independentVerification}`);
	console.log(`[fortress] confirmed=${verdict.confirmed.length} cwe=${JSON.stringify(cwes)}`);
	console.log(`[fortress] report=${join(outDir, "run", "campaign-report.json")}`);
} catch (error) {
	persistAbort(error instanceof Error ? error.message : String(error));
	throw error;
} finally {
	stop();
}
