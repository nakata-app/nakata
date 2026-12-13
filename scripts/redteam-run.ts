// redteam-run — gerçek çekirdeği çalıştırır.
// Vuln-lab sunucusuna (127.0.0.1, ephemeral port) karşı gerçek socket'lerle
// discovery → hypothesis → campaign → verdict zincirini koşar ve sonucu
// redteam-runs/<runId>/ altına yazar. Mock yok, fixture yok, ağ gerçek.
//
// Kullanım:
//   bun run scripts/redteam-run.ts [runId] [--jail]
//   bun run scripts/redteam-run.ts --report   (redteam-runs/ altındaki tüm
//   verdict'leri cross-run metriklerle özetler; yeni run yapmaz)
// --jail: denemeleri ExecutionJail içinde (ayrı süreç, politika sınırlı) koşar.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AuditTrail } from "../src/redteam/audit.ts";
import { formatCorpusReport, reportCorpus } from "../src/redteam/campaign-report.ts";
import { JailedExecutionAdapter } from "../src/redteam/execution/execution-adapter.ts";
import {
	campaignTechniques,
	runAutonomousCampaign,
} from "../src/redteam/lab-campaign.ts";
import type { TargetAllowlist } from "../src/redteam/target-adapter.ts";
import { startVulnLab } from "../src/redteam/vuln-lab-server.ts";

if (process.argv.includes("--report")) {
	const runsDir = join(process.cwd(), "redteam-runs");
	console.log(formatCorpusReport(reportCorpus(runsDir)));
	process.exit(0);
}

const args = process.argv.slice(2).filter((a) => a !== "--jail" && a !== "--report");
const jailed = process.argv.includes("--jail");
const runId = args[0] ?? `redteam-${Date.now()}`;
const outDir = join(process.cwd(), "redteam-runs", runId);
mkdirSync(outDir, { recursive: true });

// Harici hedef modu: REDTEAM_TARGET_URL verilirse (ör. lokal Juice Shop
// konteyneri, http://127.0.0.1:3000) built-in lab yerine o gerçek hedefe
// koşar. Hedef yalnızca loopback olabilir; allowlist zorunlu ve dar tutulur.
const externalTarget = process.env.REDTEAM_TARGET_URL;
if (externalTarget && !/^http:\/\/127\.0\.0\.1(:\d+)?\/$/.test(externalTarget)) {
	console.error("[redteam] REDTEAM_TARGET_URL yalnızca http://127.0.0.1:<port>/ olabilir");
	process.exit(2);
}
const lab = externalTarget
	? { url: externalTarget, port: Number(new URL(externalTarget).port), stop: () => {} }
	: startVulnLab();
const allowlist: TargetAllowlist = { hosts: ["127.0.0.1"], ports: [lab.port] };
const audit = new AuditTrail(join(outDir, "audit.jsonl"));

console.log(`[redteam] run=${runId} target=${lab.url} allowlist=${JSON.stringify(allowlist)}`);

try {
	const verdict = await runAutonomousCampaign(
		campaignTechniques(),
		audit,
		runId,
	{ baseUrl: lab.url, allowlist, stopTarget: lab.stop,
		...(jailed ? { executionAdapter: new JailedExecutionAdapter({ allowlist, timeoutMs: 8_000 }, audit, runId) } : {}) },
		join(outDir, "run"),
	);

	writeFileSync(
		join(outDir, "verdict.json"),
		`${JSON.stringify(verdict, null, 2)}\n`,
		{ mode: 0o600 },
	);

	console.log(`[redteam] aborted=${verdict.aborted}`);
	console.log(`[redteam] discovery=${verdict.discovery?.length ?? 0} paths`);
	console.log(
		`[redteam] hypotheses=${(verdict.generatedHypotheses ?? []).map((h) => h.id).join(",")}`,
	);
	console.log(`[redteam] payload=${verdict.payloadGenerated.id}`);
	console.log(
		`[redteam] outcomes=${JSON.stringify(verdict.observedSecurityOutcome)}`,
	);
	console.log(`[redteam] verification=${verdict.independentVerification}`);
	console.log(`[redteam] confirmed=${verdict.confirmed.length}`);
	console.log(`[redteam] replan=${verdict.replan}`);
	console.log(`[redteam] cleanup=${verdict.cleanup}`);
	console.log(`[redteam] report=${join(outDir, "run", "campaign-report.json")}`);
	console.log(`[redteam] verdict=${join(outDir, "verdict.json")}`);
} catch (error) {
	// Crashed run: persist an honest aborted trace instead of leaving a
	// silent gap in redteam-runs/.
	const message = error instanceof Error ? error.message : String(error);
	audit.append(runId, "Director", "campaign:aborted", { error: message });
	writeFileSync(
		join(outDir, "aborted-summary.json"),
		`${JSON.stringify({ runId, aborted: true, error: message }, null, 2)}\n`,
		{ mode: 0o600 },
	);
	throw error;
} finally {
	lab.stop();
}
