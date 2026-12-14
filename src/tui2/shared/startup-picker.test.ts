import { afterEach, describe, expect, test } from "bun:test";
import {
	lstatSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	applyStartupSelection,
	explicitPermissionMode,
	hasExplicitStartupChoice,
	isStartupResume,
	nextTuiPermissionMode,
	persistStartupSelection,
	readStartupSelection,
	serializeStartupSelection,
	shouldShowStartupPicker,
	shouldSurfaceStartupLog,
	TUI_PERMISSION_MODE_ORDER,
} from "./startup-picker.ts";

const roots: string[] = [];
function tempRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "svelka-startup-picker-"));
	roots.push(root);
	return root;
}

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("TUI startup picker", () => {
	test("uses the same 3-mode permission order at startup and for Shift+Tab", () => {
		expect(TUI_PERMISSION_MODE_ORDER).toEqual([
			"autoMode",
			"plan",
			"bypassPermissions",
		]);
		expect(nextTuiPermissionMode("autoMode")).toBe("plan");
		expect(nextTuiPermissionMode("plan")).toBe("bypassPermissions");
		expect(nextTuiPermissionMode("bypassPermissions")).toBe("autoMode");
		// Legacy modes smoothly enter the 3-mode cycle at autoMode
		expect(nextTuiPermissionMode("default")).toBe("autoMode");
		expect(nextTuiPermissionMode("acceptEdits")).toBe("autoMode");
	});

	test("shows for a plain interactive launch", () => {
		expect(shouldShowStartupPicker([], {})).toBe(true);
	});

	test("explicit startup choices bypass it", () => {
		expect(shouldShowStartupPicker(["--lean"], {})).toBe(false);
		expect(shouldShowStartupPicker(["--full"], {})).toBe(false);
		expect(shouldShowStartupPicker(["--permission-mode", "plan"], {})).toBe(
			false,
		);
		expect(shouldShowStartupPicker([], { SVELKA_LEAN: "1" })).toBe(false);
	});

	test("a resumed launch skips the picker instead of re-asking", () => {
		expect(isStartupResume(["--resume"])).toBe(true);
		expect(isStartupResume(["-r"])).toBe(true);
		expect(isStartupResume([])).toBe(false);
		expect(shouldShowStartupPicker(["--resume"], {})).toBe(false);
		expect(shouldShowStartupPicker(["--resume", "abc123"], {})).toBe(false);
		expect(shouldShowStartupPicker(["-r"], {})).toBe(false);
		// Resume is not an explicit choice, so it must not mask real flags.
		expect(hasExplicitStartupChoice(["--resume"], {})).toBe(false);
		expect(hasExplicitStartupChoice(["--resume", "--lean"], {})).toBe(true);
		expect(
			hasExplicitStartupChoice(["--resume", "--permission-mode", "plan"], {}),
		).toBe(true);
	});

	test("reads back the persisted selection for a resumed launch", () => {
		const root = tempRoot();
		const file = join(root, "startup-selection");
		expect(readStartupSelection(file)).toBeUndefined();
		persistStartupSelection({ surface: "full", permissionMode: "bypassPermissions" }, file);
		expect(readStartupSelection(file)).toEqual({
			surface: "full",
			permissionMode: "bypassPermissions",
		});
		writeFileSync(file, "lean\tplan\n", "utf8");
		expect(readStartupSelection(file)).toEqual({
			surface: "lean",
			permissionMode: "plan",
		});
	});

	test("ignores corrupt persisted selection", () => {
		const root = tempRoot();
		const file = join(root, "startup-selection");
		writeFileSync(file, "nonsense\n", "utf8");
		expect(readStartupSelection(file)).toBeUndefined();
		writeFileSync(file, "full\tnot-a-mode\n", "utf8");
		expect(readStartupSelection(file)).toBeUndefined();
	});

	test("applies explicit TUI permission flags instead of only hiding the picker", () => {
		expect(explicitPermissionMode(["--permission-mode", "plan"])).toBe("plan");
		expect(explicitPermissionMode(["--dangerously-skip-permissions"])).toBe(
			"bypassPermissions",
		);
		expect(explicitPermissionMode(["--permission-mode", "invalid"])).toBe(
			undefined,
		);
		expect(shouldShowStartupPicker(["--permission-mode", "invalid"], {})).toBe(
			true,
		);
	});

	test("applies both surface and permission choices to this process", () => {
		const env: NodeJS.ProcessEnv = {};
		applyStartupSelection(
			{ surface: "lean", permissionMode: "acceptEdits" },
			env,
		);
		expect(env.SVELKA_LEAN).toBe("1");
		expect(env.SVELKA_PERMISSION_MODE).toBe("acceptEdits");
	});

	test("serializes the selected surface and permission for crash recovery", () => {
		expect(
			serializeStartupSelection({
				surface: "full",
				permissionMode: "default",
			}),
		).toBe("full\tdefault\n");
	});

	test("persistence replaces a symlink leaf without overwriting its target", () => {
		const root = tempRoot();
		const target = join(root, "unrelated.txt");
		writeFileSync(target, "do-not-touch", "utf8");
		const file = join(root, "startup-selection");
		symlinkSync(target, file);

		persistStartupSelection(
			{ surface: "lean", permissionMode: "plan" },
			file,
		);

		expect(readFileSync(target, "utf8")).toBe("do-not-touch");
		expect(lstatSync(file).isSymbolicLink()).toBe(false);
		expect(readFileSync(file, "utf8")).toBe("lean\tplan\n");
	});

	test("shouldSurfaceStartupLog ignores skill/command inventory containing hyphenated error names", () => {
		expect(
			shouldSurfaceStartupLog(
				"[cmd] loaded 83 skill(s): /commit /verified-error-taxonomy /review",
			),
		).toBe(false);
		expect(
			shouldSurfaceStartupLog(
				"[cmd] loaded 2 user command(s): /fix-error /retry-failed",
			),
		).toBe(false);
		expect(
			shouldSurfaceStartupLog("[profile] default · /Users/me/error-handling"),
		).toBe(false);
		expect(
			shouldSurfaceStartupLog("[mcp] 'github' failed: ECONNREFUSED"),
		).toBe(true);
		expect(
			shouldSurfaceStartupLog("[cmd] skipped user command '/help': name is built-in"),
		).toBe(true);
	});
});
