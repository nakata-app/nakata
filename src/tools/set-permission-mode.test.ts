import { afterEach, describe, expect, test } from "bun:test";
import { clearModeOverride, getModeOverride, setModeOverride } from "../permission/mode.ts";
import { setPermissionModeTool } from "./set-permission-mode.ts";

afterEach(() => clearModeOverride());

describe("SetPermissionMode", () => {
	test("sets every model-selectable permission override", async () => {
		for (const mode of ["acceptEdits", "plan", "autoMode", "bypassPermissions"] as const) {
			const result = await setPermissionModeTool.execute({ mode }, {} as never);
			expect(result.isError).toBeUndefined();
			expect(getModeOverride()).toBe(mode);
		}
	});

	test("default clears the override and invalid input preserves it", async () => {
		setModeOverride("bypassPermissions");
		const invalid = await setPermissionModeTool.execute({ mode: "nope" }, {} as never);
		expect(invalid.isError).toBe(true);
		expect(getModeOverride()).toBe("bypassPermissions");

		const result = await setPermissionModeTool.execute({ mode: "default" }, {} as never);
		expect(result.isError).toBeUndefined();
		expect(getModeOverride()).toBeNull();
	});
});
