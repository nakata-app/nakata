import { describe, expect, test } from "bun:test";
import type { ToolContext } from "../tools/types.ts";
import type { LoraPendingTurn } from "./engine-event-bridge.ts";
import { createFleetStore } from "./fleet-store.ts";
import {
	createFleetProgressBridge,
	createSystemMessageBridge,
	wireInteractiveQuestionTools,
} from "./runtime-bridges.ts";
import type { DisplayMessage, QuestionPrompt } from "./shared/types.ts";

describe("runtime-bridges", () => {
	test("wireInteractiveQuestionTools binds askUser and suggestions with truncation and pending injection", async () => {
		const ctx = {} as Pick<ToolContext, "askUser" | "suggestions">;
		const prompts: QuestionPrompt[] = [];
		const queued: string[] = [];

		wireInteractiveQuestionTools(ctx, {
			openQuestion: (p) => { prompts.push(p); },
			pushPendingPrompt: (text) => { queued.push(text); },
		});

		const askPromise = ctx.askUser!({
			question: "Pick one",
			header: "choice",
			options: [{ label: "A" }],
			multiSelect: true,
		});
		expect(prompts.length).toBe(1);
		expect(prompts[0]?.multiSelect).toBe(true);
		prompts[0]?.resolve(["A"]);
		expect(await askPromise).toEqual(["A"]);

		const longPrompt = "Run full diagnostic checks across every single subsystem right now please";
		const sugPromise = ctx.suggestions!({
			followups: [{ label: "Diagnose", prompt: longPrompt }],
		});
		expect(prompts.length).toBe(2);
		expect(prompts[1]?.options[0]?.description?.length).toBe(60);
		expect(prompts[1]?.options[0]?.description?.endsWith("...")).toBe(true);
		prompts[1]?.resolve(["Diagnose"]);
		expect(await sugPromise).toEqual({ selected: longPrompt, injected: true });
		expect(queued).toEqual([longPrompt]);

		const cancelPromise = ctx.suggestions!({
			followups: [{ label: "Skip", prompt: "short" }],
		});
		prompts[2]?.resolve([]);
		expect(await cancelPromise).toEqual({ selected: "", injected: false });
	});

	test("createSystemMessageBridge diffs multiset counts, flags LoRA errors, and respects suppression", () => {
		const emitted: string[] = [];
		let renders = 0;
		const loraPending: LoraPendingTurn = { spoken: "", error: null, resolve: () => {} };
		const suppressed = new Map<string, number>([["suppressed-line", 1]]);

		const setMessages = createSystemMessageBridge({
			getLoraPending: () => loraPending,
			suppressedEngineSystems: suppressed,
			turnState: {
				apply: (ev) => {
					if (ev.type === "system") emitted.push(ev.content);
					return 0;
				},
			},
			requestRender: () => { renders += 1; },
		});

		const sys = (text: string): DisplayMessage => ({ kind: "system", text });
		setMessages((prev) => [...prev, sys("hello"), sys("suppressed-line")]);
		expect(emitted).toEqual(["hello"]);
		expect(suppressed.has("suppressed-line")).toBe(false);
		expect(renders).toBe(1);

		// Re-sending existing "hello" does not duplicate; adding a second "hello" + failure emits both.
		setMessages((prev) => [...prev, sys("hello"), sys("Turn failed: boom")]);
		expect(emitted).toEqual(["hello", "hello", "Turn failed: boom"]);
		expect(loraPending.error).toContain("interrupted or failed");
		expect(renders).toBe(3);
	});

	test("createFleetProgressBridge flushes terminal events and seals completed cards into turnState", () => {
		const fleetStore = createFleetStore();
		const sealed: string[] = [];
		let renders = 0;
		const bridge = createFleetProgressBridge({
			fleetStore,
			isInspectorOpen: () => false,
			turnState: {
				apply: (ev) => {
					if (ev.type === "system") sealed.push(ev.content);
					return 0;
				},
			},
			requestRender: () => { renders += 1; },
			batchMs: 500,
		});

		bridge.push({ source: "fleet", index: 0, total: 1, workerType: "worker-1", task: "audit", phase: "start" });
		bridge.push({ source: "fleet", index: 0, total: 1, workerType: "worker-1", task: "audit", phase: "done", summary: "ok" });
		bridge.dispose();

		expect(renders).toBeGreaterThan(0);
		expect(sealed.length).toBeGreaterThan(0);
		expect(sealed.join("\n")).toContain("worker-1");
	});
});
