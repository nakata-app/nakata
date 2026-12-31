import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import type { VoiceConfig } from "./config.ts";
import { resolveVoiceLiveScript } from "./live-script.ts";

/** Capture one GPT Live dictation. Only the input transcript is returned. */
export async function startLiveDictation(
	config: Pick<VoiceConfig, "inputDevice">,
	cancelSignal?: AbortSignal,
	stopSignal?: AbortSignal,
): Promise<string> {
	cancelSignal?.throwIfAborted();
	if (stopSignal?.aborted) return "";
	const liveScript = resolveVoiceLiveScript();
	return new Promise((resolve, reject) => {
		const child = spawn("python3", ["-u", liveScript, "--device", config.inputDevice], {
			stdio: ["ignore", "pipe", "pipe"],
			signal: cancelSignal,
		});
		let stdout = "";
		let stderr = "";
		let ready = false;
		const stop = () => {
			if (ready && child.exitCode === null) child.kill("SIGUSR1");
		};
		stopSignal?.addEventListener("abort", stop, { once: true });
		const outDec = new StringDecoder("utf8");
		const errDec = new StringDecoder("utf8");
		child.stdout.on("data", (data: Buffer) => { stdout += outDec.write(data); });
		child.stderr.on("data", (data: Buffer) => {
			stderr += errDec.write(data);
			if (!ready && stderr.includes("svelka-live-ready\n")) {
				ready = true;
				if (stopSignal?.aborted) stop();
			}
		});
		child.on("error", reject);
		child.on("close", (code) => {
			stopSignal?.removeEventListener("abort", stop);
			stdout += outDec.end();
			stderr += errDec.end();
			if (cancelSignal?.aborted) {
				reject(cancelSignal.reason);
			} else if (code === 0) {
				resolve(stdout.trim());
			} else {
				reject(new Error(stderr.replace("svelka-live-ready\n", "").trim() || `GPT Live exited ${code}`));
			}
		});
	});
}
