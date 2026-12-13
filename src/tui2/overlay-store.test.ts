import { describe, expect, test } from "bun:test";
import { createOverlayStore } from "./overlay-store.ts";

describe("createOverlayStore", () => {
	test("hasAnyOpen covers all modal slots including previously drifted overlays and excludeSwarmInspector", () => {
		const store = createOverlayStore({ requestRender: () => {} });
		expect(store.hasAnyOpen()).toBe(false);

		store.swarmInspector = { stack: [], selected: 0, scroll: 0, confirmCancel: null, savedScroll: 0 };
		expect(store.hasAnyOpen()).toBe(true);
		expect(store.hasAnyOpen({ excludeSwarmInspector: true })).toBe(false);

		store.modelPanel = {
			tab: "catalog",
			focus: "list",
			catalogQuery: "",
			catalogSelected: 0,
			ollamaQuery: "",
			ollamaSelected: 0,
			ollama: { status: "idle", baseUrl: "http://localhost:11434", models: [] },
			pull: null,
			models: [],
			currentModel: "gpt-5",
			testingId: null,
			testResult: null,
		} as unknown as NonNullable<typeof store.modelPanel>;
		expect(store.hasAnyOpen({ excludeSwarmInspector: true })).toBe(true);
		store.modelPanel = null;
		store.swarmInspector = null;

		store.reverseSearch = { query: "hi", results: ["hi"], selected: 0 };
		expect(store.hasAnyOpen()).toBe(true);
		store.reverseSearch = null;

		store.whatsAppSetup = {
			step: "form",
			cc: "+90",
			number: "",
			field: 0,
			quickSel: 0,
			qr: "",
			status: "",
			error: "",
		};
		expect(store.hasAnyOpen()).toBe(true);
		store.whatsAppSetup = null;
		expect(store.hasAnyOpen()).toBe(false);
	});

	test("openQuestion enforces truncation caps and handleQuestionAction clears state before resolve", () => {
		let renders = 0;
		const store = createOverlayStore({ requestRender: () => { renders += 1; } });
		let resolvedLabels: string[] | undefined;
		let questionOpenInsideResolve = true;

		store.openQuestion({
			question: "Q".repeat(70_000),
			header: "H".repeat(5_000),
			options: Array.from({ length: 120 }, (_, i) => ({
				label: `L${i}-${"x".repeat(9_000)}`,
				description: "d".repeat(9_000),
				preview: "p".repeat(20_000),
			})),
			multiSelect: false,
			skipReview: true,
			resolve: (labels) => {
				questionOpenInsideResolve = store.question !== null || store.questionState !== null;
				resolvedLabels = labels;
			},
		});

		expect(store.question?.question.length).toBe(64_000);
		expect(store.question?.header?.length).toBe(4_000);
		expect(store.question?.options.length).toBe(100);
		expect(store.question?.options[0]?.label.length).toBe(8_000);
		expect(store.question?.options[0]?.description?.length).toBe(8_000);
		expect(store.question?.options[0]?.preview?.length).toBe(16_000);
		expect(renders).toBe(1);

		store.handleQuestionAction({ type: "enter" });
		expect(questionOpenInsideResolve).toBe(false);
		expect(resolvedLabels).toEqual([store.questionState === null ? `L0-${"x".repeat(7_997)}` : ""]);
		expect(store.hasAnyOpen()).toBe(false);
		expect(renders).toBe(2);
	});

	test("dismissBtw, dismissWhatsApp, dispose, and accessors manage handles cleanly", () => {
		const store = createOverlayStore({ requestRender: () => {} });
		const ac = new AbortController();
		let waCleaned = 0;

		store.accessors.setBtwAbort(ac);
		store.accessors.setBtwOverlay({ question: "why?", status: "loading", response: "", scroll: 0 });
		store.accessors.dismissBtwOverlay();
		expect(ac.signal.aborted).toBe(true);
		expect(store.btwAbort).toBeNull();
		expect(store.btwOverlay).toBeNull();

		store.accessors.setWhatsAppCleanup(() => { waCleaned += 1; });
		store.accessors.setWhatsAppSetup({
			step: "pairing",
			cc: "+1",
			number: "555",
			field: 0,
			quickSel: 0,
			qr: "",
			status: "connecting",
			error: "",
		});
		store.accessors.dismissWhatsAppSetup();
		expect(waCleaned).toBe(1);
		expect(store.whatsAppSetup).toBeNull();
		expect(store.whatsAppCleanup).toBeNull();

		const ac2 = new AbortController();
		store.btwAbort = ac2;
		store.whatsAppCleanup = () => { waCleaned += 1; };
		store.dispose();
		expect(ac2.signal.aborted).toBe(true);
		expect(waCleaned).toBe(2);
		store.dispose();
		expect(waCleaned).toBe(2);
	});
});
