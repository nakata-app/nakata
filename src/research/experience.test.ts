import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EpisodeOutcome } from "../evolution/types.ts";
import {
	appendResearchExperience,
	createResearchExperience,
	purgeResearchExperiences,
	readResearchExperiences,
	researchEnabled,
} from "./experience.ts";

function episode(): EpisodeOutcome {
	return {
		version: 1,
		episodeId: "episode-secret",
		sessionId: "session-secret",
		repository: { cwdDigest: "cwd-secret", initialHead: null, attestation: "att-secret" },
		hashes: { model: "mh", prompt: "prompt-secret", toolSchema: "th" },
		toolTrace: [{
			sequence: 1,
			name: "mcp__AcmeCRM__get_customer",
			inputHash: "input-secret",
			resultHash: "result-secret",
			isError: true,
			durationMs: 12,
		}],
		workspace: { beforeHash: "before", afterHash: "after" },
		mutations: [{ path: "secret-project/customer.csv", kind: "modified", beforeHash: "x", afterHash: "y" }],
		checks: [{
			name: "customer-private-integration",
			status: "failed",
			required: true,
			durationMs: 10,
			category: "INTEGRATION",
		}],
		stopReason: "provider returned an empty response",
		durationMs: 1200,
		tokens: { input: 12000, output: 300 },
		costUsd: 0.12,
		outcome: "FAILED",
		startedAt: "2026-09-29T10:00:00.000Z",
		finishedAt: "2026-09-29T10:00:01.200Z",
	};
}

describe("research experience privacy boundary", () => {
	test("creates aggregate-only records without user or repository content", () => {
		const row = createResearchExperience(episode(), {
			provider: "openai",
			model: "gpt-test",
			taskShape: "tool-heavy",
		});
		const serialized = JSON.stringify(row);
		expect(row.stopCategory).toBe("provider");
		expect(row.toolCategories.integration).toEqual({ calls: 1, errors: 1 });
		expect(row.mutationCount).toBe(1);
		expect(row.verification.requiredFailed).toBe(1);
		for (const secret of [
			"session-secret", "episode-secret", "cwd-secret", "prompt-secret",
			"AcmeCRM", "customer.csv", "customer-private-integration",
			"input-secret", "result-secret",
		]) expect(serialized).not.toContain(secret);
	});

	test("redacts a user-defined custom model identifier", () => {
		const row = createResearchExperience(episode(), {
			provider: "custom",
			model: "private-company-deployment-name",
			taskShape: "code",
		});
		expect(row.model).toBe("custom");
		expect(JSON.stringify(row)).not.toContain("private-company-deployment-name");
	});

	test("is explicit opt-in only", () => {
		expect(researchEnabled({})).toBe(false);
		expect(researchEnabled({ research: { enabled: false } })).toBe(false);
		expect(researchEnabled({ research: { enabled: true } })).toBe(true);
	});

	test("queue is local, parseable, and purgeable", () => {
		const home = mkdtempSync(join(tmpdir(), "nakata-research-"));
		try {
			expect(appendResearchExperience(createResearchExperience(episode(), {
				provider: "openai", model: "gpt-test",
			}), home)).toBe(true);
			const rows = readResearchExperiences(home);
			expect(rows).toHaveLength(1);
			expect(rows[0]?.provider).toBe("openai");
			expect(purgeResearchExperiences(home)).toBe(true);
			expect(readResearchExperiences(home)).toEqual([]);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
});
