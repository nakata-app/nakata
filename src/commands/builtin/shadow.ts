import type { LocalCommand } from "../types.ts";
import {
	listRegretSessionMeta,
	listRegretSessions,
	queryRegretsByDomain,
	readRegrets,
} from "../../shadow/regret-ledger.ts";
import type { RegretEntry, ShadowDomain } from "../../shadow/types.ts";

const DOMAINS = new Set<ShadowDomain>([
	"pr",
	"config",
	"pricing",
	"market",
	"general",
]);

function pct(value: number): string {
	return `${Math.round(Math.max(0, Math.min(1, value)) * 100)}%`;
}

function oneLine(value: string, max = 180): string {
	const clean = value.replace(/\s+/g, " ").trim();
	return clean.length > max ? `${clean.slice(0, max - 3)}...` : clean;
}

/** Rank useful counterfactuals without presenting simulations as observed facts. */
export function rankDecisionEdges(entries: RegretEntry[]): RegretEntry[] {
	return entries
		.filter((entry) => !entry.killed && entry.finding.trim().length > 0)
		.sort((a, b) => {
			const scoreA = a.confidence * a.explorationReward;
			const scoreB = b.confidence * b.explorationReward;
			return (
				scoreB - scoreA || Date.parse(b.timestamp) - Date.parse(a.timestamp)
			);
		});
}

export function formatDecisionEdges(entries: RegretEntry[], limit = 5): string {
	const ranked = rankDecisionEdges(entries).slice(0, limit);
	if (ranked.length === 0) {
		return "No usable counterfactual findings yet. Killed, timed-out, and empty shadows are excluded.";
	}

	return ranked
		.map((entry, index) => {
			const edge = entry.confidence * entry.explorationReward;
			return [
				`${index + 1}. [${entry.domain}] decision edge ${pct(edge)}`,
				`   scenario: ${oneLine(entry.counterfactual.description)}`,
				`   signal:   confidence ${pct(entry.confidence)}, novelty ${pct(entry.explorationReward)}`,
				`   finding:  ${oneLine(entry.finding)}`,
			].join("\n");
		})
		.join("\n\n");
}

function parseDomain(raw: string | undefined): ShadowDomain | null {
	return raw && DOMAINS.has(raw as ShadowDomain) ? (raw as ShadowDomain) : null;
}

export const shadowCommand: LocalCommand = {
	type: "local",
	name: "shadow",
	description:
		"Inspect counterfactual decision intelligence: status, ranked decision edges, and history.",
	async execute(input, ctx) {
		const action = input.args[0] ?? "status";
		const settings = (ctx.settings.shadow ?? {}) as Record<string, unknown>;

		if (action === "status") {
			const enabled = settings.enabled !== false;
			const autoCapture = settings.autoCapture === true;
			const current = readRegrets(ctx.sessionId).length;
			const sessions = listRegretSessions();
			const total = sessions.reduce((sum, s) => sum + s.count, 0);
			return {
				content: [
					"Shadow Decision Intelligence",
					`  engine:       ${enabled ? "on" : "off"}`,
					`  auto-capture: ${autoCapture ? "on" : "off"}`,
					`  model:        ${typeof settings.model === "string" ? settings.model : "provider's cheapest tier"}`,
					`  budget:       ${typeof settings.maxTotalShadows === "number" ? settings.maxTotalShadows : 50} shadows/session`,
					`  ledger:       ${total} findings across ${sessions.length} sessions (${current} current)`,
					"",
					enabled
						? "Use the Shadow tool for explicit what-if analysis, or /shadow report to inspect learned edges."
						: "Enable safely: /config set shadow.enabled true --scope user",
					!enabled || autoCapture
						? ""
						: "Optional background capture: /config set shadow.autoCapture true --scope user",
					"Restart Nakata after changing settings.",
				]
					.filter(Boolean)
					.join("\n"),
			};
		}

		if (action === "report") {
			const rawDomain = input.args[1];
			const domain = parseDomain(rawDomain);
			if (rawDomain && !domain) {
				return {
					content: "Usage: /shadow report [pr|config|pricing|market|general]",
					isError: true,
				};
			}
			const entries = domain
				? queryRegretsByDomain(domain, 100)
				: listRegretSessionMeta().flatMap(({ sessionId }) =>
						readRegrets(sessionId),
					);
			const killed = entries.filter((entry) => entry.killed).length;
			return {
				content: [
					`Shadow Report${domain ? `, ${domain}` : ""}`,
					`${entries.length} simulations inspected; ${killed} killed/timed-out excluded from ranking.`,
					"These are counterfactual signals, not observed outcomes.",
					"",
					formatDecisionEdges(entries),
				].join("\n"),
			};
		}

		if (action === "history") {
			const sessions = listRegretSessions(undefined, { limit: 10 });
			return {
				content:
					sessions.length === 0
						? "No shadow history yet."
						: [
								"Shadow History",
								...sessions.map(
									(session) =>
										`${new Date(session.mtimeMs).toISOString().slice(0, 10)}  ${session.sessionId}  ${session.count} finding(s)`,
								),
							].join("\n"),
			};
		}

		return {
			content: "Usage: /shadow [status|report [domain]|history]",
			isError: true,
		};
	},
};
