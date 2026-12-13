import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { persistResearchDataEnabled, persistResearchPreferences, resolvePlatformPaths, sanitizeProjectSettings } from "./settings.ts";

describe("research settings privacy", () => {
	test("project content cannot opt the user into research sharing", () => {
		const sanitized = sanitizeProjectSettings({ research: { enabled: true, enhancedEnabled: true }, model: "x" }, {});
		expect(sanitized.research).toBeUndefined();
		expect(sanitized.model).toBe("x");
	});

	test("explicit user preference persists only in user settings", () => {
		const home = mkdtempSync(join(tmpdir(), "nakata-research-settings-"));
		try {
			persistResearchPreferences({ standard: true, enhanced: true }, home);
			const path = resolvePlatformPaths(process.cwd(), home).userSettingsPath;
			const stored = JSON.parse(readFileSync(path, "utf8"));
			expect(stored.research.enabled).toBe(true);
			expect(stored.research.enhancedEnabled).toBe(true);
			persistResearchDataEnabled(false, home);
			const disabled = JSON.parse(readFileSync(path, "utf8"));
			expect(disabled.research.enabled).toBe(false);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
});
