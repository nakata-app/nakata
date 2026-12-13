import { describe, expect, test } from "bun:test";
import type { InspectableDetail, InspectableSession } from "../director/session-list.ts";
import {
	handleOverlayHistoryNav,
	handleOverlayInterrupt,
	handleSwarmInspectorOverlayKey,
	type OverlayHistoryNavDeps,
	type OverlayInterruptDeps,
} from "./overlay-navigation.ts";
import type { SwarmInspectorNavState } from "./session-ops-controller.ts";
import { mainView, swarmFrame, workerFrame } from "./swarm-nav.ts";
import type { InsightsPanelView, ModelPickerView } from "./view.ts";

function makeBaseHistoryDeps(
	overrides: Partial<OverlayHistoryNavDeps> = {},
): OverlayHistoryNavDeps {
	return {
		getReverseSearch: () => null,
		getBtwOverlay: () => null,
		getAnswerOverlay: () => null,
		getImageWizard: () => null,
		handleImageWizardKey: () => {},
		getPermission: () => null,
		getPermissionIndex: () => 0,
		setPermissionIndex: () => {},
		hasQuestion: () => false,
		handleQuestionAction: () => {},
		getThemePicker: () => null,
		getModelPicker: () => null,
		getEffortPicker: () => null,
		getSkillPicker: () => null,
		getSessionConflict: () => null,
		getSessionPicker: () => null,
		loadSessionPickerDetail: () => {},
		getHelpPanel: () => null,
		getSwarmInspector: () => null,
		inspectorRowCount: () => 0,
		getSessionPanel: () => null,
		loadSessionDetail: () => {},
		getInsightsPanel: () => null,
		getInsightsPanelMax: () => 0,
		getModelPanel: () => null,
		...overrides,
	};
}

function makeBaseInterruptDeps(
	overrides: Partial<OverlayInterruptDeps> = {},
): OverlayInterruptDeps {
	return {
		getReverseSearch: () => null,
		setReverseSearch: () => {},
		getBtwOverlay: () => null,
		dismissBtwOverlay: () => {},
		getAnswerOverlay: () => null,
		setAnswerOverlay: () => {},
		getImageWizard: () => null,
		handleImageWizardKey: () => {},
		getWhatsAppSetup: () => null,
		dismissWhatsAppSetup: () => {},
		getPendingVideoFlags: () => null,
		setPendingVideoFlags: () => {},
		turnState: { apply: () => 0 },
		getThemePicker: () => null,
		setThemePicker: () => {},
		getModelPicker: () => null,
		setModelPicker: () => {},
		clearPendingCothinkModel: () => {},
		getEffortPicker: () => null,
		setEffortPicker: () => {},
		getSkillPicker: () => null,
		setSkillPicker: () => {},
		getSessionConflict: () => null,
		resolveSessionConflictCancel: () => {},
		getSessionPicker: () => null,
		setSessionPicker: () => {},
		loadSessionPickerDetail: () => {},
		getHelpPanel: () => null,
		setHelpPanel: () => {},
		getSessionPanel: () => null,
		setSessionPanel: () => {},
		getSwarmInspector: () => null,
		closeSwarmInspector: () => {},
		getInsightsPanel: () => null,
		setInsightsPanel: () => {},
		getModelPanel: () => null,
		setModelPanel: () => {},
		getWirePicker: () => null,
		setWirePicker: () => {},
		getDiffViewer: () => null,
		setDiffViewer: () => {},
		getWireInbox: () => null,
		setWireInbox: () => {},
		getPermission: () => null,
		hasQuestion: () => false,
		handleQuestionAction: () => {},
		...overrides,
	};
}

describe("handleOverlayHistoryNav", () => {
	test("returns false when no overlay is open", () => {
		expect(handleOverlayHistoryNav("prev", makeBaseHistoryDeps())).toBe(false);
		expect(handleOverlayHistoryNav("next", makeBaseHistoryDeps())).toBe(false);
	});

	test("clamps modelPicker selection against filtered query matches", () => {
		const picker: ModelPickerView = {
			models: ["claude-sonnet-4-5", "gpt-5", "deepseek-v4-pro"],
			current: "claude-sonnet-4-5",
			query: "gpt",
			selected: 5,
		};
		const deps = makeBaseHistoryDeps({ getModelPicker: () => picker });
		expect(handleOverlayHistoryNav("prev", deps)).toBe(true);
		expect(picker.selected).toBe(0);
		expect(handleOverlayHistoryNav("next", deps)).toBe(true);
		expect(picker.selected).toBe(0);
	});

	test("moves insightsPanel focus between tabs and content with bounded scroll", () => {
		const panel = {
			tab: "status",
			focus: "tabs",
			scroll: 0,
		} as InsightsPanelView;
		const deps = makeBaseHistoryDeps({
			getInsightsPanel: () => panel,
			getInsightsPanelMax: () => 2,
		});

		expect(handleOverlayHistoryNav("next", deps)).toBe(true);
		expect(panel.focus).toBe("content");
		expect(panel.scroll).toBe(0);

		handleOverlayHistoryNav("next", deps);
		handleOverlayHistoryNav("next", deps);
		handleOverlayHistoryNav("next", deps);
		expect(panel.scroll).toBe(2);

		handleOverlayHistoryNav("prev", deps);
		expect(panel.scroll).toBe(1);
		handleOverlayHistoryNav("prev", deps);
		expect(panel.scroll).toBe(0);
		handleOverlayHistoryNav("prev", deps);
		expect(panel.focus).toBe("tabs");
	});
});

describe("handleOverlayInterrupt", () => {
	test("unwinds modelPicker query first, then closes picker and clears pending cothink model", () => {
		let picker: ModelPickerView | null = {
			models: ["m1"],
			current: "m1",
			query: "abc",
			selected: 1,
		};
		let clearedCothink = 0;
		const deps = makeBaseInterruptDeps({
			getModelPicker: () => picker,
			setModelPicker: (next) => {
				picker = next;
			},
			clearPendingCothinkModel: () => {
				clearedCothink += 1;
			},
		});

		// First Esc clears query
		expect(handleOverlayInterrupt(deps)).toBe(true);
		expect(picker).not.toBeNull();
		expect(picker?.query).toBe("");
		expect(clearedCothink).toBe(0);

		// Second Esc closes picker and clears cothink state
		expect(handleOverlayInterrupt(deps)).toBe(true);
		expect(picker).toBeNull();
		expect(clearedCothink).toBe(1);
	});

	test("unwinds swarmInspector confirmCancel -> stack pop -> closeSwarmInspector", () => {
		const inspector: SwarmInspectorNavState = {
			stack: [mainView(), swarmFrame("s1", "fleet", "Fleet")],
			selected: 1,
			scroll: 4,
			confirmCancel: "s1",
			savedScroll: 12,
		};
		let closed = 0;
		const deps = makeBaseInterruptDeps({
			getSwarmInspector: () => inspector,
			closeSwarmInspector: () => {
				closed += 1;
			},
		});

		// 1st Esc disarms cancel
		expect(handleOverlayInterrupt(deps)).toBe(true);
		expect(inspector.confirmCancel).toBeNull();
		expect(inspector.stack).toHaveLength(2);

		// 2nd Esc pops stack frame
		expect(handleOverlayInterrupt(deps)).toBe(true);
		expect(inspector.stack).toHaveLength(1);
		expect(closed).toBe(0);

		// 3rd Esc closes inspector
		expect(handleOverlayInterrupt(deps)).toBe(true);
		expect(closed).toBe(1);
	});

	test("resolves permission prompt as deny and returns false when idle", () => {
		const decisions: string[] = [];
		const permDeps = makeBaseInterruptDeps({
			getPermission: () => ({
				toolName: "Bash",
				input: {},
				resolve: (d: string) => decisions.push(d),
			}) as never,
		});
		expect(handleOverlayInterrupt(permDeps)).toBe(true);
		expect(decisions).toEqual(["deny"]);
		expect(handleOverlayInterrupt(makeBaseInterruptDeps())).toBe(false);
	});
});

describe("handleSwarmInspectorOverlayKey", () => {
	test("handles cancel arming, drill-down, worker cycling, scroll, and close", () => {
		const inspector: SwarmInspectorNavState = {
			stack: [mainView()],
			selected: 0,
			scroll: 15,
			confirmCancel: null,
			savedScroll: 0,
		};
		const sessions: InspectableSession[] = [
			{
				id: "sw-1",
				kind: "fleet",
				label: "Fleet #1",
				status: "running",
			} as InspectableSession,
		];
		const detail: InspectableDetail = {
			id: "sw-1",
			kind: "fleet",
			label: "Fleet #1",
			status: "running",
			workers: [
				{ index: 0, type: "explore" },
				{ index: 1, type: "verify" },
			],
		} as InspectableDetail;
		let closed = 0;
		let renders = 0;
		const deps = {
			getSwarmInspector: () => inspector,
			inspectorSessions: () => sessions,
			inspectorDetail: () => detail,
			closeSwarmInspector: () => {
				closed += 1;
			},
			requestRender: () => {
				renders += 1;
			},
		};

		// 'd' arms cancel on running session
		expect(handleSwarmInspectorOverlayKey("d", deps)).toBe(true);
		expect(inspector.confirmCancel).toBe("sw-1");

		// Right arrow drills main -> swarm -> worker and wraps worker cycle
		expect(handleSwarmInspectorOverlayKey("\x1b[C", deps)).toBe(true);
		expect(inspector.stack).toHaveLength(2);
		expect(handleSwarmInspectorOverlayKey("\x1b[C", deps)).toBe(true);
		expect(inspector.stack).toHaveLength(3);
		expect(inspector.stack[2]).toMatchObject({ kind: "worker", workerIndex: 0 });
		expect(handleSwarmInspectorOverlayKey("\x1b[C", deps)).toBe(true);
		expect(inspector.stack[2]).toMatchObject({ kind: "worker", workerIndex: 1 });

		// PageDown / Home scroll
		inspector.stack = [mainView(), swarmFrame("sw-1", "fleet", "Fleet #1"), workerFrame("sw-1", 0, "w0")];
		expect(handleSwarmInspectorOverlayKey("\x1b[6~", deps)).toBe(true);
		expect(inspector.scroll).toBe(10);
		expect(handleSwarmInspectorOverlayKey("g", deps)).toBe(true);
		expect(inspector.scroll).toBe(0);

		// 'q' closes inspector
		expect(handleSwarmInspectorOverlayKey("q", deps)).toBe(true);
		expect(closed).toBe(1);
		expect(renders).toBeGreaterThanOrEqual(7);
	});
});
