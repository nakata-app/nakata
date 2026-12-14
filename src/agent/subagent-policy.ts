const DEFAULT_AGENT_MAX_TURNS = 40;

export function resolveAgentMaxTurns(env: NodeJS.ProcessEnv = process.env): number {
	const raw = Number(env.SVELKA_AGENT_MAX_TURNS);
	if (Number.isFinite(raw) && raw >= 1) return Math.floor(raw);
	return DEFAULT_AGENT_MAX_TURNS;
}

export const SUBAGENT_ORCHESTRATION_TOOLS = new Set([
	"SwarmStart", "SwarmStatus", "SwarmCancel",
	"Agent", "SendMessage", "Zeus", "Nest", "Shadow",
	"RedTeamStart", "RedTeamStatus", "RedTeamCancel",
	"RedTeamWebAudit", "RedTeamWebExploitProof",
]);
