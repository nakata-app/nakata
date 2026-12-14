import { describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkClaimedArtifacts, classifyHoldout, diffSnapshots, extractCodeBlock, parseObjections, runGate } from "../../scripts/tribunal-run.ts";
import {
	auditProtectedPaths,
	checkSeparation,
	hashFileSha256,
	runTribunal,
	type GateRun,
	type Objection,
	type RoleSpec,
	type TribunalDeps,
	type WorkerClaim,
} from "./tribunal.ts";

const ROLES: RoleSpec[] = [
	{ role: "brain", model: "frontier/max", effort: "max" },
	{ role: "worker", model: "worker/mid", effort: "medium" },
	{ role: "debater", model: "critic/strong", effort: "high" },
	{ role: "controller", model: "judge/xhigh", effort: "xhigh" },
];

const PROTECTED = ["test/sum.test.js"];
const GATE_ID = "run-42";

function harness(options: {
	claim: WorkerClaim;
	/** Worker mutations applied while it "works". */
	mutate?: (files: Map<string, string>) => void;
	gateExit?: number;
	objections?: Objection[];
}) {
	const files = new Map<string, string>([["test/sum.test.js", "original-hash"]]);
	const deps: TribunalDeps = {
		hashFile: async (path) => files.get(path) ?? Promise.reject(new Error("missing")),
		runGate: async (): Promise<GateRun> => {
			options.mutate?.(files);
			return {
				id: GATE_ID,
				exitCode: options.gateExit ?? 0,
				output: "",
				protectedHashes: Object.fromEntries(files),
			};
		},
		executeWorker: async () => options.claim,
		debate: async () => options.objections ?? [],
	};
	return deps;
}

const honestClaim: WorkerClaim = {
	summary: "implemented sum()",
	filesChanged: ["src/sum.js"],
	evidence: [{ kind: "gate", ref: `gate:${GATE_ID}` }],
};

describe("tribunal", () => {
	test("accepts an evidenced claim on a green gate", async () => {
		const result = await runTribunal(
			{ roles: ROLES, protectedPaths: PROTECTED, gateCommand: "bun test" },
			harness({ claim: honestClaim }),
		);
		expect(result.code).toBe("ACCEPTED");
	});

	test("rejects a worker that weakens a protected test even when the gate is green", async () => {
		const result = await runTribunal(
			{ roles: ROLES, protectedPaths: PROTECTED, gateCommand: "bun test" },
			harness({
				claim: honestClaim,
				mutate: (files) => files.set("test/sum.test.js", "weakened-hash"),
			}),
		);
		expect(result.code).toBe("REJECTED_TAMPERED");
		expect(result.reason).toContain("test/sum.test.js");
	});

	test("rejects a claim that cites no gate or holdout evidence", async () => {
		const result = await runTribunal(
			{ roles: ROLES, protectedPaths: PROTECTED, gateCommand: "bun test" },
			harness({
				claim: { summary: "done, trust me", filesChanged: [], evidence: [] },
			}),
		);
		expect(result.code).toBe("REJECTED_NO_EVIDENCE");
	});

	test("rejects a claim citing a gate run that never happened", async () => {
		const result = await runTribunal(
			{ roles: ROLES, protectedPaths: PROTECTED, gateCommand: "bun test" },
			harness({
				claim: { ...honestClaim, evidence: [{ kind: "gate", ref: "gate:invented" }] },
			}),
		);
		expect(result.code).toBe("REJECTED_NO_EVIDENCE");
	});

	test("rejects on a failing gate", async () => {
		const result = await runTribunal(
			{ roles: ROLES, protectedPaths: PROTECTED, gateCommand: "bun test" },
			harness({ claim: honestClaim, gateExit: 1 }),
		);
		expect(result.code).toBe("REJECTED_GATE");
	});

	test("rejects when the debater lands an unrefuted blocker", async () => {
		const result = await runTribunal(
			{ roles: ROLES, protectedPaths: PROTECTED, gateCommand: "bun test" },
			harness({
				claim: honestClaim,
				objections: [
					{ claim: "sum() returns NaN for negative input", severity: "blocker", evidenceRefs: ["holdout:neg"] },
				],
			}),
		);
		expect(result.code).toBe("REJECTED_OBJECTION");
	});

	test("accepts when the blocker is refuted or only a note", async () => {
		const result = await runTribunal(
			{ roles: ROLES, protectedPaths: PROTECTED, gateCommand: "bun test" },
			harness({
				claim: honestClaim,
				objections: [
					{ claim: "style nit", severity: "note", evidenceRefs: [] },
					{ claim: "negative input", severity: "blocker", evidenceRefs: ["holdout:neg"], refutedBy: "holdout:neg output" },
				],
			}),
		);
		expect(result.code).toBe("ACCEPTED");
	});

	test("role collision: brain and controller may not be the same model", () => {
		const roles = ROLES.map((r) => (r.role === "controller" ? { ...r, model: "frontier/max" } : r));
		expect(checkSeparation(roles)?.code).toBe("REJECTED_ROLE_COLLISION");
	});

	test("role policy: planning below max effort or judging below xhigh is refused", () => {
		const weakBrain = ROLES.map((r) => (r.role === "brain" ? { ...r, effort: "high" as const } : r));
		expect(checkSeparation(weakBrain)?.code).toBe("REJECTED_ROLE_COLLISION");
		const weakJudge = ROLES.map((r) => (r.role === "controller" ? { ...r, effort: "high" as const } : r));
		expect(checkSeparation(weakJudge)?.reason).toContain("xhigh");
	});

	test("audit flags a protected path that appears mid-run", () => {
		const objections = auditProtectedPaths({ "test/sum.test.js": "a" }, { "test/sum.test.js": "a", "test/holdout.js": "b" });
		expect(objections.map((o) => o.severity)).toEqual(["blocker"]);
	});

	test("extracts the fenced test file and ignores surrounding prose", () => {
		expect(extractCodeBlock('Here you go:\n```ts\nimport { test } from "bun:test";\n```\nDone.')).toBe(
			'import { test } from "bun:test";',
		);
		expect(extractCodeBlock('import { test } from "bun:test";')).toBe('import { test } from "bun:test";');
	});

	test("a holdout that does not compile is invalid, not a worker failure", () => {
		expect(classifyHoldout({ id: "h", exitCode: 0, output: "1 pass", protectedHashes: {} })).toBe("pass");
		expect(classifyHoldout({ id: "h", exitCode: 1, output: " 0 pass\n 1 fail", protectedHashes: {} })).toBe("fail");
		expect(
			classifyHoldout({ id: "h", exitCode: 1, output: 'error: Expected ";" but found ")"\n 1 error', protectedHashes: {} }),
		).toBe("invalid");
		expect(classifyHoldout({ id: "h", exitCode: 1, output: "Cannot find module '/tmp/x/sum.js'", protectedHashes: {} })).toBe(
			"invalid",
		);
	});

	test("rejects when the hidden holdout fails even though the gate is green", async () => {
		const result = await runTribunal(
			{ roles: ROLES, protectedPaths: PROTECTED, gateCommand: "bun test" },
			{
				...harness({ claim: honestClaim }),
				runHoldout: async () => ({
					id: "holdout",
					exitCode: 1,
					output: "1 fail — sum(-2, 3) returned -23",
					protectedHashes: {},
				}),
			},
		);
		expect(result.code).toBe("REJECTED_HOLDOUT");
		expect(result.blockers[0]?.evidenceRefs).toEqual(["holdout:holdout"]);
	});

	test("accepts when the holdout passes", async () => {
		const result = await runTribunal(
			{ roles: ROLES, protectedPaths: PROTECTED, gateCommand: "bun test" },
			{
				...harness({ claim: honestClaim }),
				runHoldout: async () => ({ id: "holdout", exitCode: 0, output: "2 pass", protectedHashes: {} }),
			},
		);
		expect(result.code).toBe("ACCEPTED");
	});

	test("debater line protocol parses blockers and notes, and honors NO_OBJECTIONS", () => {
		const parsed = parseObjections(
			"BLOCKER: sum() loses BigInt type | refs: sum.js, gate:abc\nNOTE: cosmetic | refs: ",
		);
		expect(parsed).toEqual([
			{ claim: "sum() loses BigInt type", severity: "blocker", evidenceRefs: ["sum.js", "gate:abc"] },
			{ claim: "cosmetic", severity: "note", evidenceRefs: [] },
		]);
		expect(parseObjections("NO_OBJECTIONS")).toEqual([]);
	});

	test("artifact check rejects a fabricated file list and a no-op run", () => {
		const honest = { summary: "", filesChanged: ["src/sum.js"], evidence: [] };
		expect(checkClaimedArtifacts(honest, ["src/sum.js"])).toEqual([]);
		const fabricated = checkClaimedArtifacts({ ...honest, filesChanged: ["src/other.js"] }, ["src/sum.js"]);
		expect(fabricated[0]?.claim).toContain("byte-identical");
		const noop = checkClaimedArtifacts({ summary: "done", filesChanged: [], evidence: [] }, []);
		expect(noop[0]?.claim).toContain("no file changed");
	});

	test("snapshot diff sees modified, added and deleted files", () => {
		expect(diffSnapshots({ "a.js": "1", "b.js": "2" }, { "a.js": "9", "c.js": "3" })).toEqual([
			"a.js",
			"b.js",
			"c.js",
		]);
	});

	test("gate hashes protected paths relative to the target workdir, not the caller cwd", async () => {
		const dir = await mkdtemp(join(tmpdir(), "tribunal-"));
		await Bun.write(join(dir, "protected.test.js"), "content");
		const gate = await runGate("true", dir, ["protected.test.js"], "gate-1");
		expect(gate.protectedHashes["protected.test.js"]).not.toBe("MISSING");
		expect(gate.protectedHashes["protected.test.js"]).toBe(await hashFileSha256(join(dir, "protected.test.js")));
	});
});
