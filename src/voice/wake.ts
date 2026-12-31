// Wake word listener + continuous voice loop. Spawns the Python voice-wake.py
// script (sherpa-onnx) to listen for a wake phrase, then runs a full
// record→transcribe→respond→TTS→repeat loop for wake word + continuous voice
// mode.
//
// Architecture:
//   wake word detected → pause listener → record with VAD → transcribe →
//   submit prompt → wait for response → speak TTS → resume listener → repeat
//
// The loop continues until:
//   - User says "stop" (configurable stop phrases)
//   - 3 consecutive silent recordings
//   - Manual cancel via AbortSignal

import { spawn, type ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { rmSync } from "node:fs";
import {
	canRecord,
	isVoiceReady,
	loadVoiceConfig,
} from "./config.ts";
import { recordVad } from "./vad.ts";
import { transcribe } from "./stt.ts";
import { streamStt } from "./stream.ts";
import { VOICE_WAKE_SCRIPT } from "./scripts.ts";

const WAKE_SCRIPT = VOICE_WAKE_SCRIPT;

export interface WakeConfig {
	/** Wake phrase (default "hey svelka"). */
	phrase: string;
	/** Sensitivity 0.0-1.0, higher = stricter (default 0.6). */
	sensitivity: number;
	/** Phrases that end the voice chat when spoken alone (default ["stop"]). */
	stopPhrases: string[];
	/** Max silent recordings before auto-stop (default 3). */
	maxSilent: number;
}

export interface WakeCallbacks {
	/** Called with transcribed text to submit as prompt. */
	onSubmit: (text: string) => void;
	/** System message for the TUI. */
	onSystem: (text: string) => void;
	/** True when a turn is running. */
	isBusy: () => boolean;
}

export const DEFAULT_WAKE_CONFIG: WakeConfig = {
	phrase: "hey svelka",
	sensitivity: 0.6,
	stopPhrases: ["stop"],
	maxSilent: 3,
};

/** Lowercase, strip punctuation, collapse to a comparable utterance. */
export function normalizeUtterance(text: string): string {
	return text
		.toLowerCase()
		.replace(/[^a-z0-9\s]/g, "")
		.replace(/\s+/g, " ")
		.trim();
}

/** True when the utterance is EXACTLY a stop phrase (not merely contains one). */
export function isStopPhrase(text: string, stopPhrases: string[]): boolean {
	const n = normalizeUtterance(text);
	return stopPhrases.some((p) => n === normalizeUtterance(p));
}

/**
 * Start the wake word listener. Returns a controller to stop it.
 * The listener runs in a child process; when it detects the wake phrase,
 * it prints "wake" to stdout and exits. We then run the voice loop.
 */
export function startWakeListener(
	config: Partial<WakeConfig> = {},
	callbacks: WakeCallbacks,
	signal?: AbortSignal,
): { stop: () => void } {
	const cfg = { ...DEFAULT_WAKE_CONFIG, ...config };
	const voiceCfg = loadVoiceConfig();
	let child: ChildProcess | null = null;
	let stopped = false;

	function log(msg: string) {
		callbacks.onSystem(msg);
	}

	function spawnListener(): void {
		if (stopped) return;
		const args = [
			"-u",
			WAKE_SCRIPT,
			"--phrase",
			cfg.phrase,
			"--sensitivity",
			String(cfg.sensitivity),
		];
		child = spawn("python3", args, {
			stdio: ["ignore", "pipe", "pipe"],
			signal,
		});

		let stderr = "";
		const errDec = new StringDecoder("utf8");
		child.stderr?.on("data", (d: Buffer) => {
			stderr += errDec.write(d);
		});

		child.on("exit", (code) => {
			stderr += errDec.end();
			if (stopped) return;
			if (code === 0) {
				// Wake word detected, run the voice loop
				void runVoiceLoop();
			} else {
				log(`Wake listener error: ${stderr.trim() || `exit ${code}`}`);
				// Auto-restart after 2s
				setTimeout(spawnListener, 2000);
			}
		});

		child.on("error", (e) => {
			if (stopped) return;
			log(`Wake listener: ${e.message}`);
			setTimeout(spawnListener, 2000);
		});
	}

	async function runVoiceLoop(): Promise<void> {
		if (!isVoiceReady(voiceCfg) || !canRecord(voiceCfg)) {
			log("Voice not ready for wake mode. Check /voice.");
			spawnListener();
			return;
		}

		log(`🔊 ${cfg.phrase}: listening…`);
		let silentStreak = 0;

		while (!stopped && silentStreak < cfg.maxSilent) {
			if (callbacks.isBusy()) {
				// Wait for current turn to finish
				await new Promise((r) => setTimeout(r, 500));
				continue;
			}

			// recordVad writes its OWN tmp WAV and returns it as result.path. Track it
			// here so the finally block deletes the FILE THAT WAS ACTUALLY WRITTEN; the
			// old code removed a never-created svelka wake temp file and leaked the real
			// recording every turn (one WAV per utterance, for the whole voice chat).
			let recordedWav: string | null = null;
			try {
				let text: string;
				if (voiceCfg.stream) {
					// Streaming STT: listen live, emit partials, then the final
					// transcript when the utterance ends (VAD). No temp WAV.
					text = await new Promise<string>((resolveText, rejectText) => {
						void streamStt(
							voiceCfg,
							{
								onPartial: (p) => {
									if (p) callbacks.onSystem(`🎙 ${p}`);
								},
								onFinal: (f) => resolveText(f.trim()),
								onSilent: () => resolveText(""),
							},
							{},
							signal,
						).catch(rejectText);
					});
				} else {
					const result = await recordVad(voiceCfg, {}, signal);
					recordedWav = result.path;
					if (result.status !== "ok" || !result.path) {
						silentStreak++;
						if (silentStreak >= cfg.maxSilent) {
							log("Voice chat ended (silence).");
							break;
						}
						continue;
					}
					silentStreak = 0;
					text = (await transcribe(result.path, voiceCfg, signal)).trim();
				}
				if (!text) {
					silentStreak++;
					continue;
				}
				silentStreak = 0;

				// Check stop phrase (exact match after normalization)
				if (isStopPhrase(text, cfg.stopPhrases)) {
					log("Voice chat ended (stop phrase).");
					break;
				}

				// Submit the prompt. The spoken reply is handled by the TUI's
				// turn-completion hook (SVELKA_VOICE_REPLY=1), not here.
				callbacks.onSubmit(text);
			} catch (e) {
				if (e instanceof Error && e.name === "AbortError") break;
				log(`Voice loop error: ${e instanceof Error ? e.message : String(e)}`);
				silentStreak++;
			} finally {
				if (recordedWav) {
					try {
						rmSync(recordedWav, { force: true });
					} catch {
						/* ok */
					}
				}
			}
		}

		// Loop ended, restart the wake listener
		if (!stopped) {
			log(`Wake word listening… (say "${cfg.phrase}")`);
			spawnListener();
		}
	}

	function stop() {
		stopped = true;
		if (child) {
			child.kill("SIGTERM");
			child = null;
		}
	}

	// Start the first listener
	log(`Wake word armed: say "${cfg.phrase}"`);
	spawnListener();

	return { stop };
}
