import { describe, expect, test } from "bun:test";
import { isMessageTimestampClick } from "./timestamp-hit-test.ts";

const leftPress = (row: number, col: number) => ({
	kind: "mouse" as const,
	button: 0,
	action: "press" as const,
	row,
	col,
	sequence: "",
});

describe("message timestamp hit test", () => {
	test("only the AM/PM label toggles the date, not the message row around it", () => {
		const lines = ["header", `${" ".repeat(70)}4:38 PM`, "message"];

		expect(isMessageTimestampClick(leftPress(2, 73), lines)).toBe(true);
		expect(isMessageTimestampClick(leftPress(2, 10), lines)).toBe(false);
		expect(isMessageTimestampClick(leftPress(3, 73), lines)).toBe(false);
	});

	test("expanded date remains clickable and ignores release/right-click", () => {
		// Real formatMessageTimestamp() output: single-space "· " separator.
		const line = `${" ".repeat(48)}Aug 9, 2026 · 4:38 PM`;
		expect(isMessageTimestampClick(leftPress(1, 50), [line])).toBe(true);
		expect(
			isMessageTimestampClick({ ...leftPress(1, 50), action: "release" }, [line]),
		).toBe(false);
		expect(isMessageTimestampClick({ ...leftPress(1, 50), button: 2 }, [line])).toBe(false);
	});

	test("localized full date with exact seconds stays clickable for dismissal", () => {
		const english = `${" ".repeat(32)}Monday, August 17, 2026 · 10:03:42 PM`;
		const turkish = `${" ".repeat(32)}17 Ağustos 2026 Pazartesi · 22:03:42`;
		expect(isMessageTimestampClick(leftPress(1, 40), [english])).toBe(true);
		expect(isMessageTimestampClick(leftPress(1, 40), [turkish])).toBe(true);
	});

	test("collapsed time with a leading pad column is still a hit", () => {
		// padTimeDisplay may pad the hour to two columns (" 4:38 PM").
		const line = `${" ".repeat(70)} 4:38 PM`;
		expect(isMessageTimestampClick(leftPress(1, 73), [line])).toBe(true);
	});
});
