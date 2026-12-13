import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGatewayHandler } from "./channels.ts";
import { loadGatewayConfig } from "./config.ts";
import type { GatewayCore } from "./core.ts";
import type { GatewayConfig } from "./types.ts";

test("Telegram webhook config requires allowFrom unless public mode is explicit", () => {
	const dir = mkdtempSync(join(tmpdir(), "telegram-webhook-config-"));
	const path = join(dir, "gateway.json");
	try {
		writeFileSync(
			path,
			JSON.stringify({
				channels: {
					telegram: {
						profile: "default",
						secretTokenEnv: "TG_SECRET",
						botTokenEnv: "TG_BOT",
					},
				},
			}),
		);
		expect(() => loadGatewayConfig(path)).toThrow("channels.telegram.allowFrom is required");
		writeFileSync(
			path,
			JSON.stringify({
				channels: {
					telegram: {
						profile: "default",
						secretTokenEnv: "TG_SECRET",
						botTokenEnv: "TG_BOT",
						public: true,
					},
				},
			}),
		);
		expect(loadGatewayConfig(path).telegram?.allowPublic).toBe(true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Telegram webhook ignores a signed update from a non-allowlisted sender", async () => {
	let calls = 0;
	const core = {
		handle: async () => {
			calls++;
			return {
				ok: true,
				result: "ok",
				sessionId: "s",
				profile: "default",
				cached: false,
			};
		},
	} as unknown as GatewayCore;
	const config: GatewayConfig = {
		host: "127.0.0.1",
		port: 0,
		statePath: "/tmp/unused",
		maxBodyBytes: 100_000,
		timeoutMs: 1000,
		telegram: {
			profile: "default",
			secretTokenEnv: "TG_SECRET",
			botTokenEnv: "TG_BOT",
			allowFrom: ["42"],
			allowPublic: false,
		},
	};
	const handler = createGatewayHandler(core, config, {
		env: { TG_SECRET: "secret", TG_BOT: "bot" },
	});
	const response = await handler(
		new Request("http://localhost/webhooks/telegram", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-telegram-bot-api-secret-token": "secret",
			},
			body: JSON.stringify({
				update_id: 1,
				message: { text: "hello", chat: { id: 99 }, from: { id: 99 } },
			}),
		}),
	);
	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ accepted: false, ignored: true });
	expect(calls).toBe(0);
});
