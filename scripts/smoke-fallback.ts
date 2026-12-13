#!/usr/bin/env bun
// Smoke test: multi-provider fallback.
// Two layers: (1) withFallback streaming-safety, the load-bearing rule is that a
// provider switch is allowed ONLY before any content has streamed; once text is
// out, a later failure must pass through (never splice two providers' output).
// (2) resolveFallbackConfigs env parsing + the drop rules. No network: providers
// are deterministic local fakes.

import { withFallback } from "../src/agent/fallback.ts";
import { resolveFallbackConfigs } from "../src/provider/index.ts";
import type { LLMProvider } from "../src/provider/provider.ts";
import type { CompletionEvent, CompletionRequest } from "../src/types/core.ts";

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

// Build a fake provider from a scripted list of events (or a throw / empty).
function fake(
	label: string,
	opts: {
		events?: CompletionEvent[];
		throwError?: string;
		sync?: string;
		syncThrow?: string;
		onComplete?: () => void;
		onRequest?: (model: string) => void;
	},
): LLMProvider {
	return {
		type: "deepseek",
		model: label,
		async *complete(request): AsyncGenerator<CompletionEvent> {
			opts.onComplete?.();
			opts.onRequest?.(request.model);
			if (opts.throwError) throw new Error(opts.throwError);
			for (const ev of opts.events ?? []) yield ev;
		},
		async completeSync(request): Promise<string> {
			opts.onRequest?.(request.model);
			if (opts.syncThrow) throw new Error(opts.syncThrow);
			return opts.sync ?? "";
		},
		async healthCheck() {
			return true;
		},
		async listModels() {
			return [label];
		},
	};
}

const REQ: CompletionRequest = {
	model: "x",
	systemPrompt: "",
	messages: [{ type: "user", content: "hi" }],
} as CompletionRequest;

async function drain(p: LLMProvider): Promise<CompletionEvent[]> {
	const out: CompletionEvent[] = [];
	for await (const ev of p.complete(REQ)) out.push(ev);
	return out;
}

async function main(): Promise<void> {
	// ── Layer 1: withFallback streaming-safety ────────────────────────────────
	// single-element chain returns the SAME provider (no wrapping, no behaviour change)
	{
		const only = fake("solo", { events: [{ type: "done" }] });
		check(
			"single provider chain returns the provider unchanged",
			withFallback([only]) === only,
		);
	}

	// primary clean-fails (error before any content) -> falls through to fallback
	{
		let fbRan = false;
		const primary = fake("p", {
			events: [{ type: "error", error: "boom", retryable: true }],
		});
		const fb = fake("f", {
			events: [{ type: "text", content: "FROM_FALLBACK" }, { type: "done" }],
			onComplete: () => {
				fbRan = true;
			},
		});
		const evs = await drain(withFallback([primary, fb]));
		check("clean primary failure advances to fallback", fbRan);
		check(
			"fallback output is surfaced",
			evs.some((e) => e.type === "text" && e.content === "FROM_FALLBACK"),
		);
		check(
			"no error leaked from the recovered primary",
			!evs.some((e) => e.type === "error"),
		);
	}

	// A cross-provider fallback must receive its own configured model. Passing the
	// primary request model to every provider sends e.g. an OpenRouter slug to
	// Ollama and masks the primary error with a bogus Ollama 404/429.
	{
		let fallbackRequestModel = "";
		const primary = fake("PRIMARY_MODEL", {
			events: [{ type: "error", error: "primary failed", retryable: true }],
		});
		const fb = fake("FALLBACK_MODEL", {
			events: [{ type: "done" }],
			onRequest: (model) => {
				fallbackRequestModel = model;
			},
		});
		await drain(withFallback([primary, fb]));
		check(
			"cross-provider fallback receives its own model id",
			fallbackRequestModel === "FALLBACK_MODEL",
		);
	}

	// primary streams content THEN errors -> NO switch (streaming safety), error passes through
	{
		let fbRan = false;
		const primary = fake("p", {
			events: [
				{ type: "text", content: "PARTIAL" },
				{ type: "error", error: "late", retryable: true },
			],
		});
		const fb = fake("f", {
			events: [
				{ type: "text", content: "SHOULD_NOT_APPEAR" },
				{ type: "done" },
			],
			onComplete: () => {
				fbRan = true;
			},
		});
		const evs = await drain(withFallback([primary, fb]));
		check("post-content failure does NOT switch providers", !fbRan);
		check(
			"partial content from primary is kept",
			evs.some((e) => e.type === "text" && e.content === "PARTIAL"),
		);
		check(
			"primary's late error passes through",
			evs.some((e) => e.type === "error"),
		);
		check(
			"fallback output never spliced in",
			!evs.some((e) => e.type === "text" && e.content === "SHOULD_NOT_APPEAR"),
		);
	}

	// primary succeeds -> fallback never runs
	{
		let fbRan = false;
		const primary = fake("p", {
			events: [{ type: "text", content: "OK" }, { type: "done" }],
		});
		const fb = fake("f", {
			events: [{ type: "done" }],
			onComplete: () => {
				fbRan = true;
			},
		});
		await drain(withFallback([primary, fb]));
		check("successful primary never invokes the fallback", !fbRan);
	}

	// all providers clean-fail -> the EARLIEST error leads and the full chain is
	// kept, so a later unrelated error cannot hide the root cause
	{
		const p1 = fake("p1", {
			events: [{ type: "error", error: "e1", retryable: true }],
		});
		const p2 = fake("p2", {
			events: [{ type: "error", error: "e2-LAST", retryable: false }],
		});
		const evs = await drain(withFallback([p1, p2]));
		const err = evs.find((e) => e.type === "error");
		check(
			"all-failed leads with the first provider's error and keeps the chain",
			err?.error === "e1 (fallback chain: e1; e2-LAST)",
		);
	}

	// an exhausted chain forces retryable=false so an outer withRetry does not
	// re-drive the WHOLE chain (every provider already had its turn)
	{
		const p1 = fake("p1", {
			events: [{ type: "error", error: "e1", retryable: true }],
		});
		const p2 = fake("p2", {
			events: [{ type: "error", error: "e2", retryable: true }],
		});
		const evs = await drain(withFallback([p1, p2]));
		const err = evs.find((e) => e.type === "error");
		check(
			"exhausted chain forces retryable=false (no outer re-drive)",
			err?.retryable === false,
		);
	}

	// an aborted request stops the chain instead of quietly trying every fallback
	{
		const ac = new AbortController();
		ac.abort();
		let p2ran = false;
		const chain = withFallback([
			fake("p1", { events: [{ type: "error", error: "e1", retryable: true }] }),
			fake("p2", {
				events: [{ type: "done" }],
				onComplete: () => {
					p2ran = true;
				},
			}),
		]);
		const out: CompletionEvent[] = [];
		for await (const ev of chain.complete({ ...REQ, signal: ac.signal }))
			out.push(ev);
		check("aborted chain does NOT try the next provider", !p2ran);
		check(
			"aborted chain yields a non-retryable error",
			out.some((e) => e.type === "error" && e.retryable === false),
		);
	}

	// primary throws cleanly (no content) -> falls through
	{
		let fbRan = false;
		const primary = fake("p", { throwError: "exploded" });
		const fb = fake("f", {
			events: [{ type: "text", content: "RECOVERED" }, { type: "done" }],
			onComplete: () => {
				fbRan = true;
			},
		});
		const evs = await drain(withFallback([primary, fb]));
		check(
			"a thrown primary (no content) falls through to fallback",
			fbRan && evs.some((e) => e.type === "text" && e.content === "RECOVERED"),
		);
	}

	// empty stream (no events at all) is a clean failure -> falls through
	{
		let fbRan = false;
		const primary = fake("p", { events: [] });
		const fb = fake("f", {
			events: [{ type: "text", content: "AFTER_EMPTY" }, { type: "done" }],
			onComplete: () => {
				fbRan = true;
			},
		});
		const evs = await drain(withFallback([primary, fb]));
		check(
			"an empty primary stream falls through (not a silent success)",
			fbRan &&
				evs.some((e) => e.type === "text" && e.content === "AFTER_EMPTY"),
		);
	}

	// identity reflects the primary
	{
		const primary = fake("PRIMARY_MODEL", { events: [{ type: "done" }] });
		const fb = fake("FB_MODEL", { events: [{ type: "done" }] });
		const chain = withFallback([primary, fb]);
		check("chain.model reflects the primary", chain.model === "PRIMARY_MODEL");
	}

	// completeSync: primary throws -> fallback's sync result is returned
	{
		let fallbackRequestModel = "";
		const primary = fake("p", { syncThrow: "sync-boom" });
		const fb = fake("f", {
			sync: "SYNC_FROM_FB",
			onRequest: (model) => {
				fallbackRequestModel = model;
			},
		});
		const r = await withFallback([primary, fb]).completeSync(REQ);
		check("completeSync falls through to the fallback", r === "SYNC_FROM_FB");
		check(
			"completeSync fallback receives its own model id",
			fallbackRequestModel === "f",
		);
	}

	// ── Layer 2: resolveFallbackConfigs env parsing + drop rules ───────────────
	const ENV_KEYS = [
		"SVELKA_FALLBACK_MODELS",
		"DEEPSEEK_API_KEY",
		"MINIMAX_API_KEY",
		"ZAI_API_KEY",
		"GLM_API_KEY",
		"SVELKA_GATEWAY_BASE_URL",
		"SVELKA_PROVIDER",
	];
	const saved: Record<string, string | undefined> = {};
	for (const k of ENV_KEYS) saved[k] = process.env[k];
	const reset = () => {
		for (const k of ENV_KEYS) delete process.env[k];
	};

	try {
		reset();
		check(
			"no SVELKA_FALLBACK_MODELS -> empty chain",
			resolveFallbackConfigs("deepseek-v4-pro").length === 0,
		);

		reset();
		process.env.SVELKA_FALLBACK_MODELS = "MiniMax-M2,deepseek-v4-flash";
		process.env.MINIMAX_API_KEY = "mkey";
		process.env.DEEPSEEK_API_KEY = "dkey";
		const cfgs = resolveFallbackConfigs("deepseek-v4-pro");
		check("two keyed fallbacks resolve", cfgs.length === 2);
		check(
			"provider type detected per-model (MiniMax-M2 -> minimax)",
			cfgs[0].type === "minimax",
		);
		check(
			"provider type detected per-model (deepseek-* -> deepseek)",
			cfgs[1].type === "deepseek",
		);

		reset();
		process.env.SVELKA_FALLBACK_MODELS = "deepseek-v4-pro,deepseek-v4-flash";
		process.env.DEEPSEEK_API_KEY = "dkey";
		const cfgs2 = resolveFallbackConfigs("deepseek-v4-pro");
		check(
			"the primary model is dropped from its own fallback chain",
			cfgs2.every((c) => c.model !== "deepseek-v4-pro"),
		);
		check(
			"non-primary keyed model is kept",
			cfgs2.some((c) => c.model === "deepseek-v4-flash"),
		);

		reset();
		process.env.SVELKA_FALLBACK_MODELS = "deepseek-v4-flash,deepseek-v4-flash";
		process.env.DEEPSEEK_API_KEY = "dkey";
		check(
			"duplicate fallback entries are de-duped",
			resolveFallbackConfigs("x").length === 1,
		);

		reset();
		process.env.SVELKA_FALLBACK_MODELS = "glm-5";
		// no ZAI/GLM key set, no gateway -> unreachable, must be dropped
		check(
			"a fallback with no usable API key is dropped",
			resolveFallbackConfigs("deepseek-v4-pro").length === 0,
		);

		reset();
		process.env.SVELKA_FALLBACK_MODELS = "glm-5";
		process.env.SVELKA_GATEWAY_BASE_URL = "https://gw.example";
		check(
			"in gateway mode a keyless NON-anthropic fallback is still dropped",
			resolveFallbackConfigs("deepseek-v4-pro").length === 0,
		);

		reset();
		process.env.SVELKA_FALLBACK_MODELS = "claude-sonnet-5";
		process.env.SVELKA_GATEWAY_BASE_URL = "https://gw.example";
		check(
			"in gateway mode a keyless anthropic fallback is kept (token supplies auth)",
			resolveFallbackConfigs("deepseek-v4-pro").length === 1,
		);
	} finally {
		for (const k of ENV_KEYS) {
			if (saved[k] === undefined) delete process.env[k];
			else process.env[k] = saved[k];
		}
	}

	console.error(`\nsmoke-fallback: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main().catch((err) => {
	console.error(
		`[smoke-fallback] FATAL ${err instanceof Error ? err.stack : String(err)}`,
	);
	process.exit(1);
});
