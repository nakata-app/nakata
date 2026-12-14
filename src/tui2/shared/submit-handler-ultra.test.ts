import { describe, expect, test } from "bun:test";
import type { EffortPickerView } from "../view.ts";
import { createSubmitHandler } from "./submit-handler.ts";

const LEVELS = ["low", "medium", "high", "xhigh", "max", "ultracode"];

function harness(draft: string, selected: number) {
	let picker: EffortPickerView | null = { levels: LEVELS, current: "medium", selected };
	let input = draft;
	const applied: string[] = [];
	const submitted: string[] = [];
	const deps = new Proxy({
		getEffortPicker: () => picker,
		setEffortPicker: (next: EffortPickerView | null) => { picker = next; },
		getPendingCothinkModel: () => null,
		getInputText: () => input,
		setInputText: (text: string) => { input = text; },
		applyEffort: (level: string) => applied.push(level),
		submit: (text: string) => submitted.push(text),
	}, { get: (target, key) => Reflect.get(target, key) ?? (() => null) });
	return { submit: createSubmitHandler(deps as never), applied, submitted, input: () => input, picker: () => picker };
}

describe("ultracode select-and-go", () => {
	test("picking ultracode with a draft submits the draft immediately", () => {
		const h = harness("hedefi yap", LEVELS.indexOf("ultracode"));
		h.submit();
		expect(h.applied).toEqual(["ultracode"]);
		expect(h.submitted).toEqual(["hedefi yap"]);
		expect(h.input()).toBe("");
		expect(h.picker()).toBeNull();
	});
	test("picking ultracode with empty input only applies the level", () => {
		const h = harness("   ", LEVELS.indexOf("ultracode"));
		h.submit();
		expect(h.applied).toEqual(["ultracode"]);
		expect(h.submitted).toEqual([]);
	});
	test("other levels never auto-submit the draft", () => {
		const h = harness("hedefi yap", LEVELS.indexOf("high"));
		h.submit();
		expect(h.applied).toEqual(["high"]);
		expect(h.submitted).toEqual([]);
		expect(h.input()).toBe("hedefi yap");
	});
});
