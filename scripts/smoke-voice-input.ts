#!/usr/bin/env bun

import {
	INITIAL_STATE,
	parseMultipleKeypresses,
} from "../src/termio/parse-keypress.ts";
import {
	mergeVoiceTranscript,
	voiceKeyAction,
	voiceTranscriptDestination,
} from "../src/tui2/shared/voice-input.ts";
import { recordVad } from "../src/voice/vad.ts";

let pass = 0;
let fail = 0;
function check(name: string, condition: boolean): void {
	if (condition) {
		pass++;
		console.error(`  ok   ${name}`);
	} else {
		fail++;
		console.error(`  FAIL ${name}`);
	}
}

const plain = { ctrl: false, meta: false, escape: false, return: false };

check(
	"Ctrl+Space starts toggle recording",
	voiceKeyAction("idle", " ", { ...plain, ctrl: true }, "space", undefined, "toggle") === "start",
);
check(
	"F8 starts toggle recording",
	voiceKeyAction("idle", "", plain, "f8", undefined, "toggle") === "start",
);
check(
	"Ctrl+B is no longer a voice shortcut",
	voiceKeyAction("idle", "b", { ...plain, ctrl: true }, "b", undefined, "toggle") === null,
);
check(
	"plain Space remains normal text",
	voiceKeyAction("idle", " ", plain, "space", undefined, "toggle") === null,
);
check(
	"second toggle shortcut stops recording",
	voiceKeyAction("recording", "", plain, "f8", undefined, "toggle") === "stop",
);
check(
	"Enter stops and submits an active recording",
	voiceKeyAction("recording", "", { ...plain, return: true }, "return", undefined, "toggle") === "stop-and-submit",
);
check(
	"Escape cancels an active recording",
	voiceKeyAction("recording", "", { ...plain, escape: true }, "escape", undefined, "toggle") === "cancel",
);
check(
	"Escape also cancels while audio is stopping or transcribing",
	voiceKeyAction("stopping", "", { ...plain, escape: true }, "escape", undefined, "toggle") === "cancel",
);
check(
	"hold mode starts on press",
	voiceKeyAction("idle", " ", { ...plain, ctrl: true }, "space", "press", "hold") === "start",
);
check(
	"hold mode ignores repeat",
	voiceKeyAction("recording", " ", { ...plain, ctrl: true }, "space", "repeat", "hold") === null,
);
check(
	"hold mode stops on release",
	voiceKeyAction("recording", " ", { ...plain, ctrl: true }, "space", "release", "hold") === "stop",
);

{
	const [events] = parseMultipleKeypresses(
		INITIAL_STATE,
		"\x1b[32;5:3u",
	);
	const key = events[0];
	check(
		"Kitty release event survives terminal parsing",
		key?.kind === "key" && key.name === "space" && key.eventType === "release",
	);
}

check(
	"transcript inserts at the cursor",
	JSON.stringify(mergeVoiceTranscript("hello world", 5, null, "there")) ===
		JSON.stringify({ value: "hello there world", cursor: 11 }),
);
check(
	"transcript replaces the selected range",
	JSON.stringify(mergeVoiceTranscript("hello world", 11, 6, "user")) ===
		JSON.stringify({ value: "hello user", cursor: 10 }),
);
check(
	"blank transcript leaves the draft unchanged",
	JSON.stringify(mergeVoiceTranscript("hello", 2, null, "   ")) ===
		JSON.stringify({ value: "hello", cursor: 2 }),
);
check(
	"shortcut stop keeps the transcript in the draft",
	voiceTranscriptDestination(false, false) === "draft",
);
check(
	"Enter stop submits the transcript immediately",
	voiceTranscriptDestination(false, true) === "submit",
);
check(
	"auto-send still submits after silence or shortcut stop",
	voiceTranscriptDestination(true, false) === "submit",
);

{
	const cancel = new AbortController();
	cancel.abort();
	let cancelled = false;
	try {
		await recordVad(
			{
				sttUrl: "https://example.test/stt",
				ttsUrl: "https://example.test/tts",
				sttModel: "stt",
				ttsModel: "tts",
				voice: "voice",
				apiKey: "key",
				recordCmd: "",
				playCmd: "",
				autoSend: false,
				captureMode: "toggle",
				inputDevice: "",
				local: false,
				stream: false,
			},
			{},
			cancel.signal,
		);
	} catch (error) {
		cancelled = error instanceof Error && error.name === "AbortError";
	}
	check("Escape cancellation stays silent instead of becoming a record error", cancelled);
}

console.error(`\nsmoke-voice-input: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
