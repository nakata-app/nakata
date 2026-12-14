import { describe, expect, test } from "bun:test";
import { canTransition, resolveCloseTarget, type ActOperation } from "./transitions.ts";
import { type ActStatus } from "./types.ts";

const STATUSES: ActStatus[] = ["running", "suspended", "verified", "failed", "cancelled"];
const OPS: ActOperation[] = ["record", "suspend", "resume", "close", "cancel"];
const TERMINAL: ActStatus[] = ["verified", "failed", "cancelled"];

describe("transition authority — exhaustive matrix", () => {
	test("no operation escapes a terminal status", () => {
		for (const from of TERMINAL) {
			for (const op of OPS) {
				const closeTo = op === "close" ? ("failed" as ActStatus) : undefined;
				const r = canTransition(from, op, closeTo);
				expect(r.ok).toBe(false);
			}
		}
	});

	test("running: record→running, suspend→suspended, cancel→cancelled, close→terminal", () => {
		expect(canTransition("running", "record")).toEqual({ ok: true, next: "running" });
		expect(canTransition("running", "suspend")).toEqual({ ok: true, next: "suspended" });
		expect(canTransition("running", "cancel")).toEqual({ ok: true, next: "cancelled" });
		expect(canTransition("running", "close", "verified")).toEqual({ ok: true, next: "verified" });
		expect(canTransition("running", "close", "failed")).toEqual({ ok: true, next: "failed" });
		// resume is illegal on a running act
		expect(canTransition("running", "resume").ok).toBe(false);
	});

	test("suspended: resume→running, cancel→cancelled, close→terminal; record illegal", () => {
		expect(canTransition("suspended", "resume")).toEqual({ ok: true, next: "running" });
		expect(canTransition("suspended", "cancel")).toEqual({ ok: true, next: "cancelled" });
		expect(canTransition("suspended", "close", "failed")).toEqual({ ok: true, next: "failed" });
		expect(canTransition("suspended", "record").ok).toBe(false);
		expect(canTransition("suspended", "suspend").ok).toBe(false);
	});

	test("close without a resolved target is rejected", () => {
		expect(canTransition("running", "close").ok).toBe(false);
	});

	// Snapshot the FULL legality matrix so any accidental widening fails the test.
	test("full legality snapshot (every from×op)", () => {
		const legal: string[] = [];
		for (const from of STATUSES) {
			for (const op of OPS) {
				const closeTo = op === "close" ? ("verified" as ActStatus) : undefined;
				if (canTransition(from, op, closeTo).ok) legal.push(`${from}:${op}`);
			}
		}
		expect(legal.sort()).toEqual(
			[
				"running:record",
				"running:suspend",
				"running:cancel",
				"running:close",
				"suspended:resume",
				"suspended:cancel",
				"suspended:close",
			].sort(),
		);
	});
});

describe("resolveCloseTarget — VERIFIED requires evidence", () => {
	test("VERIFIED with evidence → verified", () => {
		expect(resolveCloseTarget({ outcome: "VERIFIED", evidence: ["t"] })).toEqual({
			ok: true,
			status: "verified",
		});
	});
	test("VERIFIED without evidence → rejected", () => {
		expect(resolveCloseTarget({ outcome: "VERIFIED" }).ok).toBe(false);
		expect(resolveCloseTarget({ outcome: "VERIFIED", evidence: [] }).ok).toBe(false);
	});
	test("FAILED / INCONCLUSIVE → failed (no evidence needed)", () => {
		expect(resolveCloseTarget({ outcome: "FAILED" })).toEqual({ ok: true, status: "failed" });
		expect(resolveCloseTarget({ outcome: "INCONCLUSIVE" })).toEqual({ ok: true, status: "failed" });
	});
});
