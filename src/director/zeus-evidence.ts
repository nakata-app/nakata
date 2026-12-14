export interface ZeusClaim {
	claim: string;
	evidence: string;
	verified: boolean;
}
export const UNVERIFIED_CONFIDENCE_CAP = 40;
const RESULT_CHAR_CAP = 4000;

export function isUsableZeusEvidence(evidence: string): boolean {
	const value = evidence.trim();
	if (!value) return false;
	const lower = value.toLowerCase();
	if (["unknown","guess","n/a","na","none","-","todo","tbd","unverified"].includes(lower)) return false;
	if (lower === "not_found" || lower === "not found" || lower.startsWith("not_found") || lower.startsWith("not found")) return true;
	return value.includes("/") || value.includes("\\") || /:\d+/.test(value) || lower.startsWith("cmd:") || lower.startsWith("$") || value.length >= 12;
}

export function effectiveZeusConfidence(declared: number | null, claims: ZeusClaim[], hasUnverified: boolean): number | null {
	if (declared === null) {
		if (claims.length === 0) return null;
		const verified = claims.filter(claim => claim.verified).length;
		if (verified === 0) return UNVERIFIED_CONFIDENCE_CAP;
		return Math.round((verified / claims.length) * 100);
	}
	return hasUnverified ? Math.min(declared, UNVERIFIED_CONFIDENCE_CAP) : declared;
}

export function zeusEvidencePathStem(evidence: string): string | null {
	const match = /^([^\s:]+(?:\/[^\s:]+)+)/.exec(evidence.trim());
	return match?.[1]?.toLowerCase() ?? null;
}

export function parseZeusClaimEvidencePairs(text: string): ZeusClaim[] {
	const claims: ZeusClaim[] = [];
	let pending: string | null = null;
	for (const line of text.split(/\r?\n/)) {
		const claim = /^\s*CLAIM:\s*(.+?)\s*$/i.exec(line);
		if (claim) {
			if (pending !== null) claims.push({ claim: pending, evidence: "", verified: false });
			pending = (claim[1] ?? "").trim() || null;
			continue;
		}
		const evidenceLine = /^\s*EVIDENCE:\s*(.*)$/i.exec(line);
		if (evidenceLine && pending !== null) {
			const evidence = (evidenceLine[1] ?? "").trim();
			claims.push({ claim: pending, evidence, verified: isUsableZeusEvidence(evidence) });
			pending = null;
		}
	}
	if (pending !== null) claims.push({ claim: pending, evidence: "", verified: false });
	return claims;
}

export function detectZeusEvidenceConflicts(claims: ZeusClaim[]): string[] {
	const byPath = new Map<string, { found: boolean; notFound: boolean }>();
	for (const claim of claims) {
		if (!claim.verified) continue;
		const path = zeusEvidencePathStem(claim.evidence);
		if (!path) continue;
		const entry = byPath.get(path) ?? { found: false, notFound: false };
		if (/not[_\s]?found/i.test(claim.evidence)) entry.notFound = true; else entry.found = true;
		byPath.set(path, entry);
	}
	return [...byPath].filter(([,state]) => state.found && state.notFound).map(([path]) => `conflict on ${path}: both found and not_found`);
}

export function parseZeusEvidence(text: string) {
	const raw = text.trim();
	const summaryMatch = /^\s*SUMMARY:\s*(.+?)\s*$/im.exec(raw);
	const confidenceMatch = /^\s*CONFIDENCE:\s*(\d{1,3})\s*$/im.exec(raw);
	const contradictionMatch = /^\s*CONTRADICTIONS:\s*(.+?)\s*$/im.exec(raw);
	const findingsIndex = raw.search(/^\s*FINDINGS:/im);
	const claims = parseZeusClaimEvidencePairs(raw);
	let findings = findingsIndex >= 0 ? raw.slice(findingsIndex).replace(/^\s*FINDINGS:\s*/i, "").trim() : "";
	if (!findings && claims.length === 0) findings = raw;
	let confidence: number | null = null;
	if (confidenceMatch?.[1] !== undefined) confidence = Math.max(0, Math.min(100, Number.parseInt(confidenceMatch[1], 10)));
	const hasUnverified = claims.length === 0 || claims.some(claim => !claim.verified);
	const contradictionRaw = contradictionMatch?.[1]?.trim() ?? null;
	const contradiction = contradictionRaw && /^(none|n\/a|na|-)$/i.test(contradictionRaw) ? null : contradictionRaw;
	const contradictions = [contradiction, ...detectZeusEvidenceConflicts(claims)].filter(Boolean).join("; ") || null;
	return {
		summary: summaryMatch?.[1]?.trim() ?? raw.slice(0, 200),
		confidence,
		findings: findings.slice(0, RESULT_CHAR_CAP),
		claims,
		contradictions,
		hasUnverified,
		effectiveConfidence: effectiveZeusConfidence(confidence, claims, hasUnverified),
	};
}
