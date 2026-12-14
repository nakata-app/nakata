import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	saveContinuation,
	loadContinuation,
	clearContinuation,
	isContinuationOrphaned,
	type AutonomousContinuationRecord,
} from "./persistence.ts";
import { writeFileSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";

const HOME = mkdtempSync(join(tmpdir(), "svelka-cont-home-"));
const CWD = "/some/project/cwd";

// M5: the record now carries ONLY loop policy/mechanics (iterations + pid).
// Execution truth (goal/status/outcome/start) lives on the Act, not here.
const rec = (over: Partial<AutonomousContinuationRecord> = {}): AutonomousContinuationRecord => ({
	iterations: 3,
	pid: process.pid,
	...over,
});

describe("continuation persistence — loop policy only (M5)", () => {
	test("save then load round-trips iterations + pid (no completion truth)", () => {
		saveContinuation(CWD, rec(), HOME);
		const loaded = loadContinuation(CWD, HOME);
		expect(loaded).not.toBeNull();
		expect(loaded?.iterations).toBe(3);
		expect(loaded?.pid).toBe(process.pid);
		// No completion/goal/status field exists on the record anymore.
		expect((loaded as unknown as Record<string, unknown>).goal).toBeUndefined();
		expect((loaded as unknown as Record<string, unknown>).active).toBeUndefined();
	});

	test("backward compat: an OLD record with active/goal/startedAt still loads (extras dropped)", () => {
		const key = createHash("sha256").update(CWD).digest("base64url").slice(0, 32);
		const dir = join(HOME, ".svelka", "projects", key);
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "continuation.json"),
			JSON.stringify({ active: true, goal: "old goal", iterations: 7, startedAt: 123, pid: 999 }),
		);
		const loaded = loadContinuation(CWD, HOME);
		expect(loaded?.iterations).toBe(7); // policy survives
		expect(loaded?.pid).toBe(999);
		expect((loaded as unknown as Record<string, unknown>).goal).toBeUndefined(); // extra dropped
		clearContinuation(CWD, HOME);
	});

	test("clear removes the record (no half-resumed state after stop)", () => {
		saveContinuation(CWD, rec(), HOME);
		clearContinuation(CWD, HOME);
		expect(loadContinuation(CWD, HOME)).toBeNull();
	});

	test("missing record → null", () => {
		expect(loadContinuation("/never/saved", HOME)).toBeNull();
	});

	test("iteration count survives restart (cap is honored across restarts)", () => {
		saveContinuation(CWD, rec({ iterations: 199 }), HOME);
		expect(loadContinuation(CWD, HOME)?.iterations).toBe(199);
		clearContinuation(CWD, HOME);
	});

	test("a live-PID record is not orphaned", () => {
		expect(isContinuationOrphaned(rec({ pid: process.pid }))).toBe(false);
	});

	test("a dead-PID record is orphaned (watchdog/continuation can reconcile)", () => {
		// PID 1 is init/launchd (alive) — use a very high unlikely PID instead.
		expect(isContinuationOrphaned(rec({ pid: 2_147_480_000 }))).toBe(true);
		expect(isContinuationOrphaned(rec({ pid: 0 }))).toBe(true);
	});
});
