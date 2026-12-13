// Test/validation engine: runs registered plugins against one fixture
// through the full lifecycle with per-case time budgets and audit trail.
// Read-only by construction: plugins receive fixture text, never exec.

import { AuditTrail } from "./audit.ts";
import { EvidenceCollector } from "./evidence.ts";
import { normalize } from "./normalize.ts";
import { checkFixtureBudget, TimeoutError, withTimeout } from "./limits.ts";
import type { PluginRegistry } from "./plugins.ts";
import { InProcessAdapter, type SandboxAdapter } from "./sandbox-adapter.ts";
import type {
	EngineState,
	FixtureTarget,
	NormalizedFinding,
	ResourceLimits,
} from "./types.ts";
import { DEFAULT_LIMITS } from "./types.ts";
import { crossCheck } from "./verify.ts";

export interface EngineReport {
	runId: string;
	state: EngineState;
	findings: NormalizedFinding[];
	timedOut: string[];
	errors: { pluginId: string; message: string }[];
}

export class TestEngine {
	private state: EngineState = "PENDING";

	constructor(
		private readonly plugins: PluginRegistry,
		private readonly audit: AuditTrail,
		private readonly sandbox: SandboxAdapter = new InProcessAdapter(),
	) {}

	get currentState(): EngineState {
		return this.state;
	}

	private setState(runId: string, actor: string, next: EngineState): void {
		this.state = next;
		this.audit.append(runId, actor, `engine:${next.toLowerCase()}`);
	}

	async run(
		runId: string,
		fixture: FixtureTarget,
		pluginIds?: string[],
		limits: ResourceLimits = DEFAULT_LIMITS,
	): Promise<EngineReport> {
		const blocked = this.sandbox.unavailableReason();
		if (blocked !== null) {
			this.setState(runId, "engine", "FAILED");
			throw new Error(`sandbox unavailable, run refused: ${blocked}`);
		}
		checkFixtureBudget(fixture.content, limits);
		const selected = pluginIds
			? pluginIds.map((id) => {
					const plugin = this.plugins.get(id);
					if (!plugin) throw new Error(`unknown plugin: ${id}`);
					return plugin;
				})
			: this.plugins.list();
		if (selected.length > limits.maxCasesPerRun) {
			throw new Error(`too many cases (${selected.length} > ${limits.maxCasesPerRun})`);
		}

		this.setState(runId, "engine", "RUNNING");
		const collector = new EvidenceCollector();
		const timedOut: string[] = [];
		const errors: { pluginId: string; message: string }[] = [];
		let cancelled = false;

		this.setState(runId, "engine", "COLLECTING");
		for (const plugin of selected) {
			try {
				const hits = await withTimeout(
					Promise.resolve(
						this.sandbox.execute(plugin, {
							runId,
							fixture,
							isCancelled: () => cancelled,
						}),
					),
					limits.perCaseTimeoutMs,
				);
				for (const hit of hits) collector.add(plugin.id, hit);
				this.audit.append(runId, plugin.id, "case:completed", {
					hits: hits.length,
				});
			} catch (error) {
				if (error instanceof TimeoutError) {
					timedOut.push(plugin.id);
					this.audit.append(runId, plugin.id, "case:timed-out");
				} else {
					errors.push({
						pluginId: plugin.id,
						message: error instanceof Error ? error.message : String(error),
					});
					this.audit.append(runId, plugin.id, "case:error");
				}
			}
		}

		this.setState(runId, "engine", "NORMALIZING");
		const normalized = normalize(collector.list(), limits.maxFindings);
		this.setState(runId, "engine", "VERIFYING");
		const findings = crossCheck(normalized);
		this.setState(
			runId,
			"engine",
			timedOut.length > 0 && findings.length === 0 ? "TIMED_OUT" : "DONE",
		);
		cancelled = true;
		return { runId, state: this.state, findings, timedOut, errors };
	}
}
