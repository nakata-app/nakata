import { DEFAULT_MAX_TURNS } from "../constants/common.ts";

export type StopReason =
	| { kind: "done" }
	| { kind: "max_turns"; turns: number }
	| { kind: "max_time"; elapsedMs: number }
	| { kind: "context_pressure"; tokensUsed: number; maxContext: number; consecutive: number }
	| { kind: "provider_error"; message: string; attempt: number }
	| { kind: "user_interrupt" }
	| { kind: "unknown_error"; message: string };

export type TerminalState = "success" | "timeout" | "budget_exhausted" | "error" | "cancelled";

export function terminalStateForStop(stop: StopReason): TerminalState {
	switch (stop.kind) {
		case "done": return "success";
		case "max_turns":
		case "context_pressure": return "budget_exhausted";
		case "max_time": return "timeout";
		case "user_interrupt": return "cancelled";
		case "provider_error":
		case "unknown_error": return "error";
	}
}

export interface AutoResumeConfig {
	maxProviderAttempts: number;
	maxContextPressure: number;
	maxTotalTurns: number;
}

export type ResumeDecision =
	| { action: "stop" }
	| { action: "resume"; delaySeconds: number }
	| { action: "abort"; reason: string };

export const DEFAULT_AUTO_RESUME_CONFIG: AutoResumeConfig = {
	maxProviderAttempts: 3,
	maxContextPressure: 3,
	maxTotalTurns: 500,
};

/** Validate the durable counter before any model work and cap this run to the
 * remaining allowance, rather than discovering overspend after it ends. */
export function remainingAutoResumeTurns(
	totalTurns: unknown,
	requestedTurns: number = DEFAULT_MAX_TURNS,
	config: AutoResumeConfig = DEFAULT_AUTO_RESUME_CONFIG,
): number {
	if (typeof totalTurns !== "number" || !Number.isSafeInteger(totalTurns) || totalTurns < 0) {
		throw new Error("invalid auto-resume totalTurns checkpoint");
	}
	return Math.min(requestedTurns, Math.max(0, config.maxTotalTurns - totalTurns));
}

export function shouldAutoResume(
	stop: StopReason,
	config: AutoResumeConfig = DEFAULT_AUTO_RESUME_CONFIG,
	totalTurns?: number,
): ResumeDecision {
	const usedTurns = totalTurns ?? (stop.kind === "max_turns" ? stop.turns : 0);
	if (stop.kind !== "done" && stop.kind !== "user_interrupt" &&
		usedTurns >= config.maxTotalTurns) {
		return { action: "abort", reason: `max total turns exceeded (${usedTurns}/${config.maxTotalTurns})` };
	}
	switch (stop.kind) {
		case "done":
		case "user_interrupt":
			return { action: "stop" };
		case "max_turns":
			return { action: "resume", delaySeconds: 60 };
		case "max_time":
			return { action: "resume", delaySeconds: 60 };
		case "context_pressure":
			if (stop.consecutive >= config.maxContextPressure) {
				return { action: "abort", reason: `context pressure repeated ${stop.consecutive} times` };
			}
			return { action: "resume", delaySeconds: 30 };
		case "provider_error": {
			// Malformed counters must never create infinite/negative delays.
			const attempt = Number.isFinite(stop.attempt) ? Math.max(1, Math.floor(stop.attempt)) : 1;
			if (attempt > config.maxProviderAttempts) {
				return { action: "abort", reason: `provider error after ${stop.attempt} attempts: ${stop.message}` };
			}
			return { action: "resume", delaySeconds: Math.min(300, 30 * 2 ** Math.max(0, attempt - 1)) };
		}
		case "unknown_error":
			return { action: "abort", reason: stop.message };
	}
}

export function classifyHeadlessStop(input: {
	exitCode: number;
	stopReason?: string | null;
	error?: string | null;
	maxTurns?: number;
	maxMs?: number;
	interrupted?: boolean;
	providerAttempt?: number;
	contextPressureCount?: number;
}): StopReason {
	if (input.interrupted) return { kind: "user_interrupt" };
	if (input.exitCode === 0) return { kind: "done" };
	const error = input.error ?? input.stopReason ?? "";
	if (/max turns/i.test(error)) {
		// The engine embeds the cap it actually hit in the message: "max turns (N)
		// exceeded". Prefer an explicit --max-turns, else read the real number from
		// the message, else the engine default (Infinity = no count cap; a run that
		// somehow reports an infinite cap aborts rather than rescheduling forever).
		const parsed = Number(error.match(/max turns \((\d+)\)/i)?.[1]);
		const turns = input.maxTurns ?? (Number.isFinite(parsed) ? parsed : DEFAULT_MAX_TURNS);
		return { kind: "max_turns", turns };
	}
	if (/time limit/i.test(error)) return { kind: "max_time", elapsedMs: input.maxMs ?? 0 };
	// Permanent credential, authorization and billing failures are not retryable.
	if (/\b(?:401|403)\b|unauthorized|forbidden|invalid[ _-]?(?:api[ _-]?)?key|authentication failed|permission denied|billing|insufficient_quota|quota[ _-]permanently|permanently[ _-]disabled/i.test(error)) {
		return { kind: "unknown_error", message: error };
	}
	if (/context[ _-]length[ _-]exceeded|maximum[ _-]context[ _-]length|prompt is too long|context[ _-]window[ _-]exceeded|too many tokens/i.test(error)) {
		return { kind: "context_pressure", tokensUsed: 0, maxContext: 0, consecutive: input.contextPressureCount ?? 1 };
	}
	if (/provider|stream|request|rate|timeout|aborted|api|\b(?:429|502|503|529)\b|overloaded|service unavailable|ECONNRESET|ETIMEDOUT|EPIPE|socket hang up|limitiniz (?:aşıldı|asildi)|model (?:şu|su) anda dolu|(?:geçici|gecici) (?:yoğunluk|yogunluk)|dakikalık token limit/i.test(error)) {
		return { kind: "provider_error", message: error || "provider error", attempt: input.providerAttempt ?? 1 };
	}
	return { kind: "unknown_error", message: error || input.stopReason || "unknown error" };
}
