// Manual verdict source: file-backed, non-blocking, schema-validated. Proves
// headless activation can obtain a verdict without an interactive prompt and
// never deadlocks (timeout + abort bounded).

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readManualVerdictFromEnv, readManualVerdictFromFile } from "./manual-source.ts";
import type { AdvisorCheckpoint } from "./types.ts";
import { VERDICT_CLOSE, VERDICT_OPEN } from "./verdict-schema.ts";

let dir: string;
const cp = (id: string): AdvisorCheckpoint => ({
	id,
	taskId: "t",
	createdAt: new Date().toISOString(),
	goal: "g",
	reason: "final_audit",
});
function fenced(checkpointId: string, verdict = "CONTINUE"): string {
	return `${VERDICT_OPEN}\n${JSON.stringify({
		checkpointId,
		verdict,
		confidence: 0.9,
		summary: "ok",
		findings: [],
	})}\n${VERDICT_CLOSE}`;
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "advisor-manual-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("readManualVerdictFromEnv", () => {
	test("returns undefined when the env var is unset (advisor stays off)", () => {
		delete process.env.SVELKA_ADVISOR_VERDICT_FILE;
		expect(readManualVerdictFromEnv()).toBeUndefined();
	});
});

describe("readManualVerdictFromFile", () => {
	test("resolves a valid fenced verdict already present", async () => {
		const file = join(dir, "v.txt");
		writeFileSync(file, fenced("cp-1", "REVISE"));
		const source = readManualVerdictFromFile(file);
		const v = await source(cp("cp-1"), { timeoutMs: 2000 });
		expect(v.verdict).toBe("REVISE");
	});

	test("resolves when the verdict file appears later", async () => {
		const file = join(dir, "v.txt");
		const source = readManualVerdictFromFile(file);
		setTimeout(() => writeFileSync(file, fenced("cp-1", "CONTINUE")), 200);
		const v = await source(cp("cp-1"), { timeoutMs: 3000 });
		expect(v.verdict).toBe("CONTINUE");
	});

	test("ignores a verdict for a DIFFERENT checkpoint (stale) and times out", async () => {
		const file = join(dir, "v.txt");
		writeFileSync(file, fenced("cp-OTHER"));
		const source = readManualVerdictFromFile(file);
		await expect(source(cp("cp-1"), { timeoutMs: 300 })).rejects.toThrow(/timeout/);
	});

	test("times out without a file (no deadlock)", async () => {
		const source = readManualVerdictFromFile(join(dir, "missing.txt"));
		await expect(source(cp("cp-1"), { timeoutMs: 250 })).rejects.toThrow(/timeout/);
	});

	test("aborts promptly on signal", async () => {
		const source = readManualVerdictFromFile(join(dir, "missing.txt"));
		const ac = new AbortController();
		setTimeout(() => ac.abort(), 100);
		await expect(
			source(cp("cp-1"), { timeoutMs: 5000, signal: ac.signal }),
		).rejects.toThrow(/aborted/);
	});
});
