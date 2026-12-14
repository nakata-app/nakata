// /refine — evidence-driven self-improvement (harness /refine pattern).
//
// Reads the last N episode trajectories from the evolution store, compiles a
// compact evidence digest (outcomes, workspace mutations, passed/failed
// checks, error patterns from the tool trace), and hands it to the model with
// instructions to update its own skills via SkillManage. The model decides
// what to change; the user sees the diff and can roll back via the existing
// archive mechanism.
//
// /refine        → last 10 episodes
// /refine 20     → last 20 episodes
// /refine --dry  → print the evidence digest only, no model prompt

import type { PromptCommand } from "../types.ts";
import { readEpisodeOutcomes } from "../../evolution/store.ts";
import { listAgentLessons } from "../../harness/auto-lesson.ts";
import { loadSkills } from "../../skills/loader.ts";
import type { EpisodeOutcome } from "../../evolution/types.ts";

const DEFAULT_EPISODES = 10;
const MAX_EPISODES = 50;

export interface RefineEvidence {
	episodes: {
		episodeId: string;
		outcome: EpisodeOutcome["outcome"];
		stopReason: string;
		durationMs: number;
		mutations: string[];
		passedChecks: string[];
		failedChecks: string[];
		errorTools: string[];
	}[];
	lessons: { name: string; kind: string; description: string }[];
	skills: { name: string; description: string }[];
}

/** Compile a compact evidence digest from the last N episodes. Pure, testable. */
export function compileRefineEvidence(
	episodes: EpisodeOutcome[],
	lessons: ReturnType<typeof listAgentLessons>,
	skills: { name: string; description: string }[],
	limit: number,
): RefineEvidence {
	const slice = episodes.slice(-limit);
	return {
		episodes: slice.map((ep) => ({
			episodeId: ep.episodeId,
			outcome: ep.outcome,
			stopReason: ep.stopReason,
			durationMs: ep.durationMs,
			mutations: ep.mutations.map(
				(m) => `${m.kind}:${m.path}`,
			),
			passedChecks: ep.checks
				.filter((c) => c.status === "passed")
				.map((c) => c.name),
			failedChecks: ep.checks
				.filter((c) => c.status === "failed")
				.map((c) => c.name),
			errorTools: ep.toolTrace
				.filter((t) => t.isError)
				.map((t) => t.name),
		})),
		lessons: lessons.map((l) => ({
			name: l.name,
			kind: l.kind,
			description: l.description,
		})),
		skills: skills.map((s) => ({
			name: s.name,
			description: s.description,
		})),
	};
}

function formatEvidence(evidence: RefineEvidence): string {
	const lines: string[] = [];
	lines.push(`## Episode evidence (${evidence.episodes.length})`);
	if (evidence.episodes.length === 0) {
		lines.push("No episodes recorded yet. Run some tasks first, then /refine.");
	} else {
		for (const ep of evidence.episodes) {
			lines.push(`- ${ep.outcome} ${ep.episodeId.slice(0, 8)} (${ep.durationMs}ms, stop: ${ep.stopReason})`);
			if (ep.mutations.length) lines.push(`  mutations: ${ep.mutations.slice(0, 5).join(", ")}${ep.mutations.length > 5 ? " …" : ""}`);
			if (ep.passedChecks.length) lines.push(`  passed: ${ep.passedChecks.slice(0, 3).join(", ")}`);
			if (ep.failedChecks.length) lines.push(`  FAILED: ${ep.failedChecks.slice(0, 3).join(", ")}`);
			if (ep.errorTools.length) lines.push(`  error tools: ${[...new Set(ep.errorTools)].slice(0, 5).join(", ")}`);
		}
	}
	lines.push("");
	lines.push(`## Learned lessons (${evidence.lessons.length})`);
	for (const l of evidence.lessons) {
		lines.push(`- [${l.kind.toUpperCase()}] ${l.name}: ${l.description}`);
	}
	lines.push("");
	lines.push(`## Current skills (${evidence.skills.length})`);
	for (const s of evidence.skills) {
		lines.push(`- ${s.name}: ${s.description.slice(0, 80)}`);
	}
	return lines.join("\n");
}

export const refineCommand: PromptCommand = {
	type: "prompt",
	name: "refine",
	description:
		"Evidence-driven self-improvement: review recent episode trajectories and update your skills via SkillManage. Usage: /refine [N] [--dry]",
	async execute(input, ctx) {
		const args = input.args.map((a) => a.trim()).filter(Boolean);
		const dry = args.includes("--dry");
		const numArg = args.find((a) => /^\d+$/.test(a));
		const limit = numArg
			? Math.min(MAX_EPISODES, Math.max(1, Number(numArg)))
			: DEFAULT_EPISODES;

		const episodes = readEpisodeOutcomes();
		const lessons = listAgentLessons();
		const skills = loadSkills(ctx.cwd);
		const evidence = compileRefineEvidence(episodes, lessons, skills, limit);
		const digest = formatEvidence(evidence);

		if (dry) {
			return {
				prompt: "The user asked for a dry run of /refine. Acknowledge the evidence digest below and summarize what you WOULD change, without making any edits.",
				additionalContext: digest,
			};
		}

		return {
			prompt: [
				"You are running an evidence-driven self-improvement pass (the /refine pattern).",
				"",
				"Below is a digest of your recent episode trajectories: outcomes, workspace mutations, passed/failed checks, and error patterns, plus your current learned lessons and skills.",
				"",
				"Your job: identify concrete, evidence-backed improvements to your own skills and update them with the SkillManage tool.",
				"",
				"Rules:",
				"1. Only change what the evidence supports. Do not invent improvements to look thorough.",
				"2. Prefer patching an existing skill over creating a new one. Create a new skill only when the evidence shows a genuinely new recurring pattern.",
				"3. When you rewrite a skill, keep the old behavior recoverable: the skill store archives on demand, so state what you changed and why.",
				"4. Failed checks and repeated error tools are the strongest signal: encode the fix as a 'do' or 'avoid' instruction in the relevant skill.",
				"5. Do not touch builtin skills unless the evidence clearly shows they misled you.",
				"6. Report what you changed and which episode(s) justify each change.",
			].join("\n"),
			additionalContext: digest,
		};
	},
};
