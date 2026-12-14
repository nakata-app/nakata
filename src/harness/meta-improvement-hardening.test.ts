import { afterEach, expect, test } from "bun:test";
import {
	existsSync,
	mkdtempSync,
	mkdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EpisodeOutcome } from "../evolution/types.ts";
import {
	acceptProposal,
	generateProposals,
	recordEpisode,
	rejectProposal,
	type ImprovementProposal,
} from "./meta-improvement.ts";

const homes: string[] = [];

afterEach(() => {
	for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function home(): string {
	const value = mkdtempSync(join(tmpdir(), "svelka-meta-hardening-"));
	homes.push(value);
	return value;
}

function failedEpisode(id: string): EpisodeOutcome {
	return {
		version: 1,
		episodeId: id,
		sessionId: "session",
		repository: { cwdDigest: "repo", initialHead: "head", attestation: "git:head" },
		hashes: { model: "m", prompt: "p", toolSchema: "t" },
		toolTrace: [{
			sequence: 1,
			name: "Edit",
			inputHash: "i",
			resultHash: "r",
			isError: true,
			durationMs: 1,
		}],
		workspace: { beforeHash: "a", afterHash: "a" },
		mutations: [],
		checks: [],
		stopReason: "tool failed",
		durationMs: 1,
		tokens: { input: 1, output: 1 },
		costUsd: 0,
		outcome: "FAILED",
		startedAt: "2026-01-01T00:00:00.000Z",
		finishedAt: "2026-01-01T00:00:01.000Z",
	};
}

function metaRoot(h: string): string {
	return join(h, ".svelka", "meta-improvement");
}

test("recordEpisode is idempotent, so one replay cannot manufacture three evidence points", () => {
	const h = home();
	const episode = failedEpisode("same-episode");
	recordEpisode(episode, h);
	recordEpisode(episode, h);
	recordEpisode(episode, h);

	const lines = readFileSync(join(metaRoot(h), "episodes.jsonl"), "utf8")
		.trim()
		.split("\n");
	expect(lines).toHaveLength(1);
	expect(generateProposals(h)).toEqual([]);
});

test("proposal generation is idempotent for a recurring pattern", () => {
	const h = home();
	for (const id of ["ep-1", "ep-2", "ep-3", "ep-4", "ep-5", "ep-6"]) {
		recordEpisode(failedEpisode(id), h);
	}

	const first = generateProposals(h);
	const second = generateProposals(h);
	expect(first.length).toBeGreaterThan(0);
	expect(second).toEqual([]);

	const proposals = JSON.parse(
		readFileSync(join(metaRoot(h), "proposals.json"), "utf8"),
	) as ImprovementProposal[];
	expect(proposals).toHaveLength(first.length);
	expect(new Set(proposals.map((proposal) => proposal.triggerPattern)).size).toBe(
		proposals.length,
	);
});

test("acceptProposal fails closed until validation and is idempotent after validation", () => {
	const h = home();
	for (const id of ["ep-a", "ep-b", "ep-c", "ep-d", "ep-e", "ep-f"]) {
		recordEpisode(failedEpisode(id), h);
	}
	const [proposal] = generateProposals(h);
	expect(proposal).toBeDefined();
	expect(proposal!.validated).toBe(false);
	expect(acceptProposal(proposal!.id, h)).toBe(false);

	const root = metaRoot(h);
	const proposalPath = join(root, "proposals.json");
	const proposals = JSON.parse(readFileSync(proposalPath, "utf8")) as ImprovementProposal[];
	proposals[0]!.validated = true;
	proposals[0]!.status = "validated";
	writeFileSync(proposalPath, JSON.stringify(proposals, null, 2) + "\n", { mode: 0o600 });

	expect(acceptProposal(proposal!.id, h)).toBe(true);
	expect(acceptProposal(proposal!.id, h)).toBe(true);
	const applied = JSON.parse(
		readFileSync(join(root, "applied.json"), "utf8"),
	) as ImprovementProposal[];
	expect(applied).toHaveLength(1);
	expect(applied[0]?.id).toBe(proposal!.id);
});

test("corrupt episode history fails closed without overwriting evidence", () => {
	const h = home();
	const root = metaRoot(h);
	mkdirSync(root, { recursive: true, mode: 0o700 });
	const episodes = join(root, "episodes.jsonl");
	writeFileSync(episodes, '{"partial":', { mode: 0o600 });
	expect(() => recordEpisode(failedEpisode("new-episode"), h)).toThrow("corrupt");
	expect(readFileSync(episodes, "utf8")).toBe('{"partial":');
});

test("symlinked meta-improvement root is refused", () => {
	const h = home();
	const outside = home();
	mkdirSync(join(h, ".svelka"), { recursive: true, mode: 0o700 });
	symlinkSync(outside, metaRoot(h), "dir");
	expect(() => recordEpisode(failedEpisode("symlink-episode"), h)).toThrow("refuses symlink");
	expect(existsSync(join(outside, "episodes.jsonl"))).toBe(false);
});

test("rejectProposal is idempotent and does not duplicate the rejection transition", () => {
	const h = home();
	const root = metaRoot(h);
	mkdirSync(root, { recursive: true, mode: 0o700 });
	const proposal: ImprovementProposal = {
		id: "proposal-reject",
		createdAt: "2026-01-01T00:00:00.000Z",
		domain: "workflow",
		status: "proposed",
		description: "test",
		triggerPattern: "test pattern",
		evidenceEpisodeIds: ["a", "b", "c"],
		confidence: 0.8,
		improvement: { type: "modify_workflow", target: "x", content: "y" },
		validated: false,
	};
	writeFileSync(
		join(root, "proposals.json"),
		JSON.stringify([proposal], null, 2) + "\n",
		{ mode: 0o600 },
	);

	expect(rejectProposal(proposal.id, "not safe", h)).toBe(true);
	expect(rejectProposal(proposal.id, "not safe", h)).toBe(true);
	const log = readFileSync(join(root, "proposal-log.jsonl"), "utf8")
		.trim()
		.split("\n");
	expect(log).toHaveLength(1);
	expect(existsSync(join(root, "applied.json"))).toBe(false);
});
