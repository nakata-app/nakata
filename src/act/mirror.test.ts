import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ActMirror, mapRuntimeOutcome } from "./mirror.ts";
import { ActStore } from "./store.ts";

function fresh(): { home: string; cwd: string } {
	return { home: mkdtempSync(join(tmpdir(), "act-mirror-")), cwd: "/proj/m" };
}

describe("mapRuntimeOutcome — runtime remains authority, no fabricated evidence", () => {
	test("VERIFIED with evidence → verified", () => {
		expect(mapRuntimeOutcome("VERIFIED", ["e"])).toEqual({ outcome: "VERIFIED", evidence: ["e"] });
	});
	test("VERIFIED without evidence → INCONCLUSIVE (never fabricate/crash)", () => {
		expect(mapRuntimeOutcome("VERIFIED", [])).toEqual({ outcome: "INCONCLUSIVE", evidence: [] });
	});
	test("FAILED and BLOCKED → failed", () => {
		expect(mapRuntimeOutcome("FAILED", []).outcome).toBe("FAILED");
		expect(mapRuntimeOutcome("BLOCKED", []).outcome).toBe("FAILED");
	});
	test("INCONCLUSIVE → INCONCLUSIVE", () => {
		expect(mapRuntimeOutcome("INCONCLUSIVE", []).outcome).toBe("INCONCLUSIVE");
	});
});

describe("ActMirror — exactly one Act, best-effort, restart-visible", () => {
	test("open→record→close creates exactly one terminal Act, reopenable from disk", () => {
		const { home, cwd } = fresh();
		const m = new ActMirror({ cwd, home, sessionId: "s1", goal: "fix" });
		const opened = m.open();
		expect(opened).not.toBeNull();
		m.record({ step: 1 });
		m.record({ step: 2 });
		m.close("VERIFIED", ["3 tests pass"]);

		// Restart visibility: fresh store, reopen from disk (not in-memory object).
		const reopened = new ActStore(cwd, home).reopen(m.id!);
		expect(reopened.status).toBe("verified");
		expect(reopened.sessionId).toBe("s1");
		expect(reopened.inputs.goal).toBe("fix");
		expect(reopened.cursor).toBe(4); // open + 2 records + close
		expect(reopened.evidence).toEqual(["3 tests pass"]);
	});

	test("double open is a no-op (one Act per query)", () => {
		const { home, cwd } = fresh();
		const m = new ActMirror({ cwd, home, sessionId: "s", goal: "g" });
		const a = m.open();
		const b = m.open();
		expect(a).not.toBeNull();
		expect(b).toBeNull();
		expect(m.id).toBe(a!.id);
	});

	test("double close cannot rewrite history", () => {
		const { home, cwd } = fresh();
		const m = new ActMirror({ cwd, home, sessionId: "s", goal: "g" });
		m.open();
		m.close("VERIFIED", ["ok"]);
		m.close("FAILED"); // no-op
		const after = new ActStore(cwd, home).reopen(m.id!);
		expect(after.outcome).toBe("VERIFIED");
		expect(after.cursor).toBe(2);
	});

	test("record/close before open are no-ops (no crash, no Act)", () => {
		const { home, cwd } = fresh();
		const m = new ActMirror({ cwd, home, sessionId: "s", goal: "g" });
		m.record({ x: 1 });
		m.close("FAILED");
		expect(m.id).toBeNull();
	});

	test("query-threw path → failed terminal", () => {
		const { home, cwd } = fresh();
		const m = new ActMirror({ cwd, home, sessionId: "s", goal: "g" });
		m.open();
		m.record();
		m.fail_("boom");
		expect(new ActStore(cwd, home).reopen(m.id!).status).toBe("failed");
	});

	test("suspend persists a resumable boundary", () => {
		const { home, cwd } = fresh();
		const m = new ActMirror({ cwd, home, sessionId: "s", goal: "g" });
		m.open();
		m.suspend("await");
		expect(new ActStore(cwd, home).reopen(m.id!).status).toBe("suspended");
	});

	test("FAIL-SAFE: a store error disables the mirror and never throws", () => {
		const { home, cwd } = fresh();
		const errors: string[] = [];
		const m = new ActMirror({
			cwd,
			home,
			sessionId: "s",
			goal: "g",
			onError: (stage) => errors.push(stage),
		});
		m.open();
		// Corrupt the store by making a second mirror open the SAME id path is not
		// possible; instead force a close on a manually-terminated act to trigger
		// an illegal-transition error inside the mirror, proving it is swallowed.
		const store = new ActStore(cwd, home);
		store.close(m.id!, { outcome: "FAILED" }); // externally terminate
        // Now the mirror's own record() will hit an illegal transition:
		expect(() => m.record({ x: 1 })).not.toThrow();
		expect(errors).toContain("record");
		// Mirror disabled: subsequent ops are silent no-ops.
		expect(() => m.close("VERIFIED", ["e"])).not.toThrow();
	});
});
