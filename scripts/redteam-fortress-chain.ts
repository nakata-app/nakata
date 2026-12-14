// redteam-fortress-chain — deterministik (LLM'siz) upload-to-rce zinciri kanıtı.
// fortress-lab'a karşı iki hipotezi (RT-P-012 upload + RT-P-014 render-ssti) zorla
// çalıştırır; ikisi de confirm olunca buildChains() upload-to-rce zincirini
// üretmeli. chain.ts'i sentetik birim test değil GERÇEK hedefte doğrular,
// LLM stochastic'liğinden bağımsız. Loopback-only; ham payload basılmaz.
//
// Kullanım: bun run scripts/redteam-fortress-chain.ts [runId]

import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AuditTrail } from "../src/redteam/audit.ts";
import { campaignTechniques, runLabCampaign } from "../src/redteam/lab-campaign.ts";
import type { TargetAllowlist } from "../src/redteam/target-adapter.ts";

// Parametrik: CHAIN_LAB / CHAIN_PORT / CHAIN_HYPS ile farklı lab+zincir koşulur.
// Varsayılan: fortress upload-to-rce (RT-P-012 + RT-P-014).
const LAB = process.env.CHAIN_LAB ?? "labs/fortress-lab.mjs";
const PORT = Number(process.env.CHAIN_PORT ?? 3600);
const HYPS = (process.env.CHAIN_HYPS ?? "probe-upload-rce-chain,probe-template-ssti-rce")
	.split(",")
	.map((h) => h.trim())
	.filter(Boolean);
const BASE = `http://127.0.0.1:${PORT}`;
const runId = process.argv[2] ?? `chain-${Date.now()}`;
const outDir = join(process.cwd(), "redteam-runs", runId);

// Crashed run: persist an honest aborted trace (best-effort, audit may be the crash source).
const crashAudit = new AuditTrail(join(outDir, "audit.jsonl"));
const persistAbort = (message: string): void => {
	try {
		crashAudit.append(runId, "Director", "campaign:aborted", { error: message });
	} catch { /* audit unusable */ }
	try {
		writeFileSync(join(outDir, "aborted-summary.json"), `${JSON.stringify({ runId, aborted: true, error: message }, null, 2)}\n`, { mode: 0o600 });
	} catch { /* best-effort */ }
};
mkdirSync(outDir, { recursive: true });

const child = spawn(process.execPath, [join(process.cwd(), LAB)], { stdio: "ignore" });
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
	const verdict = await runLabCampaign(
		campaignTechniques(),
		audit,
		runId,
		{
			baseUrl: BASE,
			allowlist,
			// Zincir adımlarını deterministik olarak zorla (CHAIN_HYPS'ten).
			hypotheses: HYPS.map((h) => ({ primary: h, fallback: h })),
			stopTarget: stop,
		},
		join(outDir, "run"),
	);
	writeFileSync(join(outDir, "verdict.json"), `${JSON.stringify(verdict, null, 2)}\n`, { mode: 0o600 });

	const confirmed = verdict.confirmed.map((f) => f.ruleId).sort();
	const chains = (verdict.chains ?? []).map((c) => c.name);
	console.log(`[chain] confirmed_ruleIds=${JSON.stringify(confirmed)}`);
	console.log(`[chain] chains=${JSON.stringify(chains)}`);
	console.log(`[chain] upload-to-rce atesli mi: ${chains.includes("upload-to-rce")}`);
} catch (error) {
	persistAbort(error instanceof Error ? error.message : String(error));
	throw error;
} finally {
	stop();
}
