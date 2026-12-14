import { expect, test } from "bun:test";
import { frameHookContext, HOOK_CONTEXT_MARKER } from "./context.ts";

test("hook context is framed as silent internal guidance behind a strippable marker", () => {
	const framed = frameHookContext("  ⚑ GATE: think first  ");
	expect(framed.startsWith(HOOK_CONTEXT_MARKER)).toBe(true);
	expect(framed).toContain("silently");
	expect(framed.endsWith("⚑ GATE: think first")).toBe(true);
	expect(frameHookContext("   ")).toBe("");
});
