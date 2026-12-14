#!/usr/bin/env bun
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withCredentialPool } from "../src/provider/credential-pool.ts";
import { resolveApiKeys } from "../src/provider/index.ts";
import type { LLMProvider } from "../src/provider/provider.ts";
import type { CompletionEvent, CompletionRequest } from "../src/types/core.ts";

let pass = 0;
let fail = 0;
function check(name: string, condition: boolean): void {
	if (condition) { pass++; console.error(`  ok   ${name}`); }
	else { fail++; console.error(`  FAIL ${name}`); }
}

const calls: string[] = [];
function fake(name: string, events: CompletionEvent[]): LLMProvider {
	return {
		type: "deepseek",
		model: "m",
		async *complete() { calls.push(name); for (const event of events) yield event; },
		async completeSync() { calls.push(name); return name; },
		async healthCheck() { return true; },
		async listModels() { return ["m"]; },
	};
}
const req: CompletionRequest = {
	model: "m",
	systemPrompt: "",
	messages: [],
	tools: [],
	maxTokens: 100,
};
async function drain(provider: LLMProvider): Promise<CompletionEvent[]> {
	const out: CompletionEvent[] = [];
	for await (const event of provider.complete(req)) out.push(event);
	return out;
}

async function main(): Promise<void> {
	const ok = (name: string) => fake(name, [{ type: "text", content: name }, { type: "done" }]);
	{
		calls.length = 0;
		const pool = withCredentialPool([ok("k1"), ok("k2")]);
		await drain(pool);
		await drain(pool);
		// Priority order, not round-robin (d8f02eb3): the primary key must start
		// every request; the reserve only answers when the primary fails cleanly.
		check("priority pool starts every request with the primary credential", calls.join(",") === "k1,k1");
	}
	{
		calls.length = 0;
		const pool = withCredentialPool([
			fake("bad", [{ type: "error", error: "429", retryable: true }]),
			ok("good"),
		]);
		const events = await drain(pool);
		check("clean credential failure advances inside the pool", calls.join(",") === "bad,good");
		check("recovered credential error is hidden", !events.some((e) => e.type === "error"));
	}
	{
		calls.length = 0;
		const pool = withCredentialPool([
			fake("tool", [
				{ type: "tool_call", toolCall: { id: "1", name: "Read", input: {} } } as CompletionEvent,
				{ type: "error", error: "late", retryable: true },
			]),
			ok("must-not-run"),
		]);
		const events = await drain(pool);
		check("tool call commits the credential; no replay on another key", calls.join(",") === "tool");
		check("post-tool error is surfaced", events.some((e) => e.type === "error"));
	}
	{
		const saved = process.env.DEEPSEEK_API_KEYS;
		const savedOne = process.env.DEEPSEEK_API_KEY;
		const savedGateway = process.env.SVELKA_GATEWAY_BASE_URL;
		const savedRuntimeHome = process.env.SVELKA_RUNTIME_HOME;
		// Hermetic runtime home: the host's real ~/.svelka may hold a gateway
		// stamp or stored BYOK keys; resolveApiKeys must see none of them here.
		const home = mkdtempSync(join(realpathSync(tmpdir()), "svelka-cred-pool-"));
		try {
			delete process.env.SVELKA_PROFILE;
			process.env.SVELKA_RUNTIME_HOME = home;
			delete process.env.SVELKA_GATEWAY_BASE_URL;
			process.env.DEEPSEEK_API_KEYS = " key-a, key-b,key-a ";
			process.env.DEEPSEEK_API_KEY = "key-c";
			check("provider key pool is trimmed and deduplicated", resolveApiKeys("deepseek").join(",") === "key-a,key-b,key-c");
		} finally {
			rmSync(home, { recursive: true, force: true });
			if (saved === undefined) delete process.env.DEEPSEEK_API_KEYS; else process.env.DEEPSEEK_API_KEYS = saved;
			if (savedOne === undefined) delete process.env.DEEPSEEK_API_KEY; else process.env.DEEPSEEK_API_KEY = savedOne;
			if (savedGateway === undefined) delete process.env.SVELKA_GATEWAY_BASE_URL; else process.env.SVELKA_GATEWAY_BASE_URL = savedGateway;
			if (savedRuntimeHome === undefined) delete process.env.SVELKA_RUNTIME_HOME; else process.env.SVELKA_RUNTIME_HOME = savedRuntimeHome;
		}
	}
	console.error(`\nsmoke-credential-pool: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}
main().catch((err) => { console.error(err); process.exit(1); });
