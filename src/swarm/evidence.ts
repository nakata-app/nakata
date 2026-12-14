export interface EvidenceClaim {
	claim: string;
	evidence: string[];
	uncertainty?: string;
}

export interface WorkerEvidence {
	summary: string;
	claims: EvidenceClaim[];
	verification: string[];
	uncertainties: string[];
	/** Required for independent verifier tasks; ordinary workers may omit it. */
	verdict?: "pass" | "fail";
}

export function parseWorkerEvidence(content: string): WorkerEvidence | null {
	const marker = "SVELKA_EVIDENCE:";
	const index = content.lastIndexOf(marker);
	if (index < 0) return null;
	let raw = content.slice(index + marker.length).trim();
	// Strip markdown code fences if model fenced the JSON payload (e.g. ```json ... ```)
	const fenceMatch = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i.exec(raw);
	if (fenceMatch) {
		raw = fenceMatch[1]!.trim();
	} else {
		// If there is trailing commentary or extra text, locate the outermost JSON object
		const firstBrace = raw.indexOf("{");
		const lastBrace = raw.lastIndexOf("}");
		if (firstBrace !== -1 && lastBrace > firstBrace) {
			raw = raw.slice(firstBrace, lastBrace + 1).trim();
		}
	}
	try {
		const value = JSON.parse(raw) as Partial<WorkerEvidence> | null;
		if (!value || typeof value !== "object" || Array.isArray(value)) return null;
		if (typeof value.summary !== "string" || !value.summary.trim()) return null;
		if (!Array.isArray(value.claims) || !Array.isArray(value.verification) || !Array.isArray(value.uncertainties)) return null;
		const claims: EvidenceClaim[] = [];
		for (const item of value.claims) {
			if (!item || typeof item !== "object") return null;
			const claim = item as Partial<EvidenceClaim>;
			if (typeof claim.claim !== "string" || !claim.claim.trim() || !Array.isArray(claim.evidence) || claim.evidence.some(e => typeof e !== "string" || !e.trim())) return null;
			if (claim.uncertainty !== undefined && (typeof claim.uncertainty !== "string" || !claim.uncertainty.trim())) return null;
			claims.push({ claim: claim.claim, evidence: claim.evidence, ...(claim.uncertainty ? { uncertainty: claim.uncertainty } : {}) });
		}
		if (value.verification.some(v => typeof v !== "string" || !v.trim()) || value.uncertainties.some(v => typeof v !== "string" || !v.trim())) return null;
		if (value.verdict !== undefined && value.verdict !== "pass" && value.verdict !== "fail") return null;
		// A negative report may explain that nothing could be checked. A positive
		// completion may not be vacuous, and a PASS may not carry unresolved doubt.
		// This validates the report contract, NOT the truth of model-authored claims.
		if (value.verdict !== "fail" && (
			claims.length === 0 || claims.some(c => c.evidence.length === 0) ||
			value.verification.length === 0
		)) return null;
		if (value.verdict === "pass" && (
			value.uncertainties.length > 0 || claims.some(c => c.uncertainty !== undefined)
		)) return null;
		return { summary: value.summary, claims, verification: value.verification as string[], uncertainties: value.uncertainties as string[], ...(value.verdict ? { verdict: value.verdict } : {}) };
	} catch {
		return null;
	}
}

export function evidencePrompt(success: string, requireVerdict = false): string {
	const verdictField = requireVerdict ? ',"verdict":"pass"' : "";
	const verdictRule = requireVerdict
		? '\nThis is a verifier task. Set "verdict":"pass" only when the success condition is directly supported; otherwise set "verdict":"fail".'
		: "";
	return `Success condition: ${success}
Do not claim completion from confidence alone. Return concise prose, then finish with exactly one SVELKA_EVIDENCE: JSON object:
{"summary":"...","claims":[{"claim":"...","evidence":["file:line, command result, test result, or direct observation"],"uncertainty":"optional"}],"verification":["checks actually performed"],"uncertainties":["anything not verified"]${verdictField}}
Never list a check as performed unless you actually performed it.
Positive reports require at least one claim with non-empty evidence and one performed check.
A pass verdict requires empty uncertainties and no claim-level uncertainty. If verification cannot be completed, return verdict fail and explain why; never invent evidence to satisfy the format.${verdictRule}`;
}
