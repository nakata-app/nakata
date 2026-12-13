import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { processUserMessage } from "./orchestrator.ts";
import { explainInstruction } from "./index.ts";
import { newTaskState } from "./state.ts";
import { recordAttempt, resolveRevert, diffSnapshots, type RepoSnapshot } from "./execution.ts";

// Isolated HOME so the JSON provider writes to a throwaway ~/.svelka.
let home: string;
let prevHome: string | undefined;
beforeEach(() => {
	prevHome = process.env.HOME;
	home = mkdtempSync(join(tmpdir(), "ic-home-"));
	process.env.HOME = home;
});
afterEach(() => {
	if (prevHome) process.env.HOME = prevHome;
	rmSync(home, { recursive: true, force: true });
});

const cwd = "/tmp/ic-nonrepo-fixture";

describe("integration — multi-turn session (§56)", () => {
	test("constraints persist, success is protected, state survives reload", async () => {
		// Turn 1: task + persistent UI constraint.
		await processUserMessage(cwd, "login redirect bozuk düzelt ui'a dokunma", { skipRepoContext: true });
		// Turn 2: alternative approach.
		await processUserMessage(cwd, "olmadı", { skipRepoContext: true });
		// Turn 3: no dependencies.
		await processUserMessage(cwd, "dependency ekleme", { skipRepoContext: true });
		// Turn 4: protect loading, narrow scope.
		await processUserMessage(cwd, "tamam loading düzeldi bunu koru", { skipRepoContext: true });

		// Fresh call reads persisted state from disk (simulated restart).
		const r = await processUserMessage(cwd, "durum", { skipRepoContext: true });
		const cons = r.state.constraints.filter((c) => !c.supersededBy).map((c) => c.value);
		expect(cons).toContain("Do not modify the UI");
		expect(cons).toContain("Do not add new dependencies");
		expect(r.state.protectedBehavior.filter((p) => !p.supersededBy).length).toBeGreaterThan(0);

		// "durum" is a status question → NONE → conversational passthrough: the
		// raw text reaches the model as-is (never authorizes work), while the
		// persisted task state above still carries the constraints.
		expect(r.conversational).toBe(true);
		expect(r.authorizesWork).toBe(false);
		expect(r.compiledInstruction).toBe("durum");
	});

	test("a TASK turn still surfaces persisted constraints in the compiled instruction (§19)", async () => {
		await processUserMessage(cwd, "login redirect bozuk düzelt ui'a dokunma", { skipRepoContext: true });
		const r = await processUserMessage(cwd, "devam et", { skipRepoContext: true });
		expect(r.authorizesWork).toBe(true);
		expect(r.compiledInstruction).toContain("Do not modify the UI");
		expect(r.compiledInstruction).toContain("CURRENT USER REQUEST");
	});

	test("raw user input is preserved verbatim in the compiled prompt (§65)", async () => {
		const msg = "sadece şu bugı çöz başka şeye dokunma";
		const r = await processUserMessage(cwd, msg, { skipRepoContext: true });
		expect(r.compiledInstruction).toContain(msg);
		expect(r.rawMessage.text).toBe(msg);
	});

	test("result exposes the delta so --explain-instruction can render it (§30)", async () => {
		const r = await processUserMessage(cwd, "login düzelt ui'a dokunma", { skipRepoContext: true });
		// The developer explain view is a pure function of (state, delta, compiled).
		// No slash command is involved; this is what --explain-instruction prints.
		const explained = explainInstruction(r.state, r.delta, r.compiledInstruction);
		expect(explained).toContain("Persistent constraints:");
		expect(explained).toContain("Do not modify the UI");
		expect(explained).toContain("Compiled execution instruction:");
	});

	test("never throws; a total failure still returns the raw input (§51)", async () => {
		const boom = async () => {
			throw new Error("provider down");
		};
		const r = await processUserMessage(cwd, "auth flowu bozmuşsun geri dön", {
			complete: boom,
			skipRepoContext: true,
		});
		// Model failure degrades to deterministic, not error-fallback; either way
		// the instruction is non-empty and contains the user's words.
		expect(r.compiledInstruction.length).toBeGreaterThan(0);
		expect(r.compiledInstruction).toContain("auth flowu bozmuşsun geri dön");
	});
});

describe("revert safety (§40, §41)", () => {
	function snap(head: string | null, dirty: string[]): RepoSnapshot {
		return { head, dirtyFiles: dirty, captured: head !== null };
	}

	test("diffSnapshots separates agent-owned from pre-existing (mixed) files", () => {
		const before = snap("abc", ["src/user-edit.ts"]);
		const after = snap("abc", ["src/user-edit.ts", "src/auth.ts"]);
		const d = diffSnapshots(before, after);
		expect(d.agentOwned).toEqual(["src/auth.ts"]);
		expect(d.mixed).toEqual(["src/user-edit.ts"]);
	});

	test("resolveRevert only whole-file restores files this attempt introduced", () => {
		let s = newTaskState("fix auth");
		// Attempt 1 touched session.ts.
		s = recordAttempt({
			state: s,
			goal: "fix",
			approach: "retry wrapper",
			before: snap("h0", []),
			after: snap("h0", ["src/session.ts"]),
			result: "FAILED",
		}).state;
		// Attempt 2 touched session.ts again PLUS auth.ts.
		const rec = recordAttempt({
			state: s,
			goal: "fix",
			approach: "root cause",
			before: snap("h0", ["src/session.ts"]),
			after: snap("h0", ["src/session.ts", "src/auth.ts"]),
			result: "SUCCESS",
		});
		s = rec.state;
		const rv = resolveRevert(s, rec.attempt.attemptId);
		// auth.ts is new to attempt 2 → safe to restore; session.ts appeared in an
		// earlier attempt → must be patch-level, never whole-file wiped (§41).
		expect(rv.safeToRestore).toContain("src/auth.ts");
		expect(rv.needsPatchLevel).toContain("src/session.ts");
	});

	test("failed attempts seed failed-approach memory (§12)", () => {
		let s = newTaskState("fix");
		s = recordAttempt({
			state: s,
			goal: "fix",
			approach: "add a retry around refreshToken()",
			before: snap("h0", []),
			after: snap("h0", ["src/auth/session.ts"]),
			result: "FAILED",
		}).state;
		expect(s.failedApproaches.some((f) => /retry/i.test(f.value))).toBe(true);
	});
});
