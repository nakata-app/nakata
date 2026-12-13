// Verification Agent (clean-room, runs after code changes are written)
// `verification` subagent type but no AUTO-triggered mechanism).
//
// When SVELKA_VERIFICATION_AGENT=1, after a task finishes a read-only auditor reviews
// the conversation and returns a VERDICT (PASS / FAIL / PARTIAL) with evidence, BEFORE
// the run is declared done. This module is the provider-agnostic core: the auditor is
// a single tool-less model call (read-only by construction, it cannot act), so it is
// testable against a mock and needs no worktree or sub-agent. Verdict parsing is pure.

import type { LLMProvider } from "../provider/provider.ts";
import {
	detectProviderType,
	modelCatalog,
	resolveApiKeys,
} from "../provider/index.ts";
import type { ConversationMessage, ProviderType } from "../types/core.ts";
import { isProviderHealthy } from "./provider-health.ts";

// UNAVAILABLE is NOT a judgement of the work: it means the auditor itself could
// not run (verifier model rejected for billing/auth/network reasons, e.g. an
// Ollama extra-usage 402), so the run must NOT be marked failed on its account.
// PARTIAL stays reserved for "the work is only partially done / cannot be
// confirmed FROM THE EVIDENCE", an actual judgement.
export type Verdict = "PASS" | "FAIL" | "PARTIAL" | "UNAVAILABLE";

export interface VerificationResult {
	verdict: Verdict;
	/** The auditor's full text (verdict line + justification/evidence). */
	evidence: string;
}

/**
 * True when a provider error means the auditor could not be REACHED (billing /
 * balance / auth / rate / network / timeout), as opposed to the model running
 * and returning a bad answer. Such errors must map to UNAVAILABLE, never to a
 * FAIL/PARTIAL judgement of the user's work. Verified real message: Ollama
 * "402 ... extra usage balance is empty ...".
 */
function isVerifierUnreachable(error: unknown): boolean {
	const msg = (
		error instanceof Error ? error.message : String(error)
	).toLowerCase();
	return (
		/\b(40[0-9]|413|422|429|5\d\d)\b/.test(msg) ||
		[
			"extra usage", "balance", "insufficient", "quota", "rate limit",
			"too many requests", "overloaded", "service unavailable",
			"bad gateway", "gateway timeout", "unauthorized", "forbidden",
			"suspended", "timeout", "timed out", "econnrefused", "econnreset",
			"etimedout", "epipe", "ehostunreach", "enetunreach", "enotfound",
			"network", "fetch failed", "socket", "closed unexpectedly",
			"stream stalled", "hung connection", "und_err_", "limitiniz aşıldı",
			"kota", "model şu anda dolu", "bakiye",
		].some((phrase) => msg.includes(phrase))
	);
}

export interface JsonResultCore {
	subtype: "success" | "error";
	isError: boolean;
	result: string;
}

export function applyVerificationToJsonResult(
	base: JsonResultCore,
	verification: VerificationResult | null,
): JsonResultCore {
	// UNAVAILABLE means the auditor could not run (billing/network), NOT that the
	// work failed, do not flip the result to an error on its account. PASS and a
	// null result (verification skipped) also pass through untouched.
	if (
		base.isError ||
		!verification ||
		verification.verdict === "PASS" ||
		verification.verdict === "UNAVAILABLE"
	) {
		return base;
	}
	const evidence = verification?.evidence || "Independent verification produced no evidence.";
	return {
		...base,
		subtype: "error",
		isError: true,
		result: `Verification did not pass.\n${evidence}\n\nUnverified model output:\n${base.result}`,
	};
}

/**
 * True when a provider can actually be REACHED right now: it has at least one
 * API key, or is a keyless route (gateway bearer / OAuth). resolveApiKeys
 * already folds gateway + profile pools in, and OAuth needs no key. Selecting a
 * verifier from an unreachable provider would just fall through to UNAVAILABLE,
 * so we filter those out up front: diversity must never break verification.
 */
function providerReachable(type: ProviderType): boolean {
	// A provider that is rate-limited / out of quota is keyed but non-functional.
	// Treat it as unreachable during its cool-down so lens selection routes around
	// it to a genuinely working provider instead of firing a doomed call.
	if (!isProviderHealthy(type)) return false;
	return providerHasCredentials(type);
}

/**
 * Credentials-only reachability: does this provider have a key (or need none)?
 * Unlike providerReachable it ignores the rate-limit / quota cool-down. Used for
 * EXPLICIT operator overrides (SVELKA_VERIFIER_PROVIDER), where the operator's
 * stated intent outranks a transient health window: if they demand a provider we
 * honour it as long as it is keyed, mirroring how SVELKA_VERIFIER_MODEL is taken
 * verbatim. Automatic lens selection still uses providerReachable (health-aware).
 */
function providerHasCredentials(type: ProviderType): boolean {
	if (type === "oauth") return true; // OAuth, no key needed
	return resolveApiKeys(type).length > 0;
}

/**
 * Pick an INDEPENDENT verifier model. The value of an independent verifier comes
 * from an UNCORRELATED error distribution: a model from a DIFFERENT PROVIDER has
 * different blind spots, so it catches bugs the actor (and a same-family model)
 * would also miss. Priority:
 *   1. SVELKA_VERIFIER_MODEL (explicit override, trusted as-is)
 *   2. SVELKA_VERIFIER_PROVIDER (first reachable catalog model of that provider)
 *   3. a reachable model from a DIFFERENT provider than the actor (cross-model)
 *   4. a reachable model from the SAME provider (still independent of actorModel)
 *   5. undefined -> caller keeps actorModel and verification.ts marks it PARTIAL
 * Every candidate is filtered by providerReachable so we never hand back a model
 * whose provider has no credentials.
 *
 * `opts.excludeProviders` lets a caller demand a model whose provider is not in
 * a set already in use (e.g. picking a THIRD lens that differs from both the
 * actor AND the first verifier). `opts.excludeModels` excludes specific model
 * ids. When the env overrides are set they still win, since they are explicit
 * operator intent.
 */
export function crossModelVerifier(
	actorModel: string,
	env: NodeJS.ProcessEnv = process.env,
	opts: { excludeProviders?: Iterable<ProviderType>; excludeModels?: Iterable<string> } = {},
): string | undefined {
	const explicit = env.SVELKA_VERIFIER_MODEL?.trim();
	if (explicit) return explicit;

	const actorType = detectProviderType(actorModel);
	const excludedProviders = new Set(opts.excludeProviders ?? []);
	const excludedModels = new Set([actorModel, ...(opts.excludeModels ?? [])]);
	const catalog = modelCatalog();
	const reachable = catalog.filter(
		(m) =>
			providerReachable(detectProviderType(m)) &&
			!excludedModels.has(m) &&
			!excludedProviders.has(detectProviderType(m)),
	);

	const forcedProvider = env.SVELKA_VERIFIER_PROVIDER?.trim().toLowerCase();
	if (forcedProvider) {
		// Explicit operator intent: honour it even when the provider is inside a
		// health cool-down (health-bypass, credentials still required). Search the
		// full catalog, not the health-filtered `reachable` set, so a temporarily
		// rate-limited/quota'd provider the operator explicitly chose is still used.
		const hit = catalog.find(
			(m) =>
				detectProviderType(m).toLowerCase() === forcedProvider &&
				!excludedModels.has(m) &&
				!excludedProviders.has(detectProviderType(m)) &&
				providerHasCredentials(detectProviderType(m)),
		);
		if (hit) return hit;
	}

	// 3. different provider than the actor (true cross-model independence).
	const crossProvider = reachable.find((m) => detectProviderType(m) !== actorType);
	if (crossProvider) return crossProvider;

	// 4. same provider, different model id (weaker independence, still != actor).
	const sameProvider = reachable.find((m) => detectProviderType(m) === actorType);
	if (sameProvider) return sameProvider;

	// 5. actor model as last resort: a working verifier beats UNAVAILABLE.
	if (providerReachable(actorType)) return actorModel;

	return undefined;
}

/**
 * Back-compat wrapper. Historically this returned a same-provider sibling; it
 * now prefers a cross-provider model (see crossModelVerifier) which is a strict
 * improvement: the old behaviour is the last fallback, not the first choice.
 */
export function defaultVerificationModel(actorModel: string): string | undefined {
	return crossModelVerifier(actorModel);
}

const KNOWN_READ_ONLY_TOOLS = new Set([
	"Read",
	"Glob",
	"Grep",
	"LS",
	"WebFetch",
	"WebSearch",
	"TodoRead",
	"GetProofReceipt",
]);

export function hasMutationAfterLatestUser(messages: ConversationMessage[]): boolean {
	let latestUser = -1;
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i]?.type === "user") {
			latestUser = i;
			break;
		}
	}
	return messages.slice(latestUser + 1).some(
		(message) =>
			message.type === "assistant" &&
			(message.toolCalls ?? []).some((call) => !KNOWN_READ_ONLY_TOOLS.has(call.name)),
	);
}

export function verificationExitCode(
	current: number,
	result: VerificationResult | null,
): number {
	if (current !== 0) return current;
	// PASS is clean. UNAVAILABLE (auditor could not run) and a skipped
	// verification (null) must NOT fail the exit code, only a real adverse
	// judgement (FAIL/PARTIAL) does.
	if (
		!result ||
		result.verdict === "PASS" ||
		result.verdict === "UNAVAILABLE"
	) {
		return 0;
	}
	return 3;
}

const VERIFY_MAX_TOKENS = 1024;
const VERIFY_SYSTEM =
	"You are a strict, read-only verification auditor for a coding session.";

const VERIFY_PROMPT = `Review the work in the conversation above and judge whether the user's most recent request was ACTUALLY accomplished. You are READ-ONLY: assess only, do not propose or make changes, do not call tools.

Be skeptical: "it compiled" or "I wrote the file" is not proof; look for real evidence (commands run and their output, tests passing, files actually changed). If the claimed work is unverified or only partially done, say so.

End your reply with EXACTLY one line in this form:
VERDICT: PASS    (the request was fully accomplished, with evidence)
VERDICT: FAIL    (it was not accomplished, or evidence contradicts the claim)
VERDICT: PARTIAL (partially done, or accomplishment cannot be confirmed)

Above that line, give a short justification citing the concrete evidence. Respond with plain text only.`;

/**
 * Pure: extract the verdict from the auditor's reply. The prompt requires the verdict
 * on the LAST line, so we take the LAST "VERDICT: X" occurrence, a verdict token the
 * model echoes inside its justification (e.g. "this is not a VERDICT: PASS case")
 * must NOT override the real final verdict. Defaults to PARTIAL when none is found -
 * conservative: an unparseable reply must NOT read as PASS.
 */
export function parseVerdict(raw: string): VerificationResult {
	const lines = raw.trimEnd().split(/\r?\n/);
	let verdict: Verdict = "PARTIAL";
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i]!
			.replace(/^[\s>*#`-]+/, "")
			.replace(/[*`\s.!]+$/, "");
		const match = line.match(
			/^VERDICT\s*[:=-]\s*[*`_~]*(PASS|FAIL|PARTIAL)\b[*`_~]*(?:\s*(?:[(.—–-].*)?)?$/i,
		);
		if (match) {
			verdict = match[1]!.toUpperCase() as Verdict;
			break;
		}
	}
	return { verdict, evidence: raw.trim() };
}

/**
 * Run the read-only verification auditor over the conversation. The model call is
 * injected; returns null on empty history or any model failure (e.g. no balance), so
 * the caller simply skips verification rather than blocking the run. A supplied
 * signal is authoritative: cancellation aborts the current verifier request and must
 * not be reclassified as an unreachable model or silently continue to a fallback.
 */
export async function runVerification(
	messages: ConversationMessage[],
	provider: LLMProvider,
	model: string,
	options: { actorModel?: string; fallbackModels?: string[]; signal?: AbortSignal } = {},
): Promise<VerificationResult | null> {
	options.signal?.throwIfAborted();
	if (options.actorModel && options.actorModel === model) {
		return {
			verdict: "PARTIAL",
			evidence: "Verification must use a model different from the acting model.",
		};
	}
	if (messages.length === 0) {
		return { verdict: "PARTIAL", evidence: "Verification has no session evidence." };
	}
	const input: ConversationMessage[] = [
		...messages,
		{ type: "user", content: VERIFY_PROMPT },
	];
	// Try the primary verifier, then each fallback. A verifier that cannot be
	// REACHED (billing/auth/network, e.g. Ollama 402 empty extra-usage balance)
	// must NOT be reported as a judgement of the work: step to the next model,
	// and only if every candidate is unreachable return UNAVAILABLE (not PARTIAL,
	// not an error). A candidate that runs but equals the actor is skipped.
	const candidates = [model, ...(options.fallbackModels ?? [])].filter(
		(m, i, all) =>
			m && m !== options.actorModel && all.indexOf(m) === i,
	);
	let lastUnreachable = "";
	for (const candidate of candidates) {
		options.signal?.throwIfAborted();
		let raw: string;
		try {
			raw = await provider.completeSync({
				model: candidate,
				systemPrompt: VERIFY_SYSTEM,
				messages: input,
				tools: [],
				maxTokens: VERIFY_MAX_TOKENS,
				signal: options.signal,
			});
			options.signal?.throwIfAborted();
		} catch (error) {
			// An operator interrupt owns terminal classification. Do not reinterpret
			// AbortError as a provider outage and drive another verifier model.
			options.signal?.throwIfAborted();
			const msg = error instanceof Error ? error.message : String(error);
			if (isVerifierUnreachable(error)) {
				lastUnreachable = msg;
				continue; // try the next verifier model
			}
			// A non-reachability error (the model ran and genuinely refused) is a
			// real inability to verify: report PARTIAL as before.
			return {
				verdict: "PARTIAL",
				evidence: `Independent verifier error: ${msg}`,
			};
		}
		if (!raw.trim()) {
			return {
				verdict: "PARTIAL",
				evidence: "Independent verifier returned no evidence.",
			};
		}
		return parseVerdict(raw);
	}
	options.signal?.throwIfAborted();
	return {
		verdict: "UNAVAILABLE",
		evidence:
			`Independent verifier UNAVAILABLE (not a judgement of the work): every ` +
			`candidate model was unreachable. Last error: ${lastUnreachable}. ` +
			`Add extra usage / auto-reload, pick a different verifier model, or set a fallback.`,
	};
}

/** Pure: render the verdict as a card for the chat. */
export function formatVerdictCard(r: VerificationResult): string {
	const icon = r.verdict === "PASS" ? "✓" : r.verdict === "FAIL" ? "✗" : "~";
	return [
		`─── verification · ${icon} VERDICT: ${r.verdict} ───`,
		"",
		r.evidence,
	].join("\n");
}