// End-to-end smoke for the gateway repoint (the sellable core): a stored OAuth
// token is used as the Bearer key and inference is routed through the configured
// gateway. Uses an inline mock OpenAI-compatible SSE endpoint (no network).
// Verifies the FULL path: saveTokens → resolveProviderConfig (gateway mode) →
// provider → request hits the gateway with the stored token as Bearer → stream.
//
// NOTE: os.homedir() ignores $HOME under Bun, so token storage uses runtimeHome()
// (SVELKA_RUNTIME_HOME when set, else the real home). We only run when the token
// store is ABSENT (no real token to clobber) and always clear the test token in
// finally, so the real auth.json is never touched under either home.

import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { join } from "node:path";
import { runtimeHome } from "../src/profile/runtime.ts";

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

function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const s = createNetServer();
		s.on("error", reject);
		s.listen(0, "127.0.0.1", () => {
			const a = s.address();
			resolve(typeof a === "object" && a ? a.port : 0);
			s.close();
		});
	});
}

async function main(): Promise<void> {
	const realAuth = join(runtimeHome(), ".svelka", "auth.json");
	if (existsSync(realAuth)) {
		console.error(
			"smoke-gateway: SKIPPED (a real ~/.svelka/auth.json exists; not clobbering it)",
		);
		process.exit(0);
	}

	const port = await freePort();
	let seenAuth = "";
	const srv = createServer((req, res) => {
		// AnthropicProvider POSTs to `${baseUrl}/v1/messages`; the gateway base URL
		// already ends in /v1, so the full wire path is /v1/v1/messages. Match the
		// trailing /v1/messages.
		if (req.method === "POST" && (req.url ?? "").endsWith("/v1/messages")) {
			seenAuth = String(req.headers.authorization ?? "");
			req.on("data", () => {});
			req.on("end", () => {
				res.writeHead(200, { "Content-Type": "text/event-stream" });
				const ev = (obj: object) => `data: ${JSON.stringify(obj)}\n\n`;
				res.write(
					ev({
						type: "message_start",
						message: { usage: { input_tokens: 5 } },
					}),
				);
				res.write(
					ev({
						type: "content_block_start",
						index: 0,
						content_block: { type: "text", text: "" },
					}),
				);
				res.write(
					ev({
						type: "content_block_delta",
						index: 0,
						delta: { type: "text_delta", text: "GW" },
					}),
				);
				res.write(
					ev({
						type: "content_block_delta",
						index: 0,
						delta: { type: "text_delta", text: "-OK" },
					}),
				);
				res.write(ev({ type: "content_block_stop", index: 0 }));
				res.write(
					ev({
						type: "message_delta",
						delta: { stop_reason: "end_turn" },
						usage: { output_tokens: 2 },
					}),
				);
				res.write(ev({ type: "message_stop" }));
				res.end();
			});
			return;
		}
		res.writeHead(404);
		res.end();
	});
	await new Promise<void>((r) => srv.listen(port, "127.0.0.1", () => r()));

	const { saveTokens, clearTokens } = await import("../src/auth/store.ts");
	const { resolveProviderConfig, createProvider } =
		await import("../src/provider/index.ts");

	let savedProvider: string | undefined;
	try {
		delete process.env.SVELKA_PROVIDER_KEY; // ensure the stored-token branch runs
		// A global SVELKA_PROVIDER override (e.g. =deepseek) would hijack the model
		// routing below; the suite pins provider by model id, so clear it.
		savedProvider = process.env.SVELKA_PROVIDER;
		delete process.env.SVELKA_PROVIDER;
		process.env.SVELKA_GATEWAY_BASE_URL = `http://127.0.0.1:${port}/v1`;
		saveTokens({ access_token: "TEST_GATEWAY_TOKEN_DO_NOT_USE_IN_PRODUCTION", expires_at: 0 });

		// Only the anthropic + deepseek providers route through the gateway
		// (resolveBaseUrl). A GLM model must bypass it and use its own z.ai route.
		const cfg = resolveProviderConfig("claude-opus-5");
		check(
			"gateway mode: apiKey is the stored token",
			cfg.apiKey === "TEST_GATEWAY_TOKEN_DO_NOT_USE_IN_PRODUCTION",
		);
		check(
			"gateway mode: baseUrl is the gateway",
			cfg.baseUrl === `http://127.0.0.1:${port}/v1`,
		);

		const provider = createProvider(cfg);
		let text = "";
		let done = false;
		for await (const ev of provider.complete({
			model: "claude-opus-5",
			systemPrompt: "",
			messages: [{ type: "user", content: "hi" }],
			tools: [],
			maxTokens: 16,
		})) {
			if (ev.type === "text" && ev.content) text += ev.content;
			if (ev.type === "done") done = true;
		}
		check(
			"request reached gateway with the stored Bearer token",
			seenAuth === "Bearer TEST_GATEWAY_TOKEN_DO_NOT_USE_IN_PRODUCTION",
		);
		check("inference streamed through the gateway", text === "GW-OK");
		check("stream completed", done);

		// A GLM model (not anthropic/deepseek) bypasses the gateway and uses its
		// own provider.
		const native = resolveProviderConfig("glm-4.5");
		check(
			"non-gateway model bypasses the gateway baseUrl",
			native.baseUrl !== `http://127.0.0.1:${port}/v1`,
		);
		check(
			"non-gateway model does not use the stored token",
			native.apiKey !== "TEST_GATEWAY_TOKEN_DO_NOT_USE_IN_PRODUCTION",
		);
	} finally {
		srv.close();
		clearTokens();
		delete process.env.SVELKA_GATEWAY_BASE_URL;
		if (savedProvider === undefined) delete process.env.SVELKA_PROVIDER;
		else process.env.SVELKA_PROVIDER = savedProvider;
	}

	console.error(`\nsmoke-gateway: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => {
	console.error("smoke-gateway crashed:", e);
	process.exit(1);
});
