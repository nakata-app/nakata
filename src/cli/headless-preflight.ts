// Per-turn headless preflight gates extracted from src/cli/headless.ts:
// uncensored-model consent & hard-floor safety check, instruction compiler +
// turn-authority gate, and coding-license access check.

import { readEpisodeOutcomes } from "../evolution/store.ts";
import { processUserMessage } from "../instruction-compiler/index.ts";
import type { UserTurnAuthority } from "../instruction-compiler/types.ts";
import { codingLockedMessage, ensureCodingAccess } from "../license/access.ts";
import { setTurnAuthorityGate } from "../permission/mode.ts";
import { createProviderChain, resolveProviderConfig } from "../provider/index.ts";
import type { LLMProvider } from "../provider/provider.ts";
import {
	CONSENT_REQUIRED_MESSAGE,
	checkHardFloor,
	floorMessage,
	hasAdultConsent,
	isUncensoredModel,
} from "../safety/hard-floor.ts";

export interface UncensoredSafetyGateOptions {
	model: string;
	prompt: string;
	signal: AbortSignal;
	hasConsent?: () => boolean;
	completeJudge?: (systemPrompt: string, text: string) => Promise<string>;
	writeStderr?: (chunk: string) => void;
}

/**
 * Enforce 18+ consent + hard-floor safety screening for uncensored models
 * before the primary model ever sees the user prompt.
 */
export async function checkUncensoredSafetyGate(
	opts: UncensoredSafetyGateOptions,
): Promise<{ refusal: string | null }> {
	if (!isUncensoredModel(opts.model)) return { refusal: null };
	const hasConsent = opts.hasConsent ?? hasAdultConsent;
	if (!hasConsent()) {
		return { refusal: CONSENT_REQUIRED_MESSAGE };
	}
	const writeStderr = opts.writeStderr ?? ((chunk: string) => process.stderr.write(chunk));
	const completeJudge =
		opts.completeJudge ??
		((systemPrompt: string, text: string) => {
			const judgeConfig = resolveProviderConfig(process.env.NAKATA_SAFETY_MODEL || undefined);
			const judgeProvider = createProviderChain(judgeConfig);
			return judgeProvider.completeSync({
				signal: opts.signal,
				model: judgeConfig.model,
				systemPrompt,
				messages: [{ type: "user", content: text, timestamp: new Date().toISOString() }],
				tools: [],
				maxTokens: 400,
				temperature: 0,
				reasoningEffort: "low",
			});
		});
	const verdict = await checkHardFloor(opts.prompt, completeJudge);
	if (!verdict.blocked) return { refusal: null };
	const lang =
		/[çğıöşüÇĞİÖŞÜ]/.test(opts.prompt) || !/[a-z]{3}/i.test(opts.prompt) ? "tr" : "en";
	writeStderr(`[safety] blocked ${verdict.category}${verdict.judged ? "" : " (unjudged)"}\n`);
	return { refusal: floorMessage(verdict.category, lang) };
}

export interface HeadlessInstructionCompilerOptions {
	cwd: string;
	sessionId: string;
	prompt: string;
	provider: LLMProvider;
	model: string;
	signal: AbortSignal;
	env?: NodeJS.ProcessEnv;
	processMessage?: typeof processUserMessage;
	armTurnAuthority?: typeof setTurnAuthorityGate;
	warmEpisodes?: () => void;
	writeStderr?: (chunk: string) => void;
}

export interface HeadlessInstructionCompilerResult {
	effectivePrompt: string;
	authorizesWork: boolean;
	turnAuthority: UserTurnAuthority | undefined;
}

/**
 * Run the stateful Instruction Compiler preflight for a headless user turn,
 * arming the permission-engine turn-authority gate and appending compiled task
 * context only for authorized non-conversational turns. Fail-open on error.
 */
export async function runHeadlessInstructionCompiler(
	opts: HeadlessInstructionCompilerOptions,
): Promise<HeadlessInstructionCompilerResult> {
	const env = opts.env ?? process.env;
	if (env.SVELKA_COMPILE_INSTRUCTIONS === "0") {
		return {
			effectivePrompt: opts.prompt,
			authorizesWork: true,
			turnAuthority: undefined,
		};
	}
	const writeStderr = opts.writeStderr ?? ((chunk: string) => process.stderr.write(chunk));
	const runProcess = opts.processMessage ?? processUserMessage;
	const armGate = opts.armTurnAuthority ?? setTurnAuthorityGate;
	const warmEpisodes =
		opts.warmEpisodes ??
		(() => {
			setTimeout(() => {
				try {
					readEpisodeOutcomes();
				} catch {
					/* the run reports store errors itself */
				}
			}, 0);
		});
	try {
		const complete = async (
			systemPrompt: string,
			userText: string,
			options?: { signal?: AbortSignal },
		): Promise<string> =>
			opts.provider.completeSync({
				signal: options?.signal,
				model: opts.model,
				systemPrompt,
				messages: [{ type: "user", content: userText, timestamp: new Date().toISOString() }],
				tools: [],
				maxTokens: 1024,
				temperature: 0,
				// A short structured read of the request: thinking only adds
				// latency in front of every turn (ollama maps low to none).
				reasoningEffort: "low",
			});
		// While the preflight waits on the network, read and verify the
		// episode log the run's planners need (~0.4s of CPU on a large log),
		// so it is cached by the time runQuery asks for it.
		warmEpisodes();
		const result = await runProcess(opts.cwd, opts.prompt, {
			complete,
			sessionId: opts.sessionId,
			signal: opts.signal,
		});
		// DEFENSE-IN-DEPTH: arm the permission-engine turn-authority gate so
		// authorizesWork is enforced at the real execution boundary in headless
		// runs too (e.g. `nakata -p "selam"` cannot mutate). User-origin only;
		// the peer/Wire path never reaches this code.
		armGate(result.authority.authority, result.authority.kind);
		// TASK-BOUNDARY GATE: append compiled task context only for authorized
		// (non-conversational) turns, so a casual message never drags stale task
		// state into the headless prompt.
		let effectivePrompt = opts.prompt;
		if (
			!result.conversational &&
			result.compiledInstruction &&
			result.compiledInstruction !== effectivePrompt
		) {
			effectivePrompt = `${effectivePrompt}\n\n[compiled task context]\n${result.compiledInstruction}`;
		}
		// Developer explain mode (--explain-instruction): full interpretation to
		// stderr for diagnosis; regular runs print nothing.
		if (env.SVELKA_EXPLAIN_INSTRUCTION === "1") {
			const { explainInstruction } = await import("../instruction-compiler/index.ts");
			writeStderr(
				`[instruction-compiler · explain]\n${explainInstruction(result.state, result.delta, result.compiledInstruction)}\n`,
			);
		} else if (env.SVELKA_COMPILE_DEBUG === "1") {
			writeStderr(
				`[instruction-compiler] source=${result.source} tokens=${result.approxTokens}\n`,
			);
		}
		return {
			effectivePrompt,
			authorizesWork: result.authorizesWork,
			turnAuthority: result.authority,
		};
	} catch {
		/* opt-in: never break a run, leave effectivePrompt as-is */
		return {
			effectivePrompt: opts.prompt,
			authorizesWork: true,
			turnAuthority: undefined,
		};
	}
}

export interface HeadlessCodingAccessOptions {
	outputFormat: "text" | "json" | "stream-json";
	sessionId: string;
	writeStdoutAndDrain: (text: string) => Promise<void>;
	writeStderr?: (chunk: string) => void;
	checkAccess?: typeof ensureCodingAccess;
}

/**
 * Gate headless model turns on coding access (trial lease or offline license).
 * Local slash commands bypass this gate before reaching the model turn.
 */
export async function ensureHeadlessCodingAccess(
	opts: HeadlessCodingAccessOptions,
): Promise<{ allowed: true } | { allowed: false; exitCode: number }> {
	const checkAccess = opts.checkAccess ?? ensureCodingAccess;
	const access = await checkAccess();
	if (access.allowed) return { allowed: true };
	const msg = codingLockedMessage(access);
	if (opts.outputFormat === "json") {
		await opts.writeStdoutAndDrain(
			`${JSON.stringify({
				type: "result",
				subtype: "error",
				is_error: true,
				result: msg,
				session_id: opts.sessionId,
				stop_reason: "license",
				usage: null,
			})}\n`,
		);
	} else {
		const writeStderr = opts.writeStderr ?? ((chunk: string) => process.stderr.write(chunk));
		writeStderr(`${msg}\n`);
	}
	return { allowed: false, exitCode: 1 };
}
