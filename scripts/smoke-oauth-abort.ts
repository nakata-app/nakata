#!/usr/bin/env bun
// Smoke: the OAuth provider honors AbortSignal instead of leaving the
// child running and the turn hanging on `await proc.exited`. We assert the two
// cheap, deterministic guarantees without depending on a live CLI login:
//   1. A signal already aborted before the call rejects immediately (no spawn).
//   2. A signal aborted DURING the call rejects promptly (the child is killed),
//      not after the CLI would naturally finish. Skipped if the CLI is absent.

import { OAuthProvider } from "../src/provider/oauth.ts";
import type { CompletionRequest } from "../src/types/core.ts";

let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean) => {
	if (cond) { pass++; console.error(`  ok   ${name}`); }
	else { fail++; console.error(`  FAIL ${name}`); }
};

function req(signal: AbortSignal): CompletionRequest {
	return {
		model: "gpt-5.5",
		systemPrompt: "you are a test",
		messages: [{ type: "user", content: "say hi" }],
		tools: [],
		maxTokens: 32,
		signal,
	};
}

async function main(): Promise<void> {
	const provider = new OAuthProvider("gpt-5.5");

	// 1. Pre-aborted: must reject without spawning the CLI.
	{
		const ac = new AbortController();
		ac.abort();
		const t0 = performance.now();
		let threw = false;
		try {
			await provider.completeSync(req(ac.signal));
		} catch (e) {
			threw = true;
			check(
				"pre-aborted signal rejects with an abort message",
				String(e).toLowerCase().includes("abort"),
			);
		}
		const dt = performance.now() - t0;
		check("pre-aborted rejects", threw);
		check(`pre-aborted rejects fast (<200ms, was ${dt.toFixed(0)}ms)`, dt < 200);
	}

	// 2. Abort mid-flight: kill the child promptly. Only meaningful when the CLI
	//    is installed; otherwise the provider throws "failed"/ENOENT quickly and
	//    we skip the timing assertion.
	if (Bun.which("codex")) {
		const ac = new AbortController();
		const t0 = performance.now();
		// Abort shortly after starting; a live CLI call takes many seconds, so
		// a prompt rejection proves the abort path fired rather than the call
		// completing on its own.
		setTimeout(() => ac.abort(), 150);
		let threw = false;
		try {
			await provider.completeSync(req(ac.signal));
		} catch {
			threw = true;
		}
		const dt = performance.now() - t0;
		check("mid-flight abort rejects", threw);
		check(`mid-flight abort rejects promptly (<5s, was ${dt.toFixed(0)}ms)`, dt < 5000);
	} else {
		console.error("  skip mid-flight abort (CLI binary not installed)");
	}

	console.error(`\nsmoke-oauth-abort: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main().catch((err) => {
	console.error(`[smoke-oauth-abort] FATAL ${err instanceof Error ? err.stack : String(err)}`);
	process.exit(1);
});
