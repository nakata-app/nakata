import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TurnState } from "../interactive-core/turn-state.ts";
import type { LLMProvider } from "../provider/provider.ts";
import { createSession } from "../session/store.ts";
import { clearWakeup, scheduleWakeup } from "../tasks/wakeup-store.ts";
import { createLoopController } from "./loop-controller.ts";

const roots: string[] = [];
const previousRuntimeHome = process.env.SVELKA_RUNTIME_HOME;
const previousWatchdog = process.env.SVELKA_WATCHDOG;

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	if (previousRuntimeHome === undefined) delete process.env.SVELKA_RUNTIME_HOME;
	else process.env.SVELKA_RUNTIME_HOME = previousRuntimeHome;
	if (previousWatchdog === undefined) delete process.env.SVELKA_WATCHDOG;
	else process.env.SVELKA_WATCHDOG = previousWatchdog;
});

function tempRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "svelka-loop-cancel-"));
	roots.push(root);
	return root;
}

async function waitUntil(predicate: () => boolean, timeoutMs = 500): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error("condition did not settle");
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

describe("TUI autonomous controller cancellation ownership", () => {
	test("an active goal check installs an Esc-abortable owner until the provider stops", async () => {
		const root = tempRoot();
		process.env.SVELKA_RUNTIME_HOME = root;
		process.env.SVELKA_WATCHDOG = "1"; // suppress host launchd cleanup in the test
		const cwd = join(root, "workspace");
		const handle = createSession(cwd, root);
		let providerSignal: AbortSignal | undefined;
		let providerStarted!: () => void;
		const started = new Promise<void>((resolve) => { providerStarted = resolve; });
		const provider: LLMProvider = {
			type: "openai",
			model: "fixture",
			async *complete(request) {
				providerSignal = request.signal;
				providerStarted();
				await new Promise<void>((resolve) => {
					if (request.signal?.aborted) return resolve();
					request.signal?.addEventListener("abort", () => resolve(), { once: true });
				});
			},
			async completeSync() { return ""; },
			async healthCheck() { return true; },
			async listModels() { return ["fixture"]; },
		};
		const turnAcRef: { current: AbortController | null } = { current: null };
		let busy = false;
		const events: unknown[] = [];
		const turnState = { apply: (event: unknown) => { events.push(event); } } as unknown as TurnState;
		const runtimeAbort = new AbortController();
		const controller = createLoopController({
			runtime: { ctx: { cwd }, signal: runtimeAbort.signal },
			turnState,
			runTurnDeps: {
				sessionRef: { current: handle },
				providerRef: { current: provider },
				modelRef: { current: "fixture" },
				systemPromptRef: { current: "" },
				turnAcRef,
			},
			isBusy: () => busy,
			hasQueuedWork: () => false,
			setBusy: (value) => { busy = value; },
			setTurnStartMs: () => {},
			submit: () => {},
			requestRender: () => {},
			drainQueued: () => false,
			installCompactedSession: () => {},
		});
		controller.setActiveGoal({
			condition: "the check is satisfied",
			iterations: 0,
			setAt: Date.now(),
			judgeErrors: 0,
		});

		controller.dispatchContinuation();
		await started;
		expect(busy).toBe(true);
		expect(turnAcRef.current).not.toBeNull();
		expect(providerSignal?.aborted).toBe(false);

		turnAcRef.current!.abort(new Error("Esc"));
		await waitUntil(() => !busy);

		expect(providerSignal?.aborted).toBe(true);
		expect(turnAcRef.current).toBeNull();
		controller.dispose();
	});

	test("when-idle /loop honors ScheduleWakeup delay and stopLoop cancels pending wakeup", async () => {
		const root = tempRoot();
		process.env.SVELKA_RUNTIME_HOME = root;
		process.env.SVELKA_WATCHDOG = "1";
		const cwd = join(root, "workspace");
		const handle = createSession(cwd, root);
		const submitted: string[] = [];
		const turnState = { apply: () => {} } as unknown as TurnState;
		const controller = createLoopController({
			runtime: { ctx: { cwd }, signal: new AbortController().signal },
			turnState,
			runTurnDeps: {
				sessionRef: { current: handle },
				providerRef: { current: {} as LLMProvider },
				modelRef: { current: "fixture" },
				systemPromptRef: { current: "" },
				turnAcRef: { current: null },
			},
			isBusy: () => false,
			hasQueuedWork: () => false,
			setBusy: () => {},
			setTurnStartMs: () => {},
			submit: (text) => { submitted.push(text); },
			requestRender: () => {},
			drainQueued: () => false,
			installCompactedSession: () => {},
		});

		controller.configureLoop("/loop watch tests", ["watch", "tests"]);
		expect(submitted).toEqual(["watch tests"]);
		submitted.length = 0;

		scheduleWakeup({ delayMs: 80, prompt: "delayed check", reason: "waiting for build" });
		controller.dispatchContinuation();
		await new Promise((resolve) => setTimeout(resolve, 25));
		expect(submitted).toEqual([]);
		await waitUntil(() => submitted.length === 1, 500);
		expect(submitted).toEqual(["delayed check"]);

		// Verify stopLoop cancels an armed wakeup cleanly.
		submitted.length = 0;
		scheduleWakeup({ delayMs: 60, prompt: "must not fire", reason: "cancelled" });
		controller.dispatchContinuation();
		controller.stopLoop();
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(submitted).toEqual([]);
		clearWakeup();
		controller.dispose();
	});
});
