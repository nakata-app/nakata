import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { resolveHeadlessPermissionConfig } from "./headless-permissions.ts";

const noFlags = { allow: [] as string[], deny: [] as string[] };

describe("resolveHeadlessPermissionConfig", () => {
	const saved = { mode: process.env.SVELKA_PERMISSION_MODE, auto: process.env.SVELKA_AUTO_MODE, argv: process.argv };
	let stderr: ReturnType<typeof spyOn>;
	beforeEach(() => {
		delete process.env.SVELKA_PERMISSION_MODE;
		delete process.env.SVELKA_AUTO_MODE;
		process.argv = ["bun", "headless"];
		stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
	});
	afterEach(() => {
		if (saved.mode === undefined) delete process.env.SVELKA_PERMISSION_MODE;
		else process.env.SVELKA_PERMISSION_MODE = saved.mode;
		if (saved.auto === undefined) delete process.env.SVELKA_AUTO_MODE;
		else process.env.SVELKA_AUTO_MODE = saved.auto;
		process.argv = saved.argv;
		stderr.mockRestore();
	});

	test("copies settings without mutating them", () => {
		const permissions = { mode: "acceptEdits", allow: ["Read"] };
		const config = resolveHeadlessPermissionConfig({ permissions }, { allow: ["Bash"], deny: [] });
		expect(config.allow).toEqual(["Read", "Bash"]);
		expect(permissions.allow).toEqual(["Read"]);
	});

	test("skipDangerousModePermissionPrompt maps to bypass, env then CLI override it", () => {
		const settings = { permissions: { skipDangerousModePermissionPrompt: true } };
		expect(resolveHeadlessPermissionConfig(settings, noFlags).mode).toBe("bypassPermissions");
		process.env.SVELKA_PERMISSION_MODE = "plan";
		expect(resolveHeadlessPermissionConfig(settings, noFlags).mode).toBe("plan");
		expect(resolveHeadlessPermissionConfig(settings, { ...noFlags, mode: "default" }).mode).toBe("default");
	});

	test("invalid env mode is ignored with a warning, not applied", () => {
		process.env.SVELKA_PERMISSION_MODE = "bypass";
		const config = resolveHeadlessPermissionConfig({ permissions: { mode: "acceptEdits" } }, noFlags);
		expect(config.mode).toBe("acceptEdits");
		expect(String(stderr.mock.calls[0]?.[0])).toContain("ignoring invalid SVELKA_PERMISSION_MODE='bypass'");
	});

	test("CLI deny rules are appended, never replace settings deny", () => {
		const config = resolveHeadlessPermissionConfig(
			{ permissions: { deny: ["Bash(rm:*)"] } },
			{ allow: [], deny: ["WebFetch"] },
		);
		expect(config.deny).toEqual(["Bash(rm:*)", "WebFetch"]);
	});

	test("auto approval comes from --auto, SVELKA_AUTO_MODE or settings autoMode", () => {
		expect(resolveHeadlessPermissionConfig({}, noFlags).autoApprove).toBeUndefined();
		process.argv = ["bun", "headless", "--auto"];
		expect(resolveHeadlessPermissionConfig({}, noFlags).autoApprove).toEqual({ enabled: true });
		process.argv = ["bun", "headless"];
		process.env.SVELKA_AUTO_MODE = "1";
		expect(resolveHeadlessPermissionConfig({}, noFlags).autoApprove).toEqual({ enabled: true });
		delete process.env.SVELKA_AUTO_MODE;
		expect(resolveHeadlessPermissionConfig({ permissions: { mode: "autoMode" } }, noFlags).autoApprove).toEqual({ enabled: true });
	});
});
