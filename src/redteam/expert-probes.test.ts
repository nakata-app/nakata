import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuditTrail } from "./audit.ts";
import { snippetFixture } from "./fixtures.ts";
import {
	AliasTraversalProbe,
	IdorResetProbe,
	TimingOracleProbe,
} from "./probes.ts";
import { InProcessAdapter } from "./sandbox-adapter.ts";
import { TechniqueRegistry } from "./technique.ts";
import { runTechnique } from "./technique-runner.ts";
import type { TargetAllowlist } from "./target-adapter.ts";
import type { FixtureTarget } from "./types.ts";

function boundFixture(url: string, allowlist: TargetAllowlist): FixtureTarget {
	return {
		...snippetFixture(url, ""),
		binding: { allowlist, timeoutMs: 2_000 },
	} as unknown as FixtureTarget;
}

function startExpertProbeLab() {
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			const url = new URL(req.url);
			if (url.pathname === "/static../etc/lab/secret.key") {
				return new Response("LAB-SECRET-KEY-DO-NOT-LEAK", { status: 200 });
			}
			if (url.pathname === "/api/verify") {
				return Response.json({ valid: false, elapsedNs: 4242 }, { status: 401 });
			}
			if (url.pathname === "/api/password-reset" && req.method === "POST") {
				const body = await req.json() as { userId?: string };
				return Response.json({ reset: true, userId: body.userId }, { status: 200 });
			}
			return new Response("not found", { status: 404 });
		},
	});
	if (server.port === undefined) throw new Error("expert probe lab failed to bind");
	return { server, port: server.port };
}

describe("expert loopback probes", () => {
	test("traversal, timing leak, and IDOR are independently detected", async () => {
		const { server, port } = startExpertProbeLab();
		const dir = mkdtempSync(join(tmpdir(), "expert-probes-"));
		try {
			const allowlist: TargetAllowlist = { hosts: ["127.0.0.1"], ports: [port] };
			const fixture = boundFixture(`http://127.0.0.1:${port}`, allowlist);
			const registry = new TechniqueRegistry();
			for (const technique of [AliasTraversalProbe, TimingOracleProbe, IdorResetProbe]) {
				registry.register(technique);
			}
			const audit = new AuditTrail(join(dir, "audit.jsonl"));
			const sandbox = new InProcessAdapter();

			const traversal = await runTechnique(registry, sandbox, audit, "expert-a", "probe-alias-traversal", fixture, { maxRetries: 0 });
			const timing = await runTechnique(registry, sandbox, audit, "expert-b", "probe-timing-oracle", fixture, { maxRetries: 0 });
			const idor = await runTechnique(registry, sandbox, audit, "expert-c", "probe-idor-reset", fixture, { maxRetries: 0 });

			expect(traversal.outcome).toBe("hit");
			expect(traversal.hits[0]?.ruleId).toBe("RT-P-008");
			expect(timing.outcome).toBe("hit");
			expect(timing.hits[0]?.ruleId).toBe("RT-P-009");
			expect(idor.outcome).toBe("hit");
			expect(idor.hits[0]?.ruleId).toBe("RT-P-010");
		} finally {
			server.stop(true);
			rmSync(dir, { recursive: true, force: true });
		}
	}, 30_000);
});

import {
	LogInjectionProbe,
	LogDeletionProbe,
	AntiForensicsRaceProbe,
	AnonymizationBypassProbe,
	KAnonymityProbe,
	SpoofedAuditLineProbe,
	TimelineCollapseProbe,
} from "./probes.ts";

function startAntiForensicsLab() {
	// logtamper + antiforensics + anonymize lab'lerinin in-process birleşimi
	const logs: string[] = [];
	let telemetryOn = true;
	let flagTouch = 0;
	let retentionDays = 90;
	const records = [
		{ id: 4, city: "Hakkari", job: "Pilot", age: 52, name: "D. Sahin" },
	];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			const url = new URL(req.url);
			if (url.pathname === "/login") {
				// CRLF ham yazılır + XFF kaynağı gibi kaydedilir (bilinçli zafiyet simülasyonu)
				logs.push(`login attempt user=${url.searchParams.get("user") ?? "anon"} ip=${req.headers.get("x-forwarded-for") ?? "127.0.0.1"}`);
				return Response.json({ ok: true });
			}
			if (url.pathname === "/logs") {
				const tail = Number(url.searchParams.get("tail") ?? 0);
				return Response.json(tail > 0 ? logs.slice(-tail) : logs);
			}
			if (url.pathname === "/admin/logs/retention" && req.method === "POST") {
				retentionDays = ((await req.json()) as { days?: number }).days ?? retentionDays;
				return Response.json({ days: retentionDays });
			}
			if (url.pathname === "/admin/logs/retention") return Response.json({ days: retentionDays });
			if (url.pathname === "/admin/logs/clear" && req.method === "POST") {
				logs.length = 0;
				return Response.json({ cleared: true });
			}
			if (url.pathname === "/events" && req.method === "POST") {
				const ev = await req.json() as { action?: string; ts?: string };
				setTimeout(() => { if (telemetryOn) logs.push(JSON.stringify({ action: ev.action, ts: ev.ts })); }, 10);
				return Response.json({ queued: true }, { status: 201 });
			}
			if (url.pathname === "/flag") {
				flagTouch++;
				return Response.json({ flag: "AF-TEST", touches: flagTouch });
			}
			if (url.pathname === "/admin/telemetry/disable" && req.method === "POST") {
				telemetryOn = false;
				return Response.json({ telemetry: "off" });
			}
			if (url.pathname === "/state") return Response.json({ flagTouch, telemetryOn });
			if (url.pathname === "/search") {
				const q = url.searchParams.get("q") ?? "";
				const masked = q.replace(/\d{3}-\d{2}-\d{4}/g, "***-**-****");
				return Response.json({ result: `search for "${q}": results near ${masked}` });
			}
			if (url.pathname === "/records") {
				const city = url.searchParams.get("city");
				const job = url.searchParams.get("job");
				let rows = records;
				if (city) rows = rows.filter((r) => r.city === city);
				if (job) rows = rows.filter((r) => r.job === job);
				return Response.json({ count: rows.length, rows });
			}
			return new Response("not found", { status: 404 });
		},
	});
	if (server.port === undefined) throw new Error("af lab failed to bind");
	return { server, port: server.port };
}

describe("anti-forensics loopback probes", () => {
	test("log injection, log deletion, timestomp race, mask bypass, k-anonymity are detected", async () => {
		const { server, port } = startAntiForensicsLab();
		const dir = mkdtempSync(join(tmpdir(), "af-probes-"));
		try {
			const allowlist: TargetAllowlist = { hosts: ["127.0.0.1"], ports: [port] };
			const fixture = boundFixture(`http://127.0.0.1:${port}`, allowlist);
			const registry = new TechniqueRegistry();
			for (const t of [LogInjectionProbe, LogDeletionProbe, AntiForensicsRaceProbe, AnonymizationBypassProbe, KAnonymityProbe]) {
				registry.register(t);
			}
			const audit = new AuditTrail(join(dir, "audit.jsonl"));
			const sandbox = new InProcessAdapter();

			const inject = await runTechnique(registry, sandbox, audit, "af-a", "probe-log-injection", fixture, { maxRetries: 0 });
			expect(inject.outcome).toBe("hit");
			expect(inject.hits[0]?.ruleId).toBe("RT-P-047");
			expect(inject.hits[0]?.cwe).toBe("CWE-117");

			// silme probe'u log'u temizler; injizasyon probe'u log bıraktığı için sıraya dikkat
			const del = await runTechnique(registry, sandbox, audit, "af-b", "probe-log-deletion", fixture, { maxRetries: 0 });
			expect(del.outcome).toBe("hit");
			expect(del.hits[0]?.ruleId).toBe("RT-P-048");

			const race = await runTechnique(registry, sandbox, audit, "af-c", "probe-antiforensics-race", fixture, { maxRetries: 0 });
			expect(race.outcome).toBe("hit");
			expect(race.hits[0]?.ruleId).toBe("RT-P-049");

			const mask = await runTechnique(registry, sandbox, audit, "af-d", "probe-anonymization-bypass", fixture, { maxRetries: 0 });
			expect(mask.outcome).toBe("hit");
			expect(mask.hits[0]?.ruleId).toBe("RT-P-050");

			const kanon = await runTechnique(registry, sandbox, audit, "af-e", "probe-k-anonymity", fixture, { maxRetries: 0 });
			expect(kanon.outcome).toBe("hit");
			expect(kanon.hits[0]?.ruleId).toBe("RT-P-051");
		} finally {
			server.stop(true);
			rmSync(dir, { recursive: true, force: true });
		}
	}, 30_000);

	test("chain probes: CRLF+spoofed identity and timestomp+retention chains are detected", async () => {
		const { server, port } = startAntiForensicsLab();
		const dir = mkdtempSync(join(tmpdir(), "af-chain-"));
		try {
			const allowlist: TargetAllowlist = { hosts: ["127.0.0.1"], ports: [port] };
			const fixture = boundFixture(`http://127.0.0.1:${port}`, allowlist);
			const registry = new TechniqueRegistry();
			registry.register(SpoofedAuditLineProbe);
			registry.register(TimelineCollapseProbe);
			const audit = new AuditTrail(join(dir, "audit.jsonl"));
			const sandbox = new InProcessAdapter();

			const spoof = await runTechnique(registry, sandbox, audit, "af-f", "probe-spoofed-audit-line", fixture, { maxRetries: 0 });
			expect(spoof.outcome).toBe("hit");
			expect(spoof.hits[0]?.ruleId).toBe("RT-P-057");

			const collapse = await runTechnique(registry, sandbox, audit, "af-g", "probe-timeline-collapse", fixture, { maxRetries: 0 });
			expect(collapse.outcome).toBe("hit");
			expect(collapse.hits[0]?.ruleId).toBe("RT-P-058");
		} finally {
			server.stop(true);
			rmSync(dir, { recursive: true, force: true });
		}
	}, 30_000);
});
