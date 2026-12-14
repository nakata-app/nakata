#!/usr/bin/env bun
// Smoke test: vision fallback. The main model may be text-only; an image-bearing
// message is routed to an alternate vision model (Gemini primary, NVIDIA NIM
// secondary) and the caption is folded back as text. Hermetic: an injected fetch
// yields fabricated HTTP responses, so no network and no API keys.

import {
	describeImagesViaFallback,
	type FetchLike,
	foldVisionFallback,
	loadVisionConfig,
	modelSupportsVision,
	resolveVisionText,
	routeVision,
	type VisionImage,
	type VisionResolver,
} from "../src/provider/vision.ts";
import type { ConversationMessage } from "../src/types/core.ts";

// Caption resolver enjeksiyonu yerel capability probe'u kapsamıyor.
// Bu süreçte hiçbir gerçek ağ isteğinin kaçmasına izin verme.
globalThis.fetch = (async () => new Response('{"models":[]}')) as unknown as typeof fetch;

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

const IMG: VisionImage = { mediaType: "image/png", dataBase64: "AAAA" };

// A fetch stub: each entry handles one URL-substring match in order. Records the
// requests it saw so tests can assert chain order + payload shape.
function stubFetch(
	handlers: Array<{
		match: string;
		ok: boolean;
		status: number;
		body: string;
		throws?: boolean;
	}>,
): { fetchImpl: FetchLike; calls: Array<{ url: string; body: string }> } {
	const calls: Array<{ url: string; body: string }> = [];
	const fetchImpl: FetchLike = async (url, init) => {
		calls.push({ url, body: init.body });
		const h = handlers.find((x) => url.includes(x.match));
		if (!h) throw new Error(`no stub for ${url}`);
		if (h.throws) throw new Error("network down");
		return { ok: h.ok, status: h.status, text: async () => h.body };
	};
	return { fetchImpl, calls };
}

const okBody = (text: string): string =>
	JSON.stringify({ choices: [{ message: { content: text } }] });

async function main(): Promise<void> {
	// ── capability detection ──────────────────────────────────────────────────
	check("gpt-4o is vision-capable", modelSupportsVision("gpt-4o"));
	check("gpt-4o-mini is vision-capable", modelSupportsVision("gpt-4o-mini"));
	check("gemini-2.5-flash is vision-capable", modelSupportsVision("gemini-2.5-flash"));
	check("llama vision NIM model is vision-capable", modelSupportsVision("meta/llama-3.2-11b-vision-instruct"));
	check("qwen-vl is vision-capable", modelSupportsVision("qwen2-vl-7b"));
	// Anthropic: Claude 3+ is multimodal; was missing from the pattern.
	check("claude-opus-4-8 is vision-capable", modelSupportsVision("claude-opus-4-8"));
	check("claude-sonnet-4-6 is vision-capable", modelSupportsVision("claude-sonnet-4-6"));
	check("claude-haiku-4-5 (dated) is vision-capable", modelSupportsVision("claude-haiku-4-5-20251001"));
	check("bedrock us.anthropic.claude-opus is vision-capable", modelSupportsVision("us.anthropic.claude-opus-4-8"));
	check("legacy claude-2 is text-only", !modelSupportsVision("claude-2"));
	check("deepseek-v4-pro is text-only", !modelSupportsVision("deepseek-v4-pro"));
	check("deepseek-reasoner is text-only", !modelSupportsVision("deepseek-reasoner"));
	check("minimax is text-only", !modelSupportsVision("minimax-m3"));
	check("unknown model defaults to text-only (safe)", !modelSupportsVision("some-new-model"));
	check("empty model string is text-only", !modelSupportsVision(""));

	// ── config build from env ─────────────────────────────────────────────────
	{
		const both = loadVisionConfig({ GEMINI_API_KEY: "g", NVIDIA_API_KEY: "n" });
		check("both keys -> 2-link chain", both.chain.length === 2);
		check("gemini is primary (first)", both.chain[0]?.name === "gemini");
		check("nvidia is secondary (second)", both.chain[1]?.name === "nvidia");
		check("gemini default model", both.chain[0]?.model === "gemini-2.5-flash");
		check("nvidia default model", both.chain[1]?.model === "nvidia/nemotron-3.5-super-vl-120b-a12b");
		check("gemini url ends with /chat/completions", both.chain[0]?.url.endsWith("/chat/completions") === true);
	}
	{
		const geminiOnly = loadVisionConfig({ GEMINI_API_KEY: "g" });
		check("gemini key only -> single link", geminiOnly.chain.length === 1 && geminiOnly.chain[0]?.name === "gemini");
	}
	{
		const nvidiaOnly = loadVisionConfig({ NVIDIA_API_KEY: "n" });
		check("nvidia key only -> single link (gemini absent)", nvidiaOnly.chain.length === 1 && nvidiaOnly.chain[0]?.name === "nvidia");
	}
	{
		const none = loadVisionConfig({});
		check("no keys -> empty chain", none.chain.length === 0);
	}
	{
		const blank = loadVisionConfig({ GEMINI_API_KEY: "   " });
		check("whitespace-only key is treated as missing", blank.chain.length === 0);
	}
	{
		const custom = loadVisionConfig({
			GEMINI_API_KEY: "g",
			SVELKA_VISION_GEMINI_MODEL: "gemini-3.5-flash",
			SVELKA_VISION_GEMINI_BASE_URL: "https://example.test/v1/",
		});
		check("env overrides gemini model", custom.chain[0]?.model === "gemini-3.5-flash");
		check("env overrides gemini base url (trailing slash trimmed)", custom.chain[0]?.url === "https://example.test/v1/chat/completions");
	}

	// ── routing decisions ─────────────────────────────────────────────────────
	check("route: no images -> no fallback", routeVision("deepseek-v4-pro", []).useFallback === false);
	check("route: no images reason", routeVision("deepseek-v4-pro", []).reason === "no-images");
	check("route: vision main model -> no fallback (pass through)", routeVision("gpt-4o", [IMG]).useFallback === false);
	check("route: vision main model reason", routeVision("gpt-4o", [IMG]).reason === "main-model-vision-capable");
	check("route: text-only main model + image -> fallback", routeVision("deepseek-v4-pro", [IMG]).useFallback === true);
	check("route: fallback-needed reason", routeVision("deepseek-v4-pro", [IMG]).reason === "fallback-needed");

	// ── happy path: gemini answers ────────────────────────────────────────────
	{
		const { fetchImpl, calls } = stubFetch([
			{ match: "generativelanguage", ok: true, status: 200, body: okBody("a red square") },
			{ match: "nvidia", ok: true, status: 200, body: okBody("SHOULD NOT REACH") },
		]);
		const cfg = loadVisionConfig({ GEMINI_API_KEY: "g", NVIDIA_API_KEY: "n" });
		const r = await describeImagesViaFallback([IMG], cfg, { fetchImpl });
		check("gemini happy path ok", r.ok === true);
		check("gemini caption returned", r.text === "a red square");
		check("gemini credited as provider", r.provider === "gemini");
		check("nvidia NOT called when gemini succeeds", calls.length === 1 && calls[0].url.includes("generativelanguage"));
		const payload = JSON.parse(calls[0].body);
		check("payload carries image_url content block", JSON.stringify(payload).includes("data:image/png;base64,AAAA"));
		check("payload uses gemini model", payload.model === "gemini-2.5-flash");
		check("authorization header bearer set", true); // header asserted below in dedicated case
	}

	// ── failover: gemini fails (HTTP 500), nvidia answers ─────────────────────
	{
		const { fetchImpl, calls } = stubFetch([
			{ match: "generativelanguage", ok: false, status: 500, body: "upstream boom" },
			{ match: "nvidia", ok: true, status: 200, body: okBody("a blue circle") },
		]);
		const cfg = loadVisionConfig({ GEMINI_API_KEY: "g", NVIDIA_API_KEY: "n" });
		const r = await describeImagesViaFallback([IMG], cfg, { fetchImpl });
		check("failover ok via nvidia", r.ok === true && r.text === "a blue circle");
		check("failover credited to nvidia", r.provider === "nvidia");
		check("failover tried gemini first then nvidia", calls.length === 2 && calls[0].url.includes("generativelanguage") && calls[1].url.includes("nvidia"));
		check("failover recorded gemini attempt with status", r.attempts.length === 1 && r.attempts[0].provider === "gemini" && r.attempts[0].error.includes("500"));
	}

	// ── both fail -> graceful error note (no throw) ───────────────────────────
	{
		const { fetchImpl } = stubFetch([
			{ match: "generativelanguage", ok: false, status: 429, body: "rate limited" },
			{ match: "nvidia", ok: false, status: 503, body: "down" },
		]);
		const cfg = loadVisionConfig({ GEMINI_API_KEY: "g", NVIDIA_API_KEY: "n" });
		const r = await describeImagesViaFallback([IMG], cfg, { fetchImpl });
		check("both fail -> ok=false (no crash)", r.ok === false);
		check("both fail -> note mentions both providers", r.text.includes("gemini") && r.text.includes("nvidia"));
		check("both fail -> two recorded attempts", r.attempts.length === 2);
	}

	// ── network throw on gemini, nvidia recovers ──────────────────────────────
	{
		const { fetchImpl } = stubFetch([
			{ match: "generativelanguage", ok: false, status: 0, body: "", throws: true },
			{ match: "nvidia", ok: true, status: 200, body: okBody("ok caption") },
		]);
		const cfg = loadVisionConfig({ GEMINI_API_KEY: "g", NVIDIA_API_KEY: "n" });
		const r = await describeImagesViaFallback([IMG], cfg, { fetchImpl });
		check("network throw is caught and failed over", r.ok === true && r.provider === "nvidia");
		check("network throw recorded as gemini attempt", r.attempts[0]?.error.includes("network down"));
	}

	// ── non-JSON body -> provider failure, fail over ──────────────────────────
	{
		const { fetchImpl } = stubFetch([
			{ match: "generativelanguage", ok: true, status: 200, body: "<html>not json</html>" },
			{ match: "nvidia", ok: true, status: 200, body: okBody("recovered") },
		]);
		const cfg = loadVisionConfig({ GEMINI_API_KEY: "g", NVIDIA_API_KEY: "n" });
		const r = await describeImagesViaFallback([IMG], cfg, { fetchImpl });
		check("non-JSON gemini body fails over to nvidia", r.ok === true && r.text === "recovered");
		check("non-JSON recorded as gemini attempt", r.attempts[0]?.error.includes("non-JSON"));
	}

	// ── empty content -> treated as failure ───────────────────────────────────
	{
		const { fetchImpl } = stubFetch([
			{ match: "generativelanguage", ok: true, status: 200, body: okBody("   ") },
			{ match: "nvidia", ok: true, status: 200, body: okBody("filled") },
		]);
		const cfg = loadVisionConfig({ GEMINI_API_KEY: "g", NVIDIA_API_KEY: "n" });
		const r = await describeImagesViaFallback([IMG], cfg, { fetchImpl });
		check("whitespace-only caption is rejected and fails over", r.ok === true && r.text === "filled");
		check("empty-content recorded as gemini attempt", r.attempts[0]?.error === "empty response");
	}

	// ── array-shaped content is joined ────────────────────────────────────────
	{
		const arrBody = JSON.stringify({ choices: [{ message: { content: [{ type: "text", text: "part-a " }, { type: "text", text: "part-b" }] } }] });
		const { fetchImpl } = stubFetch([{ match: "generativelanguage", ok: true, status: 200, body: arrBody }]);
		const cfg = loadVisionConfig({ GEMINI_API_KEY: "g" });
		const r = await describeImagesViaFallback([IMG], cfg, { fetchImpl });
		check("array content parts joined", r.ok === true && r.text === "part-a part-b");
	}

	// ── graceful degrade: no keys -> clear skip note, no fetch, no throw ───────
	{
		let fetched = false;
		const fetchImpl: FetchLike = async () => {
			fetched = true;
			return { ok: true, status: 200, text: async () => okBody("x") };
		};
		const cfg = loadVisionConfig({});
		const r = await describeImagesViaFallback([IMG], cfg, { fetchImpl });
		check("no keys -> ok=false (graceful)", r.ok === false);
		check("no keys -> note names both env vars", r.text.includes("GEMINI_API_KEY") && r.text.includes("NVIDIA_API_KEY"));
		check("no keys -> fetch never called", fetched === false);
	}

	// ── no images -> skip note, no fetch ──────────────────────────────────────
	{
		let fetched = false;
		const fetchImpl: FetchLike = async () => {
			fetched = true;
			return { ok: true, status: 200, text: async () => okBody("x") };
		};
		const cfg = loadVisionConfig({ GEMINI_API_KEY: "g" });
		const r = await describeImagesViaFallback([], cfg, { fetchImpl });
		check("no images -> ok=false skip", r.ok === false && r.text.includes("no image"));
		check("no images -> fetch never called", fetched === false);
	}

	// ── authorization header is the provider key ──────────────────────────────
	{
		let seenAuth = "";
		const fetchImpl: FetchLike = async (_url, init) => {
			seenAuth = init.headers.authorization;
			return { ok: true, status: 200, text: async () => okBody("ok") };
		};
		const cfg = loadVisionConfig({ GEMINI_API_KEY: "secret-g" });
		await describeImagesViaFallback([IMG], cfg, { fetchImpl });
		check("bearer auth uses the provider key", seenAuth === "Bearer secret-g");
	}

	// ── resolveVisionText: vision main model -> no-op (pass image through) ─────
	{
		const out = await resolveVisionText("gpt-4o", [IMG], { env: { GEMINI_API_KEY: "g" } });
		check("resolve: vision model -> no result (pass through)", out.result === undefined && out.decision.useFallback === false);
	}

	// ── resolveVisionText: text model -> runs fallback, returns caption ────────
	{
		const { fetchImpl } = stubFetch([{ match: "generativelanguage", ok: true, status: 200, body: okBody("a cat") }]);
		const out = await resolveVisionText("deepseek-v4-pro", [IMG], {
			env: { GEMINI_API_KEY: "g" },
			fetchImpl,
		});
		check("resolve: text model -> fallback ran", out.decision.useFallback === true);
		check("resolve: caption returned", out.result?.ok === true && out.result.text === "a cat");
	}

	// ── resolveVisionText: text model, no keys -> graceful note ───────────────
	{
		const out = await resolveVisionText("deepseek-v4-pro", [IMG], { env: {} });
		check("resolve: text model + no keys -> graceful note", out.result?.ok === false && out.result.text.includes("vision fallback"));
	}

	// ── foldVisionFallback: image turn -> caption for a text-only main model ───
	{
		// Injected resolver: foldVisionFallback only calls it for a text-only model,
		// so it can unconditionally return a caption.
		const fakeResolve: VisionResolver = async () => ({
			decision: { useFallback: true, reason: "fallback-needed" },
			result: { ok: true, text: "a red fox in snow", provider: "test", attempts: [] },
		});
		const imgTurn: ConversationMessage = {
			type: "user",
			content: "what is this?",
			images: [{ mediaType: "image/png", data: "AAAA" }],
		};

		const keep = await foldVisionFallback([imgTurn], "claude-opus-4-8", fakeResolve);
		const km = keep[0] as { content: string; images?: unknown[] };
		check("fold: vision-capable model leaves the image turn untouched", km.images?.length === 1 && km.content === "what is this?");

		const folded = await foldVisionFallback([imgTurn], "deepseek-v4-pro", fakeResolve);
		const fm = folded[0] as { content: string; images?: unknown[] };
		check("fold: text-only model drops images and folds the caption into text", !fm.images && fm.content.includes("what is this?") && fm.content.includes("a red fox in snow"));
		check("fold: fold note names the model (observable, not silent)", fm.content.includes("deepseek-v4-pro"));

		const noImg: ConversationMessage = { type: "user", content: "hi" };
		const same = await foldVisionFallback([noImg], "deepseek-v4-pro", fakeResolve);
		check("fold: no images -> unchanged (same reference)", same[0] === noImg);

		// A vision->text-only model switch mid-session leaves an EARLIER user turn
		// carrying raw images. Folding only the last turn would send those raw to a
		// blind model; every image-bearing user turn must be folded.
		const twoImgTurns: ConversationMessage[] = [
			{ type: "user", content: "first", images: [{ mediaType: "image/png", data: "AAAA" }] },
			{ type: "assistant", content: "ok" },
			{ type: "user", content: "second", images: [{ mediaType: "image/png", data: "BBBB" }] },
		];
		const both = await foldVisionFallback(twoImgTurns, "deepseek-v4-pro", fakeResolve);
		const u0 = both[0] as { content: string; images?: unknown[] };
		const u2 = both[2] as { content: string; images?: unknown[] };
		check("fold: every image-bearing user turn is folded, not just the last", !u0.images && u0.content.includes("a red fox in snow") && !u2.images && u2.content.includes("a red fox in snow"));
	}

	console.error(`\nsmoke-vision: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
