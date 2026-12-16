import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LLMProvider } from "../provider/provider.ts";
import { appendMessage, createSession, resolveSessionPath } from "../session/store.ts";
import { loadSavedRecap } from "../session/summary.ts";
import {
	createSessionOpsController,
	isCompactCommand,
	queueCompactWhileBusy,
	type SessionOpsControllerDeps,
	type SwarmInspectorNavState,
} from "./session-ops-controller.ts";
import type { InsightsPanelView } from "./view.ts";

const tempDirs: string[] = [];
let prevNakataHome: string | undefined;
let prevSvelkaHome: string | undefined;

beforeEach(() => {
	prevNakataHome = process.env.NAKATA_RUNTIME_HOME;
	prevSvelkaHome = process.env.SVELKA_RUNTIME_HOME;
	const isolatedHome = mkdtempSync(join(tmpdir(), "nakata-session-ops-home-"));
	tempDirs.push(isolatedHome);
	process.env.NAKATA_RUNTIME_HOME = isolatedHome;
	process.env.SVELKA_RUNTIME_HOME = isolatedHome;
});

afterEach(() => {
	if (prevNakataHome === undefined) delete process.env.NAKATA_RUNTIME_HOME;
	else process.env.NAKATA_RUNTIME_HOME = prevNakataHome;
	if (prevSvelkaHome === undefined) delete process.env.SVELKA_RUNTIME_HOME;
	else process.env.SVELKA_RUNTIME_HOME = prevSvelkaHome;
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

function makeTempCwd(): string {
	const dir = mkdtempSync(join(tmpdir(), "nakata-session-ops-cwd-"));
	tempDirs.push(dir);
	return dir;
}

function makeHarness(overrides: Partial<SessionOpsControllerDeps> = {}) {
	const cwd = makeTempCwd();
	const session = createSession(cwd);
	let transcriptScroll = 0;
	let swarmInspector: SwarmInspectorNavState | null = null;
	let insightsPanel: InsightsPanelView | null = null;
	let busy = false;
	const busyHistory: boolean[] = [];
	let turnStartMs = 0;
	let renderCount = 0;
	const events: unknown[] = [];
	const compactedCalls: unknown[] = [];

	const fakeProvider: LLMProvider = {
		type: "anthropic",
		model: "claude-sonnet-4-5",
		async *complete() {
			throw new Error("provider failure");
		},
		async completeSync() {
			throw new Error("provider failure");
		},
		async healthCheck() {
			return true;
		},
		async listModels() {
			return ["claude-sonnet-4-5"];
		},
	};

	const deps: SessionOpsControllerDeps = {
		getCwd: () => cwd,
		getSessionId: () => session.id,
		getModel: () => "claude-sonnet-4-5",
		getProvider: () => fakeProvider,
		getPermissionMode: () => "default",
		getToolCount: () => 5,
		getCommandCount: () => 12,
		getMcpConnectedNames: () => ["fs"],
		getMcpDeferredNames: () => [],
		getFleetGroups: () => [],
		getFleetFocus: () => null,
		getTranscriptScroll: () => transcriptScroll,
		setTranscriptScroll: (next) => {
			transcriptScroll = next;
		},
		getSwarmInspector: () => swarmInspector,
		setSwarmInspector: (next) => {
			swarmInspector = next;
		},
		getInsightsPanel: () => insightsPanel,
		setInsightsPanel: (next) => {
			insightsPanel = next;
		},
		isBusy: () => busy,
		setBusy: (value) => {
			busy = value;
			busyHistory.push(value);
		},
		setTurnStartMs: (ms) => {
			turnStartMs = ms;
		},
		turnState: {
			apply: (event) => {
				events.push(event);
			},
		},
		installCompactedSession: (compacted, priorTruncated, tool) => {
			compactedCalls.push({ compacted, priorTruncated, tool });
		},
		requestRender: () => {
			renderCount += 1;
		},
		...overrides,
	};

	return {
		cwd,
		session,
		ctl: createSessionOpsController(deps),
		state: {
			get transcriptScroll() {
				return transcriptScroll;
			},
			set transcriptScroll(v: number) {
				transcriptScroll = v;
			},
			get swarmInspector() {
				return swarmInspector;
			},
			get insightsPanel() {
				return insightsPanel;
			},
			get busy() {
				return busy;
			},
			set busy(v: boolean) {
				busy = v;
			},
			busyHistory,
			get turnStartMs() {
				return turnStartMs;
			},
			get renderCount() {
				return renderCount;
			},
			events,
			compactedCalls,
		},
	};
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error("Timed out waiting for async controller state");
		await Bun.sleep(10);
	}
}

describe("createSessionOpsController", () => {
	test("openSwarmInspector saves scroll offset and closeSwarmInspector restores it exactly", () => {
		const { ctl, state } = makeHarness();
		state.transcriptScroll = 42;

		ctl.openSwarmInspector();
		expect(state.swarmInspector).not.toBeNull();
		expect(state.swarmInspector?.savedScroll).toBe(42);
		expect(state.swarmInspector?.stack).toHaveLength(1);
		expect(state.renderCount).toBe(1);

		// Simulate scroll moving while inspector is open
		state.transcriptScroll = 0;
		ctl.closeSwarmInspector();
		expect(state.swarmInspector).toBeNull();
		expect(state.transcriptScroll).toBe(42);

		// Closing when already closed is a safe no-op
		state.transcriptScroll = 7;
		ctl.closeSwarmInspector();
		expect(state.transcriptScroll).toBe(7);
	});

	test("runManualCompact is a no-op when busy and reports empty session cleanly", async () => {
		const { ctl, state } = makeHarness();
		state.busy = true;
		ctl.runManualCompact();
		expect(state.events).toHaveLength(0);
		expect(state.renderCount).toBe(0);

		state.busy = false;
		ctl.runManualCompact();
		await waitUntil(() => !state.busy);
		expect(state.busyHistory).toEqual([true, false]);
		expect(state.turnStartMs).toBeGreaterThan(0);
		expect(state.events).toHaveLength(2);
		expect(state.events[0]).toMatchObject({ type: "tool_start", name: "Compact" });
		expect(state.events[1]).toMatchObject({
			type: "tool_finish",
			content: "Nothing to compact yet.",
			isError: false,
		});
		expect(state.compactedCalls).toHaveLength(0);
	});

	test("runRecap('closed') renders offline digest synchronously without toggling busy", () => {
		const { ctl, state } = makeHarness();
		ctl.runRecap(["closed"]);
		expect(state.busy).toBe(false);
		expect(state.busyHistory).toEqual([]);
		expect(state.renderCount).toBe(1);
		expect(state.events).toHaveLength(1);
		expect(state.events[0]).toMatchObject({
			type: "system",
			isError: false,
		});
	});

	test("runRecap handles empty sessions and provider failures while always clearing busy", async () => {
		const { session, ctl, state } = makeHarness();
		ctl.runRecap([]);
		await waitUntil(() => !state.busy);
		expect(state.events[0]).toMatchObject({ type: "tool_start", name: "Recap" });
		expect(state.events[1]).toMatchObject({
			type: "tool_finish",
			content: "Nothing to recap yet.",
			isError: false,
		});

		// Add a valid ConversationMessage so buildAwaySummary runs against the failing fakeProvider
		appendMessage(session, { type: "user", content: "hello" });
		ctl.runRecap([]);
		await waitUntil(() => !state.busy && state.events.length >= 4);
		const lastEvent = state.events[state.events.length - 1] as {
			type: string;
			content: string;
			isError: boolean;
		};
		expect(lastEvent.type).toBe("tool_finish");
		expect(lastEvent.isError).toBe(true);
		expect(lastEvent.content).toContain("provider failure");
		expect(state.busy).toBe(false);
	});

	test("runRecap formats provider summary as a system card, removes stale recap rows, and persists recap", async () => {
		const removedPrefixes: string[] = [];
		const okProvider: LLMProvider = {
			type: "anthropic",
			model: "claude-sonnet-4-5",
			async *complete() {
				/* unused by recap */
			},
			async completeSync() {
				return "**Goal & Scope**\n- Test akışı tamamlandı.";
			},
			async healthCheck() {
				return true;
			},
			async listModels() {
				return ["claude-sonnet-4-5"];
			},
		};
		const { cwd, session, ctl, state } = makeHarness({
			getProvider: () => okProvider,
			turnState: {
				apply: (event) => {
					state.events.push(event);
				},
				removeSystemRows: (prefix) => {
					removedPrefixes.push(prefix);
					return 0;
				},
			},
		});
		appendMessage(session, { type: "user", content: "durum nedir" });

		ctl.runRecap([]);
		await waitUntil(() => !state.busy && state.events.length >= 3);
		expect(state.events[1]).toMatchObject({
			type: "tool_finish",
			content: "Summarised 1 message.",
			isError: false,
		});
		expect(removedPrefixes).toEqual(["※ recap:"]);
		expect(state.events[2]).toMatchObject({
			type: "system",
			isError: false,
		});
		const sys = state.events[2] as { content: string };
		expect(sys.content).toStartWith("※ recap:\n");
		expect(sys.content).toContain("Test akışı tamamlandı.");
		expect(loadSavedRecap(resolveSessionPath(cwd, session.id))).toContain("Test akışı tamamlandı.");
	});

	test("openInsights immediately builds and mounts an InsightsPanelView for the requested tab", () => {
		const { ctl, state } = makeHarness();
		ctl.openInsights("usage");
		expect(state.insightsPanel).not.toBeNull();
		expect(state.insightsPanel?.tab).toBe("usage");
		expect(state.insightsPanel?.toolCount).toBe(5);
		expect(state.insightsPanel?.commandCount).toBe(12);
		expect(state.renderCount).toBeGreaterThanOrEqual(1);
	});

	test("queueCompactWhileBusy queues /compact once without duplicates and triggers onCompactSettled after runManualCompact", async () => {
		expect(isCompactCommand("/compact")).toBe(true);
		expect(isCompactCommand("  /COMPACT  ")).toBe(true);
		expect(isCompactCommand("/compact focus on tests")).toBe(true);
		expect(isCompactCommand("/compacting")).toBe(false);
		expect(isCompactCommand("please compact")).toBe(false);

		const pending: string[] = ["follow-up question"];
		const first = queueCompactWhileBusy(pending, " /compact ");
		expect(first.status).toBe("queued");
		expect(first.message).toContain("/compact queued");
		expect(pending).toEqual(["follow-up question", "/compact"]);

		const second = queueCompactWhileBusy(pending, "/compact");
		expect(second.status).toBe("already-queued");
		expect(second.message).toContain("already queued");
		expect(pending).toEqual(["follow-up question", "/compact"]);

		let settledCount = 0;
		const { ctl, state } = makeHarness({
			onCompactSettled: () => {
				settledCount += 1;
			},
		});
		ctl.runManualCompact();
		await waitUntil(() => !state.busy);
		expect(settledCount).toBe(1);
	});
});
