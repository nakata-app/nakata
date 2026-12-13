import { resolve } from "node:path";
import {
	persistEnhancedResearchDataEnabled,
	persistResearchDataEnabled,
} from "../../config/settings.ts";
import {
	exportResearchExperiences,
	purgeResearchExperiences,
	readResearchExperiences,
	researchEnabled,
	researchQueuePath,
} from "../../research/experience.ts";
import {
	purgeResearchUploadState,
	researchUploadStats,
	uploadResearchPending,
} from "../../research/upload.ts";
import {
	enhancedResearchEnabled,
	enhancedResearchStats,
	purgeEnhancedResearch,
	uploadEnhancedResearchPending,
} from "../../research/enhanced.ts";
import { syncResearchPreferences } from "../../research/preferences.ts";
import type { LocalCommand } from "../types.ts";

const USAGE = [
	"/research-data status",
	"/research-data on | off",
	"/research-data enhanced on | off",
	"/research-data export [path]",
	"/research-data sync",
	"/research-data purge",
].join("\n");

function setRuntimeResearch(
	settings: Record<string, unknown>,
	key: "enabled" | "enhancedEnabled",
	value: boolean,
): void {
	const current =
		settings.research && typeof settings.research === "object" && !Array.isArray(settings.research)
			? { ...(settings.research as Record<string, unknown>) }
			: {};
	current[key] = value;
	settings.research = current;
}

function status(settings: Record<string, unknown>): string {
	const rows = readResearchExperiences();
	const upload = researchUploadStats();
	const enhanced = enhancedResearchStats();
	const counts = { VERIFIED: 0, FAILED: 0, BLOCKED: 0, INCONCLUSIVE: 0 };
	for (const row of rows) counts[row.outcome]++;
	return [
		"=== Nakata research data ===",
		`Standard Research: ${researchEnabled(settings) ? "on" : "off"}`,
		`Enhanced Research: ${enhancedResearchEnabled(settings) ? "on" : "off"} · ${enhanced.pending} pending central upload`,
		`Local sanitized queue: ${rows.length} record(s) · ${upload.pending} pending central upload`,
		`Central upload: ${upload.lastSuccessAt ? "last success " + upload.lastSuccessAt : "no successful upload yet"}`,
		`Outcomes: ${counts.VERIFIED} verified · ${counts.FAILED} failed · ${counts.BLOCKED} blocked · ${counts.INCONCLUSIVE} inconclusive`,
		`Queue: ${researchQueuePath()}`,
		"Standard: coarse task shape, provider/model, outcome, tokens/cost/duration, tool-category counts, mutation count, verification counts.",
		"Enhanced when ON: redacted task prompt, safe changed-code diff/source excerpts, stop reason, and verification evidence.",
		"Never stored as research identity: account/session bearer, raw tool I/O, absolute cwd/repo identity, or secrets; sensitive paths are excluded.",
		"Project settings cannot enable either mode; these are user-level choices.",
	].join("\n");
}

export const researchDataCommand: LocalCommand = {
	type: "local",
	name: "research-data",
	description: "Control privacy-preserving opt-in local product-improvement capture for Nakata R&D.",
	async execute(input, ctx) {
		const action = input.args[0]?.toLowerCase() || "status";
		if (action === "status") return { content: status(ctx.settings) };
		if (action === "on" || action === "off") {
			const enabled = action === "on";
			persistResearchDataEnabled(enabled);
			setRuntimeResearch(ctx.settings, "enabled", enabled);
			const synced = await syncResearchPreferences({
				standard: enabled,
				enhanced: enhancedResearchEnabled(ctx.settings),
			});
			return {
				content: `Standard Research ${enabled ? "enabled" : "disabled"} locally and applied immediately. Server consent ${synced.ok ? "synced" : "will retry on a research turn"}.`,
			};
		}
		if (action === "enhanced") {
			const mode = input.args[1]?.toLowerCase();
			if (mode !== "on" && mode !== "off") return { content: USAGE, isError: true };
			const enabled = mode === "on";
			persistEnhancedResearchDataEnabled(enabled);
			setRuntimeResearch(ctx.settings, "enhancedEnabled", enabled);
			const synced = await syncResearchPreferences({
				standard: researchEnabled(ctx.settings),
				enhanced: enabled,
			});
			return { content: `Enhanced Research ${enabled ? "enabled" : "disabled"} locally and applied immediately. Server consent ${synced.ok ? "synced" : "will retry on a research turn"}.` };
		}
		if (action === "sync") {
			if (!researchEnabled(ctx.settings) && !enhancedResearchEnabled(ctx.settings)) {
				return { content: "Research data is off; enable Standard or Enhanced Research before syncing.", isError: true };
			}
			const standard = researchEnabled(ctx.settings)
				? await uploadResearchPending({ maxBatches: 10 })
				: { status: "off", uploaded: 0, pending: researchUploadStats().pending };
			const enhancedResult = enhancedResearchEnabled(ctx.settings)
				? await uploadEnhancedResearchPending({ maxBatches: 5 })
				: { status: "off", uploaded: 0, pending: enhancedResearchStats().pending };
			return {
				content: `Research sync: standard ${standard.status} (${standard.uploaded} uploaded, ${standard.pending} pending) · enhanced ${enhancedResult.status} (${enhancedResult.uploaded} uploaded, ${enhancedResult.pending} pending).`,
			};
		}
		if (action === "purge") {
			const removedQueue = purgeResearchExperiences();
			const removedState = purgeResearchUploadState();
			const removedEnhanced = purgeEnhancedResearch();
			return {
				content: removedQueue || removedState || removedEnhanced
					? "Local Standard/Enhanced research queues and upload state deleted."
					: "No local research data exists.",
			};
		}
		if (action === "export") {
			const destination = resolve(ctx.cwd, input.args[1] || "nakata-research-experiences.jsonl");
			const count = exportResearchExperiences(destination);
			return { content: `Exported ${count} sanitized research record(s) to ${destination}.` };
		}
		return { content: USAGE, isError: true };
	},
};
