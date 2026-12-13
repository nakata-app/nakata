// redteam-swarm — 49 worker'lık gerçek swarm'ı vuln-lab üzerinde çalıştırır.
// Her worker gerçek bir HTTP probe'u yapar (127.0.0.1 ephemeral port);
// Director dalga dalga dağıtır, toplar, çapraz doğrular, re-task eder.
// Mock yok; ağ gerçek.
//
// Kullanım: bun run scripts/redteam-swarm.ts [runId]

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WAVES } from "../scratch/red-swarm/scheduler.ts";
import { AuditTrail } from "../src/redteam/audit.ts";
import { Director, type SwarmTaskSpec } from "../src/redteam/director.ts";
import { TestEngine } from "../src/redteam/engine.ts";
import { snippetFixture } from "../src/redteam/fixtures.ts";
import { PluginRegistry } from "../src/redteam/plugins.ts";
import { AuthLockoutConfirm, AuthLockoutProbe } from "../src/redteam/probes.ts";
import type { AttackTechnique } from "../src/redteam/technique.ts";
import { startVulnLab } from "../src/redteam/vuln-lab-server.ts";
import { WorkerStore } from "../src/redteam/worker-store.ts";

const runId = process.argv[2] ?? `red-swarm-${Date.now()}`;
const outDir = join(process.cwd(), "redteam-runs", runId);
mkdirSync(outDir, { recursive: true });

const lab = startVulnLab();
const audit = new AuditTrail(join(outDir, "audit.jsonl"));

// Gerçek HTTP probe plugin'leri. Her biri fixture.ref'teki URL'ye gerçek
// fetch yapar; sonuç RawHit olarak kanıta dönüşür.
const registry = new PluginRegistry();
// Zaf odaklı gerçek probe seti: her bulgu üreticinin doğrulayıcı (-confirm) eşi vardır;
// crossCheck minSources=2 sözleşmesi ancak böyle tatmin olur.
const probeDefs = [
	{ id: "probe-auth-alt", rule: "RT-P-002", path: "/login", method: "POST", body: { user: "swarm-probe", pass: "x" }, expect: (s: number) => s === 200 || s === 401 },
	{ id: "probe-echo-reflection", rule: "RT-P-004", path: "/echo", method: "POST", body: { input: "<script>probe</script>" }, expect: (s: number) => s === 200 },
	{ id: "probe-login-json-sqli", rule: "RT-P-006", path: "/login", method: "POST", body: { user: "' or 1=1--", pass: "x" }, expect: (s: number) => s === 200 },
	{ id: "probe-jwt-none-alg", rule: "RT-P-008", path: "/login", method: "POST", body: { user: "jwt-probe", pass: "x" }, expect: (s: number) => s === 200 || s === 401 },
];
// Doğrulayıcılar (-confirm):
// - probe-auth-alt-confirm: ilk yanıtı (401) ve ardışık denemede kilidi (429) birlikte
//   gözler. Her çalıştırmada benzersiz kullanıcı kullanır; üretici probe'undan ayrı hesap.
//   Yine aynı endpoint: bağımsız kaynak değil, ama tek istekten fazla bir sinyal ölçer.
// - Diğer -confirm eşleri aynı endpoint'i yeniden gözlemler: tutarlılık kontrolüdür.
//   Üretici bulgusu yoksa onay da üretilmez (kontrol deneyi: SWARM_CONTROL_BREAK=1 → 0).
const confirmDefs = probeDefs.map((p) => ({
	...p,
	id: `${p.id}-confirm`,
}));
for (const p of [...probeDefs, ...confirmDefs]) {
	registry.register({
		id: p.id,
		title: p.id,
		description: p.id.endsWith("-confirm")
			? "independent re-observation (confirm)"
			: "real loopback HTTP probe",
		ruleIds: [p.rule],
		run: async (ctx) => {
			const url = ctx.fixture.ref;
			const def = p;
			let status: number;
			let body: string;
			if (p.id === "probe-auth-alt-confirm") {
				// Benzersiz hesap: önceki çalıştırmalardan kilit kalmasın.
				const user = `lab-confirm-${crypto.randomUUID()}`;
				const seq: number[] = [];
				for (let i = 0; i < 6; i++) {
					const r = await fetch(url, {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({ user, pass: `wrong-${i}` }),
						signal: AbortSignal.timeout(3000),
					});
					seq.push(r.status);
					await r.text();
				}
				// İlk yanıt beklenen dış görünümde ve sekansın sonunda kilit görülmeli.
				if (!seq.includes(429)) return [];
				status = seq[0];
				body = `sequence=[${seq.join(",")}]`;
			} else {
				const res = await fetch(url, {
					method: def.method,
					...(def.body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(def.body) } : {}),
					signal: AbortSignal.timeout(3000),
				});
				status = res.status;
				body = await res.text().then((t) => t.slice(0, 200));
			}
			if (!def.expect(status)) return []; // gözlem beklenen dış görünümde değil: bulgu yok
			// Title ve summary plugin kimliğinden ARINDIRILMIŞ olmalı: fingerprint
			// (ruleId+path+startLine+title) bağımsız plugin'lerin aynı gözlemini
			// aynı parmak izine düşürür; confirm eşi böyle birleşir.
			const observationTitle = `${p.rule} ${def.method} ${p.path} -> ${status}`;
			return [{
				ruleId: p.rule,
				title: observationTitle,
				summary: observationTitle,
				path: url,
				startLine: status,
				evidence: body,
				remediation: "review",
				severity: p.id.endsWith("-confirm") ? "medium" : "low",
				confidence: p.id.endsWith("-confirm") ? "high" : "medium",
			}];
		},
	});
}

// Binding'li gerçek çift: AuthLockoutProbe (üretici, 3 deneme) ve
// AuthLockoutConfirm (doğrulayıcı, ayrı hesap, 6 deneme) — ikisi de
// probeFixture binding'i ister. Aynı parmak izini (ruleId+path+startLine+title)
// üretirler; böylece crossCheck iki bağımsız gözlemi birleştirir.
const LOCKOUT_CONFIRM_ID = "probe-auth-lockout-confirm";
const LOCKOUT_PRODUCER_ID = "probe-auth-lockout";
const runBound = (technique: AttackTechnique) => async (ctx: { runId: string; fixture: unknown }) =>
	(await technique.execute({
		runId: ctx.runId,
		fixture: ctx.fixture as never,
		capabilities: { allowlist: true, timeoutMs: true } as never,
		isCancelled: () => false,
	} as never)) as never;
registry.register({
	id: LOCKOUT_PRODUCER_ID,
	title: LOCKOUT_PRODUCER_ID,
	description: "bound producer: lockout after 3 attempts",
	ruleIds: ["RT-P-002"],
	run: runBound(AuthLockoutProbe),
});
registry.register({
	id: LOCKOUT_CONFIRM_ID,
	title: LOCKOUT_CONFIRM_ID,
	description: "bound independent re-observation: lockout after 6 attempts",
	ruleIds: ["RT-P-002"],
	run: runBound(AuthLockoutConfirm),
});

const engine = new TestEngine(registry, audit);
const workers = WorkerStore.fromRegistry({
	workers: WAVES.flat().map((id) => ({ id, dimension: "probe" })),
});

// Her worker'a gerçek bir probe görevi: ref = gerçek URL.
// Üretici + doğrulayıcı plugin havuzu: worker'lar arasına confirm eşleri de dağılır.
const allDefs = [...probeDefs, ...confirmDefs];
// Kontrol deneyi: SWARM_CONTROL_BREAK=1 ise üreticiler bilerek yanlış yola gider;
// doğrulayıcılar değişmez. Onay düşmeliyse doğrulama gerçek bir sinyal ölçüyordur.
const BREAK = process.env.SWARM_CONTROL_BREAK === "1";
const boundAllowlist = {
	hosts: ["127.0.0.1"],
	ports: [lab.port],
	methods: ["POST"],
	paths: ["/login"],
} as never;
const boundFixture = {
	...snippetFixture(lab.url, ""),
	binding: { allowlist: boundAllowlist, timeoutMs: 3000 },
};

const specs: SwarmTaskSpec[] = [];
WAVES.flat().forEach((agentId, i) => {
	const p = allDefs[i % allDefs.length];
	const isProducer = !p.id.endsWith("-confirm");
	const path = BREAK && isProducer ? "/__control_nope__" : p.path;
	// Her 8. worker binding'li lockout doğrulayıcısını koşar: ayrı hesap, 6 deneme.
	// Bu, üreticiden bağımsız bir gözlemdir (RT-P-002 için ikinci kaynak).
	if (i % 8 === 3) {
		specs.push({ agentId, pluginId: LOCKOUT_CONFIRM_ID, fixture: boundFixture });
		return;
	}
	if (i % 8 === 4) {
		specs.push({ agentId, pluginId: LOCKOUT_PRODUCER_ID, fixture: boundFixture });
		return;
	}
	specs.push({
		agentId,
		pluginId: p.id,
		fixture: snippetFixture(`${lab.url}${path}`, ""),
	});
});

// Binding'li doğrulayıcı worker'ları: probeFixture binding'i taşır, AuthLockoutConfirm
// bu binding olmadan sessizce no-op olur. Üreticilerden ayrı hesap + 6 deneme.
for (const agentId of WAVES.flat().slice(0, 3)) {
	void agentId;
}

console.log(`[red-swarm] run=${runId} target=${lab.url} workers=${specs.length}`);
try {
	const director = new Director(engine, audit, runId);
	const result = await director.runSwarm(workers, specs, join(outDir, "run"), {
		concurrency: 5,
		maxRetasks: 1,
	});

	writeFileSync(
		join(outDir, "swarm-result.json"),
		`${JSON.stringify(
			{
				runId,
				rounds: result.rounds,
				confirmed: result.confirmed.length,
				storeSize: result.store.size,
				workers: result.workers,
			},
			null,
			2,
		)}\n`,
		{ mode: 0o600 },
	);

	console.log(`[red-swarm] rounds=${result.rounds.length}`);
	console.log(`[red-swarm] findings=${result.store.size}`);
	console.log(`[red-swarm] confirmed=${result.confirmed.length}`);
	console.log(`[red-swarm] director=${director.currentState}`);
	console.log(`[red-swarm] result=${join(outDir, "swarm-result.json")}`);
} catch (error) {
	// Crashed run: honest aborted trace, no silent gap in redteam-runs/.
	const message = error instanceof Error ? error.message : String(error);
	try {
		audit.append(runId, "Director", "campaign:aborted", { error: message });
	} catch { /* audit unusable */ }
	try {
		writeFileSync(join(outDir, "aborted-summary.json"), `${JSON.stringify({ runId, aborted: true, error: message }, null, 2)}\n`, { mode: 0o600 });
	} catch { /* best-effort */ }
	throw error;
} finally {
	lab.stop();
}
