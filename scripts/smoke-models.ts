// Smoke tests for /models command: no network, no provider key required.
// Checks registration, static listing (no --check), em-dash absence, and
// that --check skips providers with missing keys (key missing path, no network).

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatchCommand } from "../src/commands/dispatch.ts";
import { buildCommandRegistry } from "../src/commands/index.ts";
import type { CommandContext } from "../src/commands/types.ts";
import { detectProviderType } from "../src/provider/index.ts";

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

function makeCtx(reg: ReturnType<typeof buildCommandRegistry>): CommandContext {
	return {
		cwd: "/tmp",
		sessionId: "smoke-models",
		sessionPath: "/tmp/smoke-models.jsonl",
		model: "deepseek-v4-pro",
		settings: {},
		toolNames: [],
		commands: reg.infos(),
	};
}

async function main(): Promise<void> {
	const home = mkdtempSync(join(tmpdir(), "svelka-models-check-"));
	// Strip all provider keys from env for this test.
	const saved: Record<string, string | undefined> = {};
	// Include plural pools too. Leaving e.g. OPENAI_API_KEYS or NVIDIA_API_KEYS
	// behind turns this deterministic smoke into a real paid network probe.
	const keyVars = [
		...Object.keys(process.env).filter((name) =>
			/(?:_API_KEYS?|_API_TOKENS?)$/.test(name),
		),
		"SVELKA_PROVIDER_KEY",
		"SVELKA_PROVIDER_KEYS",
		"SVELKA_PROFILE",
		"SVELKA_RUNTIME_HOME",
		"NAKATA_RUNTIME_HOME",
		"SVELKA_GATEWAY_BASE_URL",
	];
	for (const v of keyVars) {
		saved[v] = process.env[v];
		delete process.env[v];
	}
	process.env.SVELKA_RUNTIME_HOME = home;
	// nakataEnv reads NAKATA_* first; unset it or the operator's real home leaks in.
	delete process.env.NAKATA_RUNTIME_HOME;
	// A credential-empty profile also disables implicit OAuth and bundled-key
	// fallbacks; merely clearing API_KEY variables leaves those routes live.
	process.env.SVELKA_PROFILE = "smoke-models-no-credentials";
	const originalFetch = globalThis.fetch;
	let networkCalls = 0;
	const unexpectedNetwork = () => {
		networkCalls++;
		throw new Error("smoke-models must not contact a provider");
	};
	globalThis.fetch = Object.assign(unexpectedNetwork, { preconnect: unexpectedNetwork });
	try {
		const reg = buildCommandRegistry();
		const ctx = makeCtx(reg);

		// 1. Registration
		console.error("[1] /models registration");
		check("'/models' is registered", reg.has("models"));
		const info = reg.infos().find((c) => c.name === "models");
		check("'/models' description present", typeof info?.description === "string" && info.description.length > 0);

		// 2. Static listing (no --check, no network)
		console.error("[2] /models static listing");
		const result = await dispatchCommand(reg, "models", [], "/models", ctx);
		check("kind is local", result.kind === "local");
		const content = result.kind === "local" ? result.content : "";
		check("output contains 'Nakata models'", content.includes("Nakata models"));
		check("output contains DeepSeek section", content.includes("DeepSeek"));
		check("output contains MiniMax section", content.includes("MiniMax"));
		check("output contains Anthropic section", content.includes("Anthropic"));
		check("output contains GLM section", content.includes("GLM"));
		check("output contains deepseek-v4-pro", content.includes("deepseek-v4-pro"));
		check("output contains deepseek-v4-flash", content.includes("deepseek-v4-flash"));
		check(
			"deepseek-v4-flash routes through native DeepSeek",
			detectProviderType("deepseek-v4-flash") === "deepseek",
		);
		check("output contains MiniMax-M3.1-Flash", content.includes("MiniMax-M3.1-Flash"));
		check("output contains MiniMax-M3", content.includes("MiniMax-M3"));
		check("output omits retired MiniMax-M2", !content.includes("MiniMax-M2"));
		check("output contains claude-sonnet-4-6", content.includes("claude-sonnet-4-6"));
		check("output contains --check hint", content.includes("--check"));
		check("no em-dash in output", !content.includes("\u2014") && !content.includes("\u2013"));

		// 3. --check with isolated credentials skips every provider without a request.
		console.error("[3] /models --check key-missing path");

		{
			const checkResult = await dispatchCommand(reg, "models", ["--check"], "/models --check", ctx);
			check("--check kind is local", checkResult.kind === "local");
			const cc = checkResult.kind === "local" ? checkResult.content : "";
			const statuses = cc.split("\n").filter(line => line.startsWith("  status:"));
			const providerCount = content.split("\n").filter(line => line.startsWith("  auth:")).length;
			check("--check reports every provider as key missing", providerCount > 0 &&
				statuses.length === providerCount && statuses.every(line => line.startsWith("  status: key missing  (")));
			check("--check no em-dash", !cc.includes("\u2014") && !cc.includes("\u2013"));
			// Should NOT throw or return isError when keys are missing.
			check("--check does not mark isError when keys absent", checkResult.kind === "local" && !checkResult.isError);
		}

		check("no network requests were attempted", networkCalls === 0);
		console.error(`\n[smoke-models] ${pass} passed, ${fail} failed`);
		process.exitCode = fail === 0 ? 0 : 1;
	} finally {
		globalThis.fetch = originalFetch;
		for (const name of keyVars) {
			if (saved[name] === undefined) delete process.env[name];
			else process.env[name] = saved[name];
		}
		rmSync(home, { recursive: true, force: true });
	}
}

main().catch((err) => {
	console.error(`[smoke-models] FATAL ${err instanceof Error ? err.stack : String(err)}`);
	process.exit(1);
});
