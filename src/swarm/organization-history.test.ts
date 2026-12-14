import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planOrganization } from "./organization-policy.ts";
import {
	appendOrganizationOutcome,
	readOrganizationHistory,
} from "./organization-history.ts";

test("legacy self-reported passes remain diagnostics, not verified learning", () => {
	const cwd = mkdtempSync(join(tmpdir(), "svelka-org-legacy-"));
	try {
		const root = join(cwd, ".svelka", "swarm");
		mkdirSync(root, { recursive: true });
		const row = { topology: "challenge-repair", taskClass: "x", success: true, cost: 1, participants: 1, recognition: true, verification: true };
		writeFileSync(join(root, "organization-history.jsonl"), (JSON.stringify(row) + "\n").repeat(2));
		const prior = readOrganizationHistory(cwd);
		expect(prior).toHaveLength(2);
		expect(prior[0]).toMatchObject({ success: true, recognition: false, verification: false });
		expect(planOrganization({taskCount:3,writeTaskCount:0,uncertainty:.4,risk:.2,taskClass:"x",prior}).topology).toBe("parallel-discovery");
	} finally { rmSync(cwd, { recursive: true, force: true }); }
});

test("history refuses a leaf symlink without changing its target", () => {
	const cwd = mkdtempSync(join(tmpdir(), "svelka-org-symlink-"));
	try {
		const root = join(cwd, ".svelka", "swarm");
		mkdirSync(root, { recursive: true });
		const target = join(cwd, "unrelated.txt");
		writeFileSync(target, "preserve me");
		symlinkSync(target, join(root, "organization-history.jsonl"));
		expect(() => appendOrganizationOutcome(cwd, {
			topology: "direct", taskClass: "x", success: true, cost: 1,
			recognition: true, verification: true,
		})).toThrow("symlink");
		expect(readFileSync(target, "utf8")).toBe("preserve me");
	} finally { rmSync(cwd, { recursive: true, force: true }); }
});

test("history compacts while retaining the latest appended outcome", () => {
	const cwd = mkdtempSync(join(tmpdir(), "svelka-org-compact-"));
	try {
		const root = join(cwd, ".svelka", "swarm");
		mkdirSync(root, { recursive: true });
		const row = { topology: "direct" as const, taskClass: "old", success: true, cost: 1, recognition: false, verification: false };
		writeFileSync(join(root, "organization-history.jsonl"), (JSON.stringify(row) + "\n").repeat(1000));
		appendOrganizationOutcome(cwd, { ...row, taskClass: "latest" });
		const rows = readOrganizationHistory(cwd);
		expect(rows).toHaveLength(500);
		expect(rows.at(-1)?.taskClass).toBe("latest");
		expect(readFileSync(join(root, "organization-history.jsonl"), "utf8").trim().split("\n")).toHaveLength(500);
	} finally { rmSync(cwd, { recursive: true, force: true }); }
});

test("organization outcomes round-trip as bounded project evidence", () => {
	const cwd = mkdtempSync(join(tmpdir(), "svelka-org-history-"));
	appendOrganizationOutcome(cwd, {
		topology: "challenge-repair",
		taskClass: "mixed:high-risk",
		success: true,
		cost: 120,
		recognition: true,
		verification: true,
	});
	expect(readOrganizationHistory(cwd)).toEqual([
		{
			topology: "challenge-repair",
			taskClass: "mixed:high-risk",
			success: true,
			cost: 120,
			recognition: true,
			verification: true,
		},
	]);
});


test("communication evidence round-trips without gaining authority from malformed metrics", () => {
	const cwd = mkdtempSync(join(tmpdir(), "svelka-comm-history-"));
	appendOrganizationOutcome(cwd, {
		topology: "parallel-discovery",
		taskClass: "read:large:normal",
		success: true,
		cost: 200,
		participants: 3,
		taskCount: 6,
		recognition: true,
		verification: true,
		communicationMode: "communicating",
		discoveries: 4,
		novelContributions: 2,
		communicationCostMs: 15,
	});
	const row = readOrganizationHistory(cwd)[0]!;
	expect(row.communicationMode).toBe("communicating");
	expect(row.discoveries).toBe(4);
	expect(row.communicationCostMs).toBe(15);
	expect(() => appendOrganizationOutcome(cwd, {
		...row,
		communicationCostMs: -1,
	})).toThrow("invalid organization outcome");
});
