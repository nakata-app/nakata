import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "bun:test";

import {
	keystoreKeys,
	saveKeystoreKey,
	removeKeystoreProvider,
	listKeystoreProviders,
	hasByokKey,
	isKnownProvider,
	customBaseUrlSet,
} from "./keystore.ts";

describe("provider/keystore", () => {
	const home = mkdtempSync(join(tmpdir(), "svelka-keystore-"));
	afterAll(() => {
		rmSync(home, { recursive: true, force: true });
	});

	it("empty keystore returns no keys", () => {
		expect(keystoreKeys("deepseek", home)).toEqual([]);
		expect(hasByokKey("deepseek", home)).toBe(false);
		expect(listKeystoreProviders(home)).toEqual([]);
	});

	it("saveKeystoreKey stores and dedups keys", () => {
		saveKeystoreKey("deepseek", "sk-abc", home);
		saveKeystoreKey("deepseek", "sk-def", home);
		saveKeystoreKey("deepseek", "  sk-abc  ", home); // trim + dedup
		expect(keystoreKeys("deepseek", home)).toEqual(["sk-abc", "sk-def"]);
		expect(hasByokKey("deepseek", home)).toBe(true);
		expect(listKeystoreProviders(home)).toEqual(["deepseek"]);
	});

	it("stored file lives under .svelka and holds provider map", () => {
		const raw = readFileSync(join(home, ".svelka", "keys.json"), "utf8");
		expect(raw).toContain("deepseek");
	});

	it("removeKeystoreProvider deletes; last removal clears the file", () => {
		expect(removeKeystoreProvider("deepseek", home)).toBe(true);
		expect(removeKeystoreProvider("deepseek", home)).toBe(false);
		expect(existsSync(join(home, ".svelka", "keys.json"))).toBe(false);
	});

	it("isKnownProvider accepts known, rejects unknown", () => {
		expect(isKnownProvider("anthropic")).toBe(true);
		expect(isKnownProvider("notreal")).toBe(false);
	});

	it("customBaseUrlSet detects gateway env", () => {
		expect(customBaseUrlSet({})).toBe(false);
		expect(customBaseUrlSet({ OPENAI_BASE_URL: "https://x/v1" })).toBe(true);
		expect(customBaseUrlSet({ SVELKA_GATEWAY_BASE_URL: "https://y" })).toBe(true);
	});
});
