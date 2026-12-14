import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LLMProvider } from "../provider/provider.ts";
import { ToolRegistry } from "../tools/registry.ts";
import type { Router } from "./router.ts";
import { createRouter } from "./router.ts";
import { createSubscriptionManager, type SubscriptionManager } from "./subscription.ts";
import { SuperAgent, type SuperAgentContext } from "./super-agent.ts";
import { Worker, type WorkerState, type WorkerResult } from "./worker.ts";
import type { Watchdog } from "./watchdog.ts";

let root = "";
let cwd = "";
let home = "";
const agents: SuperAgent[] = [];
const routers: Router[] = [];
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "gen050-resilience-"));
	cwd = join(root, "repo");
	home = join(root, "home");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(home, { recursive: true });
});
afterEach(async () => {
	for (const agent of agents.splice(0)) await agent.stop();
	for (const router of routers.splice(0)) router.stop();
	if (root) rmSync(root, { recursive: true, force: true });
});

function context(): SuperAgentContext {
	return {
		cwd, home, provider: { model: "fixture" } as LLMProvider,
		baseRegistry: new ToolRegistry(),
		baseCtx: { cwd, env: {}, readFileState: new Map() },
	};
}
function worker(taskId: string): Worker {
	const c = context();
	return new Worker({
		taskId, task: "Deterministic test fixture", workerType: "code",
		cwd, home, provider: c.provider, baseRegistry: c.baseRegistry,
		baseCtx: c.baseCtx,
	}, { model: "fixture", workerType: "code" });
}
function manager(config: Parameters<typeof createSubscriptionManager>[1] = {}) {
	return createSubscriptionManager("test-router", config, cwd, home);
}
function agent(config: ConstructorParameters<typeof SuperAgent>[1] = {}) {
	const a = new SuperAgent(context(), config);
	agents.push(a);
	return a;
}
function internals(a: SuperAgent) {
	return a as unknown as {
		router: Router;
		subscriptionManager: SubscriptionManager;
		watchdog: Watchdog;
		activeWorkers: Map<string, Worker>;
		pendingEvents: Map<string, Array<{ taskId: string; triggerType: string; content: string; eventId?: string }>>;
		handleRecovery(action: string, targetId: string, success: boolean): void;
		markBackpressure(taskId: string, reason: string): void;
	};
}
function markRunning(w: Worker, startedAt: number, lastProgressAt: number) {
	const internal = w as unknown as { state: WorkerState; lastProgressAt: number | null };
	internal.state.status = "running";
	internal.state.startedAt = startedAt;
	internal.lastProgressAt = lastProgressAt;
}

// Worker: exact inflight accounting, bounded drain and recovery reset.
test("worker pending snapshot has zero inflight and no phantom queue", () => {
	const w = worker("pending");
	expect(w.getWorkerHealthSnapshot(1234)).toMatchObject({
		status: "pending", inflightCount: 0, inflightAgeMs: 0,
		queueDepth: 0, lastProgressAt: null, draining: false,
	});
});

test("worker running snapshot tracks exact inflight and progress ages", () => {
	const w = worker("running");
	markRunning(w, 1000, 1150);
	expect(w.getWorkerHealthSnapshot(2000)).toMatchObject({
		inflightCount: 1, inflightAgeMs: 1000,
		lastProgressAt: 1150, sinceLastProgressMs: 850,
	});
});

test("worker age metrics clamp negative clock skew", () => {
	const w = worker("skew");
	markRunning(w, 2000, 2500);
	expect(w.getWorkerHealthSnapshot(1000)).toMatchObject({
		inflightAgeMs: 0, sinceLastProgressMs: 0,
	});
});

test("worker draining pending work cancels without executing", async () => {
	const w = worker("cancelled");
	expect(await w.drainPendingTasks(20)).toBe(true);
	expect(w.getWorkerHealthSnapshot().status).toBe("cancelled");
	expect(w.getWorkerHealthSnapshot().draining).toBe(true);
	expect(w.execute()).rejects.toThrow("draining");
});

test("worker running drain times out rather than hanging", async () => {
	const w = worker("blocked");
	markRunning(w, 1000, 1100);
	(w as unknown as { execution: Promise<WorkerResult> }).execution = new Promise(() => {});
	expect(await w.drainPendingTasks(2)).toBe(false);
	expect(w.getWorkerHealthSnapshot(2000).inflightCount).toBe(1);
	expect(w.getWorkerHealthSnapshot(2000).draining).toBe(true);
});

test("worker running drain succeeds after a completed execution", async () => {
	const w = worker("settled");
	markRunning(w, 1000, 1100);
	const internal = w as unknown as { execution: Promise<WorkerResult>; state: WorkerState };
	let resolve!: (result: WorkerResult) => void;
	internal.execution = new Promise((done) => { resolve = done; });
	const drain = w.drainPendingTasks(100);
	internal.state.status = "completed";
	resolve({ summary: "ok", confidence: 1, findings: "", isError: false });
	expect(await drain).toBe(true);
	expect(w.getWorkerHealthSnapshot(2000).inflightCount).toBe(0);
});

test("worker recovery clears drain intent and stale progress timestamp", async () => {
	const w = worker("recoverable");
	await w.drainPendingTasks();
	w.markForRecovery();
	expect(w.getWorkerHealthSnapshot()).toMatchObject({
		status: "pending", draining: false, lastProgressAt: null,
	});
});

// Subscriptions: bounded delivery, durable ack, idempotent restart hygiene.
test("subscription resubscribe to same worker is idempotent", () => {
	const m = manager();
	const sub = m.subscribe("same", "worker-1", "github");
	const recorded = m.recordQueuedEvent({ taskId: "same", triggerType: "github", content: "followup" });
	expect(recorded).toBeDefined();
	expect(m.subscribe("same", "worker-1", "github")).toBe(sub);
	expect(m.getDeliveryHealthSnapshot().subscriptions[0]?.pendingEvents).toBe(1);
});

test("subscription restart rebind retains pending delivery and rejects stale cleanup", () => {
	const m = manager();
	m.subscribe("restart", "old", "github");
	m.recordQueuedEvent({ taskId: "restart", triggerType: "github", content: "important" });
	m.subscribe("restart", "new", "github");
	expect(m.unsubscribe("restart", "old")).toBe(false);
	expect(m.getSubscription("restart")?.workerSessionId).toBe("new");
	expect(m.getDeliveryHealthSnapshot().pendingEvents).toBe(1);
	expect(m.unsubscribe("restart", "new")).toBe(true);
	expect(m.unsubscribe("restart", "new")).toBe(false);
});

test("subscription unknown task cannot pretend delivery occurred", () => {
	const m = manager();
	expect(m.recordQueuedEvent({ taskId: "missing", triggerType: "github", content: "no worker" })).toBeUndefined();
	expect(m.getDeliveryHealthSnapshot().droppedEvents).toBe(0);
});

test("subscription duplicate event ID is accepted only once", () => {
	const m = manager();
	m.subscribe("duplicate", "worker", "github");
	const event = { taskId: "duplicate", triggerType: "github", content: "once", eventId: "evt-1" };
	const first = m.recordQueuedEvent(event);
	expect(m.recordQueuedEvent(event)).toEqual(first);
	expect(m.getDeliveryHealthSnapshot().pendingEvents).toBe(1);
	expect(m.getSubscription("duplicate")?.eventCount).toBe(2);
});

test("subscription bounded admission rejects overflow with diagnostic but no content leak", () => {
	const m = manager({ maxPendingEventsPerSubscription: 2 });
	m.subscribe("limited", "worker", "github");
	expect(m.recordQueuedEvent({ taskId: "limited", triggerType: "github", content: "first" })).toBeDefined();
	expect(m.recordQueuedEvent({ taskId: "limited", triggerType: "github", content: "second" })).toBeDefined();
	expect(m.recordQueuedEvent({ taskId: "limited", triggerType: "github", content: "secret-not-in-health" })).toBeUndefined();
	const health = m.getDeliveryHealthSnapshot(123456);
	expect(health.pendingEvents).toBe(2);
	expect(health.droppedEvents).toBe(1);
	expect(health.recentDeadLetters[0]?.reason).toBe("capacity_exceeded");
	expect(JSON.stringify(health)).not.toContain("secret-not-in-health");
});

test("subscription dead-letter history stays bounded under repeated overload", () => {
	const m = manager({ maxPendingEventsPerSubscription: 0, maxDeadLetters: 2 });
	m.subscribe("limit", "worker", "github");
	for (let i = 0; i < 12; i++) {
		m.recordQueuedEvent({ taskId: "limit", triggerType: "github", content: "failed" + i, eventId: "e-" + i });
	}
	const health = m.getDeliveryHealthSnapshot();
	expect(health.droppedEvents).toBe(12);
	expect(health.recentDeadLetters.map((item) => item.eventId)).toEqual(["e-10", "e-11"]);
});

test("subscription delivery acknowledgement is idempotent and frees capacity", () => {
	const m = manager({ maxPendingEventsPerSubscription: 1 });
	m.subscribe("ack", "worker", "github");
	m.recordQueuedEvent({ taskId: "ack", triggerType: "github", content: "a", eventId: "evt-a" });
	m.acknowledgeQueuedEvents("ack", ["evt-a", "evt-a"]);
	expect(m.getDeliveryHealthSnapshot().pendingEvents).toBe(0);
	expect(m.recordQueuedEvent({ taskId: "ack", triggerType: "github", content: "b", eventId: "evt-b" })).toBeDefined();
	expect(m.getDeliveryHealthSnapshot().pendingEvents).toBe(1);
});

test("subscription delivery acknowledgement survives durable manager restart", async () => {
	const r = createRouter(cwd, {}, home);
	routers.push(r);
	const first = createSubscriptionManager(r.getSession().id, {}, cwd, home);
	first.subscribe("durable", "session", "github");
	first.recordQueuedEvent({ taskId: "durable", triggerType: "github", content: "a", eventId: "ack-me" });
	first.acknowledgeQueuedEvents("durable", ["ack-me"]);
	const restored = createSubscriptionManager(r.getSession().id, {}, cwd, home);
	expect(restored.getSubscription("durable")?.deliveredEventIds).toEqual(["ack-me"]);
	expect(restored.getDeliveryHealthSnapshot().pendingEvents).toBe(0);
});

test("subscription health is sorted, deterministic and does not mutate subscriber state", () => {
	const m = manager();
	m.subscribe("z", "z-session", "github");
	m.subscribe("a", "a-session", "chat");
	const before = m.getSubscription("a")?.eventCount;
	const one = m.getDeliveryHealthSnapshot(1000000);
	const two = m.getDeliveryHealthSnapshot(1000000);
	expect(one).toEqual(two);
	expect(one.subscriptions.map((s) => s.taskId)).toEqual(["a", "z"]);
	expect(m.getSubscription("a")?.eventCount).toBe(before);
});

// End-to-end correlated diagnostics (actual Router/Subscription/Worker/Watchdog instances).
test("super-agent empty orchestration report is healthy and deterministic", () => {
	const a = agent();
	const first = a.getOrchestrationHealthReport(1000000);
	expect(first.healthy).toBe(true);
	expect(first.workers).toEqual([]);
	expect(first.inflightCount).toBe(0);
	expect(first.queuedEventCount).toBe(0);
	expect(a.getOrchestrationHealthReport(1000000)).toEqual(first);
});

test("super-agent detects orphaned routes before worker recovery", async () => {
	const a = agent();
	await internals(a).router.route({ taskId: "orphan", triggerType: "github", content: "review PR" });
	const report = a.getOrchestrationHealthReport();
	expect(report.router.orphanedTaskIds).toEqual(["orphan"]);
	expect(report.healthy).toBe(false);
});

test("super-agent correlates running worker, queue, subscriber and watchdog stall", async () => {
	const a = agent({ watchdog: { outputCheckWindowMs: 1000 } });
	const i = internals(a);
	await i.router.route({ taskId: "busy-task", triggerType: "github", content: "review PR" });
	const w = worker("busy-task");
	markRunning(w, Date.now() - 5000, Date.now() - 4000);
	i.router.bindWorkerSession("busy-task", w.getSessionId());
	i.subscriptionManager.subscribe("busy-task", w.getSessionId(), "github");
	i.activeWorkers.set("busy-task", w);
	i.pendingEvents.set("busy-task", [{ taskId: "busy-task", triggerType: "github", content: "next" }]);
	i.subscriptionManager.recordQueuedEvent({ taskId: "busy-task", triggerType: "github", content: "durable next" });
	i.watchdog.registerTarget({
		id: "worker-busy-task", type: "worker", cwd, lastOutputAt: Date.now() - 5000,
		turnCount: 0, semanticStallCount: 3, busy: true,
	});
	const report = a.getOrchestrationHealthReport(Date.now());
	expect(report.inflightCount).toBe(1);
	expect(report.queuedEventCount).toBe(1);
	expect(report.stalledTaskIds).toEqual(["busy-task"]);
	expect(report.workers[0]?.subscriberSessionId).toBe(w.getSessionId());
	expect(report.workers[0]?.durablePendingEvents).toBe(1);
	expect(report.workers[0]?.watchdogOutputAgeMs).toBeGreaterThan(4000);
	expect(report.healthy).toBe(false);
});

test("super-agent recovery history is bounded and includes outcomes", () => {
	const a = agent();
	for (let n = 0; n < 70; n++) internals(a).handleRecovery("restart_worker", "worker-" + n, n % 2 === 0);
	const history = a.getOrchestrationHealthReport().watchdog.recoveryHistory;
	expect(history).toHaveLength(64);
	expect(history[0]?.targetId).toBe("worker-6");
	expect(history.at(-1)?.success).toBe(false);
});

test("super-agent quarantine reports blocked task without inventing worker execution", () => {
	const a = agent();
	internals(a).markBackpressure("blocked", "delivery budget exhausted");
	const report = a.getOrchestrationHealthReport();
	expect(report.router.quarantinedTaskIds).toEqual(["blocked"]);
	expect(report.backpressuredTaskIds).toEqual(["blocked"]);
	expect(report.workers).toEqual([]);
	expect(report.healthy).toBe(false);
});

test("super-agent pass-through overflow escalates without altering queued tasks", async () => {
	const a = agent();
	const i = internals(a);
	await i.router.route({ taskId: "overloaded", triggerType: "github", content: "review PR" });
	const w = worker("overloaded");
	i.activeWorkers.set("overloaded", w);
	i.subscriptionManager.subscribe("overloaded", w.getSessionId(), "github");
	i.pendingEvents.set("overloaded", Array.from({ length: 100 }, (_, j) => ({
		taskId: "overloaded", triggerType: "github", content: "queued " + j,
	})));
	const decision = await a.processEvent({ taskId: "overloaded", triggerType: "github", content: "one more" });
	expect(decision.action).toBe("escalate");
	expect(a.getOrchestrationHealthReport().router.quarantinedTaskIds).toContain("overloaded");
	expect(a.getOrchestrationHealthReport().queuedEventCount).toBe(100);
});

test("super-agent refuses subscription backpressure without enqueueing phantom event", async () => {
	const a = agent({ subscription: { maxPendingEventsPerSubscription: 0 } });
	const i = internals(a);
	await i.router.route({ taskId: "refused", triggerType: "github", content: "review PR" });
	const w = worker("refused");
	i.activeWorkers.set("refused", w);
	i.subscriptionManager.subscribe("refused", w.getSessionId(), "github");
	const decision = await a.processEvent({ taskId: "refused", triggerType: "github", content: "rejected follow-up" });
	expect(decision.action).toBe("escalate");
	expect(a.getOrchestrationHealthReport().subscriptions.droppedEvents).toBe(1);
	expect(a.getOrchestrationHealthReport().queuedEventCount).toBe(0);
});

test("subscription direct pass-through enforces the same bounded delivery contract", async () => {
	const m = manager({ maxPendingEventsPerSubscription: 1 });
	m.subscribe("direct", "worker", "github");
	const first = await m.processEvent({ taskId: "direct", triggerType: "github", content: "accepted", eventId: "direct-1" });
	expect(first.action).toBe("pass_through");
	const duplicate = await m.processEvent({ taskId: "direct", triggerType: "github", content: "accepted", eventId: "direct-1" });
	expect(duplicate.action).toBe("pass_through");
	const blocked = await m.processEvent({ taskId: "direct", triggerType: "github", content: "rejected", eventId: "direct-2" });
	expect(blocked.action).toBe("escalate");
	expect(m.getDeliveryHealthSnapshot().pendingEvents).toBe(1);
	expect(m.getDeliveryHealthSnapshot().droppedEvents).toBe(1);
});
