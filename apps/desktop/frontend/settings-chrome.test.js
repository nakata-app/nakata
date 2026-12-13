import { describe, expect, test } from "bun:test";
import {
	CONTEXT_LIMIT,
	contextPercent,
	editLanded,
	engineLabel,
	formatTokens,
	isUncensoredModel,
	postHookFlagged,
	typicalFirstReplyMsFromMap,
	usageMoney,
} from "./settings-chrome.js";

describe("settings-chrome helpers", () => {
	test("formatTokens and contextPercent compute expected status bar formatting", () => {
		expect(formatTokens(420)).toBe("420 tokens");
		expect(formatTokens(12500)).toBe("12.5k tokens");
		expect(contextPercent(0)).toBe(0);
		expect(contextPercent(CONTEXT_LIMIT / 2)).toBe(50);
		expect(contextPercent(CONTEXT_LIMIT * 2)).toBe(100);
	});

	test("isUncensoredModel identifies gated models", () => {
		expect(isUncensoredModel("refuseless/llama-3")).toBe(true);
		expect(isUncensoredModel("huihui-abliterated-8b")).toBe(true);
		expect(isUncensoredModel("deepseek-v4-pro")).toBe(false);
	});

	test("usageMoney formats zero, sub-cent, and normal dollar amounts", () => {
		expect(usageMoney(0)).toBe("$0.00");
		expect(usageMoney("bad")).toBe("$0.00");
		expect(usageMoney(0.003)).toBe("<$0.01");
		expect(usageMoney(1.234)).toBe("$1.23");
	});

	test("engineLabel distinguishes bundled, PATH, and custom paths", () => {
		expect(engineLabel("")).toBe("nakata (PATH)");
		expect(engineLabel("nakata")).toBe("nakata (PATH)");
		expect(engineLabel("/Applications/Nakata.app/Contents/MacOS/nakata")).toBe("bundled with the app");
		expect(engineLabel("/Users/alice/bin/nakata")).toBe("~/bin/nakata");
	});

	test("postHookFlagged and editLanded treat post-hook warnings as landed edits", () => {
		expect(postHookFlagged({ result: "[PostToolUse hook blocked] lint failed" })).toBe(true);
		expect(editLanded({ isError: true, result: "[PostToolUse hook halted] x" })).toBe(true);
		expect(editLanded({ isError: true, result: "ENOENT" })).toBe(false);
		expect(editLanded({ isError: false })).toBe(true);
	});

	test("typicalFirstReplyMsFromMap returns median latency", () => {
		expect(typicalFirstReplyMsFromMap({}, "m")).toBeNull();
		expect(typicalFirstReplyMsFromMap({ m: [5000, 1000, 3000] }, "m")).toBe(3000);
	});
});
