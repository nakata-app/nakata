import { assertEnterpriseAudioPayloadAllowed, assertEnterpriseUninspectedEgressAllowed } from "../security/enterprise-policy.ts";
// Speech-to-text: POST the recorded audio (multipart) to an OpenAI-compatible
// /audio/transcriptions endpoint and return the transcript. In local mode
// (SVELKA_VOICE_LOCAL=1) it runs the offline sherpa-onnx script instead.

import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { spawn } from "node:child_process";
import type { VoiceConfig } from "./config.ts";
import { VOICE_STT_SCRIPT } from "./scripts.ts";

const STT_SCRIPT = VOICE_STT_SCRIPT;

function transcribeLocal(
	audioPath: string,
	signal?: AbortSignal,
): Promise<string> {
	return new Promise((resolve, reject) => {
		const child = spawn("python3", ["-u", STT_SCRIPT, audioPath], {
			stdio: ["ignore", "pipe", "pipe"],
			signal,
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (d: Buffer) => {
			stdout += d.toString();
		});
		child.stderr.on("data", (d: Buffer) => {
			stderr += d.toString();
		});
		child.on("error", reject);
		child.on("exit", (code) => {
			if (code === 0) {
				resolve(stdout.trim());
			} else {
				reject(new Error(stderr.trim() || `voice-stt.py exit ${code}`));
			}
		});
	});
}

export async function transcribe(
	audioPath: string,
	config: VoiceConfig,
	signal?: AbortSignal,
): Promise<string> {
	if (config.local) {
		return transcribeLocal(audioPath, signal);
	}
	assertEnterpriseAudioPayloadAllowed();
	assertEnterpriseUninspectedEgressAllowed("remote speech-to-text", [config.sttUrl]);
	const bytes = readFileSync(audioPath);
	const name = basename(audioPath) || "audio.wav";
	// Set the MIME type explicitly: under Bun a type-less Blob is forwarded as
	// such and some STT endpoints reject it / mis-detect the codec.
	const ext = name.split(".").pop()?.toLowerCase() ?? "wav";
	const mime = ext === "mp3" ? "audio/mpeg" : `audio/${ext}`;
	const form = new FormData();
	form.append("file", new Blob([bytes], { type: mime }), name);
	form.append("model", config.sttModel);

	const res = await fetch(config.sttUrl, {
		method: "POST",
		headers: { Authorization: `Bearer ${config.apiKey}` },
		body: form,
		signal,
	});
	const text = await res.text();
	if (!res.ok) {
		throw new Error(`STT ${res.status}: ${text.slice(0, 200)}`);
	}
	try {
		return (JSON.parse(text) as { text?: string }).text ?? "";
	} catch {
		return text.trim();
	}
}
