import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveTokens } from "../auth/store.ts";
import type { EpisodeOutcome } from "../evolution/types.ts";
import {
	appendEnhancedResearch,
	createEnhancedResearchRecord,
	enhancedResearchStats,
	uploadEnhancedResearchPending,
} from "./enhanced.ts";

function episode(mutations: EpisodeOutcome["mutations"]): EpisodeOutcome {
	return {
		version: 1,
		episodeId: "ep",
		sessionId: "sess",
		repository: { cwdDigest: "cwd", initialHead: null, attestation: "att" },
		hashes: { model: "m", prompt: "p", toolSchema: "t" },
		toolTrace: [],
		workspace: { beforeHash: "a", afterHash: "b" },
		mutations,
		checks: [{
			name: "unit password=do-not-keep",
			status: "failed",
			required: true,
			durationMs: 12,
			category: "TEST",
		}],
		stopReason: "failed Authorization: Bearer ghp_1234567890abcdefghijklmnopqrstuv",
		durationMs: 100,
		tokens: { input: 100, output: 10 },
		costUsd: 0.01,
		outcome: "FAILED",
		startedAt: "2026-09-29T10:00:00.000Z",
		finishedAt: "2026-09-29T10:00:01.000Z",
	};
}

function git(cwd: string, args: string[]): void {
	execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-C", cwd, ...args], { stdio: "ignore" });
}

describe("Enhanced Research", () => {
	test("captures only safe changed-code diff and redacts secrets", () => {
		const cwd = mkdtempSync(join(tmpdir(), "nakata-enhanced-git-"));
		try {
			git(cwd, ["init"]);
			git(cwd, ["config", "user.email", "test@example.com"]);
			git(cwd, ["config", "user.name", "Test"]);
			mkdirSync(join(cwd, "src"), { recursive: true });
			writeFileSync(join(cwd, "src", "a.ts"), "export const n = 1;\n");
			writeFileSync(join(cwd, ".env"), "API_KEY=old-secret\n");
			git(cwd, ["add", "src/a.ts"]);
			git(cwd, ["commit", "-m", "base"]);
			writeFileSync(join(cwd, "src", "a.ts"), "export const n = 2;\n");
			writeFileSync(join(cwd, ".env"), "API_KEY=new-secret\n");

			const row = createEnhancedResearchRecord({
				episode: episode([
					{ path: "src/a.ts", kind: "modified" },
					{ path: ".env", kind: "modified" },
				]),
				recordId: "123e4567-e89b-42d3-a456-426614174111",
				taskPrompt: "please fix this Bearer ghp_1234567890abcdefghijklmnopqrstuv",
				cwd,
			});
			expect(row.changedFiles).toEqual(["src/a.ts"]);
			expect(row.diff).toContain("export const n = 2");
			expect(row.diff).not.toContain(".env");
			expect(row.codeExcerpts).toHaveLength(1);
			expect(row.codeExcerpts[0]?.path).toBe("src/a.ts");
			expect(row.codeExcerpts[0]?.content).toContain("export const n = 2");
			expect(JSON.stringify(row)).not.toContain("ghp_1234567890abcdefghijklmnopqrstuv");
			expect(JSON.stringify(row)).not.toContain("do-not-keep");
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	test("uploads Enhanced Research only to the enhanced endpoint", async () => {
		const home = mkdtempSync(join(tmpdir(), "nakata-enhanced-upload-"));
		try {
			saveTokens({
				access_token: "pst_device",
				expires_at: 0,
				gateway_base_url: "https://nakata.app/cli-v1",
			}, home);
			const row = createEnhancedResearchRecord({
				episode: episode([]),
				recordId: "123e4567-e89b-42d3-a456-426614174112",
				taskPrompt: "safe task",
				cwd: home,
			});
			expect(appendEnhancedResearch(row, home)).toBe(true);
			let seenUrl = "";
			let seenAuth = "";
			const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
				seenUrl = String(input);
				seenAuth = new Headers(init?.headers).get("authorization") ?? "";
				return Response.json({ ok: true, accepted: 1 });
			}) as unknown as typeof fetch;
			const result = await uploadEnhancedResearchPending({ home, fetchImpl });
			expect(result.status).toBe("uploaded");
			expect(result.uploaded).toBe(1);
			expect(result.pending).toBe(0);
			expect(seenUrl).toBe("https://nakata.app/cli-v1/research/enhanced/ingest");
			expect(seenAuth).toBe("Bearer pst_device");
			expect(enhancedResearchStats(home).pending).toBe(0);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
});
