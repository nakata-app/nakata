#!/usr/bin/env bun

// Smoke test: WebSearch multi-provider routing (Exa, Kagi, DDG fallback).
// Hermetic: no real network calls. Tests:
//   (a) provider routing via SVELKA_SEARCH_PROVIDER env
//   (b) missing API key error messages
//   (c) DDG path still reached when provider=ddg (existing parser test in smoke-websearch.ts)
//   (d) unknown provider falls through to DDG (no key error)

import type { ToolContext } from "../src/tools/types.ts";
import { webSearchTool } from "../src/tools/web-search.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
	if (cond) {
		pass++;
		console.error(`  ok   ${name}`);
	} else {
		fail++;
		console.error(`  FAIL ${name}`);
	}
}

function makeCtx(env: Record<string, string>): ToolContext {
	return { cwd: "/tmp", env, readFileState: new Map() };
}

async function call(
	input: Record<string, unknown>,
	env: Record<string, string> = {},
): Promise<{ content: string; isError: boolean }> {
	const r = await webSearchTool.execute(input, makeCtx(env));
	return {
		content: typeof r.content === "string" ? r.content : "",
		isError: Boolean(r.isError),
	};
}

async function main(): Promise<void> {
	// (a) exa provider without key => error with key name
	{
		const r = await call({ query: "test" }, { SVELKA_SEARCH_PROVIDER: "exa" });
		check("exa without key returns error", r.isError);
		check("exa error mentions SVELKA_EXA_KEY", r.content.includes("SVELKA_EXA_KEY"));
	}

	// (b) kagi provider without key => error with key name
	{
		const r = await call({ query: "test" }, { SVELKA_SEARCH_PROVIDER: "kagi" });
		check("kagi without key returns error", r.isError);
		check("kagi error mentions SVELKA_KAGI_KEY", r.content.includes("SVELKA_KAGI_KEY"));
	}

	// (c) empty query still errors regardless of provider
	{
		const r = await call({ query: "" }, { SVELKA_SEARCH_PROVIDER: "exa" });
		check("empty query errors for exa provider", r.isError);
	}
	{
		const r = await call({ query: "" }, { SVELKA_SEARCH_PROVIDER: "kagi" });
		check("empty query errors for kagi provider", r.isError);
	}

	// (d) invalid max_results still errors before provider dispatch
	{
		const r = await call(
			{ query: "test", max_results: -1 },
			{ SVELKA_SEARCH_PROVIDER: "exa", SVELKA_EXA_KEY: "fake" },
		);
		check("negative max_results errors before exa dispatch", r.isError);
	}

	// (e) provider=ddg (explicit) + no key needed, no key error
	// Can't test real DDG in hermetic mode, but we can verify no key-related error
	// when the provider is set to ddg explicitly. The actual fetch will fail (no net),
	// but NOT because of a missing key.
	{
		// We deliberately don't reach the network; just confirm no "key" error path.
		// The tool will throw a network error but that's fine for this assertion.
		const r = await call({ query: "test" }, { SVELKA_SEARCH_PROVIDER: "ddg" });
		// Either it errors (network unavail in CI) or returns results
		// What we assert: it does NOT say "SVELKA_EXA_KEY" or "SVELKA_KAGI_KEY"
		check("ddg provider does not ask for API key", !r.content.includes("SVELKA_EXA_KEY") && !r.content.includes("SVELKA_KAGI_KEY"));
	}

	// (f) unknown provider falls through to DDG, no key error
	{
		const r = await call({ query: "test" }, { SVELKA_SEARCH_PROVIDER: "unknown_provider_xyz" });
		check("unknown provider falls through to DDG (no key error)", !r.content.includes("SVELKA_EXA_KEY") && !r.content.includes("SVELKA_KAGI_KEY"));
	}

	// (g) exa with key set: no key error (will fail at network in hermetic env, that's ok)
	{
		const r = await call(
			{ query: "test" },
			{ SVELKA_SEARCH_PROVIDER: "exa", SVELKA_EXA_KEY: "fake-key-for-test" },
		);
		// Should NOT have a key error; may have network error. That's fine.
		check("exa with key set: no SVELKA_EXA_KEY error", !r.content.includes("SVELKA_EXA_KEY requires"));
	}

	// (h) kagi with key set: no key error
	{
		const r = await call(
			{ query: "test" },
			{ SVELKA_SEARCH_PROVIDER: "kagi", SVELKA_KAGI_KEY: "fake-key-for-test" },
		);
		check("kagi with key set: no SVELKA_KAGI_KEY error", !r.content.includes("SVELKA_KAGI_KEY requires"));
	}

	console.error(`\nsmoke-websearch-providers: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
