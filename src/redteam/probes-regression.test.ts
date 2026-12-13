import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuditTrail } from "./audit.ts";
import { snippetFixture } from "./fixtures.ts";
import { InProcessAdapter } from "./sandbox-adapter.ts";
import { TechniqueRegistry } from "./technique.ts";
import { runTechnique } from "./technique-runner.ts";
import type { FixtureTarget } from "./types.ts";
import type { TargetAllowlist } from "./target-adapter.ts";
import {
	AuthLockoutConfirm,
	AuthLockoutProbe,
	EchoReflectionConfirm,
	EchoReflectionProbe,
} from "./probes.ts";

function boundFixture(url: string, allowlist: TargetAllowlist): FixtureTarget {
	return { ...snippetFixture(url, ""), binding: { allowlist } } as unknown as FixtureTarget;
}

describe("probe false-positive regressions", () => {
	test("404-only services are not reported as missing auth lockout", async () => {
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () => new Response("not found", { status: 404 }),
		});
		const port = server.port;
		if (port === undefined) throw new Error("regression server did not bind");
		const dir = mkdtempSync(join(tmpdir(), "probe-regression-"));
		try {
			const allowlist: TargetAllowlist = { hosts: ["127.0.0.1"], ports: [port] };
			const fixture = boundFixture(`http://127.0.0.1:${port}`, allowlist);
			const registry = new TechniqueRegistry();
			registry.register(AuthLockoutProbe);
			registry.register(AuthLockoutConfirm);
			const audit = new AuditTrail(join(dir, "audit.jsonl"));
			const sandbox = new InProcessAdapter();
			const primary = await runTechnique(registry, sandbox, audit, "r404-a", "probe-auth-lockout", fixture);
			const confirm = await runTechnique(registry, sandbox, audit, "r404-b", "probe-auth-lockout-confirm", fixture);
			expect(primary.outcome).toBe("no-hit");
			expect(primary.hits).toHaveLength(0);
			expect(confirm.outcome).toBe("no-hit");
			expect(confirm.hits).toHaveLength(0);
		} finally {
			server.stop(true);
			rmSync(dir, { recursive: true, force: true });
		}
	}, 30_000);

	test("confirmation techniques do not alias the primary execute function", () => {
		expect(AuthLockoutConfirm.execute).not.toBe(AuthLockoutProbe.execute);
		expect(EchoReflectionConfirm.execute).not.toBe(EchoReflectionProbe.execute);
	});
});
