import { describe, expect, test } from "bun:test";
import type { InspectableDetail, InspectableSession } from "../director/session-list.ts";
import type { Theme } from "./shared/theme.ts";
import { breadcrumb, mainView, popView, pushView, swarmFrame, workerFrame } from "./swarm-nav.ts";
import { renderSwarmList, renderSwarmView, renderSwarmWorker } from "./swarm-view.ts";
import { renderSwarmInspectorPanel } from "./view.ts";

describe("swarm navigation stack (generic, not Zeus-only)", () => {
	test("Nakata → Zeus → worker breadcrumb, pop restores parent", () => {
		let stack = [mainView()];
		stack = pushView(stack, swarmFrame("s1", "zeus", "Zeus", { scrollOffset: 12, follow: false }));
		stack = pushView(stack, workerFrame("s1", 2, "reader-3"));
		expect(breadcrumb(stack)).toBe("Nakata › Zeus › reader-3");
		const { stack: back, exited } = popView(stack);
		expect(exited?.label).toBe("reader-3");
		expect(breadcrumb(back)).toBe("Nakata › Zeus");
		const { stack: home } = popView(back);
		expect(breadcrumb(home)).toBe("Nakata");
		// Parent viewport state preserved on the swarm frame.
		expect(back[1]?.scrollOffset).toBe(12);
		expect(back[1]?.follow).toBe(false);
	});

	test("same stack drives Fleet and Nest paths", () => {
		let stack = [mainView()];
		stack = pushView(stack, swarmFrame("f1", "fleet", "Fleet"));
		expect(breadcrumb(stack)).toBe("Nakata › Fleet");
		stack = popView(stack).stack;
		stack = pushView(stack, swarmFrame("n1", "nest", "Nest"));
		stack = pushView(stack, workerFrame("n1", 0, "child-1"));
		expect(breadcrumb(stack)).toBe("Nakata › Nest › child-1");
	});
});

const sessions: InspectableSession[] = [
	{ kind: "zeus", id: "z1", label: "Zeus", status: "running", total: 5, done: 2, elapsedSec: 43 },
	{ kind: "swarm", id: "r1", label: "Swarm", status: "completed", total: 3, done: 3, elapsedSec: 0, intelligence: { complexity: "complex", workerCount: 3, readOnlyWorkers: 3, writeWorkers: 0, reasons: ["3 independent tasks"] } },
];

const detail: InspectableDetail = {
	kind: "zeus", id: "z1", label: "Zeus", status: "running",
	total: 2, done: 1, elapsedSec: 12,
	workers: [
		{
			index: 0, type: "reader", task: "reading engine.ts for the turn lifecycle",
			state: "done", elapsedMs: 8000, summary: "found it", confidence: 80,
			tokens: { input: 100, output: 50 }, error: null, activity: ["reading engine.ts"],
		},
		{
			index: 1, type: "scout", task: "searching provider semantics across adapters",
			state: "running", elapsedMs: 12000, summary: null, confidence: null,
			tokens: null, error: null, activity: ["grepping max_tokens"],
		},
	],
	errors: [],
	reportPreview: null,
	intelligence: { complexity: "complex", workerCount: 2, readOnlyWorkers: 2, writeWorkers: 0, reasons: ["bounded fan-out"] },
};

describe("fullscreen swarm inspector", () => {
	test("list, session and worker views render on narrow terminals (40/60/80)", () => {
		const listStack = [mainView()];
		const sessionStack = [mainView(), swarmFrame("z1", "zeus", "Zeus")];
		const workerStack = [...sessionStack, workerFrame("z1", 0, "reader-0")];
		for (const width of [40, 60, 80]) {
			const list = renderSwarmList(sessions, listStack, width, 0);
			expect(list[0]).toBe("Nakata");
			expect(list.some((l) => l.includes("Zeus"))).toBe(true);
			expect(list.some((l) => l.includes("complex"))).toBe(true);
			const session = renderSwarmView(detail, sessionStack, width, 0);
			expect(session[0]).toBe("Nakata › Zeus");
			expect(session.some((l) => l.includes("Enter"))).toBe(true);
			expect(session.some((l) => l.includes("INTELLIGENCE"))).toBe(true);
			const worker = renderSwarmWorker(detail, 1, [...sessionStack, workerFrame("z1", 1, "scout-1")], width);
			expect(worker[0]).toBe("Nakata › Zeus › scout-1");
			expect(worker.some((l) => l.includes("grepping max_tokens"))).toBe(true);
			expect(workerStack.length).toBe(3);
			for (const l of [...list, ...session, ...worker]) {
				expect(l.length).toBeLessThanOrEqual(width + 8);
			}
		}
	});

	test("empty and missing states never blank the screen", () => {
		const stack = [mainView()];
		const empty = renderSwarmList([], stack, 80, 0);
		expect(empty.some((l) => l.includes("no swarm sessions"))).toBe(true);
		const missing = renderSwarmWorker(detail, 9, stack, 80);
		expect(missing.some((l) => l.includes("not found"))).toBe(true);
	});

	test("fullscreen panel fills the viewport with title band + scroll window", () => {
		const theme = { header: "", question: "" } as unknown as Theme;
		const full = renderSwarmInspectorPanel(
			{ stack: [mainView(), swarmFrame("z1", "zeus", "Zeus")], selected: 0, scroll: 0, confirmCancel: null, sessions, detail },
			80,
			24,
			theme,
		);
		expect(full.length).toBeLessThanOrEqual(24);
		expect(full.some((l) => l.includes("Swarms"))).toBe(true);
		expect(full.some((l) => l.includes("Nakata › Zeus"))).toBe(true);
		const scrolled = renderSwarmInspectorPanel(
			{ stack: [mainView(), swarmFrame("z1", "zeus", "Zeus")], selected: 0, scroll: 10000, confirmCancel: null, sessions, detail },
			80,
			24,
			theme,
		);
		// Overscroll clamps instead of blanking.
		expect(scrolled.length).toBeGreaterThan(0);
		expect(scrolled.some((l) => l.includes("Swarms"))).toBe(true);
	});

	test("workflow view kind and worker transcript render cleanly in inspector", () => {
		const wfStack = pushView(
			[mainView()],
			swarmFrame("wf1", "workflow", "Workflow"),
		);
		expect(breadcrumb(wfStack)).toBe("Nakata › Workflow");
		const wfDetail: InspectableDetail = {
			id: "wf1",
			kind: "workflow",
			label: "Workflow",
			status: "running",
			elapsedSec: 1,
			total: 1,
			done: 0,
			reportPreview: null,
			errors: [],
			workers: [
				{
					index: 0,
					type: "scout",
					task: "inspect router",
					state: "running",
					elapsedMs: 1200,
					summary: null,
					confidence: null,
					tokens: null,
					activity: ["reading router.ts"],
					transcript: "Found entrypoints in router.ts\nScanning handlers...",
					error: null,
				},
			],
		};
		const lines = renderSwarmWorker(wfDetail, 0, [...wfStack, workerFrame("wf1", 0, "scout-1")], 80);
		expect(lines.some((l) => l.includes("Transcript:"))).toBe(true);
		expect(lines.some((l) => l.includes("Scanning handlers..."))).toBe(true);
		expect(lines.some((l) => l.includes("←/→ Switch agent"))).toBe(true);
	});
});
