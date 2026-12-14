#!/usr/bin/env bun

// Smoke test for src/voice/config.ts: loadVoiceConfig reads the OpenAI-compatible
// STT/TTS settings from env with sensible defaults; isVoiceReady/canRecord are
// readiness predicates. Hermetic (env-controlled; no audio I/O, no network). 0
// coverage before this. Every pinned value was captured with a bun probe first,
// then frozen. Pins: the default endpoints/models/voice; SVELKA_VOICE_BASE_URL
// rebases both URLs; an explicit STT/TTS URL overrides the base; apiKey prefers
// SVELKA_VOICE_KEY then OPENAI_API_KEY then ""; the env reads use ?? (nullish) so
// an explicitly-empty var stays empty (NOT replaced by the default); isVoiceReady
// needs key+both URLs; canRecord needs a {out} placeholder in the record command.

import type { VoiceConfig } from "../src/voice/config.ts";
import { canRecord, isVoiceReady, loadVoiceConfig } from "../src/voice/config.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
	if (cond) {
		pass++;
		console.error(`  ok   ${name}`);
	} else {
		fail++;
		console.error(`  FAIL ${name}`);
	}
}

const VARS = [
	"SVELKA_VOICE_BASE_URL", "SVELKA_STT_URL", "SVELKA_TTS_URL",
	"SVELKA_STT_MODEL", "SVELKA_TTS_MODEL", "SVELKA_TTS_VOICE",
	"SVELKA_VOICE_KEY", "OPENAI_API_KEY",
	"SVELKA_VOICE_RECORD_CMD", "SVELKA_VOICE_PLAY_CMD",
	"SVELKA_VOICE_AUTO_SEND", "SVELKA_VOICE_CAPTURE_MODE",
	"SVELKA_VOICE_INPUT_DEVICE",
	// loadVoiceConfig'in okudugu tum anahtarlar burada olmali: operator
	// shell'inde SVELKA_VOICE_LOCAL=1 vardi, clearEnv silmeyince
	// "no key" testi gercekte local-modda kosup patliyordu (Eyl 2026).
	"SVELKA_VOICE_LOCAL", "SVELKA_VOICE_STREAM", "SVELKA_VOICE_REPLY",
];
function clearEnv(): void {
	for (const v of VARS) delete process.env[v];
}

function main(): void {
	// ── defaults (no env set) ────────────────────────────────────────────────
	{
		clearEnv();
		const c = loadVoiceConfig();
		check("default sttUrl is the OpenAI transcriptions endpoint", c.sttUrl === "https://api.openai.com/v1/audio/transcriptions");
		check("default ttsUrl is the OpenAI speech endpoint", c.ttsUrl === "https://api.openai.com/v1/audio/speech");
		check("default sttModel is whisper-1", c.sttModel === "whisper-1");
		check("default ttsModel is tts-1", c.ttsModel === "tts-1");
		check("default voice is alloy", c.voice === "alloy");
		check("default apiKey is empty", c.apiKey === "");
		check("default recordCmd is empty (no portable default)", c.recordCmd === "");
		check("default playCmd is 'afplay {in}'", c.playCmd === "afplay {in}");
		check("voice transcript defaults to draft insertion", c.autoSend === false);
		check("voice capture defaults to toggle", c.captureMode === "toggle");
		check("voice input device defaults to automatic", c.inputDevice === "");
	}

	{
		clearEnv();
		process.env["SVELKA_VOICE_AUTO_SEND"] = "1";
		process.env["SVELKA_VOICE_CAPTURE_MODE"] = "hold";
		process.env["SVELKA_VOICE_INPUT_DEVICE"] = "MacBook Microphone";
		const c = loadVoiceConfig();
		check("voice behavior overrides apply", c.autoSend && c.captureMode === "hold" && c.inputDevice === "MacBook Microphone");
	}

	// ── SVELKA_VOICE_BASE_URL rebases both endpoints ─────────────────────────
	{
		clearEnv();
		process.env["SVELKA_VOICE_BASE_URL"] = "https://x.test/v9";
		const c = loadVoiceConfig();
		check("base URL rebases sttUrl", c.sttUrl === "https://x.test/v9/audio/transcriptions");
		check("base URL rebases ttsUrl", c.ttsUrl === "https://x.test/v9/audio/speech");
	}

	// ── explicit endpoint overrides win over the base ────────────────────────
	{
		clearEnv();
		process.env["SVELKA_VOICE_BASE_URL"] = "https://x.test";
		process.env["SVELKA_STT_URL"] = "https://explicit/stt";
		process.env["SVELKA_TTS_URL"] = "https://explicit/tts";
		const c = loadVoiceConfig();
		check("explicit SVELKA_STT_URL overrides base", c.sttUrl === "https://explicit/stt");
		check("explicit SVELKA_TTS_URL overrides base", c.ttsUrl === "https://explicit/tts");
	}

	// ── model/voice overrides ────────────────────────────────────────────────
	{
		clearEnv();
		process.env["SVELKA_STT_MODEL"] = "whisper-large";
		process.env["SVELKA_TTS_MODEL"] = "tts-hd";
		process.env["SVELKA_TTS_VOICE"] = "nova";
		const c = loadVoiceConfig();
		check("model/voice env overrides apply", c.sttModel === "whisper-large" && c.ttsModel === "tts-hd" && c.voice === "nova");
	}
		clearEnv();
		process.env["OPENAI_API_KEY"] = "oa";
		check("apiKey falls back to OPENAI_API_KEY", loadVoiceConfig().apiKey === "oa");
		process.env["SVELKA_VOICE_KEY"] = "vk";
		check("apiKey prefers SVELKA_VOICE_KEY over OPENAI_API_KEY", loadVoiceConfig().apiKey === "vk");
		clearEnv();
		process.env["SVELKA_STT_URL"] = "";
		check("empty SVELKA_STT_URL stays empty (nullish ?? not falsy ||)", loadVoiceConfig().sttUrl === "");
		clearEnv();
		check("isVoiceReady is false with no key", isVoiceReady() === false);
		process.env["SVELKA_VOICE_KEY"] = "k";
		check("isVoiceReady is true with key + default URLs", isVoiceReady() === true);
	{
		// explicit config arg: missing a URL makes it not ready
		const noUrl: VoiceConfig = {
			sttUrl: "", ttsUrl: "https://t", sttModel: "m", ttsModel: "m",
			voice: "v", apiKey: "k", recordCmd: "", playCmd: "", autoSend: false,
			captureMode: "toggle", inputDevice: "", local: false, stream: false,
		};
		check("isVoiceReady false when an endpoint is empty", isVoiceReady(noUrl) === false);
	}
		clearEnv();
		check("canRecord is false without a record command", canRecord() === false);
		process.env["SVELKA_VOICE_RECORD_CMD"] = "rec {out}.wav";
		check("canRecord is true when recordCmd has {out}", canRecord() === true);
		process.env["SVELKA_VOICE_RECORD_CMD"] = "rec out.wav";
		check("canRecord is false when recordCmd lacks {out}", canRecord() === false);
		clearEnv();
		process.env["SVELKA_VOICE_REALTIME"] = "1";
		process.env["SVELKA_VOICE_REALTIME_MODEL"] = "qwen3-omni-flash-realtime";
		const legacyRealtime = loadVoiceConfig() as VoiceConfig & Record<string, unknown>;
		check("legacy Qwen realtime env no longer changes voice config", !("realtime" in legacyRealtime) && !("realtimeModel" in legacyRealtime));

	console.error(`\nsmoke-voice-config: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
