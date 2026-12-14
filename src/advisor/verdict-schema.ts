// Svelka Advisor — verdict schema + strict parser.
//
// Any advisor provider that returns free text (the browser fallback in M2, and
// the manual provider that accepts pasted output) funnels through here. The
// parser is deterministic and defensive, NOT a fuzzy regex scraper:
//   1. Extract the single fenced block delimited by <SVELKA_ADVISOR_VERDICT>...
//   2. JSON.parse the body (no eval, no partial recovery).
//   3. Structurally validate every field against the AdvisorVerdict schema.
//   4. Enforce the expected checkpointId (reject stale / mismatched responses).
// Malformed, mismatched, or duplicate responses are reported as typed failures
// so callers react deterministically instead of trusting garbage.

import {
	ADVISOR_FINDING_SEVERITIES,
	ADVISOR_VERDICT_KINDS,
	type AdvisorFinding,
	type AdvisorVerdict,
} from "./types.ts";

export const VERDICT_OPEN = "<SVELKA_ADVISOR_VERDICT>";
export const VERDICT_CLOSE = "</SVELKA_ADVISOR_VERDICT>";

export type ParseVerdictResult =
	| { ok: true; verdict: AdvisorVerdict }
	| { ok: false; error: string };

/** Pull the JSON body out of exactly one fenced marker block. */
export function extractVerdictBlock(raw: string): ParseVerdictResult | { ok: true; body: string } {
	const open = raw.indexOf(VERDICT_OPEN);
	if (open === -1) {
		return { ok: false, error: "no <SVELKA_ADVISOR_VERDICT> marker found" };
	}
	const bodyStart = open + VERDICT_OPEN.length;
	const close = raw.indexOf(VERDICT_CLOSE, bodyStart);
	if (close === -1) {
		return { ok: false, error: "unterminated <SVELKA_ADVISOR_VERDICT> block" };
	}
	// A second opening marker means an ambiguous multi-verdict response: reject.
	if (raw.indexOf(VERDICT_OPEN, bodyStart) !== -1) {
		return { ok: false, error: "multiple verdict blocks; response is ambiguous" };
	}
	return { ok: true, body: raw.slice(bodyStart, close).trim() };
}

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function clampConfidence(n: unknown): number {
	if (typeof n !== "number" || Number.isNaN(n)) return 0;
	return Math.min(1, Math.max(0, n));
}

function parseFindings(input: unknown): AdvisorFinding[] | { error: string } {
	if (input === undefined) return [];
	if (!Array.isArray(input)) return { error: "findings must be an array" };
	const out: AdvisorFinding[] = [];
	for (const [i, item] of input.entries()) {
		if (!isRecord(item)) return { error: `findings[${i}] is not an object` };
		const severity = item.severity;
		if (typeof severity !== "string" || !ADVISOR_FINDING_SEVERITIES.includes(severity as never)) {
			return { error: `findings[${i}].severity invalid` };
		}
		if (typeof item.title !== "string" || item.title.length === 0) {
			return { error: `findings[${i}].title required` };
		}
		out.push({
			severity: severity as AdvisorFinding["severity"],
			title: item.title,
			...(typeof item.evidence === "string" && { evidence: item.evidence }),
			...(typeof item.recommendation === "string" && {
				recommendation: item.recommendation,
			}),
		});
	}
	return out;
}

/**
 * Parse + validate a fenced verdict against `expectedCheckpointId`.
 * `provider` is stamped onto the result for observability.
 */
export function parseVerdict(
	raw: string,
	expectedCheckpointId: string,
	provider = "unknown",
): ParseVerdictResult {
	const block = extractVerdictBlock(raw);
	if ("error" in block) return block;

	let parsed: unknown;
	try {
		parsed = JSON.parse((block as { body: string }).body);
	} catch (e) {
		return { ok: false, error: `verdict JSON parse failed: ${(e as Error).message}` };
	}
	if (!isRecord(parsed)) return { ok: false, error: "verdict is not a JSON object" };

	const checkpointId = parsed.checkpointId;
	if (typeof checkpointId !== "string" || checkpointId.length === 0) {
		return { ok: false, error: "checkpointId missing" };
	}
	// Stale/mismatched response guard.
	if (checkpointId !== expectedCheckpointId) {
		return {
			ok: false,
			error: `checkpointId mismatch: expected "${expectedCheckpointId}", got "${checkpointId}"`,
		};
	}

	const kind = parsed.verdict;
	if (typeof kind !== "string" || !ADVISOR_VERDICT_KINDS.includes(kind as never)) {
		return { ok: false, error: `verdict must be one of ${ADVISOR_VERDICT_KINDS.join(", ")}` };
	}
	if (typeof parsed.summary !== "string" || parsed.summary.length === 0) {
		return { ok: false, error: "summary required" };
	}

	const findings = parseFindings(parsed.findings);
	if (!Array.isArray(findings)) return { ok: false, error: findings.error };

	return {
		ok: true,
		verdict: {
			checkpointId,
			verdict: kind as AdvisorVerdict["verdict"],
			confidence: clampConfidence(parsed.confidence),
			summary: parsed.summary,
			findings,
			...(typeof parsed.recommendedNextAction === "string" && {
				recommendedNextAction: parsed.recommendedNextAction,
			}),
			createdAt: new Date().toISOString(),
			provider,
		},
	};
}
