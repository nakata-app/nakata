#!/usr/bin/env bun
// Svelka Proof Chain, PostToolUse hook runner.
// Reads hook event JSON from stdin, accumulates tool ops, detects git commits,
// and generates numbered chain receipts. Invalid evidence fails closed.
//
// Usage: registered as a PostToolUse command hook in settings.json.
//   bun run src/proof-chain/hook-runner.ts
// Or via shebang: chmod +x and run directly.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { anchorReceipt } from "./anchor.ts";
import { receiptLabel } from "./chain.ts";
import type { CommitReceipt } from "./types.ts";
import {
	pushOp,
	commitOps,
	recordCommitIntent,
	takeCommitIntent,
} from "./store.ts";

const TARGET_TOOLS = new Set([
	"Write",
	"Edit",
	"MultiEdit",
	"Bash",
	"NotebookEdit",
]);

const MAX_INPUT_BYTES = 8 * 1024 * 1024;
const INPUT_TIMEOUT_MS = 10_000;
// Per-call budget for a single git metadata read. Under a loaded machine
// (the full test battery runs this suite beside ~950 others) a plain
// `rev-parse` can exceed 3s and be misclassified as a git_timeout, so a
// caller that needs headroom can raise it. The default stays at 3s; the
// FAKE_GIT_MODE=timeout fixture sleeps 30s and must still trip it.
const DEFAULT_GIT_TIMEOUT_MS = 3_000;
function gitTimeoutMs(): number {
	const raw = process.env.SVELKA_GIT_TIMEOUT_MS?.trim();
	if (!raw) return DEFAULT_GIT_TIMEOUT_MS;
	const parsed = Number(raw);
	if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_GIT_TIMEOUT_MS;
	return Math.ceil(parsed);
}
const MAX_GIT_METADATA_BYTES = 64 * 1024;
const MAX_GIT_DIFF_BYTES = 8 * 1024 * 1024;
const MAX_RECEIPT_BYTES = 8 * 1024;
const MAX_TRANSCRIPT_BYTES = 4 * 1024 * 1024;

type HookFailureCode =
	| "input_timeout"
	| "input_limit"
	| "malformed_payload"
	| "git_timeout"
	| "git_output_limit"
	| "git_aborted"
	| "git_exit"
	| "git_start"
	| "malformed_git_output";

class HookFailure extends Error {
	constructor(
		readonly code: HookFailureCode,
		detail?: string,
		readonly exitStatus?: number,
	) {
		const message = detail ? `${code}: ${detail}` : code;
		super(exitStatus === undefined ? message : `${message} (${exitStatus})`);
	}
}

function readGit(
	args: string[],
	cwd: string,
	maxBuffer = MAX_GIT_METADATA_BYTES,
): Buffer {
	try {
		return execFileSync("git", args, {
			cwd,
			timeout: gitTimeoutMs(),
			killSignal: "SIGKILL",
			maxBuffer,
			stdio: ["ignore", "pipe", "pipe"],
		});
	} catch (error) {
		const { code, status, signal } = error as NodeJS.ErrnoException & {
			status?: number;
			signal?: string;
		};
		const command = args[0];
		if (code === "ETIMEDOUT") throw new HookFailure("git_timeout", command);
		if (code === "ENOBUFS") throw new HookFailure("git_output_limit", command);
		if (signal) throw new HookFailure("git_aborted", command);
		if (typeof status === "number")
			throw new HookFailure("git_exit", command, status);
		throw new HookFailure("git_start", command);
	}
}

function readGitLine(args: string[], cwd: string): string {
	let text: string;
	const result = readGit(args, cwd);
	try {
		text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
			result,
		);
	} catch {
		throw new HookFailure("malformed_git_output", args[0]);
	}
	const line = text.replace(/\r?\n$/, "");
	if (!line || /[\r\n\0]/.test(line))
		throw new HookFailure("malformed_git_output", args[0]);
	return line;
}

function validCommitHash(hash: string): boolean {
	return (hash.length === 40 || hash.length === 64) && !/[^0-9a-f]/.test(hash);
}

function readHead(cwd: string): string {
	const hash = readGitLine(["rev-parse", "HEAD"], cwd);
	if (!validCommitHash(hash))
		throw new HookFailure("malformed_git_output", "HEAD");
	return hash;
}

function noGitHead(error: unknown): boolean {
	return (
		error instanceof HookFailure &&
		error.code === "git_exit" &&
		error.exitStatus === 128
	);
}

function emitReceipt(receipt: CommitReceipt, anchored: boolean): void {
	const suffix = anchored ? " ⚓" : "";
	const wire = (label: string) =>
		JSON.stringify({
			hookSpecificOutput: { additionalContext: label + suffix },
		}) + "\n";
	const full = wire(receiptLabel(receipt));
	const compact = `[proof #${String(receipt.seq).padStart(6, "0")}] ✓ ${receipt.commitHash.slice(0, 7)}`;
	process.stdout.write(
		Buffer.byteLength(full) <= MAX_RECEIPT_BYTES ? full : wire(compact),
	);
}

function blake3Hash(input: string): string {
	try {
		return createHash("blake3").update(input).digest("hex");
	} catch {
		return createHash("sha256").update(input).digest("hex");
	}
}

function extractFilePath(toolName: string, input: unknown): string | undefined {
	if (toolName === "NotebookEdit") {
		return (input as Record<string, unknown> | null)?.["notebook_path"] as
			string | undefined;
	}
	return (input as Record<string, unknown> | null)?.["file_path"] as
		string | undefined;
}

function extractCommand(input: unknown): string | undefined {
	const cmd = (input as Record<string, unknown> | null)?.["command"];
	return typeof cmd === "string" ? cmd : undefined;
}

function splitShellCommand(
	command: string,
): { segments: string[]; operators: string[] } | undefined {
	const segments: string[] = [];
	const operators: string[] = [];
	let current = "";
	let quote = "";
	let escaped = false;
	for (let index = 0; index < command.length; index++) {
		const char = command[index];
		if (escaped) {
			current += char;
			escaped = false;
			continue;
		}
		if (char === "\\") {
			current += char;
			escaped = true;
			continue;
		}
		if (quote) {
			current += char;
			if (char === quote) quote = "";
			continue;
		}
		if (char === "'" || char === '"') {
			quote = char;
			current += char;
			continue;
		}
		if (char === "&" && command[index + 1] === "&") {
			if (current.trim()) segments.push(current.trim());
			else return undefined;
			current = "";
			operators.push("&&");
			index++;
			continue;
		}
		if (char === ";" || char === "|" || char === "&" || char === "\n")
			return undefined;
		current += char;
	}
	if (quote || escaped) return undefined;
	if (current.trim()) segments.push(current.trim());
	if (segments.length !== operators.length + 1) return undefined;
	return { segments, operators };
}

function shellTokens(segment: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let quote = "";
	let escaped = false;
	for (const char of segment) {
		if (escaped) {
			current += char;
			escaped = false;
			continue;
		}
		if (char === "\\") {
			escaped = true;
			continue;
		}
		if (quote) {
			if (char === quote) quote = "";
			else current += char;
			continue;
		}
		if (char === "'" || char === '"') {
			quote = char;
			continue;
		}
		if (/\s/.test(char)) {
			if (current) tokens.push(current);
			current = "";
			continue;
		}
		current += char;
	}
	if (current) tokens.push(current);
	return tokens;
}

function gitCommitRepo(tokens: string[], cwd: string): string | undefined {
	if (tokens[0] !== "git") return undefined;
	if (tokens[1] === "commit") return cwd;
	if (tokens[1] === "-C" && tokens[2] && tokens[3] === "commit")
		return resolve(cwd, tokens[2]);
	return undefined;
}

function commitRepoCwd(
	command: string | undefined,
	cwd: string,
): string | undefined {
	if (!command) return undefined;
	const shell = splitShellCommand(command);
	if (!shell) return undefined;
	if (shell.operators.some((op) => op !== "&&")) return undefined;
	// Walk the && chain: apply cd segments to the effective cwd, and take the
	// LAST segment that is a git commit (post-hook verifies HEAD actually moved,
	// so a non-committing match can never mint a receipt).
	let effectiveCwd = cwd;
	let found: string | undefined;
	for (const segment of shell.segments) {
		const tokens = shellTokens(segment);
		if (tokens[0] === "cd" && tokens.length === 2) {
			effectiveCwd = resolve(effectiveCwd, tokens[1]);
			continue;
		}
		const repo = gitCommitRepo(tokens, effectiveCwd);
		if (repo !== undefined) found = repo;
	}
	return found;
}

function canonicalRepoCwd(cwd: string): string {
	const resolved = resolve(cwd);
	try {
		const root = readGitLine(["rev-parse", "--show-toplevel"], resolved);
		if (!isAbsolute(root))
			throw new HookFailure("malformed_git_output", "repository root");
		return resolve(root);
	} catch (error) {
		if (noGitHead(error)) return resolved;
		throw error;
	}
}

function safeCommandSummary(
	command: string | undefined,
	commitCommand: boolean,
): string | undefined {
	if (!command) return undefined;
	return commitCommand
		? "git commit"
		: `sha256:${createHash("sha256").update(command).digest("hex").slice(0, 16)}`;
}

// Reference-CLI hook payloads do not carry a model id, so keep transcript lookup as a
// compatibility fallback. Svelka sends the exact model directly in the hook
// payload and resolveModel() below gives that authoritative value precedence.
function resolveModelFromTranscript(
	transcriptPath: string | undefined,
): string {
	if (!transcriptPath) return "unknown";
	try {
		const fd = openSync(
			transcriptPath,
			constants.O_RDONLY | constants.O_NONBLOCK,
		);
		let raw: string;
		let start: number;
		try {
			const stat = fstatSync(fd);
			if (!stat.isFile()) return "unknown";
			start = Math.max(0, stat.size - MAX_TRANSCRIPT_BYTES);
			const tail = Buffer.alloc(stat.size - start);
			let length = 0;
			while (length < tail.length) {
				const count = readSync(
					fd,
					tail,
					length,
					tail.length - length,
					start + length,
				);
				if (count === 0) break;
				length += count;
			}
			raw = tail.toString("utf8", 0, length);
		} finally {
			closeSync(fd);
		}
		const lines = raw.split("\n");
		if (start > 0) lines.shift();
		for (let i = lines.length - 1; i >= 0; i--) {
			const line = lines[i].trim();
			if (!line) continue;
			try {
				const entry = JSON.parse(line);
				if (
					entry?.type === "assistant" &&
					typeof entry?.message?.model === "string"
				) {
					return entry.message.model;
				}
			} catch {
				// skip malformed line
			}
		}
	} catch {
		// transcript unreadable
	}
	return "unknown";
}

function resolveModel(
	payload: Record<string, unknown>,
	transcriptPath: string | undefined,
): string {
	const direct = payload["model"];
	if (typeof direct === "string" && direct.trim()) return direct.trim();
	const fromTranscript = resolveModelFromTranscript(transcriptPath);
	if (fromTranscript !== "unknown") return fromTranscript;
	return process.env.SVELKA_MODEL?.trim() || "unknown";
}

function directPayloadString(
	payload: Record<string, unknown>,
	field: string,
): string | undefined {
	const value = payload[field];
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

// Commit provenance is stricter than ordinary activity telemetry: transcript
// and environment fallbacks may describe another turn, so only accept the
// exact value injected by Svelka's hook runtime.
function directRuntimeModel(
	payload: Record<string, unknown>,
): string | undefined {
	const model = directPayloadString(payload, "model");
	return model && model !== "unknown" ? model : undefined;
}

function resolveSeed(payload: Record<string, unknown>): number | undefined {
	const raw = payload["seed"];
	if (typeof raw === "number" && Number.isFinite(raw) && Number.isInteger(raw))
		return raw;
	return undefined;
}

async function readPayload(): Promise<Record<string, unknown>> {
	const chunks: Buffer[] = [];
	let length = 0;
	const timer = setTimeout(
		() => process.stdin.destroy(new HookFailure("input_timeout")),
		INPUT_TIMEOUT_MS,
	);
	try {
		for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
			length += chunk.length;
			if (length > MAX_INPUT_BYTES) throw new HookFailure("input_limit");
			chunks.push(chunk);
		}
	} finally {
		clearTimeout(timer);
	}
	try {
		const raw = new TextDecoder("utf-8", {
			fatal: true,
			ignoreBOM: true,
		}).decode(Buffer.concat(chunks, length));
		const payload: unknown = JSON.parse(raw);
		if (
			typeof payload === "object" &&
			payload !== null &&
			!Array.isArray(payload)
		) {
			return payload as Record<string, unknown>;
		}
	} catch {
		throw new HookFailure("malformed_payload");
	}
	throw new HookFailure("malformed_payload");
}

async function main(): Promise<void> {
	const payload = await readPayload();
	const toolName = payload["tool_name"];
	const toolInput = payload["tool_input"];
	const toolResponse = payload["tool_response"];
	const sessionId = directPayloadString(payload, "session_id") ?? "unknown";
	const isPreToolUse = process.argv.includes("--pre");

	if (typeof toolName !== "string" || !TARGET_TOOLS.has(toolName)) return;
	const cwd = payload["cwd"] ?? process.cwd();
	const transcriptPath = payload["transcript_path"] ?? undefined;
	if (
		typeof cwd !== "string" ||
		(transcriptPath !== undefined && typeof transcriptPath !== "string")
	) {
		throw new HookFailure("malformed_payload");
	}

	const inputHash = blake3Hash(JSON.stringify(toolInput ?? {}));
	const command = toolName === "Bash" ? extractCommand(toolInput) : undefined;
	const commitTarget =
		toolName === "Bash" ? commitRepoCwd(command, cwd) : undefined;
	const repoCwd =
		commitTarget === undefined ? undefined : canonicalRepoCwd(commitTarget);
	const commitCommand = repoCwd !== undefined;

	if (isPreToolUse) {
		if (toolName !== "Bash") process.exit(0);
		if (!commitCommand) process.exit(0);
		const model = directRuntimeModel(payload);
		if (!model || sessionId === "unknown") process.exit(0);
		let preHead: string;
		try {
			preHead = readHead(repoCwd);
		} catch (error) {
			if (noGitHead(error)) return;
			throw error;
		}
		recordCommitIntent({
			sessionId,
			inputHash,
			preHead,
			repoCwd,
			model,
			provider: directPayloadString(payload, "provider"),
			timestamp: Date.now(),
		});
		process.exit(0);
	}

	if (commitCommand) {
		const intent = takeCommitIntent(sessionId, inputHash, repoCwd);
		if (
			!intent ||
			!toolResponse ||
			typeof toolResponse !== "object" ||
			(toolResponse as { isError?: boolean }).isError === true
		) {
			process.exit(0);
		}
		const postModel = directRuntimeModel(payload);
		if (postModel !== intent.model) {
			process.stderr.write(
				"proof-chain hook: commit receipt skipped; runtime model metadata is missing or changed\n",
			);
			process.exit(0);
		}

		if (!validCommitHash(intent.preHead)) {
			throw new HookFailure("malformed_git_output", "pre-HEAD");
		}
		const commitHash = readHead(intent.repoCwd);
		if (commitHash === intent.preHead) return;
		const diff = readGit(
			[
				"diff",
				"--no-ext-diff",
				"--no-textconv",
				"--binary",
				`${intent.preHead}..${commitHash}`,
				"--",
			],
			intent.repoCwd,
			MAX_GIT_DIFF_BYTES,
		);
		const opSeed = resolveSeed(payload);
		const commitOp = {
			tool: toolName,
			inputHash,
			sessionId: intent.sessionId,
			repoCwd: intent.repoCwd,
			command: safeCommandSummary(command, commitCommand),
			timestamp: Date.now(),
			model: intent.model,
			...(opSeed !== undefined ? { seed: opSeed } : {}),
		};
		const receipt = commitOps({
			commitHash,
			prevCommitHash: intent.preHead,
			diff,
			sessionId: intent.sessionId,
			repoCwd: intent.repoCwd,
			model: intent.model,
			provider: intent.provider,
			userPrompt: process.env._NAKATA_LAST_PROMPT ?? inputHash,
			seed: opSeed,
			includeSessionCommitments: true,
			commitOp,
		});
		if (receipt) {
			emitReceipt(
				receipt,
				anchorReceipt(commitHash, receipt.seq, receipt.hash, intent.repoCwd),
			);
		}
		return;
	}

	if (
		toolResponse &&
		typeof toolResponse === "object" &&
		(toolResponse as { isError?: boolean }).isError === true
	) {
		process.exit(0);
	}

	const opModel = resolveModel(payload, transcriptPath);
	const opSeed = resolveSeed(payload);

	// Push tool op
	pushOp({
		tool: toolName,
		inputHash,
		sessionId,
		repoCwd: canonicalRepoCwd(cwd),
		filePath: extractFilePath(toolName, toolInput),
		command: safeCommandSummary(command, commitCommand),
		timestamp: Date.now(),
		model: opModel,
		...(opSeed !== undefined ? { seed: opSeed } : {}),
	});

	process.exit(0);
}

main().catch((error) => {
	const message = error instanceof Error ? error.message : String(error);
	const detail = message.replace(/[\r\n]/g, " ").slice(0, 512);
	process.stderr.write(`proof-chain hook: ${detail}\n`);
	process.exit(1);
});
// hook test
