import type { LocalCommand } from "../types.ts";
import { loadUsage } from "../../session/usage.ts";
import { DEFAULT_THRESHOLD_TOKENS } from "../../agent/compaction.ts";
import {
	hasActivityIndex,
	loadTokenActivityAsync,
	loadTokenActivityFromIndex,
	refreshTokenActivityInBackground,
	renderCumulativeActivity,
	renderDailyActivity,
	renderWeeklyActivity,
	recentCost,
	type TokenActivity,
} from "../../session/activity.ts";
import { formatCost } from "../../cost-router/pricing.ts";

// Usage view (format: "Token usage: total=… input=… output=…" + "N% context left").
// svelka has no monthly plan rate-limit bar (per-token billing) so the 5h/week
// bars are intentionally omitted, not faked. "Context left" is measured against
// the model's context window; svelka has no such map but compacts at
// DEFAULT_THRESHOLD_TOKENS, so that is the effective window.
// Shared by /usage and /status.

function sep(n: number): string {
	return n.toLocaleString("en-US");
}

/** Usage lines, or null when nothing is metered yet. */
export function renderUsageLines(
	cwd: string,
	sessionId: string,
): string[] | null {
	const u = loadUsage(cwd, sessionId);
	if (u.turns === 0) return null;

	const total = u.input + u.output;
	const cachedSuffix = u.cacheHit > 0 ? ` (+ ${sep(u.cacheHit)} cached)` : "";
	const lines = [
		`  Token usage: total=${sep(total)} input=${sep(u.input)}${cachedSuffix} output=${sep(u.output)}`,
	];

	if (u.context > 0) {
		const limit = DEFAULT_THRESHOLD_TOKENS;
		const used = Math.min(u.context, limit);
		const leftPct = Math.max(0, Math.round(((limit - used) / limit) * 100));
		const leftTok = Math.max(0, limit - used);
		const k = Math.round(limit / 1000);
		lines.push(
			`  ${leftPct}% context left (${sep(leftTok)} tokens left in the ${k}k window)`,
		);
	}

	const cacheTotal = u.cacheHit + u.cacheMiss;
	if (cacheTotal > 0) {
		const rate = Math.round((u.cacheHit / cacheTotal) * 100);
		lines.push(`  cache: ${rate}% hit (${sep(u.cacheHit)}/${sep(cacheTotal)})`);
	}

	return lines;
}

const MONTHS = [
	"Jan",
	"Feb",
	"Mar",
	"Apr",
	"May",
	"Jun",
	"Jul",
	"Aug",
	"Sep",
	"Oct",
	"Nov",
	"Dec",
];
const DAY_MS = 86_400_000;

/** Daily cost view: last 30 days, with per-day USD and 7-day rolling total. */
function renderCostActivity(
	activity: TokenActivity,
	now: Date = new Date(),
): string {
	const rows: string[] = [];
	let maxCost = 0;
	for (let i = 29; i >= 0; i--) {
		const date = new Date(now.getTime() - i * DAY_MS);
		const key = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
		const cost = activity.dailyCost.get(key) ?? 0;
		if (cost > maxCost) maxCost = cost;
	}
	for (let i = 29; i >= 0; i--) {
		const date = new Date(now.getTime() - i * DAY_MS);
		const key = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
		const cost = activity.dailyCost.get(key) ?? 0;
		const label = `${MONTHS[date.getMonth()]} ${String(date.getDate()).padStart(2)}`;
		const bar =
			cost === 0
				? "·"
				: cost < maxCost * 0.25
					? "░"
					: cost < maxCost * 0.5
						? "▒"
						: cost < maxCost * 0.75
							? "▓"
							: "█";
		rows.push(
			` ${label}  ${formatCost(cost).padStart(8)}  ${bar.repeat(Math.max(1, Math.round((cost / Math.max(0.001, maxCost)) * 20)))}`,
		);
	}
	const lifetimeCost = [...activity.dailyCost.values()].reduce(
		(s, c) => s + c,
		0,
	);
	const weekCost = recentCost(activity, 7);
	const monthCost = recentCost(activity, 30);
	return [
		" Cost (USD)   last 30 days",
		`  lifetime:     ${formatCost(lifetimeCost)}`,
		`  last 7 days:  ${formatCost(weekCost)}`,
		`  last 30 days: ${formatCost(monthCost)}`,
		"",
		` ${"Day".padEnd(6)}  ${"Cost".padStart(8)}  Activity`,
		...rows,
		"",
		"   daily · weekly · cumulative · [cost] · session",
	].join("\n");
}

async function loadUsageActivity(): Promise<TokenActivity> {
	if (hasActivityIndex()) {
		const activity = loadTokenActivityFromIndex();
		refreshTokenActivityInBackground();
		return activity;
	}
	const activity = await loadTokenActivityAsync(undefined, { skipTaskDurations: true });
	refreshTokenActivityInBackground(undefined, true);
	return activity;
}

export const usageCommand: LocalCommand = {
	type: "local",
	name: "usage",
	description:
		"Show daily, weekly, cumulative, cost, or current-session token usage.",
	async execute(_input, ctx) {
		if (_input.args.length === 0 || _input.args[0] === "daily") {
			return { content: renderDailyActivity(await loadUsageActivity()) };
		}
		if (_input.args[0] === "weekly")
			return { content: renderWeeklyActivity(await loadUsageActivity()) };
		if (_input.args[0] === "cumulative")
			return { content: renderCumulativeActivity(await loadUsageActivity()) };
		if (_input.args[0] === "cost") {
			return { content: renderCostActivity(await loadUsageActivity()) };
		}
		if (_input.args[0] !== "session") {
			return {
				content: "Usage: /usage [daily|weekly|cumulative|cost|session]",
				isError: true,
			};
		}
		const lines = renderUsageLines(ctx.cwd, ctx.sessionId);
		if (lines === null) {
			return {
				content:
					"No metered usage yet this session (no model turn has reported usage).",
			};
		}
		return { content: ["Nakata usage (current session)", ...lines].join("\n") };
	},
};
