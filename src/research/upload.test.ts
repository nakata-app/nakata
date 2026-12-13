import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveTokens } from "../auth/store.ts";
import {
	appendResearchExperience,
	type ResearchExperience,
} from "./experience.ts";
import {
	researchUploadStats,
	uploadResearchPending,
} from "./upload.ts";

function row(): ResearchExperience {
	return {
		version: 1,
		recordId: randomUUID(),
		day: "2026-09-29",
		taskShape: "tool-heavy",
		provider: "openai",
		model: "gpt-test",
		outcome: "FAILED",
		stopCategory: "tool_failure",
		durationMs: 1200,
		tokens: { input: 12000, output: 300 },
		costUsd: 0.12,
		toolAttempts: 2,
		toolErrors: 1,
		toolCategories: { shell: { calls: 2, errors: 1 } },
		mutationCount: 1,
		workspaceChanged: true,
		verification: {
			passed: 0,
			failed: 1,
			inconclusive: 0,
			notApplicable: 0,
			requiredFailed: 1,
		},
	};
}

function login(home: string): void {
	saveTokens({
		access_token: "pst_test_device",
		expires_at: 0,
		gateway_base_url: "https://nakata.app/cli-v1",
	}, home);
}
describe("research central uploader", () => {
	test("keeps data pending when there is no authenticated device session", async () => {
		const home = mkdtempSync(join(tmpdir(), "research-upload-auth-"));
		try {
			appendResearchExperience(row(), home);
			let called = false;
			const result = await uploadResearchPending({
				home,
				fetchImpl: (async () => {
					called = true;
					return new Response(null, { status: 200 });
				}) as unknown as typeof fetch,
			});
			expect(result.status).toBe("auth_required");
			expect(result.pending).toBe(1);
			expect(called).toBe(false);
			expect(researchUploadStats(home).pending).toBe(1);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
	test("retries the exact same idempotent batch after a server failure", async () => {
		const home = mkdtempSync(join(tmpdir(), "research-upload-retry-"));
		try {
			login(home);
			appendResearchExperience(row(), home);
			const ids: string[] = [];
			let status = 503;
			const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
				const body = JSON.parse(String(init?.body ?? "{}")) as { batch_id: string };
				ids.push(body.batch_id);
				return new Response("{}", { status });
			}) as typeof fetch;

			const first = await uploadResearchPending({ home, fetchImpl });
			expect(first.status).toBe("failed");
			expect(researchUploadStats(home).pending).toBe(1);

			status = 200;
			const second = await uploadResearchPending({ home, fetchImpl });
			expect(second.status).toBe("uploaded");
			expect(ids).toHaveLength(2);
			expect(ids[0]).toBe(ids[1]);
			expect(researchUploadStats(home).pending).toBe(0);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
	test("uses bearer auth and drains multiple batches monotonically", async () => {
		const home = mkdtempSync(join(tmpdir(), "research-upload-batches-"));
		try {
			login(home);
			for (let i = 0; i < 55; i++) appendResearchExperience(row(), home);
			const seen: Array<{ url: string; auth: string; count: number }> = [];
			const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
				const payload = JSON.parse(String(init?.body ?? "{}")) as {
					records: unknown[];
				};
				const headers = new Headers(init?.headers);
				seen.push({
					url: String(input),
					auth: headers.get("authorization") ?? "",
					count: payload.records.length,
				});
				return Response.json({ ok: true, accepted: payload.records.length });
			}) as typeof fetch;

			const result = await uploadResearchPending({
				home,
				fetchImpl,
				maxBatches: 2,
			});
			expect(result.status).toBe("uploaded");
			expect(result.uploaded).toBe(55);
			expect(result.pending).toBe(0);
			expect(seen.map((v) => v.count)).toEqual([50, 5]);
			expect(seen.every((v) => v.url === "https://nakata.app/cli-v1/research/ingest")).toBe(true);
			expect(seen.every((v) => v.auth === "Bearer pst_test_device")).toBe(true);

			const again = await uploadResearchPending({ home, fetchImpl });
			expect(again.status).toBe("idle");
			expect(seen).toHaveLength(2);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
});
