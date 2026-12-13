import { expect, test } from "bun:test";
import type { ParsedKey } from "../../termio/parse-keypress.ts";
import { type VoiceToggleContext, voiceToggleAction } from "./voice-toggle.ts";

const space: ParsedKey = { kind: "key", name: "space", sequence: " ", raw: " ", fn: false, ctrl: false, meta: false, shift: false, option: false, super: false, isPasted: false };
const idle: VoiceToggleContext = { enabled: true, text: "", eligible: true, recording: false, transcribing: false };

test("press starts immediately; release and repeats preserve recording; next press stops", () => {
	expect(voiceToggleAction(space, idle)).toBe("start");
	const recording = { ...idle, recording: true };
	expect(voiceToggleAction({ ...space, eventType: "release" }, recording)).toBe("consume");
	expect(voiceToggleAction({ ...space, eventType: "repeat" }, recording)).toBe("consume");
	expect(voiceToggleAction(space, recording)).toBe("stop");
});

test("typing and pasted whitespace remain text", () => {
	expect(voiceToggleAction(space, { ...idle, text: "bir cümle" })).toBeNull();
	expect(voiceToggleAction({ ...space, isPasted: true }, idle)).toBeNull();
	expect(voiceToggleAction({ ...space, name: "a", sequence: "a" }, idle)).toBeNull();
});

test("disabled mode, overlays, processing, modifiers and F8 never start capture", () => {
	for (const state of [{ enabled: false }, { eligible: false }, { transcribing: true }]) {
		expect(voiceToggleAction(space, { ...idle, ...state })).toBeNull();
	}
	for (const key of [{ ctrl: true }, { shift: true }, { meta: true }, { name: "f8", sequence: "\x1b[19~" }]) {
		expect(voiceToggleAction({ ...space, ...key }, idle)).toBeNull();
	}
});

test("Space can stop recording even if the draft was edited during capture", () => {
	expect(voiceToggleAction(space, { ...idle, recording: true, text: "taslak" })).toBe("stop");
});
