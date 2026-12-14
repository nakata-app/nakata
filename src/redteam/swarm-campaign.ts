// Swarm campaign: multi-wave decompose-recur-merge over the existing
// autonomous campaign runner (arXiv redteam doc, Fayda 6). Each wave is a
// full runAutonomousCampaign; confirmed findings from earlier waves are
// appended to later waves' discovery surface so the swarm recurses on
// live evidence instead of re-walking the same paths. Shares session
// identity with campaign-runs (no separate privilege surface).
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AuditTrail } from "./audit.ts";
import type { TechniqueRegistry } from "./technique.ts";
import { runAutonomousCampaign, type AutonomousPlan, type CampaignVerdict } from "./lab-campaign.ts";

export interface SwarmWaveResult {
	wave: number;
	runId: string;
	confirmedCount: number;
	aborted: boolean;
	verdict: CampaignVerdict;
}

export interface SwarmCampaignReport {
	swarmId: string;
	waves: number;
	completedWaves: number;
	confirmedFindings: { wave: number; runId: string; id: string; ruleId: string; path: string }[];
	waveResults: SwarmWaveResult[];
}

export interface SwarmCampaignOptions {
	techniques: TechniqueRegistry;
	audit: AuditTrail;
	swarmId: string;
	runDir: string;
	/** Base plan for wave 1; later waves inherit it with an augmented
	 * discovery surface from earlier confirmed findings. */
	plan: AutonomousPlan;
	/** Number of waves (>= 1). Default 1 (plain single run). */
	waves?: number;
	/** Optional cooperative abort, forwarded to every wave. */
	shouldAbort?: () => boolean;
}

/** Paths extracted from earlier confirmed findings to feed later waves.
 * Findings may carry either a bare path or an absolute URL against the
 * target; normalize both to bare paths. */
function normalizePath(raw: string, baseUrl: string): string | null {
	if (raw.startsWith("/")) return raw;
	try {
		const u = new URL(raw);
		const base = new URL(baseUrl);
		if (u.host !== base.host) return null;
		return `${u.pathname}${u.search}`;
	} catch {
		return null;
	}
}

function discoveryPathsFromVerdict(verdict: CampaignVerdict, baseUrl: string): string[] {
	const paths = new Set<string>();
	for (const finding of verdict.confirmed ?? []) {
		const evidence = (finding as { evidence?: unknown }).evidence;
		if (!Array.isArray(evidence)) continue;
		for (const item of evidence) {
			const p = typeof item === "object" && item !== null
				? (item as { path?: unknown }).path
				: undefined;
			if (typeof p !== "string") continue;
			const normalized = normalizePath(p, baseUrl);
			if (normalized) paths.add(normalized);
		}
		// Confirmed findings themselves carry the attacked path.
		const normalized = normalizePath(finding.path, baseUrl);
		if (normalized) paths.add(normalized);
	}
	return [...paths];
}

export async function runSwarmCampaign(opts: SwarmCampaignOptions): Promise<SwarmCampaignReport> {
	const totalWaves = Math.max(1, opts.waves ?? 1);
	mkdirSync(opts.runDir, { recursive: true });
	const waveResults: SwarmWaveResult[] = [];
	const confirmedFindings: SwarmCampaignReport["confirmedFindings"] = [];
	const extraPaths = new Set<string>();

	for (let wave = 1; wave <= totalWaves; wave++) {
		if (opts.shouldAbort?.()) break;
		const waveRunId = totalWaves === 1 ? opts.swarmId : `${opts.swarmId}-w${wave}`;
		const waveDir = join(opts.runDir, `wave-${wave}`);
		const plan: AutonomousPlan = {
			...opts.plan,
			// Recurse on evidence: later waves probe the exact paths earlier
			// waves confirmed, layered on the inherited discovery surface.
			extraDiscoveryPaths: [
				...(opts.plan.extraDiscoveryPaths ?? []),
				...(wave > 1 ? [...extraPaths] : []),
			],
			// The wave plan drops stopTarget: lab teardown is the caller's
		// decision at swarm level, not per-wave (later waves need the target).
		stopTarget: undefined,
		shouldAbort: opts.shouldAbort ?? opts.plan.shouldAbort,
		};
		const verdict = await runAutonomousCampaign(
			opts.techniques,
			opts.audit,
			waveRunId,
			plan,
			waveDir,
		);
		waveResults.push({
			wave,
			runId: waveRunId,
			confirmedCount: (verdict.confirmed ?? []).length,
			aborted: Boolean(verdict.aborted),
			verdict,
		});
		for (const finding of verdict.confirmed ?? []) {
			confirmedFindings.push({
				wave,
				runId: waveRunId,
				id: finding.findingId,
				ruleId: finding.ruleId,
				path: finding.path,
			});
		}
		for (const p of discoveryPathsFromVerdict(verdict, opts.plan.baseUrl)) extraPaths.add(p);
	}

	const report: SwarmCampaignReport = {
		swarmId: opts.swarmId,
		waves: totalWaves,
		completedWaves: waveResults.length,
		confirmedFindings,
		waveResults,
	};
	writeFileSync(
		join(opts.runDir, "swarm-report.json"),
		`${JSON.stringify(report, null, 2)}\n`,
		{ mode: 0o600 },
	);
	return report;
}
