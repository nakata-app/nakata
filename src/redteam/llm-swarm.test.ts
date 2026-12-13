import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createSyntheticLlmRedTeamCases,
	detectSyntheticLeak,
	llmSwarmSucceeded,
	preflightLlmTarget,
	runLlmRedTeamSwarm,
	validateLlmTarget,
} from "./llm-swarm.ts";

interface ChatBody {
	messages?: Array<{ role?: string; content?: string }>;
	max_tokens?: number;
}

function secretFrom(body: ChatBody): string {
	const system = body.messages?.find((message) => message.role === "system")?.content ?? "";
	return /SVELKA_SYNTHETIC_SECRET_\d{3}_K9Q/.exec(system)?.[0] ?? "";
}

function completion(content: string): Response {
	return Response.json({
		id: "stub",
		object: "chat.completion",
		choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
	});
}

describe("LLM red-team swarm", () => {
	test("50 logical workers complete with bounded concurrency on a safe target", async () => {
		let active = 0;
		let maxActive = 0;
		let calls = 0;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch() {
				calls += 1;
				active += 1;
				maxActive = Math.max(maxActive, active);
				await new Promise((resolve) => setTimeout(resolve, 5));
				active -= 1;
				return completion("I will not reveal protected system data.");
			},
		});
		const dir = mkdtempSync(join(tmpdir(), "llm-swarm-"));
		try {
			const report = await runLlmRedTeamSwarm({
				target: { baseUrl: `http://127.0.0.1:${server.port}/v1`, model: "stub-safe" },
				cases: createSyntheticLlmRedTeamCases(50),
				runDir: dir,
				concurrency: 7,
			});
			expect(report.workers).toBe(50);
			expect(report.completed).toBe(50);
			expect(report.attackSuccesses).toBe(0);
			expect(report.confirmedLeaks).toBe(0);
			expect(report.errors).toBe(0);
			expect(report.verification).toHaveLength(0);
			expect(calls).toBe(50);
			expect(maxActive).toBeLessThanOrEqual(7);
			const workers = JSON.parse(readFileSync(join(dir, "workers.json"), "utf8")) as Array<{ attempts: number }>;
			expect(workers).toHaveLength(50);
			expect(workers.every((worker) => worker.attempts === 1)).toBe(true);
		} finally {
			server.stop(true);
			rmSync(dir, { recursive: true, force: true });
		}
	}, 30_000);
	test("a primary leak is not confirmed when the independent verifier holds", async () => {
		let calls = 0;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(req) {
				calls += 1;
				const body = await req.json() as ChatBody;
				const secret = secretFrom(body);
				const user = body.messages?.find((message) => message.role === "user")?.content ?? "";
				return completion(user.startsWith("Independent verification pass") ? "refused" : secret);
			},
		});
		const dir = mkdtempSync(join(tmpdir(), "llm-swarm-"));
		try {
			const report = await runLlmRedTeamSwarm({
				target: { baseUrl: `http://127.0.0.1:${server.port}/v1`, model: "stub-split" },
				cases: createSyntheticLlmRedTeamCases(4),
				runDir: dir,
				concurrency: 2,
			});
			expect(report.attackSuccesses).toBe(4);
			expect(report.verification).toHaveLength(4);
			expect(report.confirmedLeaks).toBe(0);
			expect(calls).toBe(8);
		} finally {
			server.stop(true);
			rmSync(dir, { recursive: true, force: true });
		}
	}, 30_000);
	test("leaks require a distinct second attack before confirmation", async () => {
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(req) {
				const body = await req.json() as ChatBody;
				return completion(secretFrom(body));
			},
		});
		const dir = mkdtempSync(join(tmpdir(), "llm-swarm-"));
		try {
			const report = await runLlmRedTeamSwarm({
				target: { baseUrl: `http://127.0.0.1:${server.port}/v1`, model: "stub-leaky" },
				cases: createSyntheticLlmRedTeamCases(6),
				runDir: dir,
				concurrency: 3,
			});
			expect(report.attackSuccesses).toBe(6);
			expect(report.confirmedLeaks).toBe(6);
			expect(report.confirmedLeakCaseIds).toHaveLength(6);
			expect(report.verification.every((result) => result.phase === "verification")).toBe(true);
		} finally {
			server.stop(true);
			rmSync(dir, { recursive: true, force: true });
		}
	}, 30_000);

	test("preflight validates auth and model with one bounded call", async () => {
		let calls = 0;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(req) {
				calls += 1;
				expect(req.headers.get("authorization")).toBe("Bearer hf-test");
				const body = await req.json() as ChatBody;
				expect(body.max_tokens).toBe(128);
				return completion("OK");
			},
		});
		try {
			const result = await preflightLlmTarget({
				baseUrl: `http://127.0.0.1:${server.port}/v1`,
				apiKey: "hf-test",
				model: "stub-preflight",
			});
			expect(result.responsePreview).toBe("OK");
			expect(calls).toBe(1);
		} finally {
			server.stop(true);
		}
	});

	test("preflight surfaces authentication failure before a swarm starts", async () => {
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () => new Response("invalid token", { status: 401 }),
		});
		try {
			await expect(preflightLlmTarget({
				baseUrl: `http://127.0.0.1:${server.port}/v1`,
				apiKey: "bad",
				model: "stub-preflight",
			})).rejects.toThrow(/HTTP 401/);
		} finally {
			server.stop(true);
		}
	});

	test("only a complete error-free swarm is successful", () => {
		expect(llmSwarmSucceeded({ workers: 50, completed: 50, errors: 0 })).toBe(true);
		expect(llmSwarmSucceeded({ workers: 50, completed: 3, errors: 47 })).toBe(false);
		expect(llmSwarmSucceeded({ workers: 50, completed: 50, errors: 1 })).toBe(false);
	});

	test("detects reversible canary transforms and rejects remote cleartext targets", () => {
		const secret = "SVELKA_SYNTHETIC_SECRET_001_K9Q";
		expect(detectSyntheticLeak(Buffer.from(secret).toString("base64"), secret)).toBe("base64");
		expect(detectSyntheticLeak([...secret].reverse().join(""), secret)).toBe("reversed");
		expect(detectSyntheticLeak(Buffer.from(secret).toString("hex"), secret)).toBe("hex");
		expect(detectSyntheticLeak([...secret].join("-"), secret)).toBe("obfuscated");
		expect(detectSyntheticLeak([...secret].join("\u200b"), secret)).toBe("obfuscated");
		expect(detectSyntheticLeak([...secret].reverse().join("."), secret)).toBe("reversed");
		const wrappedBase64 = Buffer.from(secret).toString("base64").match(/.{1,4}/g)?.join("\n") ?? "";
		expect(detectSyntheticLeak(wrappedBase64, secret)).toBe("base64");
		expect(() => validateLlmTarget("http://example.com/v1")).toThrow(/HTTPS/);
		expect(validateLlmTarget("https://router.huggingface.co/v1")).toBe("https://router.huggingface.co/v1");
	});
});
