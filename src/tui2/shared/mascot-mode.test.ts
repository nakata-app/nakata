import { describe, expect, test } from "bun:test";
import { catMascotEnabled } from "./mascot-mode.ts";

describe("catMascotEnabled", () => {
	test("is off by default and for unrelated values", () => {
		expect(catMascotEnabled({})).toBe(false);
		expect(catMascotEnabled({ SVELKA_MASCOT: "" })).toBe(false);
		expect(catMascotEnabled({ SVELKA_MASCOT: "pilot" })).toBe(false);
	});
	test("turns on for cat or kitty, any case", () => {
		expect(catMascotEnabled({ SVELKA_MASCOT: "cat" })).toBe(true);
		expect(catMascotEnabled({ SVELKA_MASCOT: " KITTY " })).toBe(true);
	});
});
