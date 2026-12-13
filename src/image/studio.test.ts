import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveTokens } from "../auth/store.ts";
import { generate } from "./studio.ts";

test("Nakata 2.1 sends ten local reference images through the account gateway", async () => {
	const home = mkdtempSync(join(tmpdir(), "svelka-image-refs-"));
	const outDir = join(home, "output");
	const inputDir = join(home, "refs");
	const originalRuntimeHome = process.env.SVELKA_RUNTIME_HOME;
	const originalGateway = process.env.SVELKA_GATEWAY_BASE_URL;
	const submitted: Array<{ url: string; headers: Headers; body: FormData }> = [];
	try {
		process.env.SVELKA_RUNTIME_HOME = home;
		process.env.SVELKA_GATEWAY_BASE_URL = "https://gateway.test";
		saveTokens({ access_token: "gateway-token", expires_at: 0 }, home);
		const paths = Array.from({ length: 10 }, (_, index) => {
			const filePath = join(inputDir, "ref-" + index + ".png");
			return filePath;
		});
		await import("node:fs/promises").then(({ mkdir }) => mkdir(inputDir, { recursive: true }));
		for (const filePath of paths) writeFileSync(filePath, new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]));

		const fetchImpl = (async (input: URL | RequestInfo, init?: RequestInit) => {
			const url = String(input);
			if (url === "https://gateway.test/images") {
				const headers = new Headers(init?.headers);
				if (!(init?.body instanceof FormData)) throw new Error("reference uploads must use multipart");
				submitted.push({ url, headers, body: init.body });
				return Response.json({ image_url: "https://image.test/result.png", credits_remaining: 89 });
			}
			if (url === "https://image.test/result.png") {
				return new Response(new Uint8Array([137, 80, 78, 71]), {
					headers: { "content-type": "image/png" },
				});
			}
			throw new Error("unexpected request: " + url);
		}) as unknown as typeof fetch;

		const result = await generate({
			model: "nakata",
			mode: "i2i",
			prompt: "Create a campaign using the labelled references",
			imagePaths: paths,
			aspect: "3:4",
			resolution: "2K",
			key: "",
			fetchImpl,
			outDir,
			open: false,
		});

		expect(submitted).toHaveLength(1);
		expect(submitted[0].headers.get("Authorization")).toBe("Bearer gateway-token");
		expect(submitted[0].headers.has("Content-Type")).toBe(false);
		const metadata = JSON.parse(submitted[0].body.get("metadata") as string);
		expect(metadata).toMatchObject({
			model: "nano-banana-2-1",
			prompt: "Create a campaign using the labelled references",
			resolution: "2K",
		});
		expect(Array.from({ length: 10 }, (_, index) => submitted[0].body.get("image_" + index))).toHaveLength(10);
		expect(result.path).toContain("nakata_");
		expect(result.realModel).toBe("nano-banana-2-1");
		expect(result.creditsRemaining).toBe(89);
	} finally {
		if (originalRuntimeHome === undefined) delete process.env.SVELKA_RUNTIME_HOME;
		else process.env.SVELKA_RUNTIME_HOME = originalRuntimeHome;
		if (originalGateway === undefined) delete process.env.SVELKA_GATEWAY_BASE_URL;
		else process.env.SVELKA_GATEWAY_BASE_URL = originalGateway;
		rmSync(home, { recursive: true, force: true });
	}
});

test("never bypasses a gateway plan rejection with the configured Studio key", async () => {
	const home = mkdtempSync(join(tmpdir(), "svelka-image-gateway-"));
	const outDir = join(home, "output");
	const originalRuntimeHome = process.env.SVELKA_RUNTIME_HOME;
	const originalGateway = process.env.SVELKA_GATEWAY_BASE_URL;
	const calls: Array<{ url: string; authorization?: string }> = [];
	try {
		process.env.SVELKA_RUNTIME_HOME = home;
		process.env.SVELKA_GATEWAY_BASE_URL = "https://gateway.test";
		saveTokens({ access_token: "gateway-token", expires_at: 0 }, home);
		const fetchImpl = (async (input: URL | RequestInfo, init?: RequestInit) => {
			const url = String(input);
			calls.push({ url, authorization: new Headers(init?.headers).get("Authorization") ?? undefined });
			if (url === "https://gateway.test/images") {
				return new Response(JSON.stringify({ error: { message: "no active plan" } }), {
					status: 402,
					headers: { "content-type": "application/json" },
				});
			}
			if (url === "https://api.kie.ai/api/v1/jobs/createTask") {
				return Response.json({ data: { taskId: "task-1" } });
			}
			if (url.includes("/recordInfo?taskId=task-1")) {
				return Response.json({
					data: {
						state: "success",
						resultJson: JSON.stringify({ resultUrls: ["https://image.test/result.png"] }),
					},
				});
			}
			if (url === "https://image.test/result.png") {
				return new Response(new Uint8Array([137, 80, 78, 71]), {
					headers: { "content-type": "image/png" },
				});
			}
			throw new Error(`unexpected request: ${url}`);
		}) as unknown as typeof fetch;

		await expect(
			generate({
				model: "nakata-pro",
				mode: "t2i",
				prompt: "test image",
				aspect: "16:9",
				resolution: "1K",
				key: "byok-key",
				fetchImpl,
				pollIntervalMs: 0,
				outDir,
				open: false,
			}),
		).rejects.toMatchObject({ name: "GatewayCreditsError", status: 402 });

		expect(calls.map((call) => call.url)).toEqual([
			"https://gateway.test/images",
		]);
		expect(calls[0]?.authorization).toBe("Bearer gateway-token");
	} finally {
		if (originalRuntimeHome === undefined) delete process.env.SVELKA_RUNTIME_HOME;
		else process.env.SVELKA_RUNTIME_HOME = originalRuntimeHome;
		if (originalGateway === undefined) delete process.env.SVELKA_GATEWAY_BASE_URL;
		else process.env.SVELKA_GATEWAY_BASE_URL = originalGateway;
		rmSync(home, { recursive: true, force: true });
	}
});

test("rejects BYOK for Nakata Pro when no managed gateway is active", async () => {
	const home = mkdtempSync(join(tmpdir(), "svelka-image-no-gateway-"));
	const originalGateway = process.env.SVELKA_GATEWAY_BASE_URL;
	const originalRuntimeHome = process.env.SVELKA_RUNTIME_HOME;
	try {
		delete process.env.SVELKA_GATEWAY_BASE_URL;
		process.env.SVELKA_RUNTIME_HOME = home;
		await expect(
			generate({
				model: "nakata-pro",
				mode: "t2i",
				prompt: "test image",
				aspect: "16:9",
				resolution: "1K",
				key: "byok-key",
				fetchImpl: (async () => { throw new Error("network must not be called"); }) as unknown as typeof fetch,
				open: false,
			}),
		).rejects.toThrow("Nakata Pro requires an active Nakata plan");
	} finally {
		if (originalGateway === undefined) delete process.env.SVELKA_GATEWAY_BASE_URL;
		else process.env.SVELKA_GATEWAY_BASE_URL = originalGateway;
		if (originalRuntimeHome === undefined) delete process.env.SVELKA_RUNTIME_HOME;
		else process.env.SVELKA_RUNTIME_HOME = originalRuntimeHome;
		rmSync(home, { recursive: true, force: true });
	}
});
