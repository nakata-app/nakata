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
			getQuestion: () => null,
			setQuestion: () => {},
			setQuestionState: () => {},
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

	test("/recap opens an interactive chooser when invoked without arguments and dispatches direct args immediately", () => {
		const { turnState, runtime, runTurnDeps } = stubTurnEnv();
		const recapCalls: string[][] = [];
		type PromptArg = NonNullable<Parameters<Parameters<typeof dispatchTuiSlashCommand>[1]["setQuestion"]>[0]>;
		const askedList: PromptArg[] = [];
		let questionStates = 0;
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
			requestRender: () => {},
		});
		const sessionCtl = createSessionLifecycleController({
			runtime,
			turnState,
			runTurnDeps,
			closeOverlaysForConflict: () => {},
			setSessionConflict: () => {},
			getSessionConflict: () => null,
			setContextTokens: () => {},
			getSessionTabsOpen: () => false,
			getSessionTabsCache: () => [],
			setSessionTabsCache: () => {},
			setSessionTabsSessionId: () => {},
			resetViewStateForSessionSwap: () => {},
			requestRender: () => {},
		});

		const deps: Parameters<typeof dispatchTuiSlashCommand>[1] = {
			runtime,
			turnState,
			loopCtl: { configureLoop: () => {}, activeGoal: () => null, goalPaused: () => false, clearGoal: () => null, setGoalPaused: () => {} } as unknown as Parameters<typeof dispatchTuiSlashCommand>[1]["loopCtl"],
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
			sessionId: () => "sess-recap-test",
			isBusy: () => false,
			setBusy: () => {},
			isPttBusy: () => false,
			pttCancelRecording: () => {},
			submit: () => {},
			delegateTerminal: async () => {},
			startBtw: () => {},
			runManualCompact: () => {},
			runRecap: (args) => recapCalls.push(args),
			openSwarmInspector: () => {},
			openSessionPicker: () => {},
			loadSessionPickerDetail: () => {},
			loadSessionDetail: () => {},
			openInsights: () => {},
			refreshWirePresence: () => {},
			getWireAgents: () => [],
			getWireDockOpen: () => false,
			setWireDockOpen: () => {},
			setHoveredWirePeerId: () => {},
			setWirePicker: () => {},
			getSessionTabsOpen: () => false,
			setSessionTabsOpen: () => {},
			setHoveredSessionTabId: () => {},
			setLastSessionTabsHitMap: () => {},
			getVimEnabled: () => false,
			setVimEnabled: () => {},
			setAnswerOverlay: () => {},
			getQuestion: () => askedList.at(-1) ?? null,
			setQuestion: (q) => {
				if (q) askedList.push(q);
			},
			setQuestionState: (qs) => {
				if (qs) questionStates += 1;
			},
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
			requestRender: () => {},
		};

		expect(dispatchTuiSlashCommand("/recap", deps)).toBe(true);
		expect(recapCalls).toEqual([]);
		expect(askedList).toHaveLength(1);
		const qPrompt = askedList[0]!;
		expect(qPrompt.header).toBe("Recap");
		expect(questionStates).toBe(1);

		qPrompt.resolve(["Closed sessions (last 5)"]);
		qPrompt.resolve(["Current session (detailed)"]);
		qPrompt.resolve(["oauth startup bug"]);
		expect(recapCalls).toEqual([["closed"], ["now"], ["oauth startup bug"]]);

		expect(dispatchTuiSlashCommand("/recap closed", deps)).toBe(true);
		expect(dispatchTuiSlashCommand("/recap now", deps)).toBe(true);
		expect(recapCalls).toEqual([
			["closed"],
			["now"],
			["oauth startup bug"],
			["closed"],
			["now"],
		]);
	});

	test("toggles NakataYe mode cleanly with /ye and switches from another voice without turning off", () => {
		const { turnState, runtime, runTurnDeps } = stubTurnEnv();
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
			requestRender: () => {},
		});
		const sessionCtl = createSessionLifecycleController({
			runtime,
			turnState,
			runTurnDeps,
			closeOverlaysForConflict: () => {},
			setSessionConflict: () => {},
			getSessionConflict: () => null,
			setContextTokens: () => {},
			getSessionTabsOpen: () => false,
			getSessionTabsCache: () => [],
			setSessionTabsCache: () => {},
			setSessionTabsSessionId: () => {},
			resetViewStateForSessionSwap: () => {},
			requestRender: () => {},
		});
		const voiceOutRef = { current: false };
		let currentVoice = "sonji";
		let currentPersona: string | null = null;
		let voiceInput = false;
		let stops = 0;
		let greetings = 0;
		type Deps = Parameters<typeof dispatchTuiSlashCommand>[1];
		const deps: Deps = {
			runtime,
			turnState,
			loopCtl: { configureLoop: () => {}, activeGoal: () => null, goalPaused: () => false, clearGoal: () => null, setGoalPaused: () => {}, armedFlag: () => false } as unknown as Deps["loopCtl"],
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
			sessionId: () => "sess-ye",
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
			refreshWirePresence: () => {},
			getWireAgents: () => [],
			getWireDockOpen: () => false,
			setWireDockOpen: () => {},
			setHoveredWirePeerId: () => {},
			setWirePicker: () => {},
			getSessionTabsOpen: () => false,
			setSessionTabsOpen: () => {},
			setHoveredSessionTabId: () => {},
			setLastSessionTabsHitMap: () => {},
			getVimEnabled: () => false,
			setVimEnabled: () => {},
			setAnswerOverlay: () => {},
			getQuestion: () => null,
			setQuestion: () => {},
			setQuestionState: () => {},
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
			getVoiceInputEnabled: () => voiceInput,
			setVoiceInputEnabled: (v: boolean) => {
				voiceInput = v;
			},
			getLoraBridge: () => ({ stop: () => {} } as unknown as ReturnType<Deps["getLoraBridge"]>),
			setLoraBridge: () => {},
			setLoraPending: () => {},
			voiceOutRef,
			getVoiceOutputVoice: () => currentVoice,
			setVoiceOutput: ({ enabled, voiceId, persona }) => {
				voiceOutRef.current = enabled;
				if (voiceId) currentVoice = voiceId;
				currentPersona = enabled ? (persona ?? null) : null;
			},
			stopVoicePlayback: () => {
				stops += 1;
			},
			speakVoiceGreeting: () => {
				greetings += 1;
			},
			requestRender: () => {},
		};

		// 1. Voice is on with "sonji": /ye should switch to kanye (not toggle off).
		voiceOutRef.current = true;
		currentVoice = "sonji";
		expect(dispatchTuiSlashCommand("/ye", deps)).toBe(true);
		expect(voiceOutRef.current).toBe(true);
		expect(currentVoice).toBe("kanye");
		expect<string | null>(currentPersona).toBe("kanye");
		expect(voiceInput).toBe(true);
		expect(greetings).toBe(1);

		// 2. /ye stop interrupts playback without turning mode off.
		expect(dispatchTuiSlashCommand("/ye stop", deps)).toBe(true);
		expect(stops).toBe(1);
		expect(voiceOutRef.current).toBe(true);

		// 3. /ye again toggles OFF cleanly.
		expect(dispatchTuiSlashCommand("/ye", deps)).toBe(true);
		expect(voiceOutRef.current).toBe(false);
		expect(currentPersona).toBeNull();
		expect(stops).toBe(2);

		// 4. /ye from OFF turns ON again.
		expect(dispatchTuiSlashCommand("/ye", deps)).toBe(true);
		expect(voiceOutRef.current).toBe(true);
		expect(currentVoice).toBe("kanye");
		expect(greetings).toBe(2);
	});
});
