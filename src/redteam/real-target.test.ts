// Real-target integration test: a live loopback HTTP server owned by
// this test (ephemeral port). Real sockets, real responses, real evidence.
// No third-party hosts are ever contacted; guards are tested first.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuditTrail } from "./audit.ts";
import { snippetFixture } from "./fixtures.ts";
import type { FixtureTarget } from "./types.ts";
import { HttpHealthConfirm, HttpHealthProbe, probeFixture } from "./probes.ts";
import { InProcessAdapter } from "./sandbox-adapter.ts";
import {
	AllowlistDeniedError,
	KillSwitchError,
	observeHttp,
	type TargetAllowlist,
} from "./target-adapter.ts";
import { TechniqueRegistry } from "./technique.ts";
import { runTechnique } from "./technique-runner.ts";
import { crossCheck } from "./verify.ts";
import { normalize } from "./normalize.ts";
import { EvidenceCollector } from "./evidence.ts";

const BODY_MARKER = "redteam-lab-ok";

function startLabServer(): { url: string; port: number; stop: () => void } {
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(req) {
			const url = new URL(req.url);
			if (url.pathname === "/health") {
				return Response.json({ status: BODY_MARKER });
			}
			return new Response("not found", { status: 404 });
		},
	});
	const port = server.port;
	if (port === undefined) throw new Error("lab server did not bind a port");
	return { url: `http://127.0.0.1:${port}`, port, stop: () => server.stop() };
}

function boundFixture(url: string, allowlist: TargetAllowlist): FixtureTarget {
	const base = snippetFixture(url, "");
	return { ...base, ...probeFixture(url, { allowlist }) } as FixtureTarget;
}

describe("target guards (no network touched)", () => {
	test("non-loopback host refused", async () => {
		const allowlist: TargetAllowlist = { hosts: ["127.0.0.1"], ports: [80] };
		await expect(observeHttp("http://93.184.216.0/", allowlist)).rejects.toBeInstanceOf(AllowlistDeniedError);
		await expect(observeHttp("https://example.com/", allowlist)).rejects.toBeInstanceOf(AllowlistDeniedError);
	});

	test("non-allowlisted port refused", async () => {
		const allowlist: TargetAllowlist = { hosts: ["127.0.0.1"], ports: [1] };
		await expect(observeHttp("http://127.0.0.1:2/health", allowlist)).rejects.toBeInstanceOf(
			AllowlistDeniedError,
		);
	});

	test("kill switch refuses before any I/O", async () => {
		process.env.REDTEAM_KILL_SWITCH = "1";
		try {
			const allowlist: TargetAllowlist = { hosts: ["127.0.0.1"], ports: [80] };
			await expect(observeHttp("http://127.0.0.1/health", allowlist)).rejects.toBeInstanceOf(KillSwitchError);
		} finally {
			delete process.env.REDTEAM_KILL_SWITCH;
		}
	});
});

describe("real loopback execution", () => {
	test("probe observes, confirms, rolls back against a live target", async () => {
		const lab = startLabServer();
		const dir = mkdtempSync(join(tmpdir(), "real-target-"));
		try {
			const allowlist: TargetAllowlist = { hosts: ["127.0.0.1"], ports: [lab.port] };
			const techniques = new TechniqueRegistry();
			techniques.register(HttpHealthProbe);
			techniques.register(HttpHealthConfirm);
			const audit = new AuditTrail(join(dir, "audit.jsonl"));
			const sandbox = new InProcessAdapter();
			const fixture = boundFixture(lab.url, allowlist);

			// Real request 1: probe observes the live server.
			const first = await runTechnique(techniques, sandbox, audit, "real-1", "probe-http-health", fixture);
			expect(first.outcome).toBe("hit");
			expect(first.hits[0].summary).toContain("200");
			expect(first.hits[0].evidence).toContain(BODY_MARKER);

			// Real request 2: independent confirmation observes again.
			const second = await runTechnique(techniques, sandbox, audit, "real-2", "probe-http-health-confirm", fixture);
			expect(second.outcome).toBe("hit");

			// Verification over two real observations.
			const collector = new EvidenceCollector();
			for (const hit of first.hits) collector.add("probe-http-health", hit);
			for (const hit of second.hits) collector.add("probe-http-health-confirm", hit);
			const checked = crossCheck(normalize(collector.list(), 50));
			expect(checked.length).toBe(1);
			expect(checked[0].confirmed).toBe(true);
			expect(checked[0].confirmedBy.sort()).toEqual(["probe-http-health", "probe-http-health-confirm"]);

			// Rollback: stop the lab server, prove the socket is gone.
			lab.stop();
			await expect(observeHttp(`${lab.url}/health`, allowlist, 1_000)).rejects.toThrow();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 30_000);
});
