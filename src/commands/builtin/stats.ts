import type { LocalCommand } from "../types.ts";
import { listSessions, readSession } from "../../session/store.ts";
import { loadUsage } from "../../session/usage.ts";
import {
	compactTokens,
	formatDuration,
	loadTokenActivity,
	recentCost,
} from "../../session/activity.ts";
import { formatCost } from "../../cost-router/pricing.ts";

// /stats -- usage rolled up across ALL sessions in this directory.
// /cost reports the CURRENT session; /stats aggregates every session under the
// project dir (counts, metered tokens, span), so it does not duplicate /cost.

export const statsCommand: LocalCommand = {
	type: "local",
	name: "stats",
	description: "Aggregate usage across all sessions in this directory.",
	async execute(_input, ctx) {
		const sessions = listSessions(ctx.cwd);
		if (sessions.length === 0) {
			return { content: "No sessions for this directory yet." };
		}

		let user = 0;
		let assistant = 0;
		let tool = 0;
		let inTok = 0;
		let outTok = 0;
		let metered = 0; // sessions that actually reported provider usage
		let oldest = Infinity;
		let newest = -Infinity;

		for (const s of sessions) {
			for (const m of readSession(s.id, ctx.cwd)) {
				if (m.type === "user") user++;
				else if (m.type === "assistant") assistant++;
				else if (m.type === "tool_result") tool++;
			}
			const u = loadUsage(ctx.cwd, s.id);
			if (u.turns > 0) {
				metered++;
				inTok += u.input;
				outTok += u.output;
			}
			if (s.mtimeMs < oldest) oldest = s.mtimeMs;
			if (s.mtimeMs > newest) newest = s.mtimeMs;
		}

		const fmtDate = (ms: number) =>
			new Date(ms).toISOString().replace("T", " ").slice(0, 16);
		const totalMsgs = user + assistant + tool;

		const lines = [
			"Nakata stats (all sessions in this directory)",
			`  sessions:    ${sessions.length}`,
			`  messages:    ${totalMsgs} (user ${user}, assistant ${assistant}, tool ${tool})`,
			`  span:        ${fmtDate(oldest)} → ${fmtDate(newest)}`,
		];
		if (metered > 0) {
			const total = inTok + outTok;
			lines.push(
				`  tokens:      ${total.toLocaleString()} ` +
					`(in ${inTok.toLocaleString()}, out ${outTok.toLocaleString()})`,
				`  metered in:  ${metered}/${sessions.length} session${
					sessions.length === 1 ? "" : "s"
				} reported provider usage`,
				`  avg/session: ${Math.round(total / metered).toLocaleString()} tokens`,
				`  output share:${total > 0 ? ` ${((outTok / total) * 100).toFixed(1)}%` : " 0%"}`,
			);
		} else {
			lines.push("  tokens:      no metered provider usage recorded yet");
		}
		const activity = loadTokenActivity();
		const activeDays = [...activity.daily.values()].filter(
			(tokens) => tokens > 0,
		).length;
		const lifetimeCost = [...activity.dailyCost.values()].reduce(
			(s, c) => s + c,
			0,
		);
		const weekCost = recentCost(activity, 7);
		const monthCost = recentCost(activity, 30);
		lines.push(
			"",
			"Global token activity",
			`  lifetime:     ${compactTokens(activity.lifetime)} across ${activeDays} active day${activeDays === 1 ? "" : "s"}`,
			`  daily avg:    ${compactTokens(activeDays > 0 ? Math.round(activity.lifetime / activeDays) : 0)}`,
			`  peak day:     ${compactTokens(activity.peak)}`,
			`  streak:       ${activity.streak}d current · ${activity.bestStreak}d best`,
			`  longest task: ${formatDuration(activity.longestTaskMs)}`,
		);
		if (lifetimeCost > 0 || weekCost > 0) {
			lines.push(
				"",
				"Cost (USD)",
				`  lifetime:     ${formatCost(lifetimeCost)}`,
				`  last 7 days:  ${formatCost(weekCost)}`,
				`  last 30 days: ${formatCost(monthCost)}`,
			);
		}
		lines.push("  charts:       /usage daily · weekly · cumulative · session");
		return { content: lines.join("\n") };
	},
};
