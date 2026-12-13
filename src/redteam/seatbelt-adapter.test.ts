// Seatbelt adapter tests: real sandbox-exec confinement on this mac.
// Skipped entirely when Seatbelt is unavailable (non-macOS runners).

import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seatbeltWrap } from "../sandbox/seatbelt.ts";
import { AuditTrail } from "./audit.ts";
import { TestEngine } from "./engine.ts";
import { snippetFixture } from "./fixtures.ts";
import type { PluginContext } from "./plugins.ts";
import { PluginRegistry } from "./plugins.ts";
import { SeatbeltSandboxAdapter } from "./seatbelt-adapter.ts";
import { sandboxRunnableIds } from "./seatbelt-child.ts";
import { DangerousFlagCheck } from "./static-checks.ts";
import { PhishingPretextCheck, SmsOtpHardeningCheck } from "./social-engineering-blue.ts";

const adapter = new SeatbeltSandboxAdapter(15_000);
const MAY_RUN = adapter.unavailableReason() === null;

function shellQuote(p: string): string {
	return `'${p.replace(/'/g, `'\\''`)}'`;
}

describe("seatbelt adapter", () => {
	test("unavailable reason is null on this mac", () => {
		expect(adapter.unavailableReason()).toBeNull();
	});

	test("runs a production plugin under real confinement", async () => {
		if (!MAY_RUN) return;
		const plugins = new PluginRegistry();
		plugins.register(DangerousFlagCheck);
		const dir = mkdtempSync(join(tmpdir(), "seatbelt-"));
		try {
			const engine = new TestEngine(plugins, new AuditTrail(join(dir, "audit.jsonl")), adapter);
			const report = await engine.run(
				"sb-1",
				snippetFixture("flags.ts", `ok("--lean");\nbad("--dangerously-skip-permissions");\n`),
			);
			expect(report.state).toBe("DONE");
			expect(report.findings.length).toBe(1);
			expect(report.findings[0].ruleId).toBe("RT-SC-001");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 30_000);

	test("unknown plugin id fails loudly, never silently", async () => {
		if (!MAY_RUN) return;
		await expect(
			adapter.execute(
				{
					id: "nope",
					title: "nope",
					description: "nope",
					ruleIds: [],
					run: () => [],
				},
				{ runId: "sb-2", fixture: snippetFixture("x", "x"), isCancelled: () => false },
			),
		).rejects.toThrow("not sandbox-runnable");
	});

	test("confinement blocks writes outside the allowed roots", async () => {
		if (!MAY_RUN) return;
		const dir = mkdtempSync(join(tmpdir(), "seatbelt-prof-"));
		// Use the repository cwd as a normally writable path outside this temp sandbox.
		// HOME cannot be used: full verification deliberately redirects it into /private/tmp.
		const probe = join(process.cwd(), `.seatbelt-write-proof-${Date.now()}`);
		try {
			// Writes inside the allowed cwd succeed under the profile.
			const okScript = `exec /usr/bin/touch ${shellQuote(join(dir, "inside-ok"))}`;
			const okWrapped = seatbeltWrap(okScript, dir, false);
			const okProc = Bun.spawn([okWrapped.file, ...okWrapped.args], { stdout: "pipe", stderr: "pipe" });
			expect(await okProc.exited).toBe(0);
			// Writes to the repository cwd are outside this sandbox cwd+tmp roots and must fail.
			const denyScript = `exec /usr/bin/touch ${shellQuote(probe)}`;
			const denyWrapped = seatbeltWrap(denyScript, dir, false);
			const denyProc = Bun.spawn([denyWrapped.file, ...denyWrapped.args], { stdout: "pipe", stderr: "pipe" });
			expect(await denyProc.exited).not.toBe(0);
			expect(existsSync(probe)).toBe(false);
		} finally {
			try {
				rmSync(probe, { force: true });
			} catch {
				// Absent is the expected case.
			}
			rmSync(dir, { recursive: true, force: true });
		}
	}, 30_000);
	test("blue social-engineering checks are sandbox-runnable and produce real hits", async () => {
		const plugins = new PluginRegistry();
		plugins.register(SmsOtpHardeningCheck);
		plugins.register(PhishingPretextCheck);
		expect(sandboxRunnableIds()).toContain(SmsOtpHardeningCheck.id);
		expect(sandboxRunnableIds()).toContain(PhishingPretextCheck.id);

		const fixture = snippetFixture("auth.ts", `console.log("otp", otp);`);
		const ctx = {
			runId: "blue-jail-1",
			fixture,
			isCancelled: () => false,
		} as unknown as PluginContext;
		const hits = await SmsOtpHardeningCheck.run(ctx);
		expect(hits.length).toBe(1);
		expect(hits[0].ruleId).toBe("RT-SC-010");
	});
});
