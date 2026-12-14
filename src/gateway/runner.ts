import { fileURLToPath } from "node:url";
import { hasControl, MAX_COMMAND_BYTES, safeJson } from "./security.ts";
import type { GatewayRunResult, GatewayRunner } from "./types.ts";

interface HeadlessResult {
	is_error?: boolean;
	result?: unknown;
	session_id?: unknown;
}

const MAX_OUTPUT_BYTES = 1_000_000;
const MAX_ACTIVE = 4;

async function drain(stream: ReadableStream<Uint8Array>, onLine?: (line: string) => void): Promise<string> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let total = 0;
	let all = "";
	let carry = "";
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > MAX_OUTPUT_BYTES) throw new Error("Nakata output exceeds limit");
			const chunk = decoder.decode(value, { stream: true });
			all += chunk;
			if (onLine) {
				carry += chunk;
				const lines = carry.split("\n");
				carry = lines.pop() ?? "";
				for (const line of lines) onLine(line);
			}
		}
		const tail = decoder.decode();
		if (onLine && (carry || tail)) onLine(carry + tail);
		return all + tail;
	} catch (error) {
		void reader.cancel().catch(() => undefined);
		throw error;
	} finally {
		reader.releaseLock();
	}
}

export class ProcessGatewayRunner implements GatewayRunner {
	private static active = 0;

	constructor(
		private readonly timeoutMs: number,
		private readonly command: string = process.execPath,
		private readonly entrypoint: string = process.env.SVELKA_GATEWAY_SVELKA_ENTRY ?? fileURLToPath(new URL("../../bin/svelka.ts", import.meta.url)),
	) {
		if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600_000) throw new Error("invalid gateway timeout");
	}

	async run(
		profile: string,
		text: string,
		sessionId?: string,
		onProgress?: (line: string) => void,
		signal?: AbortSignal,
	): Promise<GatewayRunResult> {
		if (hasControl(profile) || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(profile) ||
			typeof text !== "string" || !text.trim() || Buffer.byteLength(text) > MAX_COMMAND_BYTES || hasControl(text, true) ||
			(sessionId !== undefined && (!sessionId || Buffer.byteLength(sessionId) > 500 || hasControl(sessionId) || sessionId.startsWith("-"))))
			throw new Error("invalid gateway command");
		if (signal?.aborted) throw new Error("Nakata process aborted");
		if (ProcessGatewayRunner.active >= MAX_ACTIVE) throw new Error("gateway runner capacity exceeded");
		ProcessGatewayRunner.active++;
		try {
			const args = [this.entrypoint, "--profile", profile, "--output-format", "json", "-p", text];
			if (sessionId) args.push("--resume", sessionId);
			const proc = Bun.spawn([this.command, ...args], {
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
				env: { ...process.env, SVELKA_CHANNEL_GATEWAY_CHILD: "1" },
			});
			let timer: ReturnType<typeof setTimeout> | undefined;
			let abort: (() => void) | undefined;
			const stopped = new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error(`Nakata process timed out after ${this.timeoutMs}ms`)), this.timeoutMs);
				abort = () => reject(new Error("Nakata process aborted"));
				signal?.addEventListener("abort", abort, { once: true });
				if (signal?.aborted) abort();
			});
			const drained = Promise.all([
				drain(proc.stdout),
				drain(proc.stderr, (line) => {
					if (onProgress && /^\[tool\] /.test(line)) onProgress(line);
				}),
				proc.exited,
			]);
			try {
				const [stdout, stderr, exitCode] = await Promise.race([drained, stopped]);
				const line = stdout.trim().split("\n").filter(Boolean).at(-1);
				if (!line) throw new Error(`Nakata process returned no JSON (exit ${exitCode})`);
				const parsed = safeJson(line) as HeadlessResult;
				if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid runner result");
				const sid = typeof parsed.session_id === "string" ? parsed.session_id : sessionId ?? "";
				if (Buffer.byteLength(sid) > 500 || hasControl(sid)) throw new Error("invalid runner session");
				const result = typeof parsed.result === "string" ? parsed.result : JSON.stringify(parsed.result ?? "");
				const ok = exitCode === 0 && parsed.is_error !== true;
				return { ok, result, sessionId: sid, ...(ok ? {} : { error: Array.from(stderr.trim().slice(-1000)).filter(char => !hasControl(char, true)).join("") || result || `Nakata exited ${exitCode}` }) };
			} catch (error) {
				proc.kill(9);
				await proc.exited;
				throw error;
			} finally {
				if (timer) clearTimeout(timer);
				if (abort) signal?.removeEventListener("abort", abort);
			}
		} finally {
			ProcessGatewayRunner.active--;
		}
	}
}
