// Darwin rules → learned-guidance injection tests.
//
// `scripts/svelka-darwin.ts` writes approved/pinned rules to
// `<home>/.svelka/darwin/rules.json` and DARWIN.md calls the missing prompt
// integration "the first winner". These tests prove the loop closes: approved
// and pinned rules reach the learned-guidance section, candidates and archived
// rules stay out, and a missing/corrupt store never blocks a run.

import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { darwinRulesForInjection } from "./darwin-rules.ts";
import { learnedGuidanceSection } from "./integration.ts";

const homes: string[] = [];

afterEach(() => {
	for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function home(): string {
	const value = mkdtempSync(join(tmpdir(), "svelka-darwin-rules-"));
	homes.push(value);
	return value;
}

interface SeedRule {
	id: string;
	text: string;
	state: "candidate" | "approved" | "archived";
	pinned?: boolean;
}

function seedRules(h: string, rules: SeedRule[]): void {
	const now = new Date().toISOString();
	const path = join(h, ".svelka", "darwin", "rules.json");
	mkdirSync(join(h, ".svelka", "darwin"), { recursive: true });
	writeFileSync(
		path,
		JSON.stringify(
			{
				rules: rules.map((r) => ({
					id: r.id,
					text: r.text,
					evidence: { n: 12, hotfixRate: 0.59, medianTTFF: 2.5 },
					state: r.state,
					pinned: r.pinned ?? false,
					createdAt: now,
					updatedAt: now,
				})),
			},
			null,
			2,
		) + "\n",
		{ mode: 0o600 },
	);
}

test("darwinRulesForInjection returns only approved or pinned rules", () => {
	const h = home();
	seedRules(h, [
		{ id: "r-approved", text: "Kucuk commit at: 6+ dosyali commit %59 fix yiyor.", state: "approved" },
		{ id: "r-pinned", text: "src/agent en kirilgan bolge, degisikligi izole et.", state: "candidate", pinned: true },
		{ id: "r-candidate", text: "Aday kural henüz onayli degil.", state: "candidate" },
		{ id: "r-archived", text: "Arsivlenmis kural prompt'a dusmemeli.", state: "archived" },
	]);
	const injected = darwinRulesForInjection(h);
	expect(injected).toHaveLength(2);
	expect(injected).toContain("Kucuk commit at: 6+ dosyali commit %59 fix yiyor.");
	expect(injected).toContain("src/agent en kirilgan bolge, degisikligi izole et.");
	expect(injected).not.toContain("Aday kural henüz onayli degil.");
	expect(injected).not.toContain("Arsivlenmis kural prompt'a dusmemeli.");
});

test("learnedGuidanceSection injects approved Darwin rules into the prompt", () => {
	const h = home();
	seedRules(h, [
		{ id: "r-1", text: "Kucuk commit at: 6+ dosyali commit %59 fix yiyor.", state: "approved" },
		{ id: "r-2", text: "src/agent en kirilgan bolge, degisikligi izole et.", state: "approved" },
	]);
	const section = learnedGuidanceSection(h);
	expect(section).toContain("# Learned guidance");
	expect(section).toContain("- Kucuk commit at: 6+ dosyali commit %59 fix yiyor.");
	expect(section).toContain("- src/agent en kirilgan bolge, degisikligi izole et.");
});

test("Darwin store alone still produces the guidance section", () => {
	// No guardrails, no accepted proposals: the Darwin store is a standalone
	// third source, not a dependency of the other two.
	const h = home();
	seedRules(h, [{ id: "r-only", text: "Tek kural yeter.", state: "approved" }]);
	expect(learnedGuidanceSection(h)).toContain("- Tek kural yeter.");
});

test("missing Darwin store contributes nothing and never throws", () => {
	const h = home();
	expect(darwinRulesForInjection(h)).toEqual([]);
	expect(learnedGuidanceSection(h)).toBe("");
});

test("corrupt Darwin store is ignored instead of blocking the run", () => {
	const h = home();
	const path = join(h, ".svelka", "darwin", "rules.json");
	mkdirSync(join(h, ".svelka", "darwin"), { recursive: true });
	writeFileSync(path, "{ not valid json", { mode: 0o600 });
	expect(darwinRulesForInjection(h)).toEqual([]);
	// learnedGuidanceSection swallows the store error: advisory learning data
	// must never block a request.
	expect(learnedGuidanceSection(h)).toBe("");
});

test("Darwin rules merge with other learned sources without duplicates", () => {
	const h = home();
	const shared = "Ortak kural metni iki kaynakta da olabilir.";
	seedRules(h, [
		{ id: "r-dup", text: shared, state: "approved" },
		{ id: "r-extra", text: "Darwin'a ozel kural.", state: "approved" },
	]);
	const appliedRoot = join(h, ".svelka", "meta-improvement");
	mkdirSync(appliedRoot, { recursive: true });
	writeFileSync(
		join(appliedRoot, "applied.json"),
		JSON.stringify(
			[
				{
					id: "proposal-1",
					createdAt: new Date().toISOString(),
					domain: "workflow",
					status: "accepted",
					description: "shared",
					triggerPattern: "pattern",
					evidenceEpisodeIds: ["a", "b"],
					confidence: 0.9,
					improvement: { type: "modify_workflow", target: "SVELKA.md", content: shared },
					validated: true,
				},
			],
			null,
			2,
		) + "\n",
		{ mode: 0o600 },
	);
	const section = learnedGuidanceSection(h);
	expect(section).toContain(`- ${shared}`);
	expect(section).toContain("- Darwin'a ozel kural.");
	// The shared text appears exactly once: dedup protects the prompt budget.
	expect(section.split(`- ${shared}`).length - 1).toBe(1);
});