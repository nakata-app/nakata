import { expect, test } from "bun:test";
import { downFor, noteOutcome, pickAlternate, providerIssue } from "./model-fallback.js";

const providerOf = (m) => m.split("-")[0];
const available = ["gemini-flash", "deepseek-pro", "claude-sonnet"];

test("a provider out of credit is never offered again; an overloaded one sits out two minutes", () => {
	expect(downFor("402 Insufficient Balance")).toBe(Number.POSITIVE_INFINITY);
	expect(downFor("503 overloaded")).toBe(120_000);
	expect(downFor("syntax error")).toBe(0);
	let down = noteOutcome(new Map(), "deepseek", "402 Insufficient Balance", 0);
	const pick = (now) => pickAlternate({ current: "gemini-flash", candidates: ["deepseek-pro", "claude-sonnet"], available, providerOf, downUntil: down, now });
	expect(pick(0)).toBe("claude-sonnet");
	down = noteOutcome(down, "claude", "529 overloaded", 0);
	expect(pick(1000)).toBeNull();
	expect(pick(121_000)).toBe("claude-sonnet");
	down = noteOutcome(down, "deepseek", null);
	expect(pick(1000)).toBe("deepseek-pro");
});

test("never the current provider or an unavailable model", () => {
	expect(pickAlternate({ current: "gemini-flash", candidates: ["gemini-pro", "openai-x"], available, providerOf, downUntil: new Map() })).toBeNull();
});

test("providerIssue names what is wrong with a keyed provider", () => {
	expect(providerIssue("402 Insufficient Balance")).toBe("OUT OF CREDIT");
	expect(providerIssue("401 invalid api key")).toBe("KEY REJECTED");
	expect(providerIssue("503 high demand UNAVAILABLE service unavailable")).toBe("BUSY");
	expect(providerIssue("boom")).toBeNull();
});
