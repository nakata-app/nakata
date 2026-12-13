import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { WebExploitFinding, WebExploitTechnique } from "./web-exploit.ts";

export interface AdaptiveMemoryEntry {
	id: string;
	observedAt: string;
	origin: string;
	technique: WebExploitTechnique;
	severity: WebExploitFinding["severity"];
	title: string;
	evidenceDigest: string;
}

interface AdaptiveMemoryDocument {
	documentType: "redteam.adaptive-memory";
	schemaVersion: "1.0";
	entries: AdaptiveMemoryEntry[];
}

export interface AdaptivePolicy {
	authorizedOrigin: string;
	allowCommandExecutionProof: boolean;
}

export interface AdaptiveApprovalRequest {
	kind: "technique" | "origin";
	value: string;
	reason: string;
	status: "pending-user-approval";
}
export interface AdaptiveLearningResult {
	memoryPath: string;
	newEntries: number;
	nextTechnique: WebExploitTechnique | null;
	pendingApprovals: AdaptiveApprovalRequest[];
}

export interface AdaptiveFollowupPlan {
	preferredTechniques: WebExploitTechnique[];
	pendingApprovals: AdaptiveApprovalRequest[];
}

const MAX_MEMORY_ENTRIES = 200;

function digest(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

function compactTitle(value: string): string {
	return value.replace(/\s+/g, " ").trim().slice(0, 200);
}

function loadMemory(path: string): AdaptiveMemoryDocument {
	if (!existsSync(path)) {
		return {
			documentType: "redteam.adaptive-memory",
			schemaVersion: "1.0",
			entries: [],
		};
	}
	const parsed = JSON.parse(readFileSync(path, "utf8")) as AdaptiveMemoryDocument;
	if (parsed.documentType !== "redteam.adaptive-memory" || parsed.schemaVersion !== "1.0" || !Array.isArray(parsed.entries)) {
		throw new Error("invalid redteam adaptive memory document");
	}
	return parsed;
}
function saveMemory(path: string, doc: AdaptiveMemoryDocument): void {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	writeFileSync(path, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
}

export function planAdaptiveFollowup(
	path: string,
	target: string,
	policy: AdaptivePolicy,
): AdaptiveFollowupPlan {
	const origin = new URL(target).origin;
	if (origin !== new URL(policy.authorizedOrigin).origin) {
		throw new Error("adaptive follow-up cannot widen the authorized origin");
	}
	const entries = loadMemory(path).entries.filter((entry) => entry.origin === origin);
	const hasSsti = entries.some((entry) => entry.technique === "ssti-arithmetic");
	if (!hasSsti) return { preferredTechniques: [], pendingApprovals: [] };
	if (policy.allowCommandExecutionProof) {
		return { preferredTechniques: ["command-exec-proof"], pendingApprovals: [] };
	}
	return {
		preferredTechniques: [],
		pendingApprovals: [{
			kind: "technique",
			value: "command-exec-proof",
			reason: "Prior SSTI proof supports a bounded fixed-canary command-execution confirmation.",
			status: "pending-user-approval",
		}],
	};
}

export function recordAdaptiveLearning(
	path: string,
	target: string,
	findings: WebExploitFinding[],
	policy: AdaptivePolicy,
): AdaptiveLearningResult {
	const origin = new URL(target).origin;
	if (origin !== new URL(policy.authorizedOrigin).origin) {
		throw new Error("adaptive learning cannot widen the authorized origin");
	}

	const doc = loadMemory(path);
	const byId = new Map(doc.entries.map((entry) => [entry.id, entry]));
	let newEntries = 0;
	for (const finding of findings) {
		const title = compactTitle(finding.title);
		const id = digest(`${origin}\0${finding.technique}\0${title}`);
		if (byId.has(id)) continue;
		byId.set(id, {
			id,
			observedAt: new Date().toISOString(),
			origin,
			technique: finding.technique,
			severity: finding.severity,
			title,
			evidenceDigest: digest(finding.evidence),
		});
		newEntries += 1;
	}
	const entries = [...byId.values()]
		.sort((a, b) => a.observedAt.localeCompare(b.observedAt))
		.slice(-MAX_MEMORY_ENTRIES);
	saveMemory(path, { ...doc, entries });

	const pendingApprovals: AdaptiveApprovalRequest[] = [];
	let nextTechnique: WebExploitTechnique | null = null;
	const sstiConfirmed = findings.some((finding) => finding.technique === "ssti-arithmetic");
	if (sstiConfirmed) {
		if (policy.allowCommandExecutionProof) {
			nextTechnique = "command-exec-proof";
		} else {
			pendingApprovals.push({
				kind: "technique",
				value: "command-exec-proof",
				reason: "SSTI proof can justify a bounded fixed-canary command-execution confirmation.",
				status: "pending-user-approval",
			});
		}
	}

	return { memoryPath: path, newEntries, nextTechnique, pendingApprovals };
}
