// Finding chaining: surface multi-step attack paths over a run's CONFIRMED
// findings. A chain groups individually-confirmed findings whose rule ids
// together match a known attack path (e.g. upload -> render-rce). This is
// co-occurrence over confirmed findings, NOT a mechanical proof that one step
// enabled the next; it never invents a step that was not independently
// confirmed. Additive: it reads findings, changes none of them.

import type { FindingChain, NormalizedFinding, Severity } from "./types.ts";

interface ChainStepSpec {
	ruleId: string;
	role: string;
}

interface ChainTemplate {
	name: string;
	/** Ordered rule ids that together form one multi-step attack path. */
	steps: ChainStepSpec[];
	severity: Severity;
	cwe?: string;
}

// Known multi-step attack paths. Each is reported only when EVERY step's rule
// id appears among the confirmed findings of a single run.
export const CHAIN_TEMPLATES: ChainTemplate[] = [
	{
		name: "upload-to-rce",
		steps: [
			{ ruleId: "RT-P-012", role: "upload" },
			{ ruleId: "RT-P-014", role: "execute" },
		],
		severity: "critical",
		cwe: "CWE-94",
	},
	{
		name: "jwt-forge-to-idor",
		steps: [
			{ ruleId: "RT-P-005", role: "auth-bypass" },
			{ ruleId: "RT-P-010", role: "access" },
		],
		severity: "high",
		cwe: "CWE-639",
	},
	{
		name: "sqli-auth-to-idor",
		steps: [
			{ ruleId: "RT-P-004", role: "auth-bypass" },
			{ ruleId: "RT-P-010", role: "access" },
		],
		severity: "high",
		cwe: "CWE-639",
	},
	{
		name: "redirect-to-traversal",
		steps: [
			{ ruleId: "RT-P-013", role: "redirect" },
			{ ruleId: "RT-P-008", role: "traversal" },
		],
		severity: "high",
		cwe: "CWE-601",
	},
];

/**
 * Build the attack chains present in a set of findings. Only findings that are
 * `confirmed` participate; a template contributes a chain only when every one
 * of its steps has a confirmed finding. Deterministic and side-effect free.
 */
export function buildChains(findings: NormalizedFinding[]): FindingChain[] {
	const confirmedByRule = new Map<string, NormalizedFinding>();
	for (const finding of findings) {
		if (!finding.confirmed) continue;
		if (!confirmedByRule.has(finding.ruleId)) confirmedByRule.set(finding.ruleId, finding);
	}
	const chains: FindingChain[] = [];
	for (const template of CHAIN_TEMPLATES) {
		if (!template.steps.every((step) => confirmedByRule.has(step.ruleId))) continue;
		chains.push({
			chainId: `chain_${template.name}`,
			name: template.name,
			...(template.cwe ? { cwe: template.cwe } : {}),
			severity: template.severity,
			steps: template.steps.map((step) => {
				const finding = confirmedByRule.get(step.ruleId);
				if (!finding) throw new Error(`chain step ${step.ruleId} vanished`);
				return { ruleId: step.ruleId, findingId: finding.findingId, role: step.role };
			}),
		});
	}
	return chains;
}
