import { expect, test } from "bun:test";
import { workflowTool } from "./workflow.ts";
import type { ToolContext } from "./types.ts";

test("Workflow executes normally when backgroundSignal is not present", async () => {
	let executed = false;
	const ctx = {
		dispatchWorkflow: async () => {
			executed = true;
			return { content: "workflow completed" };
		},
	} as unknown as ToolContext;

	const result = await workflowTool.execute({ script: "export const meta = {};" }, ctx);
	expect(executed).toBe(true);
	expect(result.content).toBe("workflow completed");
	expect(result.isError).toBeFalsy();
});

test("Workflow detaches immediately when backgroundSignal is aborted mid-flight", async () => {
	const ac = new AbortController();
	let completed = false;

	const ctx = {
		backgroundSignal: ac.signal,
		dispatchWorkflow: async () => {
			await new Promise((resolve) => setTimeout(resolve, 500));
			completed = true;
			return { content: "late workflow completed" };
		},
	} as unknown as ToolContext;

	const execPromise = workflowTool.execute({ script: "export const meta = {};" }, ctx);

	// Simulate user typing a message or pressing Ctrl+G after 50ms
	setTimeout(() => {
		ac.abort();
	}, 50);

	const result = await execPromise;
	expect(result.content).toContain("Workflow detached to background");
	expect(result.isError).toBe(false);
	// The foreground tool call returned immediately without waiting for 500ms
	expect(completed).toBe(false);

	// The background promise eventually finishes cleanly
	await new Promise((resolve) => setTimeout(resolve, 550));
	expect(completed).toBe(true);
});

test("Workflow detaches immediately when backgroundSignal was already aborted", async () => {
	const ac = new AbortController();
	ac.abort();

	let called = false;
	const ctx = {
		backgroundSignal: ac.signal,
		dispatchWorkflow: async () => {
			called = true;
			return { content: "never finished" };
		},
	} as unknown as ToolContext;

	const result = await workflowTool.execute({ script: "export const meta = {};" }, ctx);
	expect(result.content).toContain("Workflow detached to background");
	expect(result.isError).toBe(false);
	expect(called).toBe(true);
});
