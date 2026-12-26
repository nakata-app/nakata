// Barge-in: interrupt a playing TTS response the moment the user starts
// speaking, so the conversation feels live instead of turn-locked.
//
// The TTS stream is played through a child process (afplay). While it plays,
// a lightweight VAD probe listens on the mic; when it detects speech above a
// threshold, it aborts the playback and the caller can start capturing the
// user's new utterance immediately.
//
// This is the self-hosted analogue of GPT-Live's "user can talk over the
// assistant" behavior. It is best-effort: if the mic probe fails, playback
// simply runs to completion.

import { spawn } from "node:child_process";
import type { VoiceConfig } from "./config.ts";
import { buildCommand } from "./audio.ts";
import { VOICE_VAD_SCRIPT } from "./scripts.ts";

const VAD_SCRIPT = VOICE_VAD_SCRIPT;

export interface BargeOptions {
  /** RMS threshold (0-32767) for the VAD probe. Default 200. */
  threshold?: number;
  /** Silence seconds before the probe gives up. Default 0.5. */
  silence?: number;
}

/**
 * Play an audio file with barge-in. Resolves true if the user interrupted
 * (barge-in fired), false if playback ran to completion.
 */
export function playWithBargeIn(
  audioPath: string,
  config: VoiceConfig,
  opts: BargeOptions = {},
  signal?: AbortSignal,
): Promise<boolean> {
  return new Promise((resolve) => {
    const playArgv = buildCommand(config.playCmd, "{in}", audioPath);
    const [playCmd, ...playArgs] = playArgv;
    if (!playCmd) {
      resolve(false);
      return;
    }

    const player = spawn(playCmd, playArgs, { stdio: "ignore", signal });
    let interrupted = false;

    // VAD probe: watch the mic while the player runs. On speech, kill the
    // player and report barge-in.
    const vadArgs = ["-u", VAD_SCRIPT, "--out", "/dev/null"];
    if (opts.threshold !== undefined)
      vadArgs.push("--threshold", String(opts.threshold));
    if (opts.silence !== undefined) vadArgs.push("--silence", String(opts.silence));
    if (config.inputDevice) vadArgs.push("--device", config.inputDevice);

    const vad = spawn("python3", vadArgs, {
      stdio: ["ignore", "pipe", "pipe"],
      signal,
    });
    let vadOut = "";
    vad.stdout.on("data", (d: Buffer) => {
      vadOut += d.toString();
      if (vadOut.length > 4096) vadOut = vadOut.slice(-2048);
      if (vadOut.includes("ok")) {
        interrupted = true;
        player.kill("SIGTERM");
        vad.kill("SIGTERM");
      }
    });
    vad.on("error", () => {
      /* best-effort: if the probe fails, let playback finish */
    });

    player.on("error", () => {
      vad.kill("SIGTERM");
      resolve(interrupted);
    });
    player.on("exit", () => {
      vad.kill("SIGTERM");
      resolve(interrupted);
    });
  });
}
