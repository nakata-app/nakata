// Unit tests for the deterministic activity-stream helpers (factual spine +
// narration guards). Pure functions; the runtime extraction (runQuery) is
// covered by its own integration tests. Everything here must be DERIVED from
// observable tool events, never from model claims or prose.

import { describe, expect, it } from "bun:test";
import {
	ACTIVITY_NARRATION_MAX_CHARS,
	activityImportance,
	activityPhaseForTool,
	activityPhaseVerb,
	inspectVerb,
	inspectVerbPast,
} from "./activity.ts";

describe("activityPhaseForTool (factual spine)", () => {
	it("classifies edit-family tools as implementing", () => {
		expect(activityPhaseForTool("Write", "src/a.ts")).toBe("implementing");
		expect(activityPhaseForTool("Edit", "src/a.ts")).toBe("implementing");
		expect(activityPhaseForTool("MultiEdit", "src/a.ts")).toBe("implementing");
		expect(activityPhaseForTool("NotebookEdit", "x.ipynb")).toBe("implementing");
	});

	it("classifies verify tools as verifying", () => {
		expect(activityPhaseForTool("Test", "src/a.test.ts")).toBe("verifying");
		expect(activityPhaseForTool("Typecheck", undefined)).toBe("verifying");
		expect(activityPhaseForTool("Build", undefined)).toBe("verifying");
		expect(activityPhaseForTool("Lint", undefined)).toBe("verifying");
		expect(activityPhaseForTool("Verify", undefined)).toBe("verifying");
	});

	it("classifies read/search tools as investigating", () => {
		expect(activityPhaseForTool("Read", "/a/b")).toBe("investigating");
		expect(activityPhaseForTool("Grep", "pattern")).toBe("investigating");
		expect(activityPhaseForTool("Glob", "**/*.ts")).toBe("investigating");
		expect(activityPhaseForTool("WebSearch", "query")).toBe("investigating");
		expect(activityPhaseForTool("WebFetch", "url")).toBe("investigating");
	});

	it("classifies Bash by its salient argument", () => {
		expect(activityPhaseForTool("Bash", "git status")).toBe("investigating");
		expect(activityPhaseForTool("Bash", "ls -la")).toBe("investigating");
		expect(activityPhaseForTool("Bash", "cat package.json")).toBe("investigating");
		expect(activityPhaseForTool("Bash", "bun run test")).toBe("verifying");
		expect(activityPhaseForTool("Bash", "npx tsc --noEmit")).toBe("verifying");
		expect(activityPhaseForTool("Bash", "npm run build")).toBe("verifying");
	});

	it("defaults unclassified Bash to implementing (never a semantic claim)", () => {
		expect(activityPhaseForTool("Bash", "cp a b")).toBe("implementing");
		expect(activityPhaseForTool("Bash", "")).toBe("implementing");
	});

	it("returns undefined for unclassifiable tools (caller keeps prior phase)", () => {
		expect(activityPhaseForTool("UnknownTool", "x")).toBeUndefined();
		expect(activityPhaseForTool(undefined, undefined)).toBeUndefined();
	});
});

describe("activityImportance (display weight)", () => {
	it("short interjections are quiet asides", () => {
		expect(activityImportance("Bakıyorum")).toBe("quiet");
		// Empty / whitespace-only narration is a quiet aside (its trimmed length
		// is under the 24-char major boundary).
		expect(activityImportance("")).toBe("quiet");
		expect(activityImportance("   ")).toBe("quiet");
	});

	it("substantial fragments are major beats", () => {
		expect(activityImportance("Şimdi dosyayı okuyup yapıyı netleştireceğim.")).toBe("major");
	});

	it("24-char boundary is major", () => {
		expect(activityImportance("x".repeat(24))).toBe("major");
		expect(activityImportance("x".repeat(23))).toBe("quiet");
	});
});

describe("activityPhaseVerb (display system)", () => {
	it("maps every phase to a stable verb", () => {
		expect(activityPhaseVerb("investigating")).toBe(inspectVerb());
		expect(activityPhaseVerb("implementing")).toBe("Implementing");
		expect(activityPhaseVerb("verifying")).toBe("Verifying");
		expect(activityPhaseVerb("recovering")).toBe("Recovering");
		expect(activityPhaseVerb("finalizing")).toBe("Finalizing");
	});

	// Regression: the investigation verb must be STABLE, not rotate over time.
	// It used to change every 2 minutes (Surveying/Scanning/Probing/…), which read
	// as the activity constantly changing for no reason. It must now be the same
	// word regardless of the clock.
	it("investigation verb is stable across time (no rotation)", () => {
		const t0 = 0;
		const t1 = 5 * 60_000; // +5 min
		const t2 = 999 * 60_000; // way later
		expect(inspectVerb(t0)).toBe("Inspecting");
		expect(inspectVerb(t1)).toBe("Inspecting");
		expect(inspectVerb(t2)).toBe("Inspecting");
		expect(inspectVerbPast(t0)).toBe("Inspected");
		expect(inspectVerbPast(t2)).toBe("Inspected");
	});
});

describe("ACTIVITY_NARRATION_MAX_CHARS (protective heuristic)", () => {
	it("is a bounded protective constant, not a contract", () => {
		expect(ACTIVITY_NARRATION_MAX_CHARS).toBeGreaterThan(0);
		expect(ACTIVITY_NARRATION_MAX_CHARS).toBeLessThanOrEqual(1024);
	});
});