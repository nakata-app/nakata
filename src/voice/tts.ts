import { assertEnterpriseUninspectedEgressAllowed, enterprisePolicyStatus } from "../security/enterprise-policy.ts";
// Text-to-speech: POST text to an OpenAI-compatible /audio/speech endpoint and
// write the returned audio bytes to a file (to be played by the platform player).
// In local mode (SVELKA_VOICE_LOCAL=1) it prefers edge-tts (natural neural
// voices, e.g. tr-TR-EmelNeural) and falls back to macOS `say`.

import { writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import type { VoiceConfig } from "./config.ts";

function runSay(
	text: string,
	outPath: string,
	config: VoiceConfig,
	signal?: AbortSignal,
): Promise<string> {
	return new Promise((resolve, reject) => {
		// macOS `say` writes AIFF; the player (afplay) handles it fine.
		const args = ["-o", outPath];
		if (config.voice) args.push("-v", config.voice);
		args.push(text);
		const child = spawn("say", args, { stdio: ["ignore", "ignore", "pipe"], signal });
		let stderr = "";
		child.stderr.on("data", (d: Buffer) => {
			stderr += d.toString();
		});
		child.on("error", reject);
		child.on("exit", (code) => {
			if (code === 0) resolve(outPath);
			else reject(new Error(stderr.trim() || `say exit ${code}`));
		});
	});
}

function runEdgeTts(
	text: string,
	outPath: string,
	config: VoiceConfig,
	signal?: AbortSignal,
): Promise<string> {
	return new Promise((resolve, reject) => {
		const args = ["-m", "edge_tts", "--voice", config.voice || "tr-TR-EmelNeural", "--text", text, "--write-media", outPath];
		const child = spawn("python3", args, { stdio: ["ignore", "ignore", "pipe"], signal });
		let stderr = "";
		child.stderr.on("data", (d: Buffer) => {
			stderr += d.toString();
		});
		child.on("error", reject);
		child.on("exit", (code) => {
			if (code === 0) resolve(outPath);
			else reject(new Error(stderr.trim() || `edge-tts exit ${code}`));
		});
	});
}

function synthesizeLocal(
	text: string,
	outPath: string,
	config: VoiceConfig,
	signal?: AbortSignal,
): Promise<string> {
	// Prefer edge-tts (natural neural voice); fall back to macOS `say` if the
	// edge-tts module is unavailable or the network call fails.
	return runEdgeTts(text, outPath, config, signal).catch(() =>
		runSay(text, outPath, config, signal),
	);
}

export async function synthesize(
	text: string,
	outPath: string,
	config: VoiceConfig,
	signal?: AbortSignal,
): Promise<string> {
	if (config.local) {
		// edge-tts sends text to a remote service. Enterprise mode keeps this path
		// genuinely local and uses the built-in OS synthesizer only.
		if (enterprisePolicyStatus().enabled) return runSay(text, outPath, config, signal);
		return synthesizeLocal(text, outPath, config, signal);
	}
	assertEnterpriseUninspectedEgressAllowed("remote text-to-speech", [config.ttsUrl], text);
	const res = await fetch(config.ttsUrl, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${config.apiKey}`,
			"Content-Type": "application/json",
		},
		body: JSON.stringify({
			model: config.ttsModel,
			input: text,
			voice: config.voice,
		}),
		signal,
	});
	if (!res.ok) {
		const t = await res.text();
		throw new Error(`TTS ${res.status}: ${t.slice(0, 200)}`);
	}
	writeFileSync(outPath, Buffer.from(await res.arrayBuffer()));
	return outPath;
}
