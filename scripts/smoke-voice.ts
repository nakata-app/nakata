// Smoke test for the voice subsystem. Config + command-building are pure; the
// STT/TTS clients run a real HTTP round-trip against an inline mock OpenAI-style
// audio server on a loopback port. No real audio hardware.

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	buildCommand,
	canRecord,
	isVoiceReady,
	loadVoiceConfig,
	synthesize,
	transcribe,
	type VoiceConfig,
} from "../src/voice/index.ts";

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

function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const s = createNetServer();
		s.on("error", reject);
		s.listen(0, "127.0.0.1", () => {
			const a = s.address();
			const port = typeof a === "object" && a ? a.port : 0;
			s.close(() => resolve(port));
		});
	});
}

function startAudioServer(port: number): Promise<{ close: () => void }> {
	return new Promise((resolve) => {
		const srv = createServer((req, res) => {
			const url = req.url ?? "";
			// Drain the body, then respond by route.
			req.on("data", () => {});
			req.on("end", () => {
				if (url.includes("/audio/transcriptions")) {
					res.writeHead(200, { "Content-Type": "application/json" });
					res.end(JSON.stringify({ text: "hello world" }));
				} else if (url.includes("/audio/speech")) {
					res.writeHead(200, { "Content-Type": "audio/mpeg" });
					res.end(Buffer.from("FAKE-AUDIO-BYTES"));
				} else {
					res.writeHead(404);
					res.end();
				}
			});
		});
		srv.listen(port, "127.0.0.1", () => resolve({ close: () => srv.close() }));
	});
}

async function main(): Promise<void> {
	// Ortam yalitimi: operator shell'indeki SVELKA_VOICE_* degerleri
	// (LOCAL=1, ozel TTS sesi) "varsayilan" beklentilerini bozar. Smoke
	// varsayilanlari olctugu icin once hepsini dusur (Eyl 2026: uc FAIL'in
	// koku de buydu, model eksikligi degil).
	for (const v of [
		"SVELKA_VOICE_BASE_URL", "SVELKA_STT_URL", "SVELKA_TTS_URL",
		"SVELKA_STT_MODEL", "SVELKA_TTS_MODEL", "SVELKA_TTS_VOICE",
		"SVELKA_VOICE_KEY", "OPENAI_API_KEY",
		"SVELKA_VOICE_RECORD_CMD", "SVELKA_VOICE_PLAY_CMD",
		"SVELKA_VOICE_AUTO_SEND", "SVELKA_VOICE_CAPTURE_MODE",
		"SVELKA_VOICE_INPUT_DEVICE", "SVELKA_VOICE_LOCAL",
		"SVELKA_VOICE_STREAM", "SVELKA_VOICE_REPLY",
	]) delete process.env[v];
	// ── 1. config ───────────────────────────────────────────────────────────────
	console.error("[1] config");
	{
		const c = loadVoiceConfig();
		check("default stt model whisper-1", c.sttModel === "whisper-1");
		check("default tts model tts-1", c.ttsModel === "tts-1");
		check("default voice alloy", c.voice === "alloy");
		check("default player is afplay", c.playCmd.startsWith("afplay"));
		check("isVoiceReady false without key", !isVoiceReady({ ...c, apiKey: "" }));
		check("isVoiceReady true with key", isVoiceReady({ ...c, apiKey: "k" }));
		check("canRecord false when unset", !canRecord({ ...c, recordCmd: "" }));
		check("canRecord true with {out}", canRecord({ ...c, recordCmd: "rec {out}" }));
	}

	// ── 2. buildCommand ─────────────────────────────────────────────────────────
	console.error("[2] buildCommand");
	{
		check("substitutes {out}", buildCommand("rec -q {out}", "{out}", "/tmp/a.wav").join(" ") === "rec -q /tmp/a.wav");
		check("substitutes {in}", buildCommand("afplay {in}", "{in}", "/tmp/b.mp3").join(" ") === "afplay /tmp/b.mp3");
		check("tokenises argv", buildCommand("afplay {in}", "{in}", "/x").length === 2);
		// A substituted path containing spaces must stay ONE argv token.
		const spaced = buildCommand("rec {out} -q", "{out}", "/tmp/a b.wav");
		check("path with spaces stays one token", spaced.length === 3 && spaced[1] === "/tmp/a b.wav");
	}

	// ── 3. STT + TTS round-trip against the mock server ─────────────────────────
	console.error("[3] STT + TTS round-trip");
	{
		const port = await freePort();
		const srv = await startAudioServer(port);
		const dir = mkdtempSync(join(tmpdir(), "svelka-voice-"));
		try {
			const cfg: VoiceConfig = {
				...loadVoiceConfig(),
				sttUrl: `http://127.0.0.1:${port}/audio/transcriptions`,
				ttsUrl: `http://127.0.0.1:${port}/audio/speech`,
				apiKey: "test-key",
			};
			const audioIn = join(dir, "in.wav");
			writeFileSync(audioIn, Buffer.from("dummy audio"));
			const transcript = await transcribe(audioIn, cfg);
			check("transcribe returns the STT text", transcript === "hello world");

			const audioOut = join(dir, "out.mp3");
			const written = await synthesize("say this", audioOut, cfg);
			check("synthesize writes the audio file", written === audioOut && existsSync(audioOut));
			check("synthesize wrote the returned bytes", readFileSync(audioOut, "utf8") === "FAKE-AUDIO-BYTES");
		} finally {
			srv.close();
			rmSync(dir, { recursive: true, force: true });
		}
	}

	console.error(`\nsmoke-voice: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => {
	console.error("smoke-voice crashed:", e);
	process.exit(1);
});
