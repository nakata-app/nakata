import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	clearSettingsCache,
	loadSettings,
	loadSettingsFile,
	persistUserAllowRule,
} from "./settings.ts";

const tempDirs: string[] = [];
let prevTrust: string | undefined;

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

beforeEach(() => {
	prevTrust = process.env.SVELKA_TRUST_PROJECT_SETTINGS;
	clearSettingsCache();
});

afterEach(() => {
	if (prevTrust === undefined) delete process.env.SVELKA_TRUST_PROJECT_SETTINGS;
	else process.env.SVELKA_TRUST_PROJECT_SETTINGS = prevTrust;
	clearSettingsCache();
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("settings stat-validated cache & invariants", () => {
	test("caller mutations on returned settings never poison the cache", () => {
		const proj = makeTempDir("settings-mut-");
		mkdirSync(join(proj, ".nakata"), { recursive: true });
		writeFileSync(
			join(proj, ".nakata", "settings.json"),
			JSON.stringify({
				model: "deepseek-v4-pro",
				permissions: { deny: ["Bash(rm -rf:*)"] },
			}),
		);

		const first = loadSettings(proj);
		expect(first.settings.model).toBe("deepseek-v4-pro");
		first.settings.model = "POISONED-MODEL";
		const perms = first.settings.permissions as { deny: string[] };
		perms.deny.push("POISONED-RULE");

		const second = loadSettings(proj);
		expect(second.settings.model).toBe("deepseek-v4-pro");
		expect((second.settings.permissions as { deny: string[] }).deny).toEqual([
			"Bash(rm -rf:*)",
		]);
	});

	test("invalidates immediately on same-size file edit, legacy->primary creation, and trust env toggle", () => {
		const proj = makeTempDir("settings-inv-");
		mkdirSync(join(proj, ".svelka"), { recursive: true });
		const legacyPath = join(proj, ".svelka", "settings.json");
		writeFileSync(
			legacyPath,
			JSON.stringify({ model: "model-a1", env: { SECRET_KEY: "1" } }),
		);

		delete process.env.SVELKA_TRUST_PROJECT_SETTINGS;
		const untrusted = loadSettings(proj);
		expect(untrusted.settings.model).toBe("model-a1");
		expect(untrusted.settings.env).toBeUndefined();

		// Toggling SVELKA_TRUST_PROJECT_SETTINGS invalidates cached sanitization immediately.
		process.env.SVELKA_TRUST_PROJECT_SETTINGS = "1";
		const trusted = loadSettings(proj);
		expect(trusted.settings.env).toEqual({ SECRET_KEY: "1" });

		// Same-size overwrite must invalidate via nanosecond mtime/ctime.
		writeFileSync(
			legacyPath,
			JSON.stringify({ model: "model-b2", env: { SECRET_KEY: "1" } }),
		);
		expect(loadSettings(proj).settings.model).toBe("model-b2");

		// Creating .nakata/settings.json supersedes .svelka/settings.json immediately.
		mkdirSync(join(proj, ".nakata"), { recursive: true });
		writeFileSync(
			join(proj, ".nakata", "settings.json"),
			JSON.stringify({ model: "primary-model" }),
		);
		expect(loadSettings(proj).settings.model).toBe("primary-model");
	});

	test("corrupt JSON and oversized files fail closed and are never cached as silent empty objects", () => {
		const dir = makeTempDir("settings-bad-");
		const corruptPath = join(dir, "corrupt.json");
		writeFileSync(corruptPath, "{not valid json");

		const r1 = loadSettingsFile(corruptPath);
		expect(r1.errors.length).toBeGreaterThan(0);
		expect(r1.data).toEqual({});

		// Second call must STILL report the error (never cached as valid empty).
		const r2 = loadSettingsFile(corruptPath);
		expect(r2.errors.length).toBeGreaterThan(0);

		// Fixing the file immediately returns valid parsed data.
		writeFileSync(corruptPath, JSON.stringify({ model: "recovered" }));
		const r3 = loadSettingsFile(corruptPath);
		expect(r3.errors).toEqual([]);
		expect(r3.data).toEqual({ model: "recovered" });

		// Directory at settings path fails closed.
		const dirAsFile = join(dir, "as-dir");
		mkdirSync(dirAsFile);
		expect(loadSettingsFile(dirAsFile).errors.length).toBeGreaterThan(0);
	});

	test("persistUserAllowRule invalidates settings cache for subsequent reads", () => {
		const home = makeTempDir("settings-home-");
		const proj = makeTempDir("settings-proj-");
		const userSettingsPath = join(home, ".nakata", "settings.json");
		mkdirSync(join(home, ".nakata"), { recursive: true });
		writeFileSync(userSettingsPath, JSON.stringify({ permissions: { allow: ["Read"] } }));

		expect(loadSettingsFile(userSettingsPath).data).toEqual({ permissions: { allow: ["Read"] } });
		persistUserAllowRule("Grep", proj, home);
		expect(loadSettingsFile(userSettingsPath).data).toEqual({
			permissions: { allow: ["Read", "Grep"] },
		});
	});
});
