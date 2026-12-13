import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { observeEvolution } from "../../evolution/controller.ts";
import { readEpisodeOutcomes } from "../../evolution/store.ts";
import { readOrganizationHistory } from "../../swarm/organization-history.ts";
import { communicationLearningSummary, organizationLearningSummary } from "../../swarm/organization-policy.ts";
import type { CommandContext, CommandInput, LocalCommand } from "../types.ts";

const USAGE = `Usage:
  /evolve status
  /evolve insights`;

export function renderEvolutionInsights(cwd: string): string {
	let episodes = [] as ReturnType<typeof readEpisodeOutcomes>;
	try {
		const digest = createHash("sha256").update(resolve(cwd)).digest("hex");
		episodes = readEpisodeOutcomes()
			.filter((episode) => episode.repository.cwdDigest === digest)
			.slice(-100);
	} catch {
		// No durable episode stream yet.
	}
	const observation = observeEvolution(episodes, "", cwd);
	let organization = [] as ReturnType<typeof readOrganizationHistory>;
	try {
		organization = readOrganizationHistory(cwd);
	} catch {
		// Advisory learning data.
	}
	const org = organizationLearningSummary(organization);
	const communication = communicationLearningSummary(organization);
	const lines = [
		`episodes=${episodes.length}`,
		`clusters=${observation.clusters.length}`,
		`ledger=${observation.history.length}`,
		`organizationRuns=${organization.length}`,
	];
	if (observation.clusters.length) {
		lines.push("", "Failure / opportunity clusters:");
		for (const cluster of observation.clusters.slice(0, 8)) {
			lines.push(`- [${cluster.kind}] ${cluster.key} · n=${cluster.frequency} · severity=${cluster.severity.toFixed(2)}`);
		}
	}
	if (observation.suggestions.length) {
		lines.push("", "Minimal evolution proposals:");
		for (const { proposal } of observation.suggestions.slice(0, 5)) {
			lines.push(`- [${proposal.level}] ${proposal.description}`);
		}
	}
	const learned = Object.entries(org).filter(([, value]) => value.runs > 0);
	if (learned.length) {
		lines.push("", "Learned organization evidence:");
		for (const [topology, value] of learned) {
			lines.push(`- ${topology}: runs=${value.runs}, verified=${value.verifiedSuccessRate.toFixed(2)}`);
		}
	}
	const learnedCommunication = Object.entries(communication).filter(([, value]) => value.runs > 0);
	if (learnedCommunication.length) {
		lines.push("", "Learned communication evidence:");
		for (const [mode, value] of learnedCommunication) {
			lines.push(`- ${mode}: runs=${value.runs}, verified=${value.verifiedSuccessRate.toFixed(2)}`);
		}
	}
	return lines.join("\n");
}

export const evolveCommand: LocalCommand = {
	type: "local",
	name: "evolve",
	description: "Inspect durable episode clusters, evolution proposals, and learned organization telemetry.",
	async execute(input: CommandInput, ctx: CommandContext) {
		const [action = "status"] = input.args;
		if (action === "status" || action === "insights") {
			return { content: renderEvolutionInsights(ctx.cwd) };
		}
		return { content: USAGE, isError: true };
	},
};
