import type { LocalCommand } from "../types.ts";
import { loadVoiceConfig } from "../../voice/config.ts";

export const voiceCommand: LocalCommand = {
	type: "local",
	name: "voice",
	description:
		"/voice: GPT Live terminal dictation + HTML/iPhone Lora bridge; /voice on|off; /voice status.",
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
			"  spoken replies in the HTML/iPhone experience are owned by GPT Live. /voice output is no longer a local-TTS switch.",
			"  Enter sends the dictated draft; Esc cancels terminal recording/transcription.",
		];
		return { content: lines.join("\n"), isError: false };
	},
};
