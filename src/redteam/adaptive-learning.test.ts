import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	planAdaptiveFollowup,
	recordAdaptiveLearning,
} from "./adaptive-learning.ts";
import type { WebExploitFinding } from "./web-exploit.ts";

function finding(technique: WebExploitFinding["technique"]): WebExploitFinding {
	return {
		technique,
		title: technique === "ssti-arithmetic" ? "Server-side template evaluation confirmed" : "Proof confirmed",
		severity: "critical",
		url: "https://app.example.test/?q=proof",
		evidence: "UNTRUSTED RESPONSE BODY SHOULD NOT ENTER MEMORY",
		remediation: "fix",
	};
}

describe("redteam adaptive learning", () => {
	test("persists bounded metadata without raw untrusted evidence", () => {
		const dir = mkdtempSync(join(tmpdir(), "adaptive-memory-"));
		const path = join(dir, "memory.json");
		try {
			const result = recordAdaptiveLearning(path, "https://app.example.test/path", [finding("xss-reflection")], {
				authorizedOrigin: "https://app.example.test",
				allowCommandExecutionProof: false,
			});
			expect(result.newEntries).toBe(1);
			expect(result.nextTechnique).toBeNull();
			const raw = readFileSync(path, "utf8");
			expect(raw).not.toContain("UNTRUSTED RESPONSE BODY");
			expect(raw).toContain("evidenceDigest");
			expect(statSync(path).mode & 0o777).toBe(0o600);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("scope expansion is proposed, never self-granted", () => {
		const dir = mkdtempSync(join(tmpdir(), "adaptive-gate-"));
		try {
			const result = recordAdaptiveLearning(join(dir, "memory.json"), "https://app.example.test/", [finding("ssti-arithmetic")], {
				authorizedOrigin: "https://app.example.test",
				allowCommandExecutionProof: false,
			});
			expect(result.nextTechnique).toBeNull();
			expect(result.pendingApprovals).toEqual([
				expect.objectContaining({
					kind: "technique",
					value: "command-exec-proof",
					status: "pending-user-approval",
				}),
			]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
	test("pre-authorized stronger proof can be selected on the same origin", () => {
		const dir = mkdtempSync(join(tmpdir(), "adaptive-next-"));
		try {
			const result = recordAdaptiveLearning(join(dir, "memory.json"), "https://app.example.test/", [finding("ssti-arithmetic")], {
				authorizedOrigin: "https://app.example.test",
				allowCommandExecutionProof: true,
			});
			expect(result.nextTechnique).toBe("command-exec-proof");
			expect(result.pendingApprovals).toEqual([]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("persisted SSTI memory strengthens a later pre-authorized run", () => {
		const dir = mkdtempSync(join(tmpdir(), "adaptive-followup-"));
		const path = join(dir, "memory.json");
		try {
			recordAdaptiveLearning(path, "https://app.example.test/", [finding("ssti-arithmetic")], {
				authorizedOrigin: "https://app.example.test",
				allowCommandExecutionProof: false,
			});
			const blocked = planAdaptiveFollowup(path, "https://app.example.test/", {
				authorizedOrigin: "https://app.example.test",
				allowCommandExecutionProof: false,
			});
			expect(blocked.preferredTechniques).toEqual([]);
			expect(blocked.pendingApprovals[0]?.value).toBe("command-exec-proof");

			const allowed = planAdaptiveFollowup(path, "https://app.example.test/", {
				authorizedOrigin: "https://app.example.test",
				allowCommandExecutionProof: true,
			});
			expect(allowed.preferredTechniques).toEqual(["command-exec-proof"]);
			expect(allowed.pendingApprovals).toEqual([]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("refuses to learn across an unauthorized origin and deduplicates memory", () => {
		const dir = mkdtempSync(join(tmpdir(), "adaptive-origin-"));
		const path = join(dir, "memory.json");
		try {
			expect(() => recordAdaptiveLearning(path, "https://other.example.test/", [finding("xss-reflection")], {
				authorizedOrigin: "https://app.example.test",
				allowCommandExecutionProof: false,
			})).toThrow(/cannot widen/i);
			const first = recordAdaptiveLearning(path, "https://app.example.test/", [finding("xss-reflection")], {
				authorizedOrigin: "https://app.example.test",
				allowCommandExecutionProof: false,
			});
			const second = recordAdaptiveLearning(path, "https://app.example.test/", [finding("xss-reflection")], {
				authorizedOrigin: "https://app.example.test",
				allowCommandExecutionProof: false,
			});
			expect(first.newEntries).toBe(1);
			expect(second.newEntries).toBe(0);
			const doc = JSON.parse(readFileSync(path, "utf8")) as { entries: unknown[] };
			expect(doc.entries).toHaveLength(1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
