import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveApiKeys } from "./index.ts";

// F-005 regression: SVELKA_PROVIDER_KEY was returned verbatim; a
// whitespace-only value became a blank Bearer credential while
// SVELKA_PROVIDER_KEYS (splitCredentialKeys) trimmed it. The two paths
// must behave identically.
const vars = [
	"HOME",
	"SVELKA_RUNTIME_HOME",
	"NAKATA_RUNTIME_HOME",
	"SVELKA_PROFILE",
	"NAKATA_PROFILE",
	"SVELKA_GATEWAY_BASE_URL",
	"SVELKA_PROVIDER_KEY",
	"SVELKA_PROVIDER_KEYS",
	"OPENAI_BASE_URL",
	"ANTHROPIC_BASE_URL",
	"ANTHROPIC_API_KEY",
	"ANTHROPIC_API_KEYS",
	"SVELKA_PROVIDER",
] as const;
const previous = new Map<string, string | undefined>();
let home = "";

describe("SVELKA_PROVIDER_KEY trimming", () => {
	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "nakata-key-trim-"));
		for (const name of vars) {
			previous.set(name, process.env[name]);
			delete process.env[name];
		}
		process.env.HOME = home;
		// runtimeHome() reads SVELKA_/NAKATA_ RUNTIME_HOME before HOME; point
		// it at the isolated dir too so stored OAuth tokens cannot leak in.
		process.env.SVELKA_RUNTIME_HOME = home;
		mkdirSync(join(home, ".config"), { recursive: true });
	});
	afterEach(() => {
		for (const name of vars) {
			const value = previous.get(name);
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		previous.clear();
		rmSync(home, { recursive: true, force: true });
	});

	test("whitespace-only key resolves to no credential", () => {
		process.env.SVELKA_PROVIDER_KEY = "   ";
		expect(resolveApiKeys("anthropic")).toEqual([]);
	});

	test("real key still resolves and is trimmed", () => {
		process.env.SVELKA_PROVIDER_KEY = " sk-real-key ";
		expect(resolveApiKeys("anthropic")).toEqual(["sk-real-key"]);
	});
});
