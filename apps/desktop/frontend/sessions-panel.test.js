import { describe, expect, test } from "bun:test";
import {
	SESSION_GROUP_LABELS,
	capitalizeFirst,
	sessionMatchesFilter,
	transcriptRoleLabel,
} from "./sessions-panel.js";

describe("sessions-panel helpers", () => {
	test("capitalizeFirst respects identifiers, commands, paths, and Turkish casing", () => {
		expect(capitalizeFirst("")).toBe("");
		expect(capitalizeFirst("şuan test")).toBe("Şuan test");
		expect(capitalizeFirst("istanbul")).toBe("Istanbul");
		expect(capitalizeFirst("notlar.md dosyasını aç")).toBe("notlar.md dosyasını aç");
		expect(capitalizeFirst("useState hook")).toBe("useState hook");
		expect(capitalizeFirst("/Users/test/file")).toBe("/Users/test/file");
	});

	test("sessionMatchesFilter matches title, id, or backend content hits", () => {
		const session = { id: "abc12345-xyz", firstUserLine: "Fix navbar alignment" };
		expect(sessionMatchesFilter(session, "")).toBe(true);
		expect(sessionMatchesFilter(session, "navbar")).toBe(true);
		expect(sessionMatchesFilter(session, "abc12345")).toBe(true);
		expect(sessionMatchesFilter(session, "missing")).toBe(false);
		expect(sessionMatchesFilter(session, "missing", new Set(["abc12345-xyz"]))).toBe(true);
	});

	test("transcriptRoleLabel formats known and unknown roles", () => {
		expect(transcriptRoleLabel("user")).toBe("YOU");
		expect(transcriptRoleLabel("assistant")).toBe("AI");
		expect(transcriptRoleLabel("tool_result")).toBe("TOOL");
		expect(transcriptRoleLabel("error")).toBe("ERROR");
	});

	test("SESSION_GROUP_LABELS preserves expected bucket order", () => {
		expect(SESSION_GROUP_LABELS.map(([k]) => k)).toEqual(["pinned", "today", "yesterday", "week", "older"]);
	});
});
