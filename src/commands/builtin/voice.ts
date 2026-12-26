import type { LocalCommand } from "../types.ts";
import { loadVoiceConfig } from "../../voice/config.ts";

export const yeCommand: LocalCommand = {
	type: "local",
	name: "ye",
	description: "Toggle NakataYe (Kanye West voice + Space to talk) ON/OFF.",
	async execute() {
		return {
			content:
				"NakataYe: run /ye inside an interactive Nakata session to toggle Kanye West spoken replies ON/OFF (or launch from terminal with `ye`).",
			isError: false,
		};
	},
};

export const voiceCommand: LocalCommand = {
	type: "local",
	name: "voice",
	description:
		"/voice: GPT Live dictation + voice output (shortcut: /ye for Kanye mode).",
	async execute(input) {
		if (input.args[0] === "lora") {
			return {
				content:
					"Lora is the localhost bridge used by the GPT Live HTML/iPhone client. In an interactive Nakata session, /voice or /voice on opens that bridge and binds it to the current session.",
				isError: false,
			};
		}
		if (input.args[0] === "live")
			return {
				content:
					"/voice live: start the full-duplex realtime voice loop (mic ↔ realtime WebSocket). Tap Space to start; tap again to stop.",
				isError: false,
			};
		const c = loadVoiceConfig();
		const liveKeyPresent = !!(
			process.env.SVELKA_LIVE_KEY?.trim() ||
			process.env.OPENAI_API_KEY?.trim()
		);
		const lines = [
			"Nakata voice",
			"  canonical transport: GPT Live (gpt-live-1). Qwen realtime is not used.",
			"  terminal: /voice or /voice on enables voice; with an empty draft, Space starts/stops one GPT Live dictation and inserts the transcript into the draft.",
			"  HTML/iPhone: /voice opens the authenticated localhost Lora bridge used by voice-commander. Its WebRTC session is GPT Live and delegates requests into this exact Nakata session.",
			"  /voice off closes terminal voice input and the Lora bridge.",
			"  GPT Live key: " +
				(liveKeyPresent
					? "present in this shell"
					: "checked on use (SVELKA_LIVE_KEY / OPENAI_API_KEY / voice-commander env)"),
			"  microphone: " + (c.inputDevice ? c.inputDevice : "system default device"),
			"  local STT/wake-word input is retired; /listen and /wake point back to GPT Live voice.",
			"  NakataYe (Kanye voice): /ye toggles Kanye West cloned spoken replies + Ye persona + Space voice input ON/OFF (terminal shortcut: `ye`).",
			"  other custom voices: /voice output <voiceId> (e.g. /voice output sonji | /voice output kanye | /voice output off); /voice stop interrupts active playback.",
			"  Enter sends the dictated draft; Esc cancels terminal recording/transcription and interrupts playback.",
		];
		return { content: lines.join("\n"), isError: false };
	},
};
