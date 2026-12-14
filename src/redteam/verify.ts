// Verification / cross-check: a finding is CONFIRMED only when at
// least two INDEPENDENT plugins report the same fingerprint. A single
// source stays unconfirmed, never silently dropped.
//
// Drift guard (CoP-inspired, arXiv:2506.00781): a confirmation requires
// evidence that actually belongs to the CLAIMED finding. Two judges:
// (1) concrete-evidence (hasConcreteEvidence) and (2) claim-evidence
// alignment — the evidence must name the vulnerability class, target path,
// or object the finding claims. A hit whose evidence describes a DIFFERENT
// bug (carry evidence) cannot confirm the fingerprint; this is detector-side
// prompt drift, the same failure mode CoP's dual-judge suppresses.

import type { NormalizedFinding, RawHit } from "./types.ts";
import { hasConcreteEvidence } from "./evidence.ts";

const CLAIM_STOPWORDS = new Set([
	"the", "a", "an", "of", "in", "on", "to", "is", "are", "and", "or",
	"with", "for", "at", "by", "from", "this", "that", "it", "as", "be",
	"can", "may", "should", "will", "was", "were", "has", "have", "not",
	"http", "https", "response", "request", "url", "status", "code",
	"target", "server", "page", "value", "parameter", "finding", "issue",
	"observed", "vulnerability", "weakness", "problem", "when", "user",
	"via", "into", "its", "uses", "does", "not", "exposes", "allows",
]);

/** Distinctive vocabulary of the claim: title/summary tokens, ruleId
 * family, and the claimed path segments. */
function claimTokens(hit: RawHit): Set<string> {
	const tokens = new Set<string>();
	const add = (value: string, minLen: number) => {
		for (const raw of value.toLowerCase().split(/[^a-z0-9/+._-]+/)) {
			const t = raw.trim();
			if (t.length >= minLen && !CLAIM_STOPWORDS.has(t)) tokens.add(t);
		}
	};
	add(hit.title, 3);
	add(hit.summary, 3);
	// The ruleId's own family (e.g. "RT-P-SSTI") is claim vocabulary.
	add(hit.ruleId, 3);
	// The claimed path is claim vocabulary: evidence about a different
	// endpoint must not confirm a finding at this path.
	for (const raw of hit.path.toLowerCase().split(/[^a-z0-9._/-]+/)) {
		const t = raw.trim();
		if (t.length >= 2 && t !== "/") tokens.add(t);
	}
	return tokens;
}

/** Endpoint-ish references inside an evidence blob ("/admin/login"). */
function evidencePaths(evidence: string): string[] {
	return [...evidence.toLowerCase().matchAll(/(?:^|[\s"'(=])(\/[a-z0-9._/-]{1,120})/g)].map((m) => m[1]);
}

/**
 * Evidence-to-claim alignment. Pure-transport evidence ("HTTP 200") already
 * fails hasConcreteEvidence; this gate catches the subtler case: concrete
 * evidence belonging to ANOTHER claim (carry evidence).
 *
 * It is a MISMATCH detector, not a keyword requirement. Legitimate evidence is
 * frequently a raw excerpt that shares no vocabulary with the claim prose (a
 * hardcoded-secret finding quotes `const password = "..."`, which contains
 * neither "hardcoded" nor "secret"). Demanding positive overlap would reject
 * that real proof. So evidence is rejected only when it positively points
 * somewhere ELSE: it names one or more endpoints and none of them is the
 * claimed path, with no other claim token present to tie it back.
 */
export function evidenceAlignsWithClaim(hit: RawHit): boolean {
	if (!hasConcreteEvidence(hit.evidence)) return false;
	const evidence = hit.evidence.toLowerCase();
	const claim = claimTokens(hit);
	for (const token of claim) {
		if (token.length >= 3 && evidence.includes(token)) return true;
	}
	const claimedPath = hit.path.trim().toLowerCase();
	const referenced = evidencePaths(hit.evidence);
	if (referenced.length === 0) return true; // no competing target named
	if (!claimedPath.startsWith("/")) return true; // claim has no path to contradict
	return referenced.some((path) => path === claimedPath || path.startsWith(`${claimedPath}/`) || claimedPath.startsWith(`${path}/`));
}

export function crossCheck(
	findings: NormalizedFinding[],
	minSources = 2,
): NormalizedFinding[] {
	return findings.map((finding) => {
		// Sources travel with the finding from the collector; fall back to
		// grouping by fingerprint for findings built by hand.
		const grouped = new Set<string>();
		for (const other of findings) {
			if (other.fingerprint === finding.fingerprint) {
				for (const source of other.sources) grouped.add(source);
			}
		}
		const sources = [...new Set([...finding.sources, ...grouped])];
		// Dual gate: independent sources AND claim-aligned concrete evidence.
		// A finding whose evidence does not support its own claim cannot be
		// confirmed no matter how many sources repeat the fingerprint.
		const confirmed =
			sources.length >= minSources &&
			evidenceAlignsWithClaim(finding) &&
			hasConcreteEvidence(finding.evidence);
		return {
			...finding,
			sources,
			confirmed,
			confirmedBy: confirmed ? sources : [],
		};
	});
}
