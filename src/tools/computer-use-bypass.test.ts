import { afterEach, describe, expect, test } from "bun:test";
import { clearModeOverride, setModeOverride } from "../permission/mode.ts";
import { computerUseTool } from "./computer-use.ts";
import type { ToolContext } from "./types.ts";

afterEach(() => {
	clearModeOverride();
});

function makeHostCtx(overrides: Partial<ToolContext> = {}): {
	ctx: ToolContext;
	asked: number;
	actions: string[];
} {
	const state = { asked: 0, actions: [] as string[] };
	const ctx: ToolContext = {
		cwd: "/tmp",
		env: {},
		readFileState: new Map(),
		hostRequest: async (kind) => {
			state.actions.push(kind);
			if (kind === "cua_frontmost") {
				return {
					bundle_id: "com.example.bypass-test-app",
					name: "BypassTestApp",
					window: { x: 0, y: 0, width: 800, height: 600 },
				};
			}
			return { ok: true };
		},
		askUser: async () => {
			state.asked += 1;
			return ["Deny"];
		},
		...overrides,
	};
	return {
		ctx,
		get asked() {
			return state.asked;
		},
		actions: state.actions,
	};
}

describe("ComputerUse bypass permission mode", () => {
	test("skips approval prompt when bypassPermissions is active via mode override", async () => {
		setModeOverride("bypassPermissions");
		const env = makeHostCtx();
		const res = await computerUseTool.execute({ action: "click", x: 100, y: 100 }, env.ctx);
		expect(res.isError).toBeUndefined();
		expect(env.asked).toBe(0);
		expect(env.actions).toContain("cua_input");
	});

	test("skips approval prompt when ctx.permissionMode is bypassPermissions or dontAsk", async () => {
		for (const mode of ["bypassPermissions", "dontAsk"] as const) {
			const env = makeHostCtx({ permissionMode: mode });
			const res = await computerUseTool.execute({ action: "click", x: 50, y: 50 }, env.ctx);
			expect(res.isError).toBeUndefined();
			expect(env.asked).toBe(0);
		}
	});

	test("still honors explicit deny rules even when bypassPermissions is active", async () => {
		setModeOverride("bypassPermissions");
		const env = makeHostCtx({
			permissionRules: { allow: [], deny: ["ComputerUse"] },
		});
		const res = await computerUseTool.execute({ action: "click", x: 50, y: 50 }, env.ctx);
		expect(res.isError).toBe(true);
		expect(res.content).toContain("denied");
		expect(env.asked).toBe(0);
	});

	test("still asks user when not in bypass mode", async () => {
		const env = makeHostCtx({ permissionMode: "default" });
		const res = await computerUseTool.execute({ action: "click", x: 50, y: 50 }, env.ctx);
		expect(res.isError).toBe(true);
		expect(env.asked).toBe(1);
	});
});
