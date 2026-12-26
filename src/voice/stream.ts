// Streaming voice: near-real-time STT and TTS by consuming the Python
// streaming scripts chunk-by-chunk instead of waiting for a whole file.
//
//   streamStt()  — spawns voice-stream-stt.py, feeds the mic live into
//                   sherpa-onnx, and emits PARTIAL transcripts as they are
//                   recognized, then the FINAL transcript when the utterance
//                   ends (VAD). Lets the caller act on partial text before
//                   the user finishes speaking.
//   streamTts()  — spawns voice-stream-tts.py, streams edge-tts audio chunks
//                   to a callback so playback can start before synthesis ends.
//
// Both are provider-neutral and unit-testable: the Python scripts are the
// platform-specific pieces, this module only parses their stdout protocol.

import { spawn } from "node:child_process";
import type { VoiceConfig } from "./config.ts";
import { VOICE_STREAM_STT_SCRIPT, VOICE_STREAM_TTS_SCRIPT } from "./scripts.ts";

const STT_SCRIPT = VOICE_STREAM_STT_SCRIPT;
const TTS_SCRIPT = VOICE_STREAM_TTS_SCRIPT;

export interface StreamSttOptions {
  /** RMS threshold (0.0-1.0). Default 0.02. */
  threshold?: number;
  /** Silence seconds before the utterance ends. Default 3.0. */
  silence?: number;
  /** Max listening seconds. Default 120. */
  maxDuration?: number;
}

export interface StreamSttCallbacks {
  /** Called with each partial transcript as it is recognized. */
  onPartial: (text: string) => void;
  /** Called once with the final transcript when the utterance ends. */
  onFinal: (text: string) => void;
  /** Called when no speech was detected before the timeout. */
  onSilent?: () => void;
}

/**
 * Stream speech-to-text from the mic. Resolves when the utterance ends
 * (VAD silence or max duration). Emits partial transcripts via onPartial.
 */
export function streamStt(
  config: VoiceConfig,
  callbacks: StreamSttCallbacks,
  opts: StreamSttOptions = {},
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const args = ["-u", STT_SCRIPT];
    if (opts.threshold !== undefined)
      args.push("--threshold", String(opts.threshold));
    if (opts.silence !== undefined) args.push("--silence", String(opts.silence));
    if (opts.maxDuration !== undefined) args.push("--max", String(opts.maxDuration));
    if (config.inputDevice) args.push("--device", config.inputDevice);

    const child = spawn("python3", args, {
      stdio: ["ignore", "pipe", "pipe"],
      signal,
    });
    let stderr = "";
    let settled = false;

    child.stdout.on("data", (d: Buffer) => {
      for (const line of d.toString().split("\n")) {
        if (!line) continue;
        if (line.startsWith("PARTIAL\t")) {
          callbacks.onPartial(line.slice("PARTIAL\t".length));
        } else if (line.startsWith("FINAL\t")) {
          callbacks.onFinal(line.slice("FINAL\t".length));
        } else if (line === "SILENT") {
          callbacks.onSilent?.();
        }
      }
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString();
    });
    child.on("error", (e) => {
      if (!settled) {
        settled = true;
        reject(e);
      }
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      if (code === 0) resolve();
      else reject(new Error(stderr.trim() || `voice-stream-stt.py exit ${code}`));
    });
  });
}

export interface StreamTtsOptions {
  /** edge-tts voice id. Defaults to config.voice, else tr-TR-EmelNeural. */
  voice?: string;
  /** Speaking rate, e.g. "+10%". Default "+0%". */
  rate?: string;
}

// Streaming TTS runs through edge-tts (local, free). OpenAI's default voice
// ids ("alloy", "echo", ...) are not valid edge-tts voices, so fall back to a
// natural edge-tts voice when the configured voice is an OpenAI-only id.
const OPENAI_ONLY_VOICES = new Set([
  "alloy",
  "echo",
  "fable",
  "onyx",
  "nova",
  "shimmer",
]);

function resolveStreamVoice(voice: string | undefined): string {
  if (voice && !OPENAI_ONLY_VOICES.has(voice)) return voice;
  return "tr-TR-EmelNeural";
}

/**
 * Stream text-to-speech. Calls onChunk with each audio chunk (MP3 bytes) as it
 * is produced, so playback can begin before synthesis finishes. Resolves when
 * synthesis completes.
 */
export function streamTts(
  text: string,
  config: VoiceConfig,
  onChunk: (chunk: Uint8Array) => void,
  opts: StreamTtsOptions = {},
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const args = [
      "-u",
      TTS_SCRIPT,
      "--text",
      text,
      "--voice",
      resolveStreamVoice(opts.voice ?? config.voice),
      "--rate",
      opts.rate ?? "+0%",
    ];
    const child = spawn("python3", args, {
      stdio: ["ignore", "pipe", "pipe"],
      signal,
    });
    let stderr = "";
    let settled = false;

    child.stdout.on("data", (d: Buffer) => {
      onChunk(new Uint8Array(d));
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString();
    });
    child.on("error", (e) => {
      if (!settled) {
        settled = true;
        reject(e);
      }
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      if (code === 0) resolve();
      else reject(new Error(stderr.trim() || `voice-stream-tts.py exit ${code}`));
    });
  });
}
