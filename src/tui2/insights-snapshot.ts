import { accessSync, constants, readdirSync } from "node:fs";
import { loadSettingsLayers } from "../config/settings.ts";
import { loadBundledKey } from "../license/llm-bundled.ts";
import {
	loadTokenActivity,
	loadTokenActivityAsync,
	loadTokenActivityFromIndex,
	recentCost,
	type TokenActivity,
} from "../session/activity.ts";
import { listSessions, projectDir, readSessionWindow } from "../session/store.ts";
import { loadUsage } from "../session/usage.ts";
import type { InsightsPanelView, InsightsTab } from "./view.ts";

export interface InsightsSnapshotInput {
	sessionId: string;
	cwd: string;
	model: string;
	provider: string;
	permissionMode: string;
	version: string;
	toolCount: number;
	commandCount: number;
	mcpConnectedNames: string[];
	mcpDeferredNames: string[];
	tab: InsightsTab;
	/** Skip scanning unindexed `.jsonl` files during the synchronous initial open. */
	fast?: boolean;
}

export interface InsightsSnapshot {
	view: InsightsPanelView;
	/** Present when a bundled key exists; the caller triggers the usage fetch. */
	bundledKey: ReturnType<typeof loadBundledKey>;
}

const ACTIVITY_CACHE_TTL_MS = 15_000;
let cachedActivity: { at: number; value: TokenActivity } | null = null;

/** Refresh cross-project token activity asynchronously and update the short-lived cache. */
export async function refreshInsightsActivity(): Promise<{
	activity: InsightsPanelView["activity"];
	recentCost: { today: number; week: number; month: number };
}> {
	const value = await loadTokenActivityAsync();
	cachedActivity = { at: Date.now(), value };
	return {
		activity: {
			lifetime: value.lifetime,
			peak: value.peak,
			streak: value.streak,
			bestStreak: value.bestStreak,
			longestTaskMs: value.longestTaskMs,
			models: value.models,
			daily: value.daily,
			dailyCost: value.dailyCost,
		},
		recentCost: {
			today: recentCost(value, 1),
			week: recentCost(value, 7),
			month: recentCost(value, 30),
		},
	};
}

/**
 * Assemble the Insights panel view from session/activity/settings/mcp data.
 * Uses cached / fast non-blocking reads on interactive open so `/usage` never
 * freezes the TUI even with thousands of historical sessions.
 */
function fastProjectSessionCount(cwd: string): number {
	try {
		const dir = projectDir(cwd);
		let count = 0;
		for (const name of readdirSync(dir)) {
			if (name.endsWith(".jsonl")) count++;
		}
		return count;
	} catch {
		return 0;
	}
}

export function buildInsightsSnapshot(input: InsightsSnapshotInput): InsightsSnapshot {
	const { cwd, sessionId } = input;
	const usage = loadUsage(cwd, sessionId);
	const now = Date.now();
	const activity =
		cachedActivity && now - cachedActivity.at < ACTIVITY_CACHE_TTL_MS
			? cachedActivity.value
			: input.fast
				? loadTokenActivityFromIndex()
				: loadTokenActivity();
	if (!input.fast && (!cachedActivity || now - cachedActivity.at >= ACTIVITY_CACHE_TTL_MS)) {
		cachedActivity = { at: now, value: activity };
	}
	const duration = (() => {
		try {
			const window = readSessionWindow(sessionId, cwd, undefined, 400);
			const timestamps = window.messages
				.map((m) => Date.parse(m.timestamp))
				.filter(Number.isFinite)
				.sort((a, b) => a - b);
			return {
				durationMs: timestamps.length > 1 ? timestamps.at(-1)! - timestamps[0]! : 0,
				truncated: window.truncated,
			};
		} catch {
			return { durationMs: 0, truncated: false };
		}
	})();
	const diagnostics: string[] = [];
	try {
		const layers = loadSettingsLayers(cwd);
		const errors = layers.flatMap((layer) => layer.errors);
		if (errors.length > 0) {
			diagnostics.push(`${errors.length} settings error(s) in config layers`);
		}
	} catch {
		diagnostics.push("could not read settings layers");
	}
	try {
		accessSync(cwd, constants.R_OK | constants.W_OK);
	} catch {
		diagnostics.push("workspace not readable/writable");
	}
	const bk = loadBundledKey();
	const planUsage: InsightsPanelView["planUsage"] = bk
		? { state: "loading" }
		: { state: "none" };
	const view: InsightsPanelView = {
		tab: input.tab,
		range: "all",
		statsView: "overview",
		focus: "tabs",
		copyNote: "",
		version: input.version,
		cwd,
		sessionId,
		model: input.model,
		provider: input.provider,
		permissionMode: input.permissionMode,
		toolCount: input.toolCount,
		commandCount: input.commandCount,
		mcpConnected: input.mcpConnectedNames.length,
		mcpDeferred: input.mcpDeferredNames.length,
		mcpConnectedNames: input.mcpConnectedNames,
		mcpDeferredNames: input.mcpDeferredNames,
		diagnostics,
		usage: {
			input: usage.input,
			output: usage.output,
			cacheHit: usage.cacheHit,
			cacheMiss: usage.cacheMiss,
			turns: usage.turns,
			context: usage.context,
			costUsd: usage.costUsd,
			apiDurationMs: usage.apiDurationMs,
			codeChanges: usage.codeChanges,
		},
		activity: {
			lifetime: activity.lifetime,
			peak: activity.peak,
			streak: activity.streak,
			bestStreak: activity.bestStreak,
			longestTaskMs: activity.longestTaskMs,
			models: activity.models,
			daily: activity.daily,
			dailyCost: activity.dailyCost,
		},
		durationMs: duration.durationMs,
		durationTruncated: duration.truncated,
		projectSessions: input.fast
			? fastProjectSessionCount(cwd)
			: listSessions(cwd, undefined, { includeFirstUserLine: false }).length,
		recentCost: {
			today: recentCost(activity, 1),
			week: recentCost(activity, 7),
			month: recentCost(activity, 30),
		},
		planUsage,
	};
	return { view, bundledKey: bk };
}
