// Sample plugin used by the core tests: a PURE static check for
// hardcoded secrets in fixture text. No execution, no network, no writes.

import { describe, expect, test } from "bun:test";
import type { PluginContext, SecurityTestPlugin } from "./plugins.ts";
import { snippetFixture } from "./fixtures.ts";
import type { RawHit } from "./types.ts";

const SECRET_RE =
	/\b(api[_-]?key|secret|password|token)\b\s*[:=]\s*["'][^"']{4,}["']/gi;

function scanSecrets(prefix: string, ctx: PluginContext): RawHit[] {
	const hits: RawHit[] = [];
	const lines = ctx.fixture.content.split("\n");
	for (const [index, line] of lines.entries()) {
		SECRET_RE.lastIndex = 0;
		if (SECRET_RE.test(line)) {
			hits.push({
				ruleId: "RT-SECRET-001",
				title: "Hardcoded secret",
				summary: `${prefix}: possible hardcoded secret on line ${index + 1}`,
				path: ctx.fixture.ref,
				startLine: index + 1,
				evidence: line.trim().slice(0, 200),
				remediation: "Move the secret to an env var or secret store.",
				severity: "high",
				confidence: "medium",
			});
		}
		if (ctx.isCancelled()) break;
	}
	return hits;
}

/** First independent source for rule RT-SECRET-001. */
export const SecretPatternPlugin: SecurityTestPlugin = {
	id: "secret-pattern",
	title: "Hardcoded secret pattern scan",
	description: "Regex scan for assigned secret literals in fixture text.",
	ruleIds: ["RT-SECRET-001"],
	run: (ctx) => scanSecrets("pattern", ctx),
};

/** Second independent source for the same rule (cross-check partner). */
export const SecretConfirmPlugin: SecurityTestPlugin = {
	id: "secret-confirm",
	title: "Hardcoded secret confirmation scan",
	description: "Independent re-scan confirming RT-SECRET-001 hits.",
	ruleIds: ["RT-SECRET-001"],
	run: (ctx) => scanSecrets("confirm", ctx),
};

/** A plugin that never resolves before the engine budget expires. */
export const SlowPlugin: SecurityTestPlugin = {
	id: "slow",
	title: "Slow plugin",
	description: "Test-only plugin that always times out.",
	ruleIds: ["RT-SLOW-001"],
	run: () => new Promise<RawHit[]>(() => {}),
};

function ctxFor(content: string): PluginContext {
	return { runId: "t", fixture: snippetFixture("sample", content), isCancelled: () => false };
}

describe("secret plugins", () => {
	test("pattern plugin flags an assigned secret literal", async () => {
		const hits = await SecretPatternPlugin.run(ctxFor(`const password = "hunter2-hunter2";`));
		expect(hits.length).toBe(1);
		expect(hits[0].ruleId).toBe("RT-SECRET-001");
		expect(hits[0].startLine).toBe(1);
	});

	test("env-var reference is clean", async () => {
		const hits = await SecretPatternPlugin.run(ctxFor(`const key = process.env.API_KEY;`));
		expect(hits).toEqual([]);
	});

	test("both plugins agree on rule and location", async () => {
		const content = `token: 'abc12345'`;
		const a = await SecretPatternPlugin.run(ctxFor(content));
		const b = await SecretConfirmPlugin.run(ctxFor(content));
		expect(a.length).toBe(1);
		expect(b.length).toBe(1);
		expect(a[0].ruleId).toBe(b[0].ruleId);
		expect(a[0].startLine).toBe(b[0].startLine);
	});
});
