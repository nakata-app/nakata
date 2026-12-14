import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRouter, type Router } from "./router.ts";
import { readSession } from "../session/store.ts";
import { Watchdog, DEFAULT_WATCHDOG_CONFIG, type MonitoredTarget } from "./watchdog.ts";
import { classifyHeadlessStop, shouldAutoResume, DEFAULT_AUTO_RESUME_CONFIG } from "./auto-resume.ts";

let root = "";
let cwd = "";
let home = "";
const activeRouters: Router[] = [];

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "gen049-orchestration-"));
	cwd = join(root, "cwd");
	home = join(root, "home");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(home, { recursive: true });
});
afterEach(() => {
	for (const router of activeRouters.splice(0)) router.stop();
	if (root) rmSync(root, { recursive: true, force: true });
});

function router() {
	const instance = createRouter(cwd, {}, home);
	activeRouters.push(instance);
	return instance;
}
function busy(id: string): MonitoredTarget {
	return { id, type: "worker", cwd: process.cwd(),
		lastOutputAt: Date.now() - 60 * 60_000, turnCount: 0,
		semanticStallCount: 0, busy: true };
}

test("router: completed memory and pending subscription IDs do not poison new events", async () => {
	const r = router();
	await r.route({ taskId: "fix-test-class-done", triggerType: "manual", content: "implement this" });
	r.completeSubscription("fix-test-class-done", 3);
	await r.route({ taskId: "fix-test-class-pending", triggerType: "manual", content: "implement this" });
	const decision = await r.route({ taskId: "new-greeting", triggerType: "manual", content: "Hello, how are you?" });
	expect(decision.workerType).toBe("conversation");
	expect(r.getState().globalMemory).toContain("fix-test-class-done");
	expect(r.getState().activeSubscriptions.has("fix-test-class-pending")).toBe(true);
});

test("router: Unicode whole-word matching avoids substring collisions", async () => {
	const r = router();
	for (const word of ["classic", "classify", "prefix", "suffix", "latest", "protest", "defined"]) {
		const decision = await r.route({ taskId: "boundary-" + word, triggerType: "manual", content: word });
		expect(decision.workerType).toBe("conversation");
	}
});

test("router: English and Turkish intent routes all three specialized workers", async () => {
	const r = router();
	const cases: Array<[string, string]> = [
		["Please implement a function", "code"],
		["HATAYI DÜZELT", "code"],
		["KOD için YAMA uygula", "code"],
		["Research the latest paper", "research"],
		["İncele ve karşılaştır", "research"],
		["ARAŞTIR ve ÖZETLE", "research"],
		["Perform cleanup and backup", "maintenance"],
		["BAKIM ve TEMİZLİK", "maintenance"],
		["Lütfen yedekle", "maintenance"],
	];
	for (const [i, [content, expected]] of cases.entries()) {
		const decision = await r.route({ taskId: "bilingual-" + i, triggerType: "manual", content });
		expect(decision.workerType).toBe(expected);
	}
});

test("router: chat and IM preserve greetings but route clear code and PR tasks", async () => {
	const r = router();
	const cases: Array<[string, string, string]> = [
		["im", "Hello, how are you?", "conversation"],
		["chat", "The weather is nice", "conversation"],
		["im", "Please fix the bug in src/auth.ts", "code"],
		["chat", "Please refactor the login function", "code"],
		["chat", "Can you review pull request #42?", "code"],
		["im", "Debug this " + String.fromCharCode(96).repeat(3) + "ts code", "code"],
	];
	for (const [i, [triggerType, content, expected]] of cases.entries()) {
		const decision = await r.route({ taskId: "chat-" + i, triggerType, content });
		expect(decision.workerType).toBe(expected);
	}
});

test("router: injected classifier receives full history even though fallback uses event alone", async () => {
	const contexts: string[] = [];
	const r = createRouter(cwd, {}, home, async ({ context }) => { contexts.push(context); return null; });
	activeRouters.push(r);
	await r.route({ taskId: "fix-test-class-old", triggerType: "manual", content: "implement" });
	r.completeSubscription("fix-test-class-old", 1);
	await r.route({ taskId: "pending-task", triggerType: "manual", content: "implement" });
	const decision = await r.route({ taskId: "clean-task", triggerType: "manual", content: "Hello" });
	expect(decision.workerType).toBe("conversation");
	expect(contexts.at(-1)).toContain("GLOBAL MEMORY:");
	expect(contexts.at(-1)).toContain("ACTIVE SUBSCRIPTIONS:");
});

test("router: redact secrets from both global memory and durable router snapshots", async () => {
	const r = router();
	const secret = "sk-proj-" + "A".repeat(34);
	await r.route({ taskId: "job-" + secret, triggerType: "github", content: "Review this PR" });
	const snapshotsBefore = readSession(r.getSession().id, cwd, home)
		.filter((m) => m.type === "system" && m.content.startsWith("ROUTER_STATE:"));
	expect(snapshotsBefore.length).toBeGreaterThan(0);
	expect(snapshotsBefore.some((m) => m.content.includes(secret))).toBe(false);
	r.completeSubscription("job-" + secret, 2);
	expect(r.getState().globalMemory).not.toContain(secret);
	expect(r.getState().globalMemory).toContain("[redacted: secret]");
	const snapshots = readSession(r.getSession().id, cwd, home);
	expect(snapshots.some((m) => m.content.includes(secret))).toBe(false);
});

test("watchdog: default human alert is reachable after other recovery budgets are exhausted", async () => {
	expect(DEFAULT_WATCHDOG_CONFIG.recoveryActions.at(-1)?.maxRetries).toBe(1);
	const actions: string[] = [];
	const w = new Watchdog({ maxConsecutiveUnhealthy: 100 }, {
		onRecover: async (action) => { actions.push(action.type); return false; },
	});
	w.registerTarget(busy("worker"));
	for (let i = 0; i < 5; i++) await w.checkNow();
	expect(actions).toEqual([
		"restart_worker", "restart_worker", "escalate_to_router", "alert_human",
	]);
	expect(w.getState().healthy).toBe(false);
	expect(w.getState().lastCheckAt).toBeGreaterThan(0);
});

test("watchdog: explicit zero retry disables action", async () => {
	const actions: string[] = [];
	const w = new Watchdog({ recoveryActions: [{ type: "alert_human", maxRetries: 0 }] }, {
		onRecover: (action) => { actions.push(action.type); return false; },
	});
	w.registerTarget(busy("worker"));
	await w.checkNow();
	expect(actions).toEqual([]);
});

test("watchdog: healthy check resets recovery budget for subsequent incidents", async () => {
	const actions: string[] = [];
	const w = new Watchdog({
		outputCheckWindowMs: 1000, staleTaskThresholdMs: 1000,
		maxConsecutiveUnhealthy: 100,
		recoveryActions: [{ type: "restart_worker", maxRetries: 2 }],
	}, { onRecover: (action) => { actions.push(action.type); return false; } });
	w.registerTarget(busy("worker"));
	await w.checkNow();
	await w.checkNow();
	expect(actions).toHaveLength(2);
	w.getTarget("worker")!.lastOutputAt = Date.now();
	expect((await w.checkNow()).healthy).toBe(true);
	w.getTarget("worker")!.lastOutputAt = Date.now() - 60_000;
	await w.checkNow();
	expect(actions).toHaveLength(3);
});

test("watchdog: unregister removes retry and streak state for reused IDs", async () => {
	let attempts = 0;
	const w = new Watchdog({
		maxConsecutiveUnhealthy: 100,
		recoveryActions: [{ type: "restart_worker", maxRetries: 1 }],
	}, { onRecover: () => { attempts++; return false; } });
	w.registerTarget(busy("reused"));
	await w.checkNow();
	w.unregisterTarget("reused");
	w.registerTarget(busy("reused"));
	await w.checkNow();
	expect(attempts).toBe(2);
});

test("watchdog: per-target streaks do not mix alternating unhealthy targets", async () => {
	const escalations: string[] = [];
	const w = new Watchdog({
		outputCheckWindowMs: 1000, staleTaskThresholdMs: 1000,
		maxConsecutiveUnhealthy: 3, recoveryActions: [],
	}, { onAlert: (alert) => {
		if (alert.message.startsWith("Watchdog:")) escalations.push(alert.message);
	} });
	const a = busy("a");
	const b = busy("b");
	b.lastOutputAt = Date.now();
	w.registerTarget(a);
	w.registerTarget(b);
	await w.checkNow();
	await w.checkNow();
	a.lastOutputAt = Date.now();
	b.lastOutputAt = Date.now() - 60_000;
	await w.checkNow();
	await w.checkNow();
	expect(w.getState().consecutiveUnhealthy).toBe(4);
	expect(escalations).toHaveLength(0);
	await w.checkNow();
	expect(escalations).toHaveLength(1);
});

test("auto-resume: auth, authorization and permanent billing failures abort without retries", () => {
	for (const error of [
		"401 Unauthorized: Invalid API key", "403 Forbidden",
		"billing quota permanently disabled", "insufficient_quota",
		"authentication failed", "permission denied", "invalid-key",
	]) {
		const stop = classifyHeadlessStop({ exitCode: 1, error });
		expect(stop.kind).toBe("unknown_error");
		expect(shouldAutoResume(stop).action).toBe("abort");
	}
});

test("auto-resume: context overflow resumes below limit then aborts at threshold", () => {
	for (const error of [
		"context length exceeded", "context_length_exceeded", "maximum context length",
		"prompt is too long", "context window exceeded", "too many tokens",
	]) {
		const first = classifyHeadlessStop({ exitCode: 1, error, contextPressureCount: 1 });
		expect(first).toEqual({ kind: "context_pressure", tokensUsed: 0, maxContext: 0, consecutive: 1 });
		expect(shouldAutoResume(first).action).toBe("resume");
		const last = classifyHeadlessStop({ exitCode: 1, error, contextPressureCount: 3 });
		expect(shouldAutoResume(last).action).toBe("abort");
	}
});

test("auto-resume: transient HTTP, socket and Turkish provider failures are retryable", () => {
	for (const error of [
		"HTTP 429", "HTTP 502", "HTTP 503", "HTTP 529", "overloaded",
		"service unavailable", "ECONNRESET", "ETIMEDOUT", "EPIPE", "socket hang up",
		"limitiniz aşıldı", "model şu anda dolu", "geçici yoğunluk", "dakikalık token limit",
	]) {
		const stop = classifyHeadlessStop({ exitCode: 1, error });
		expect(stop.kind).toBe("provider_error");
		expect(shouldAutoResume(stop).action).toBe("resume");
	}
});

test("auto-resume: backoff reaches 300s ceiling and invalid attempts remain bounded", () => {
	const config = { ...DEFAULT_AUTO_RESUME_CONFIG, maxProviderAttempts: 100 };
	for (const [attempt, delaySeconds] of [[1, 30], [2, 60], [3, 120],
		[4, 240], [5, 300], [6, 300], [50, 300]]) {
		const result = shouldAutoResume({ kind: "provider_error", message: "HTTP 503", attempt }, config);
		expect(result).toEqual({ action: "resume", delaySeconds });
	}
	for (const attempt of [-5, NaN, Infinity, -Infinity]) {
		const decision = shouldAutoResume({ kind: "provider_error", message: "temporary", attempt }, config);
		expect(decision.action).toBe("resume");
		if (decision.action === "resume") {
			expect(Number.isFinite(decision.delaySeconds)).toBe(true);
			expect(decision.delaySeconds).toBeLessThanOrEqual(300);
		}
	}
});
