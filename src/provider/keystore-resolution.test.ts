import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolveApiKeys, resolveProviderConfig } from "./index.ts";
import { saveKeystoreKey } from "./keystore.ts";

const savedEnv = new Map<string, string | undefined>();
const isolatedEnv = [
	// NAKATA_* wins over the SVELKA_* alias in nakataEnv(), so both must be
	// cleared or the host's ~/.nakata runtime home (and its auth.json gateway
	// login) leaks into the test and defeats the keystore assertions.
	"NAKATA_RUNTIME_HOME",
	"NAKATA_GATEWAY_BASE_URL",
	"NAKATA_PROVIDER",
	"NAKATA_PROVIDER_KEY",
	"NAKATA_PROVIDER_KEYS",
	"SVELKA_RUNTIME_HOME",
	"SVELKA_PROFILE",
	"SVELKA_PROVIDER",
	"SVELKA_PROVIDER_KEY",
	"SVELKA_PROVIDER_KEYS",
	"SVELKA_GATEWAY_BASE_URL",
	"OPENAI_BASE_URL",
	"DEEPSEEK_API_KEY",
	"DEEPSEEK_API_KEYS",
] as const;

function setEnv(name: string, value: string | undefined): void {
	if (!savedEnv.has(name)) savedEnv.set(name, process.env[name]);
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
}

describe("stored BYOK provider credentials", () => {
	let home = "";

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "svelka-keystore-resolution-"));
		for (const name of isolatedEnv) setEnv(name, undefined);
		setEnv("NAKATA_RUNTIME_HOME", home);
	});

	afterEach(() => {
		rmSync(home, { recursive: true, force: true });
		for (const [name, value] of savedEnv) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		savedEnv.clear();
	});

	test("resolves locally stored keys into the active provider credential pool", () => {
		saveKeystoreKey("deepseek", "stored-primary", home);
		saveKeystoreKey("deepseek", "stored-fallback", home);

		const config = resolveProviderConfig("deepseek-v4-pro", { explicit: true });
		expect(config.apiKey).toBe("stored-primary");
		expect(resolveApiKeys("deepseek")).toEqual([
			"stored-primary",
			"stored-fallback",
		]);
	});

	test("does not use stored keys when an explicit gateway route is configured", () => {
		saveKeystoreKey("deepseek", "stored-primary", home);
		setEnv("SVELKA_GATEWAY_BASE_URL", "https://gateway.example/v1");

		expect(resolveApiKeys("deepseek")).toEqual([]);
	});
});
