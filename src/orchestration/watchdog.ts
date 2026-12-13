// Super-agent Watchdog: external control loop for infrastructure + model drift detection
// Implements the Watchdog from DeepSeek Harness paper:
// - Independent control loop (separate process/session)
// - Monitors infra errors (PID, heartbeat, I/O)
// - Detects model drift/loops (semantic stall, reasoning loops)
// - Auto-recovers or escalates

import { writeHeartbeat, readHeartbeat, } from "./watchdog-heartbeat.ts";
import type { Router } from "./router.ts";

export interface WatchdogConfig {
	checkIntervalMs: number;           // how often to run checks
	pidCheckEnabled: boolean;          // Level 1: PID alive
	heartbeatMaxAgeMs: number;         // Level 2: heartbeat freshness
	outputCheckWindowMs: number;       // Level 3a: recent output
	staleTaskThresholdMs: number;      // Level 3b: stuck tasks
	semanticStallThreshold: number;    // Level 4: semantic progress stall
	maxConsecutiveUnhealthy: number;   // trips before escalation
	recoveryActions: RecoveryAction[]; // what to do on failure
}

export const DEFAULT_WATCHDOG_CONFIG: WatchdogConfig = {
	checkIntervalMs: 30000,            // 30 seconds
	pidCheckEnabled: true,
	heartbeatMaxAgeMs: 60000,          // 60 seconds
	outputCheckWindowMs: 300000,       // 5 minutes
	staleTaskThresholdMs: 600000,      // 10 minutes
	semanticStallThreshold: 3,         // 3 consecutive stalled turns
	maxConsecutiveUnhealthy: 3,
	recoveryActions: [
		{ type: "restart_worker", maxRetries: 2 },
		{ type: "escalate_to_router", maxRetries: 1 },
		{ type: "alert_human", maxRetries: 1 },
	],
};

export type RecoveryActionType =
	| "restart_worker"
	| "escalate_to_router"
	| "compact_context"
	| "switch_model"
	| "alert_human"
	| "kill_and_replan";

export interface RecoveryAction {
	type: RecoveryActionType;
	maxRetries: number;
	params?: Record<string, unknown>;
}

export interface WatchdogState {
	healthy: boolean;
	checks: {
		pid: boolean;
		heartbeat: boolean;
		output: boolean;
		staleTasks: boolean;
		semanticStall: boolean;
	};
	consecutiveUnhealthy: number;
	lastCheckAt: number;
	alerts: WatchdogAlert[];
}

export interface WatchdogAlert {
	level: "warn" | "critical";
	message: string;
	timestamp: number;
	checks: WatchdogState["checks"];
	recoveryAction?: RecoveryActionType;
}

export interface MonitoredTarget {
	id: string;
	type: "router" | "worker" | "session";
	pid?: number;
	sessionId?: string;
	cwd: string;
	lastOutputAt: number;
	turnCount: number;
	semanticStallCount: number;
	busy?: boolean;
}

export class Watchdog {
	private config: WatchdogConfig;
	private targets: Map<string, MonitoredTarget> = new Map();
	private state: WatchdogState;
	private timer: ReturnType<typeof setInterval> | null = null;
	private router?: Router;
	private recoveryCounts: Map<string, number> = new Map();
	private unhealthyStreaks: Map<string, number> = new Map();
	private checkInFlight = false;
	private onRecover?: (action: RecoveryAction, target: MonitoredTarget) => Promise<boolean> | boolean;
	private onAlert?: (alert: WatchdogAlert) => void;
	private onRecovery?: (action: RecoveryActionType, targetId: string, success: boolean) => void;

	constructor(
		config: Partial<WatchdogConfig> = {},
		options: {
			router?: Router;
			onAlert?: (alert: WatchdogAlert) => void;
			onRecovery?: (action: RecoveryActionType, targetId: string, success: boolean) => void;
			onRecover?: (action: RecoveryAction, target: MonitoredTarget) => Promise<boolean> | boolean;
		} = {}
	) {
		this.config = { ...DEFAULT_WATCHDOG_CONFIG, ...config };
		this.router = options.router;
		this.onAlert = options.onAlert;
		this.onRecovery = options.onRecovery;
		this.onRecover = options.onRecover;

		this.state = {
			healthy: true,
			checks: {
				pid: true,
				heartbeat: true,
				output: true,
				staleTasks: true,
				semanticStall: true,
			},
			consecutiveUnhealthy: 0,
			lastCheckAt: 0,
			alerts: [],
		};
	}

	// Register a target to monitor (router, worker, or session)
	registerTarget(target: MonitoredTarget): void {
		this.targets.set(target.id, target);
	}

	unregisterTarget(id: string): void {
		this.targets.delete(id);
		this.resetRecovery(id);
	}

	private resetRecovery(id: string): void {
		for (const key of this.recoveryCounts.keys()) {
			if (key.startsWith(id + ":")) this.recoveryCounts.delete(key);
		}
		this.unhealthyStreaks.delete(id);
	}

	// Update target's activity (called by the monitored component)
	heartbeat(id: string): void {
		const target = this.targets.get(id);
		if (target) {
			target.lastOutputAt = Date.now();
			if (target.type === "worker") {
				target.turnCount++;
			}
		}
		// Also write to file-based heartbeat for external watchdog
		if (target?.pid) {
			writeHeartbeat(target.pid, target.cwd, Date.now());
		}
	}

	updateSemanticStall(id: string, stalled: boolean): void {
		const target = this.targets.get(id);
		if (target) {
			if (stalled) target.semanticStallCount++;
			else target.semanticStallCount = 0;
		}
	}

	// Start the watchdog loop
	start(): void {
		if (this.timer) return;
		this.timer = setInterval(() => {
			void this.runChecks().catch((error) => console.error("[Watchdog] Check loop failed:", error));
		}, this.config.checkIntervalMs);
		this.timer.unref?.();
		// Run immediately without creating an unhandled rejection.
		void this.runChecks().catch((error) => console.error("[Watchdog] Initial check failed:", error));
	}

	stop(): void {
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = null;
		}
	}

	/** Check immediately without starting or depending on the periodic loop. */
	async checkNow(): Promise<WatchdogState> {
		await this.runChecks();
		return this.getState();
	}

	// Main check loop
	private async runChecks(): Promise<void> {
		if (this.checkInFlight) return;
		this.checkInFlight = true;
		try {
			this.state.lastCheckAt = Date.now();
			const aggregate: WatchdogState["checks"] = {
				pid: true, heartbeat: true, output: true, staleTasks: true, semanticStall: true,
			};
			let anyUnhealthy = false;
			for (const target of this.targets.values()) {
				const checks = await this.checkTarget(target);
				for (const key of Object.keys(aggregate) as (keyof typeof aggregate)[]) {
					aggregate[key] = aggregate[key] && checks[key];
				}
				if (!Object.values(checks).every(Boolean)) {
					anyUnhealthy = true;
					this.unhealthyStreaks.set(target.id, (this.unhealthyStreaks.get(target.id) ?? 0) + 1);
					await this.handleUnhealthy(target, checks);
				} else {
					// Recovery budgets belong to an incident, not the worker's lifetime.
					this.resetRecovery(target.id);
				}
			}
			this.state.healthy = !anyUnhealthy;
			this.state.checks = aggregate;
			this.state.consecutiveUnhealthy = anyUnhealthy ? this.state.consecutiveUnhealthy + 1 : 0;
			if ([...this.unhealthyStreaks.values()].some((streak) =>
				streak >= this.config.maxConsecutiveUnhealthy)) await this.escalate();
		} finally {
			this.checkInFlight = false;
		}
	}

	private async checkTarget(target: MonitoredTarget): Promise<WatchdogState["checks"]> {
		const now = Date.now();
		const checks: WatchdogState["checks"] = {
			pid: true,
			heartbeat: true,
			output: true,
			staleTasks: true,
			semanticStall: true,
		};

		// Level 1: PID check
		if (this.config.pidCheckEnabled && target.pid) {
			try {
				process.kill(target.pid, 0);
				checks.pid = true;
			} catch {
				checks.pid = false;
			}
		}

		// Level 2: Heartbeat check (file-based)
		if (target.type === "session" && target.sessionId && target.pid) {
			const hb = readHeartbeat();
			checks.heartbeat = Boolean(hb && hb.pid === target.pid && hb.cwd === target.cwd && now - hb.ts < this.config.heartbeatMaxAgeMs);
		}

		// Idle routers are healthy without output. Busy workers must continue
		// producing progress within the configured liveness window.
		const outputAge = now - target.lastOutputAt;
		checks.output = !target.busy || outputAge < this.config.outputCheckWindowMs;
		checks.staleTasks = !target.busy || outputAge < this.config.staleTaskThresholdMs;

		// Level 4: Semantic stall check (model drift/loop detection)
		checks.semanticStall = target.semanticStallCount < this.config.semanticStallThreshold;

		return checks;
	}

	private async handleUnhealthy(target: MonitoredTarget, checks: WatchdogState["checks"]): Promise<void> {
		const alert: WatchdogAlert = {
			level: (this.unhealthyStreaks.get(target.id) ?? 0) >= 3 ? "critical" : "warn",
			message: `Target ${target.id} (${target.type}) unhealthy: ${JSON.stringify(checks)}`,
			timestamp: Date.now(),
			checks,
		};

		this.state.alerts.push(alert);
		if (this.state.alerts.length > 100) this.state.alerts.shift(); // cap

		try { this.onAlert?.(alert); } catch (error) { console.error("[Watchdog] Alert handler failed:", error); }

		// Recovery is only successful when a real host callback confirms it.
		// Logging an intention or returning optimistically is not a recovery.
		for (const action of this.config.recoveryActions) {
			const key = `${target.id}:${action.type}`;
			const count = this.recoveryCounts.get(key) ?? 0;
			if (count >= action.maxRetries) continue;
			const success = await this.executeRecovery(action, target);
			this.recoveryCounts.set(key, count + 1);
			this.onRecovery?.(action.type, target.id, success);
			// Do not escalate to the next tier until this action's retry budget is spent.
			if (success || count + 1 < action.maxRetries) break;
		}
	}

	private async executeRecovery(action: RecoveryAction, target: MonitoredTarget): Promise<boolean> {
		try {
			if (this.onRecover) return await this.onRecover(action, target);
			// No built-in action is allowed to claim success without an orchestrator
			// that can actually restart, replan, or notify. In particular, never
			// SIGTERM the host process: Router and workers may share that PID.
			return false;
		} catch (error) {
			console.error(`[Watchdog] Recovery action ${action.type} failed:`, error);
			return false;
		}
	}

	private async escalate(): Promise<void> {
		const alert: WatchdogAlert = {
			level: "critical",
			message: `Watchdog: ${this.state.consecutiveUnhealthy} consecutive unhealthy checks. System may be stuck.`,
			timestamp: Date.now(),
			checks: this.state.checks,
			recoveryAction: "alert_human",
		};

		this.state.alerts.push(alert);
		try { this.onAlert?.(alert); } catch (error) { console.error("[Watchdog] Escalation handler failed:", error); }
		console.error("[Watchdog] ESCALATION:", alert.message);
	}

	getState(): WatchdogState {
		return { ...this.state, alerts: [...this.state.alerts] };
	}

	getTarget(id: string): MonitoredTarget | undefined {
		return this.targets.get(id);
	}

	getAllTargets(): MonitoredTarget[] {
		return Array.from(this.targets.values());
	}

	// Static factory for standalone watchdog (separate process)
	static async runStandalone(
		targets: MonitoredTarget[],
		config: Partial<WatchdogConfig> = {}
	): Promise<void> {
		const watchdog = new Watchdog(config);
		for (const t of targets) watchdog.registerTarget(t);
		watchdog.start();

		// Handle shutdown signals
		const cleanup = () => {
			watchdog.stop();
			process.exit(0);
		};
		process.on("SIGTERM", cleanup);
		process.on("SIGINT", cleanup);

		// Keep process alive
		await new Promise(() => {});
	}
}
// Integration with Router for worker monitoring
export function createWatchdogForRouter(
	router: Router,
	cwd: string,
	pid: number,
	options: {
		onAlert?: (alert: WatchdogAlert) => void;
		onRecovery?: (action: RecoveryActionType, targetId: string, success: boolean) => void;
		onRecover?: (action: RecoveryAction, target: MonitoredTarget) => Promise<boolean> | boolean;
	} = {},
	config: Partial<WatchdogConfig> = {},
): Watchdog {
	const watchdog = new Watchdog(config, { ...options, router });

	watchdog.registerTarget({
		id: "router",
		type: "router",
		pid,
		cwd,
		lastOutputAt: Date.now(),
		turnCount: 0,
		semanticStallCount: 0,
	});

	// Auto-register workers from router subscriptions
	const routerState = router.getState();
	for (const [taskId, sub] of routerState.activeSubscriptions) {
		watchdog.registerTarget({
			id: `worker-${taskId}`,
			type: "worker",
			sessionId: sub.workerSessionId,
			cwd,
			lastOutputAt: Date.now(),
			turnCount: 0,
			semanticStallCount: 0,
		});
	}

	return watchdog;
}