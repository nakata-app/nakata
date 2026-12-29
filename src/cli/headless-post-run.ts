// Post-turn verification and final machine-readable result emission extracted
// from src/cli/headless.ts.

import {
	applyVerificationToJsonResult,
	defaultVerificationModel,
	formatVerdictCard,
	hasMutationAfterLatestUser,
	runVerification,
	type VerificationResult,
	verificationExitCode,
} from "../agent/verification.ts";
import { classifyHeadlessStop, terminalStateForStop } from "../orchestration/auto-resume.ts";
import { runtimeHome } from "../profile/runtime.ts";
import type { LLMProvider } from "../provider/provider.ts";
import { readSession } from "../session/store.ts";
import type { ConversationMessage } from "../types/core.ts";
import type { StreamResult } from "./headless-stream.ts";
import { streamJsonFinalLine } from "./stream-json.ts";

export interface HeadlessPostRunVerificationOptions {
	sessionId: string;
	cwd: string;
	exitCode: number;
	model: string;
	provider: LLMProvider;
	env?: NodeJS.ProcessEnv;
	readConversation?: () => ConversationMessage[];
	verify?: typeof runVerification;
	writeStderr?: (chunk: string) => void;
}

export interface HeadlessPostRunVerificationResult {
	exitCode: number;
	finalVerification: VerificationResult | null;
}

/**
 * Optionally run the independent post-turn verification auditor on mutating
 * headless runs when SVELKA_VERIFICATION_AGENT=1.
 */
export async function runHeadlessPostRunVerification(
	opts: HeadlessPostRunVerificationOptions,
): Promise<HeadlessPostRunVerificationResult> {
	const env = opts.env ?? process.env;
	const verificationEnabled = env.SVELKA_VERIFICATION_AGENT === "1";
	let exitCode = opts.exitCode;
	let finalVerification: VerificationResult | null = null;
	if (!verificationEnabled || exitCode !== 0) {
		return { exitCode, finalVerification };
	}
	const verificationConversation = opts.readConversation
		? opts.readConversation()
		: (readSession(opts.sessionId, opts.cwd, runtimeHome(), 2000) as ConversationMessage[]);
	if (hasMutationAfterLatestUser(verificationConversation)) {
		const writeStderr = opts.writeStderr ?? ((chunk: string) => process.stderr.write(chunk));
		const verify = opts.verify ?? runVerification;
		try {
			const verifyModel =
				env.SVELKA_VERIFICATION_MODEL ||
				defaultVerificationModel(opts.model) ||
				opts.model;
			const result = await verify(verificationConversation, opts.provider, verifyModel, {
				actorModel: opts.model,
			});
			finalVerification = result ?? {
				verdict: "PARTIAL",
				evidence: "Independent verification returned no result.",
			};
			if (result) writeStderr(`\n${formatVerdictCard(result)}\n`);
			exitCode = verificationExitCode(exitCode, result);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			finalVerification = { verdict: "PARTIAL", evidence: message };
			writeStderr(`[verification/error] ${message}\n`);
			exitCode = 3;
		}
	}
	return { exitCode, finalVerification };
}

export interface EmitHeadlessFinalOutputOptions {
	outputFormat: "text" | "json" | "stream-json";
	sessionId: string;
	model: string;
	exitCode: number;
	streamResult: StreamResult | null;
	finalVerification: VerificationResult | null;
	runMaxTurns: number | undefined;
	maxMsOverride: number | undefined;
	interrupted: boolean;
	writeStdout?: (chunk: string) => void;
}

/**
 * Compute the canonical terminal state and emit the single deferred JSON or
 * stream-json terminal result line.
 */
export function emitHeadlessFinalOutput(opts: EmitHeadlessFinalOutputOptions): {
	terminalState: ReturnType<typeof terminalStateForStop>;
} {
	const terminalState = terminalStateForStop(
		classifyHeadlessStop({
			exitCode: opts.exitCode,
			stopReason: opts.streamResult?.stopReason,
			error: opts.streamResult?.error,
			maxTurns: opts.runMaxTurns,
			maxMs: opts.maxMsOverride,
			interrupted: opts.interrupted,
		}),
	);
	const writeStdout = opts.writeStdout ?? ((chunk: string) => process.stdout.write(chunk));
	if (opts.outputFormat === "json") {
		const base = opts.streamResult?.jsonResult ?? {
			subtype: "error" as const,
			isError: true,
			result: opts.streamResult?.error ?? "run ended without a result",
		};
		const finalized = opts.finalVerification
			? applyVerificationToJsonResult(base, opts.finalVerification)
			: base;
		const earlierResults = opts.streamResult?.earlierResults;
		writeStdout(
			`${JSON.stringify({
				type: "result",
				subtype: finalized.subtype,
				is_error: finalized.isError,
				result: finalized.result,
				...(earlierResults && earlierResults.length > 0
					? { earlier_results: earlierResults }
					: {}),
				session_id: opts.sessionId,
				model: opts.model,
				stop_reason: opts.streamResult?.stopReason ?? null,
				terminal_state: terminalState,
				usage: opts.streamResult?.usage ?? null,
			})}\n`,
		);
	}
	if (opts.outputFormat === "stream-json") {
		// The event lines were already streamed; this is the single deferred
		// terminal result line, carrying the (possibly verification-adjusted) exit
		// code and the verification verdict for the evidence spine.
		writeStdout(
			`${JSON.stringify(
				streamJsonFinalLine({
					sessionId: opts.sessionId,
					isError: opts.exitCode !== 0,
					stopReason: opts.streamResult?.stopReason,
					terminalState,
					verification: opts.finalVerification,
					usage: opts.streamResult?.usage,
					contextTokens: opts.streamResult?.contextTokens,
				}),
			)}\n`,
		);
	}
	return { terminalState };
}
