import { describe, expect, test } from "bun:test";
import { createTurnState } from "../interactive-core/turn-state.ts";
import { createModelController } from "./model-controller.ts";
import { createSessionLifecycleController } from "./session-lifecycle.ts";
import type { TuiRuntime } from "./shared/index.tsx";
import type { ComposerEditState } from "./shared/vim.ts";
import { dispatchTuiSlashCommand } from "./slash-dispatch.ts";
import type { SessionConflictView } from "./view.ts";

function stubTurnEnv() {
	const turnState = createTurnState({ maxRows: 100, maxLiveTextBytes: 64 * 1024 });
	const runtime = {
		model: "test-model",
		systemPrompt: "system",
		provider: { completeSync: async () => "pong" },
		ctx: { cwd: process.cwd() },
		session: { id: "sess-1", path: "/tmp/sess-1.jsonl" },
		commandRegistry: { infos: () => [] },
		getLiveContext: () => ({ cwd: process.cwd() }),
	} as unknown as TuiRuntime;
	const runTurnDeps = {
		model: "test-model",
		providerRef: { current: runtime.provider },
		modelRef: { current: "test-model" },
		systemPromptRef: { current: "system" },
		sessionRef: { current: runtime.session },
		contextTokens: 0,
	};
	return { turnState, runtime, runTurnDeps };
}

describe("createModelController", () => {
	test("applyModel is a no-op when selecting the active model", () => {
		const { turnState, runtime, runTurnDeps } = stubTurnEnv();
		let renders = 0;
		const ctl = createModelController({
			runtime,
			turnState,
			runTurnDeps,
			getEffort: () => "medium",
			setEffort: () => {},
			getModelPicker: () => null,
			getModelPanel: () => null,
			requestRender: () => {
				renders += 1;
			},
		});
		ctl.applyModel("test-model");
		expect(renders).toBe(0);
		expect(turnState.snapshot().rows).toHaveLength(0);
	});

	test("applyEffort updates effort level and emits system confirmation", () => {
		const { turnState, runtime, runTurnDeps } = stubTurnEnv();
		let effort = "medium";
		let renders = 0;
		const prev = process.env.SVELKA_EFFORT;
		try {
			const ctl = createModelController({
				runtime,
				turnState,
				runTurnDeps,
				getEffort: () => effort,
				setEffort: (next) => {
					effort = next;
				},
				getModelPicker: () => null,
				getModelPanel: () => null,
				requestRender: () => {
					renders += 1;
				},
			});
			ctl.applyEffort("high");
			expect(effort).toBe("high");
			expect(renders).toBe(1);
			const rows = turnState.snapshot().rows;
			expect(rows.at(-1)?.content).toContain("Effort level: high");
		} finally {
			if (prev === undefined) delete process.env.SVELKA_EFFORT;
			else process.env.SVELKA_EFFORT = prev;
		}
	});
});

describe("createSessionLifecycleController", () => {
	test("resolveSessionConflict cancel clears conflict and triggers render", () => {
		const { turnState, runtime, runTurnDeps } = stubTurnEnv();
		let conflict: SessionConflictView | null = {
			id: "abc",
			cwd: process.cwd(),
			label: "demo",
			holderPid: 123,
			holderStartedAt: Date.now(),
			selected: 0,
		};
		let renders = 0;
		const ctl = createSessionLifecycleController({
			runtime,
			turnState,
			runTurnDeps,
			closeOverlaysForConflict: () => {},
			setSessionConflict: (c) => {
				conflict = c;
			},
			getSessionConflict: () => conflict,
			setContextTokens: () => {},
			getSessionTabsOpen: () => false,
			getSessionTabsCache: () => [],
			setSessionTabsCache: () => {},
			setSessionTabsSessionId: () => {},
			resetViewStateForSessionSwap: () => {},
			requestRender: () => {
				renders += 1;
			},
		});
		ctl.resolveSessionConflict("cancel");
		expect(conflict).toBeNull();
		expect(renders).toBe(1);
	});
});

describe("dispatchTuiSlashCommand", () => {
	test("handles /thinking, /vim, /tabs, and /answer locally", () => {
		const { turnState, runtime, runTurnDeps } = stubTurnEnv();
		let vim = false;
		let tabs = false;
		let renders = 0;
		const editState: ComposerEditState = {
			vimMode: "insert",
			vimOperator: null,
			undoStack: [],
			redoStack: [],
			killRing: null,
		};
		const modelCtl = createModelController({
			runtime,
			turnState,
			runTurnDeps,
			getEffort: () => "medium",
			setEffort: () => {},
			getModelPicker: () => null,
			getModelPanel: () => null,
			requestRender: () => {
				renders += 1;
			},
		});
		const sessionCtl = createSessionLifecycleController({
			runtime,
			turnState,
			runTurnDeps,
			closeOverlaysForConflict: () => {},
			setSessionConflict: () => {},
			getSessionConflict: () => null,
			setContextTokens: () => {},
			getSessionTabsOpen: () => tabs,
			getSessionTabsCache: () => [],
			setSessionTabsCache: () => {},
			setSessionTabsSessionId: () => {},
			resetViewStateForSessionSwap: () => {},
			requestRender: () => {
				renders += 1;
			},
		});
		const baseDeps = {
			runtime,
			turnState,
			loopCtl: {
				activeGoal: () => null,
				goalPaused: () => false,
				clearGoal: () => null,
				setGoalPaused: () => {},
				stopLoop: () => {},
				setActiveGoal: () => {},
				configureLoop: () => {},
				armedFlag: () => false,
			} as unknown as Parameters<typeof dispatchTuiSlashCommand>[1]["loopCtl"],
			modelCtl,
			sessionCtl,
			sessionBrowser: {
				getCwd: () => runtime.ctx.cwd,
				requestRender: () => {},
				isCurrentPicker: () => false,
				isCurrentPanel: () => false,
			},
			editState,
			themeNames: () => ["graphite"],
			loadedThemeName: () => "graphite",
			getEffort: () => "medium",
			getMouseMode: () => "select" as const,
			applyMouseMode: () => {},
			applyTheme: () => {},
			sessionId: () => "sess-1",
			isBusy: () => false,
			setBusy: () => {},
			isPttBusy: () => false,
			pttCancelRecording: () => {},
			submit: () => {},
			delegateTerminal: async () => {},
			startBtw: () => {},
			runManualCompact: () => {},
			runRecap: () => {},
			openSwarmInspector: () => {},
			openSessionPicker: () => {},
			loadSessionPickerDetail: () => {},
			loadSessionDetail: () => {},
			openInsights: () => {},
			wizardMouseEnter: () => {},
			refreshWirePresence: () => {},
			getWireAgents: () => [],
			getWireDockOpen: () => false,
			setWireDockOpen: () => {},
			setHoveredWirePeerId: () => {},
			setWirePicker: () => {},
			getSessionTabsOpen: () => tabs,
			setSessionTabsOpen: (open: boolean) => {
				tabs = open;
			},
			setHoveredSessionTabId: () => {},
			setLastSessionTabsHitMap: () => {},
			getVimEnabled: () => vim,
			setVimEnabled: (enabled: boolean) => {
				vim = enabled;
			},
			setAnswerOverlay: () => {},
			setImageWizard: () => {},
			setWhatsAppSetup: () => {},
			getQuestion: () => null,
			setQuestion: () => {},
			setQuestionState: () => {},
			getPendingVideoFlags: () => null,
			setPendingVideoFlags: () => {},
			getPendingScheduleWhen: () => null,
			setPendingScheduleWhen: () => {},
			setPendingCothinkModel: () => {},
			setModelPicker: () => {},
			setModelPanel: () => {},
			setThemePicker: () => {},
			setEffortPicker: () => {},
			setSkillPicker: () => {},
			setHelpPanel: () => {},
			setDiffViewer: () => {},
			getSessionPicker: () => null,
			getSessionPanel: () => null,
			setSessionPanel: () => {},
			getVoiceInputEnabled: () => false,
			setVoiceInputEnabled: () => {},
			getLoraBridge: () => null,
			setLoraBridge: () => {},
			setLoraPending: () => {},
			voiceOutRef: { current: false },
			requestRender: () => {
				renders += 1;
			},
		};

		expect(dispatchTuiSlashCommand("/vim", baseDeps)).toBe(true);
		expect(vim).toBe(true);
		expect(editState.vimMode).toBe("normal");

		expect(dispatchTuiSlashCommand("/tabs on", baseDeps)).toBe(true);
		expect(tabs).toBe(true);

		expect(dispatchTuiSlashCommand("/thinking off", baseDeps)).toBe(true);
		expect(turnState.thinkingCollapsed).toBe(true);

		expect(dispatchTuiSlashCommand("/answer", baseDeps)).toBe(true);
		expect(turnState.snapshot().rows.at(-1)?.status).toBe("error");
		expect(renders).toBe(4);
	});
});
