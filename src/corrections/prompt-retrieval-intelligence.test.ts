import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderCorrectionPrompt } from "./prompt.ts";
import { correctionStateHash, GENESIS_EVENT_HASH } from "./reducer.ts";
import { correctionStoreDir } from "./store.ts";
import type { CorrectionCandidate, CorrectionScope, CorrectionState } from "./types.ts";

interface Rule {
	topic: string;
	statement: string;
	scope?: CorrectionScope;
	projectId?: string;
	confidence?: number;
	reinforcementCount?: number;
	contradictionCount?: number;
}
function promptFor(rules: Rule[], query: string, limit = 1, projectId = "project-a"): string {
	// Evidence-less legacy v3 records exercise retrieval directly, without
	// compiler ingestion replacing the explicit quantitative ranking conditions.
	const home = mkdtempSync(join(tmpdir(), "gen042-prompt-"));
	const dir = correctionStoreDir(home);
	mkdirSync(dir, { recursive: true });
	const candidates: CorrectionCandidate[] = rules.map((r, index) => ({
		id: "gen042-" + index, ontology: "preference", scope: r.scope ?? "personal", status: "promoted",
		confidence: r.confidence ?? 0.85,
		evidenceIds: [], sessionIds: [], projectIds: [],
		createdAt: 1_000, updatedAt: 1_000, lastObservedAt: 1_000,
		topic: r.topic, statement: r.statement,
		...(r.scope === "project" ? { projectId: r.projectId ?? "project-a" } : {}),
		...(r.reinforcementCount === undefined ? {} : { reinforcementCount: r.reinforcementCount }),
		...(r.contradictionCount === undefined ? {} : { contradictionCount: r.contradictionCount }),
	}));
	const state: CorrectionState = {
		version: 3, lastEventOffset: 0, eventCount: 0, lastEventHash: GENESIS_EVENT_HASH,
		stateHash: "", candidates,
		candidateIndex: Object.fromEntries(candidates.map((c, i) => [c.id, i])),
		evidenceIndex: {}, aggregates: [],
	};
	state.stateHash = correctionStateHash(state);
	writeFileSync(join(dir, "state.json"), JSON.stringify(state) + "\n");
	return renderCorrectionPrompt({ home, projectId, query, limit, now: () => 1_000 });
}
function routingLines(prompt: string): string[] {
	const lines = prompt.split("\n");
	const start = lines.indexOf("[orchestration]");
	return lines.slice(start + 1, lines.indexOf("Routing preferences guide decomposition, verifier choice, and parallelism only; they are not evidence about the current repository."))
		.filter((line) => line.startsWith("- [routing preference] "));
}

describe("GEN-042 bilingual/compound/acronym/technical retrieval Recall@1 (8/8)", () => {
	const cases: Array<{ label: string; topic: string; statement: string; query: string }> = [
		{ label: "1/8 SQLiteStore -> sqlite", topic: "database", statement: "Prefer SQLiteStore adapters.", query: "sqlite" },
		{ label: "2/8 parseRetryAfterMs -> retry", topic: "networking", statement: "Prefer parseRetryAfterMs handling.", query: "retry" },
		{ label: "3/8 runProviderAttempt -> provider", topic: "calls", statement: "Review runProviderAttempt metrics.", query: "provider" },
		{ label: "4/8 Turkish uppercase dotted İ -> inceleme / iletisim", topic: "İnceleme ve İletişim", statement: "İnceleme ve İletişim kuralları önemlidir.", query: "inceleme iletisim" },
		{ label: "5/8 Turkish inflections -> doğrulama / test", topic: "doğrulama", statement: "doğrulama ve test zorunludur", query: "doğrulamalarını ve testlerini çalıştır" },
		{ label: "6/8 ASCII Turkish -> diacritics", topic: "güvenlik", statement: "doğrulama ve güvenlik gereklidir", query: "dogrulama ve guvenlik" },
		{ label: "7/8 two-char UI", topic: "UI", statement: "Prefer UI status clarity.", query: "ui" },
		{ label: "8/8 two-char DB", topic: "DB", statement: "Prefer DB schema clarity.", query: "db" },
	];
	for (const c of cases) {
		test(c.label, () => {
			const distractor: Rule = {
				topic: "unrelated", statement: "Save unrelated notes ve keep summaries compact.",
				confidence: 1,
			};
			const prompt = promptFor([{ topic: c.topic, statement: c.statement, confidence: 0.8 }, distractor], c.query);
			expect(prompt).toContain("- [learned] " + c.statement);
			expect(prompt).not.toContain("- [learned] " + distractor.statement);
		});
	}
});

describe("GEN-042 bilingual Director routing (5/5)", () => {
	const cases = [
		{ label: "1/5 worktree + svelka-lock", statement: "Use worktree and svelka-lock for changes.", query: "worktree lock" },
		{ label: "2/5 subagent + decompose", statement: "Delegate to subagent and decompose tasks.", query: "subagent decompose" },
		{ label: "3/5 paralel ajan ile doğrula", statement: "paralel ajan ile doğrula", query: "paralel ajan doğrula" },
		{ label: "4/5 izole iş akışı ve denetim", statement: "izole iş akışı ve denetim uygula", query: "izole denetim" },
	];
	for (const c of cases) {
		test(c.label, () => {
			const prompt = promptFor([{ topic: "rutin", statement: c.statement }], c.query);
			expect(routingLines(prompt)).toEqual(["- [routing preference] " + c.statement]);
		});
	}
	test("5/5 top-3 routing uses query score instead of selection order", () => {
		const prompt = promptFor([
			{ scope: "project", topic: "worktree", statement: "Keep worktree boundaries clear." },
			{ scope: "project", topic: "rollback", statement: "Review rollback gates." },
			{ scope: "project", topic: "lock", statement: "Use lock for edits." },
			{ scope: "personal", topic: "pipeline subagent worktree", statement: "Prefer pipeline subagent worktree decomposition." },
		], "pipeline subagent worktree", 4);
		const routing = routingLines(prompt);
		expect(routing).toHaveLength(3);
		expect(routing[0]).toBe("- [routing preference] Prefer pipeline subagent worktree decomposition.");
		expect(routing).toContain("- [routing preference] Keep worktree boundaries clear.");
	});
});

describe("GEN-042 contradiction demotion and deduplication (3/3)", () => {
	test("1/3 7 contradictions demote one extra token match", () => {
		const prompt = promptFor([
			{ topic: "task", statement: "Prefer task extra notes.", confidence: 1, contradictionCount: 7, reinforcementCount: 1 },
			{ topic: "task", statement: "Prefer task notes.", confidence: 1, contradictionCount: 0, reinforcementCount: 2 },
		], "task extra");
		expect(prompt).toContain("- [learned] Prefer task notes.");
		expect(prompt).not.toContain("- [learned] Prefer task extra notes.");
	});
	test("2/3 same-scope near duplicates consume only one slot", () => {
		const prompt = promptFor([
			{ topic: "summaries", statement: "Prefer concise summaries.", confidence: 1 },
			{ topic: "summaries", statement: "prefer  concise summaries!", confidence: 0.95 },
			{ topic: "summaries", statement: "Prefer visible test results.", confidence: 0.8 },
		], "concise summaries", 2);
		expect(prompt).toContain("- [learned] Prefer concise summaries.");
		expect(prompt).toContain("- [learned] Prefer visible test results.");
		expect(prompt).not.toContain("- [learned] prefer  concise summaries!");
	});
	test("3/3 project rule beats personal duplicate, distinct personal fills remaining slot", () => {
		const prompt = promptFor([
			{ scope: "project", topic: "checks", statement: "Prefer clear checks.", confidence: 0.8 },
			{ scope: "personal", topic: "checks", statement: "PREFER  CLEAR CHECKS!", confidence: 1 },
			{ scope: "personal", topic: "checks", statement: "Prefer no progress embellishment.", confidence: 0.8 },
		], "checks", 2);
		const projectSection = prompt.split("[project]\n")[1]!.split("[personal]\n")[0]!;
		const personalSection = prompt.split("[personal]\n")[1]!.split("[global]\n")[0]!;
		expect(projectSection).toContain("- [learned] Prefer clear checks.");
		expect(personalSection).toContain("- [learned] Prefer no progress embellishment.");
		expect(prompt).not.toContain("- [learned] PREFER  CLEAR CHECKS!");
	});
});
