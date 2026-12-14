import { describe, expect, test } from "bun:test";
import { installNakataEnvAliases, nakataEnv, setNakataEnv } from "./nakata-env.ts";

describe("Nakata environment compatibility", () => {
	test("NAKATA_* maps to the legacy engine namespace", () => {
		const env: NodeJS.ProcessEnv = { NAKATA_RUNTIME_HOME: "/tmp/nakata-home" };
		installNakataEnvAliases(env);
		expect(env.SVELKA_RUNTIME_HOME).toBe("/tmp/nakata-home");
	});

	test("new Nakata names win when both namespaces are present", () => {
		const env: NodeJS.ProcessEnv = { NAKATA_MODEL: "new", SVELKA_MODEL: "legacy" };
		expect(nakataEnv("MODEL", env)).toBe("new");
		installNakataEnvAliases(env);
		expect(env.SVELKA_MODEL).toBe("new");
	});

	test("legacy env remains readable during migration", () => {
		expect(nakataEnv("MODEL", { SVELKA_MODEL: "legacy" })).toBe("legacy");
	});

	test("setNakataEnv writes and clears both namespaces", () => {
		const env: NodeJS.ProcessEnv = {};
		setNakataEnv("PROFILE", "work", env);
		expect(env.NAKATA_PROFILE).toBe("work");
		expect(env.SVELKA_PROFILE).toBe("work");
		setNakataEnv("PROFILE", undefined, env);
		expect(env.NAKATA_PROFILE).toBeUndefined();
		expect(env.SVELKA_PROFILE).toBeUndefined();
	});
});
