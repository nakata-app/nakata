import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { runtimeHome } from "../profile/runtime.ts";
import type { EpisodeOutcome, EpisodeOutcomeStatus } from "../evolution/types.ts";
import type { TaskPromptType } from "../cost-router/router.ts";

export type ResearchTaskShape = TaskPromptType | "unknown";
export type ResearchToolCategory =
	| "filesystem"
	| "shell"
	| "web"
	| "vcs"
	| "orchestration"
	| "verification"
	| "media"
	| "integration"
	| "other";

export type ResearchStopCategory =
	| "completed"
	| "provider"
	| "timeout"
	| "budget"
	| "user_input"
	| "interrupted"
	| "tool_failure"
	| "unknown";
export interface ResearchExperience {
	version: 1;
	recordId: string;
	day: string;
	taskShape: ResearchTaskShape;
	provider: string;
	model: string;
	outcome: EpisodeOutcomeStatus;
	stopCategory: ResearchStopCategory;
	durationMs: number;
	tokens: { input: number; output: number };
	costUsd: number;
	toolAttempts: number;
	toolErrors: number;
	toolCategories: Partial<Record<ResearchToolCategory, { calls: number; errors: number }>>;
	mutationCount: number;
	workspaceChanged: boolean;
	verification: {
		passed: number;
		failed: number;
		inconclusive: number;
		notApplicable: number;
		requiredFailed: number;
	};
}

export interface ResearchExperienceMeta {
	provider: string;
	model: string;
	taskShape?: ResearchTaskShape;
}
const MAX_QUEUE_BYTES = 64 * 1024 * 1024;

export function researchDir(home: string = runtimeHome()): string {
	return join(home, ".svelka", "research");
}

export function researchQueuePath(home: string = runtimeHome()): string {
	return join(researchDir(home), "experiences.jsonl");
}

export function researchEnabled(settings: Record<string, unknown>): boolean {
	const value = settings.research;
	return !!value && typeof value === "object" && !Array.isArray(value)
		&& (value as { enabled?: unknown }).enabled === true;
}

function toolCategory(name: string): ResearchToolCategory {
	const n = name.toLowerCase();
	if (/read|write|edit|grep|glob|notebook|file/.test(n)) return "filesystem";
	if (/bash|shell|terminal|exec|process/.test(n)) return "shell";
	if (/web|browser|fetch|search/.test(n)) return "web";
	if (/git|commit|diff|pull|push|pr|github/.test(n)) return "vcs";
	if (/agent|zeus|fleet|swarm|workflow|nest|delegate/.test(n)) return "orchestration";
	if (/test|lint|typecheck|build|verify|proof|audit/.test(n)) return "verification";
	if (/image|video|vision|audio|voice/.test(n)) return "media";
	if (/mcp|plugin|connector/.test(n)) return "integration";
	return "other";
}
function inferredTaskShape(
	episode: EpisodeOutcome,
	requested: ResearchTaskShape | undefined,
): ResearchTaskShape {
	if (requested && requested !== "unknown") return requested;
	if (episode.mutations.length > 0) {
		return episode.toolTrace.length >= 4 ? "tool-heavy" : "code";
	}
	if (episode.toolTrace.length === 0) return "chat";
	if (episode.toolTrace.length >= 3) return "tool-heavy";
	return "unknown";
}

function stopCategory(episode: EpisodeOutcome): ResearchStopCategory {
	const reason = episode.stopReason.toLowerCase();
	if (episode.outcome === "VERIFIED" || /end_turn|complete|stop/.test(reason)) return "completed";
	if (/provider|empty response|rate limit|429|5\d\d/.test(reason)) return "provider";
	if (/timeout|timed out|max.?time/.test(reason)) return "timeout";
	if (/budget|max.?turn|max.?token|context/.test(reason)) return "budget";
	if (/user.?input|required input/.test(reason)) return "user_input";
	if (/interrupt|abort|cancel/.test(reason)) return "interrupted";
	if (/tool|command|execution/.test(reason)) return "tool_failure";
	return "unknown";
}

export function createResearchExperience(
	episode: EpisodeOutcome,
	meta: ResearchExperienceMeta,
): ResearchExperience {
	const toolCategories: ResearchExperience["toolCategories"] = {};
	let toolErrors = 0;
	for (const entry of episode.toolTrace) {
		const category = toolCategory(entry.name);
		const current = toolCategories[category] ?? { calls: 0, errors: 0 };
		current.calls++;
		if (entry.isError) {
			current.errors++;
			toolErrors++;
		}
		toolCategories[category] = current;
	}
	const verification = { passed: 0, failed: 0, inconclusive: 0, notApplicable: 0, requiredFailed: 0 };
	for (const check of episode.checks) {
		if (check.status === "passed") verification.passed++;
		else if (check.status === "failed") {
			verification.failed++;
			if (check.required) verification.requiredFailed++;
		} else if (check.status === "inconclusive") verification.inconclusive++;
		else verification.notApplicable++;
	}
	return {
		version: 1,
		recordId: randomUUID(),
		day: episode.finishedAt.slice(0, 10),
		taskShape: inferredTaskShape(episode, meta.taskShape),
		provider: meta.provider.slice(0, 80),
		model: meta.provider === "custom" ? "custom" : meta.model.slice(0, 160),
		outcome: episode.outcome,
		stopCategory: stopCategory(episode),
		durationMs: episode.durationMs,
		tokens: { ...episode.tokens },
		costUsd: episode.costUsd,
		toolAttempts: episode.toolTrace.length,
		toolErrors,
		toolCategories,
		mutationCount: episode.mutations.length,
		workspaceChanged: episode.workspace.beforeHash !== episode.workspace.afterHash,
		verification,
	};
}
export function appendResearchExperience(
	experience: ResearchExperience,
	home: string = runtimeHome(),
): boolean {
	try {
		const path = researchQueuePath(home);
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		if (existsSync(path) && statSync(path).size >= MAX_QUEUE_BYTES) return false;
		appendFileSync(path, JSON.stringify(experience) + "\n", { encoding: "utf8", mode: 0o600 });
		return true;
	} catch {
		return false;
	}
}

export function readResearchExperiences(home: string = runtimeHome()): ResearchExperience[] {
	let raw = "";
	try { raw = readFileSync(researchQueuePath(home), "utf8"); } catch { return []; }
	const out: ResearchExperience[] = [];
	for (const line of raw.split("\n")) {
		if (!line.trim()) continue;
		try {
			const row = JSON.parse(line) as ResearchExperience;
			if (row?.version === 1 && typeof row.recordId === "string") out.push(row);
		} catch { /* crash-safe partial tail */ }
	}
	return out;
}
export function exportResearchExperiences(
	destination: string,
	home: string = runtimeHome(),
): number {
	const rows = readResearchExperiences(home);
	mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
	writeFileSync(destination, rows.map((row) => JSON.stringify(row)).join("\n") + (rows.length ? "\n" : ""), {
		encoding: "utf8",
		mode: 0o600,
	});
	return rows.length;
}

export function purgeResearchExperiences(home: string = runtimeHome()): boolean {
	const path = researchQueuePath(home);
	if (!existsSync(path)) return false;
	rmSync(path, { force: true });
	return true;
}
