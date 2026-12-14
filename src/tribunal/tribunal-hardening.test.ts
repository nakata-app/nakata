import { expect, test } from "bun:test";
import { parseArgs, runGate, parseObjections as runnerParse } from "../../scripts/tribunal-run.ts";
import { checkSeparation, type GateRun, MAX_TRIBUNAL_ITEMS, MAX_TRIBUNAL_LINE_BYTES, MAX_TRIBUNAL_MESSAGE_BYTES, type Objection, parseObjections, type RoleSpec, runTribunal, type TribunalConfig, type TribunalDeps, type WorkerClaim } from "./tribunal.ts";

const roles: RoleSpec[] = [
	{ role: "brain", model: "planner", effort: "max" },
	{ role: "worker", model: "actor", effort: "medium" },
	{ role: "controller", model: "judge", effort: "xhigh" },
	{ role: "debater", model: "critic", effort: "high" },
];
const config: TribunalConfig = { roles, protectedPaths: ["test.ts"], gateCommand: "bun test" };
const claim: WorkerClaim = { summary: "done", filesChanged: ["src.ts"], evidence: [{ kind: "gate", ref: "gate:real" }] };
const gate: GateRun = { id: "real", exitCode: 0, output: "1 pass\n", protectedHashes: { "test.ts": "original" } };
function deps(overrides: Partial<TribunalDeps> = {}): TribunalDeps {
	return {
		hashFile: async () => "original",
		executeWorker: async () => structuredClone(claim),
		runGate: async () => structuredClone(gate),
		debate: async () => [],
		...overrides,
	};
}
const blocker: Objection = { claim: "failure", severity: "blocker", evidenceRefs: ["gate:real"] };

test("runner uses strict parser; exact sentinel and canonical CRLF lines work", () => {
	expect(runnerParse).toBe(parseObjections);
	expect(parseObjections("NO_OBJECTIONS\r\n")).toEqual([]);
	expect(parseObjections("BLOCKER: failure | refs: gate:real\r\nNOTE: style | refs: \r\n")).toEqual([blocker, { claim: "style", severity: "note", evidenceRefs: [] }]);
});

for (const value of [
	"", "done", "PASS", "no_objections", "NO_OBJECTIONS extra",
	"NO_OBJECTIONS\nBLOCKER: failure | refs: gate:real",
	"BLOCKER: failure | refs: gate:real\nNO_OBJECTIONS",
	"NOTE: fine | refs: \nunknown", "NOTE: missing delimiter", "BLOCKER: missing | refs: ",
	"NOTE:  | refs: ", "NOTE: hi | refs: a,,b", "NOTE: hi | refs: a,a",
	"NOTE: hi | refs: __proto__", "NOTE: hi | refs: constructor", "NOTE: hi | refs: prototype",
	"NOTE: \u0000hi | refs: x", "NOTE: hi | refs: x\u001b", "NOTE: hi | refs: x\r", "NOTE: hi | refs: x\t",
	"NOTE: same | refs: a\nNOTE: same | refs: b",
	"NOTE: same | refs: a\nBLOCKER: SAME | refs: b",
	"NOTE: a | refs: a\n\nNOTE: b | refs: b",
]) {
	test(`rejects malformed protocol ${JSON.stringify(value)}`, () => {
		expect(() => runnerParse(value)).toThrow();
	});
}

test("line, message, count, and reference count bounds", () => {
	expect(() => parseObjections(`NOTE: ${"x".repeat(MAX_TRIBUNAL_LINE_BYTES)} | refs: x`)).toThrow();
	expect(() => parseObjections("x".repeat(MAX_TRIBUNAL_MESSAGE_BYTES + 1))).toThrow();
	expect(() => parseObjections(Array.from({ length: MAX_TRIBUNAL_ITEMS + 1 }, (_, i) => `NOTE: item${i} | refs: x`).join("\n"))).toThrow();
	expect(() => parseObjections(`NOTE: many | refs: ${Array.from({ length: MAX_TRIBUNAL_ITEMS + 1 }, (_, i) => `r${i}`).join(",")}`)).toThrow();
	expect(parseObjections(Array.from({ length: MAX_TRIBUNAL_ITEMS }, (_, i) => `NOTE: item${i} | refs: x`).join("\n"))).toHaveLength(MAX_TRIBUNAL_ITEMS);
});

test("invalid role definitions fail before invoking worker or gate", async () => {
	for (const invalidRoles of [
		[...roles, roles[0]!],
		roles.map((r) => r.role === "worker" ? { ...r, model: "JUDGE" } : r),
		roles.map((r) => r.role === "worker" ? { ...r, effort: "invalid" } : r),
		roles.map((r) => r.role === "worker" ? { ...r, role: "__proto__" } : r),
		roles.map((r) => r.role === "worker" ? { ...r, model: "judge " } : r),
	] as RoleSpec[][]) {
		let ran = false;
		expect(checkSeparation(invalidRoles)?.code).toBe("REJECTED_ROLE_COLLISION");
		const result = await runTribunal({ ...config, roles: invalidRoles }, deps({ executeWorker: async () => { ran = true; return claim; } }));
		expect(result.code).toBe("REJECTED_ROLE_COLLISION");
		expect(ran).toBe(false);
	}
});

test("malformed or oversized worker claims cannot reach acceptance", async () => {
	const values: unknown[] = [
		null, { ...claim, summary: "bad\u0000" }, { ...claim, summary: "界".repeat(2000) },
		{ ...claim, filesChanged: ["src.ts", "src.ts"] }, { ...claim, filesChanged: Array(MAX_TRIBUNAL_ITEMS + 1).fill("x") },
		{ ...claim, evidence: [{ kind: "PASS", ref: "real" }] },
		{ ...claim, evidence: [claim.evidence[0], claim.evidence[0]] },
		{ ...claim, evidence: [{ kind: "gate", ref: "made-up" }] },
		{ ...claim, filesChanged: [], evidence: [{ kind: "holdout", ref: "invented" }] },
		JSON.parse('{"summary":"x","filesChanged":[],"evidence":[],"__proto__":{}}'),
		{ ...claim, evidence: [{ kind: "gate", ref: "real", constructor: {} }] },
		{ ...claim, filesChanged: ["prototype"] },
		{ ...claim, evidence: Array.from({ length: MAX_TRIBUNAL_ITEMS }, (_, i) => ({kind: "diff", ref: String(i) + "x".repeat(4092)})) },
	];
	for (const value of values) {
		const result = await runTribunal(config, deps({ executeWorker: async () => value as WorkerClaim }));
		expect(result.code).toBe("REJECTED_NO_EVIDENCE");
	}
});

test("nonfinite, fractional, negative, out of range and nonnumeric exit codes fail closed", async () => {
	for (const exitCode of [NaN, Infinity, -Infinity, -1, 0.1, 256, "0", null]) {
		const result = await runTribunal(config, deps({ runGate: async () => ({ ...gate, exitCode } as GateRun) }));
		expect(result.code).toBe("REJECTED_GATE");
		const holdout = await runTribunal(config, deps({ runHoldout: async () => ({ ...gate, exitCode } as GateRun) }));
		expect(holdout.code).toBe("REJECTED_HOLDOUT");
	}
});

test("invalid hashes, protected paths, and output are rejected", async () => {
	for (const protectedHashes of [JSON.parse('{"__proto__":"x"}'), { constructor: "x" }, { "test.ts": NaN }, { "test.ts": "MISSING" }, {}]) {
		const result = await runTribunal(config, deps({ runGate: async () => ({ ...gate, protectedHashes }) }));
		expect(result.code).not.toBe("ACCEPTED");
	}
	for (const output of ["bad\u0000", "x".repeat(MAX_TRIBUNAL_MESSAGE_BYTES + 1)]) {
		expect((await runTribunal(config, deps({ runGate: async () => ({ ...gate, output }) }))).code).toBe("REJECTED_GATE");
	}
	for (const protectedPaths of [["__proto__"], ["test.ts", "test.ts"], Array(MAX_TRIBUNAL_ITEMS + 1).fill("a")]) {
		expect((await runTribunal({ ...config, protectedPaths }, deps())).code).toBe("REJECTED_TAMPERED");
	}
	expect((await runTribunal(config, deps({ hashFile: async () => { throw new Error("missing"); } }))).code).toBe("REJECTED_TAMPERED");
});

test("duplicate, conflicting, malformed and oversized verdict objects are rejected", async () => {
	for (const values of [
		[blocker, blocker], [blocker, { ...blocker, severity: "note" }],
		[{ ...blocker, severity: "PASS" }], [{ ...blocker, refutedBy: " " }],
		[{ ...blocker, evidenceRefs: ["x", "x"] }],
		[{ ...blocker, prototype: {} }],
		Array(MAX_TRIBUNAL_ITEMS + 1).fill(blocker),
		[{ ...blocker, evidenceRefs: Array(MAX_TRIBUNAL_ITEMS + 1).fill("r") }],
		[{ ...blocker, claim: "x\u0000" }],
		[{ ...blocker, evidenceRefs: [Infinity] }],
		[{ ...blocker, evidenceRefs: Array.from({ length: MAX_TRIBUNAL_ITEMS }, (_, i) => String(i) + "x".repeat(4092)) }],
	] as Objection[][]) {
		expect((await runTribunal(config, deps({ debate: async () => values }))).code).toBe("REJECTED_OBJECTION");
	}
	expect((await runTribunal(config, deps({ debate: async () => parseObjections("NO_OBJECTIONS\njunk") }))).code).toBe("REJECTED_OBJECTION");
	expect((await runTribunal(config, deps({ verifyArtifacts: async () => [{ ...blocker, severity: "PASS" } as unknown as Objection] }))).code).toBe("REJECTED_NO_EVIDENCE");
});

test("late protected-path tamper cannot pass; callback argument mutations are isolated", async () => {
	let hash = "original";
	expect((await runTribunal(config, deps({
		hashFile: async () => hash,
		debate: async () => { hash = "changed"; return []; },
	}))).code).toBe("REJECTED_TAMPERED");
	const accepted = await runTribunal(config, deps({ debate: async (c, g) => { c.summary = "altered"; g.exitCode = 1; return []; } }));
	expect(accepted.code).toBe("ACCEPTED");
	expect(accepted.claim.summary).toBe("done");
	expect(accepted.gate.exitCode).toBe(0);
});

test("runner rejects invalid timeout values and oversized real subprocess output", async () => {
	const args = ["--brain", "b", "--worker", "w", "--debater", "d", "--controller", "c"];
	for (const invalid of ["NaN", "Infinity", "-1", "0", "1.5", "600001"]) {
		expect(() => parseArgs([...args, "--model-timeout-ms", invalid])).toThrow();
	}
	await expect(runGate("head -c 600000 /dev/zero", process.cwd(), [], "oversized")).rejects.toThrow(/exceeds limit/);
});
