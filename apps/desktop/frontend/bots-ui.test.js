import { describe, expect, test } from "bun:test";
import {
	activeLessons,
	botLook,
	botRunProfile,
	exprForTool,
	failureStreak,
	isCorrectionPrompt,
	turnFace,
} from "./bots-ui.js";

describe("bots-ui pure helpers", () => {
	test("activeLessons filters inactive/empty lessons and ranks by score", () => {
		const bot = {
			learn: true,
			lessons: [
				{ text: "low", wins: 0, losses: 1, active: true, createdAt: "2026-01-01" },
				{ text: "retired", wins: 5, losses: 0, active: false, createdAt: "2026-01-02" },
				{ text: "high", wins: 3, losses: 0, active: true, createdAt: "2026-01-01" },
			],
		};
		expect(activeLessons(bot).map((l) => l.text)).toEqual(["high", "low"]);
		expect(activeLessons({ ...bot, learn: false })).toEqual([]);
	});

	test("botRunProfile compiles tool rules and injects active lessons", () => {
		const profile = botRunProfile({
			name: "Reviewer",
			persona: "Critique carefully.",
			rules: { do: ["Read"], ask: [], never: ["Write"] },
			lessons: [{ text: "Cite line numbers", wins: 2, losses: 0, active: true }],
		});
		expect(profile.tools).toBe("do=Read,Skill;never=Write");
		expect(profile.persona).toContain("You are Reviewer. Critique carefully.");
		expect(profile.persona).toContain("- Cite line numbers");
		expect(profile.lessons).toEqual(["Cite line numbers"]);
	});

	test("botLook, exprForTool, and isCorrectionPrompt handle edge cases", () => {
		expect(botLook(null)).toEqual({ face: "neutral", color: "#5b8cff" });
		expect(exprForTool("WebSearch")).toBe("curious");
		expect(exprForTool("Read")).toBe("attentive");
		expect(exprForTool("Edit")).toBe("excited");
		expect(exprForTool("Bash")).toBe("thinking");
		expect(isCorrectionPrompt("hayır öyle değil")).toBe(true);
		expect(isCorrectionPrompt("Wrong, try again")).toBe(true);
		expect(isCorrectionPrompt("Please summarize this")).toBe(false);
	});

	test("failureStreak and turnFace compute expressions from turn outcome", () => {
		const helpers = {
			isDeniedResult: (r) => r === "denied",
			postHookFlagged: () => false,
			isEditTool: (n) => n === "Edit",
			editLanded: (s) => !s.isError,
		};
		const twoErrors = [
			{ kind: "tool", name: "Bash", isError: true, result: "fail" },
			{ kind: "tool", name: "Bash", isError: true, result: "fail" },
		];
		expect(failureStreak(twoErrors, helpers)).toBe(2);
		expect(turnFace("Done.", twoErrors, "", helpers)).toBe("angry");
		expect(turnFace("Should I proceed?", [], "", helpers)).toBe("unsure");
		expect(turnFace("Updated file.", [{ kind: "tool", name: "Edit", isError: false }], "", helpers)).toBe("excited");
	});
});
