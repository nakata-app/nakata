import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadGatewayConfig } from "./config.ts";

test("gateway-owned defaults follow SVELKA_RUNTIME_HOME", () => {
	const dir = mkdtempSync(join(tmpdir(), "gateway-runtime-home-"));
	const runtime = join(dir, "profile-home");
	const configPath = join(dir, "gateway.json");
	const previous = process.env.SVELKA_RUNTIME_HOME;
	const previousNakata = process.env.NAKATA_RUNTIME_HOME;
	// nakataEnv() prefers NAKATA_RUNTIME_HOME; an ambient value (e.g. from the
	// operator shell) would override the test's SVELKA_RUNTIME_HOME override.
	process.env.SVELKA_RUNTIME_HOME = runtime;
	process.env.NAKATA_RUNTIME_HOME = runtime;
	writeFileSync(
		configPath,
		JSON.stringify({
			channels: {
				whatsappPersonal: {
					profile: "default",
					allowFrom: ["15551234567@s.whatsapp.net"],
				},
			},
		}),
	);
	try {
		const config = loadGatewayConfig(configPath);
		expect(config.statePath).toBe(join(runtime, ".svelka", "gateway", "state.json"));
		expect(config.whatsappPersonal?.authDir).toBe(
			join(runtime, ".svelka", "whatsapp", "default"),
		);
	} finally {
		if (previous === undefined) delete process.env.SVELKA_RUNTIME_HOME;
		else process.env.SVELKA_RUNTIME_HOME = previous;
		if (previousNakata === undefined) delete process.env.NAKATA_RUNTIME_HOME;
		else process.env.NAKATA_RUNTIME_HOME = previousNakata;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("gateway rejects non-object channel sections instead of silently ignoring them", () => {
	const dir = mkdtempSync(join(tmpdir(), "gateway-config-shape-"));
	const configPath = join(dir, "gateway.json");
	writeFileSync(configPath, JSON.stringify({ channels: { api: "public" } }));
	try {
		expect(() => loadGatewayConfig(configPath)).toThrow("channels.api must be an object");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
