#!/usr/bin/env bun

// Smoke test: the /image command (src/commands/builtin/image.ts). Covers the PURE
// flag grammar (parseImageArgs), registration, and execute's SAFE branches only:
// missing key, bad flags, and i2i validation failure, none of which reach the
// live kie.ai generate() call. A valid t2i generation is intentionally NEVER run
// here (it would spend KIE credits); that happens only when a user runs /image.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { imageCommand, parseImageArgs, USAGE } from "../src/commands/builtin/image.ts";
import { buildCommandRegistry } from "../src/commands/index.ts";
import type { CommandContext, CommandInput } from "../src/commands/types.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
	if (cond) { pass++; console.error(`  ok   ${name}`); }
	else { fail++; console.error(`  FAIL ${name}`); }
}

const ctx = { cwd: "/tmp", sessionId: "s", sessionPath: "/tmp/s", model: "MiniMax-M2", settings: {}, toolNames: [], commands: [] } as CommandContext;
const inp = (s: string): CommandInput => ({ args: s.split(/\s+/).filter(Boolean), raw: `/image ${s}` });

async function main(): Promise<void> {
	// ── parseImageArgs: prompt + defaults ────────────────────────────────────
	{
		const r = parseImageArgs("a red fox in snow");
		check("prompt assembled from non-flag tokens", r.ok && r.value.prompt === "a red fox in snow");
		check("defaults: flux / 16:9 / 2K / t2i", r.ok && r.value.model === "flux" && r.value.aspect === "16:9" && r.value.resolution === "2K" && r.value.mode === "t2i");
	}
	// ── flags: space form and =form, aliases ─────────────────────────────────
	{
		const r = parseImageArgs("--model nakata-pro --aspect 4:3 --res 4K a castle");
		check("space-form flags parse", r.ok && r.value.model === "nakata-pro" && r.value.aspect === "4:3" && r.value.resolution === "4K");
		check("prompt collected around flags", r.ok && r.value.prompt === "a castle");
	}
	{
		const r = parseImageArgs("--model=gpt-2 --res=1K neon city");
		check("=form flags parse", r.ok && r.value.model === "gpt-2" && r.value.resolution === "1K");
	}
	{
		const r = parseImageArgs("--model pro sunset");
		check("model alias pro → nakata-pro", r.ok && r.value.model === "nakata-pro");
		const r2 = parseImageArgs("--model gpt2 sunset");
		check("model alias gpt2 → gpt-2", r2.ok && r2.value.model === "gpt-2");
	}
	// ── --assist boolean flag ────────────────────────────────────────────────
	{
		const r = parseImageArgs("--assist a cat");
		check("--assist sets the flag and consumes no value", r.ok && r.value.assist === true && r.value.prompt === "a cat");
		const r2 = parseImageArgs("a cat");
		check("assist defaults to false", r2.ok && r2.value.assist === false);
	}
	// ── i2i detection ────────────────────────────────────────────────────────
	{
		const r = parseImageArgs("--img /a/x.png --img /a/y.png make it pop");
		check("repeated --img → i2i with all paths", r.ok && r.value.mode === "i2i" && r.value.imagePaths.length === 2);
		check("i2i still keeps the prompt", r.ok && r.value.prompt === "make it pop");
	}
	// ── validation errors ────────────────────────────────────────────────────
	check("empty prompt errors with usage", (() => { const r = parseImageArgs(""); return !r.ok && r.error.includes("prompt is required") && r.error.includes("Usage:"); })());
	check("flags only (no prompt) errors", (() => { const r = parseImageArgs("--model nakata"); return !r.ok && r.error.includes("prompt is required"); })());
	check("unknown model errors", (() => { const r = parseImageArgs("--model klingon cat"); return !r.ok && r.error.includes('Unknown model "klingon"'); })());
	check("unknown aspect errors", (() => { const r = parseImageArgs("--aspect 1:1 cat"); return !r.ok && r.error.includes('Unknown aspect "1:1"'); })());
	check("unknown resolution errors", (() => { const r = parseImageArgs("--res 8K cat"); return !r.ok && r.error.includes('Unknown resolution "8K"'); })());
	check("unknown flag errors", (() => { const r = parseImageArgs("--frobnicate cat"); return !r.ok && r.error.includes('Unknown flag "--frobnicate"'); })());
	check("flag missing a value errors", (() => { const r = parseImageArgs("cat --model"); return !r.ok && r.error.includes("--model needs a value"); })());
	check("USAGE lists the models", USAGE.includes("nakata-pro") && USAGE.includes("--img"));

	// ── registration ─────────────────────────────────────────────────────────
	const reg = buildCommandRegistry();
	check("image command is registered", reg.has("image"));
	check("registered as a local command", reg.get("image")?.type === "local");

	// ── execute: SAFE branches only (never a live generation) ────────────────
	const savedKey = process.env.KIE_API_KEY;
	const savedLicense = process.env.SVELKA_LICENSE;
	const savedGateway = process.env.SVELKA_GATEWAY_BASE_URL;
	const savedRuntimeHome = process.env.SVELKA_RUNTIME_HOME;
	const savedNakataRuntimeHome = process.env.NAKATA_RUNTIME_HOME;
	const isolatedHome = mkdtempSync(join(tmpdir(), "svelka-image-command-smoke-"));
	try {
		process.env.SVELKA_RUNTIME_HOME = isolatedHome;
		// nakataEnv reads NAKATA_* first; unset it or the operator's real home leaks in.
		delete process.env.NAKATA_RUNTIME_HOME;
		delete process.env.SVELKA_GATEWAY_BASE_URL;
		delete process.env.KIE_API_KEY;
		// Override any developer license file so this branch is identical on local
		// machines and fresh CI runners. Stylist always requires studio credentials.
		process.env.SVELKA_LICENSE = "invalid-test-license";
		{
			const r = await imageCommand.execute(inp("--model nakata --res 2K --img /no/such/subject.png a cat"), ctx);
			check(
				"execute i2i without a managed plan or BYOK key errors before generation",
				Boolean(r.isError) && r.content.includes("active Nakata image plan or a local KIE_API_KEY"),
			);
		}
		{
			const r = await imageCommand.execute(inp(""), ctx);
			check("execute with empty args returns usage (before key check)", Boolean(r.isError) && r.content.includes("prompt is required"));
		}
		{
			const r = await imageCommand.execute(inp("--model klingon cat"), ctx);
			check("execute with a bad flag errors (no generation)", Boolean(r.isError) && r.content.includes("Unknown model"));
		}
		{
			// Dummy key present + a missing --img path: reaches validateImages, which
			// fails on the missing file and returns BEFORE any upload/generate (no network).
			process.env.KIE_API_KEY = "dummy-test-key";
			const r = await imageCommand.execute(inp("--img /no/such/file.png make art"), ctx);
			check("execute i2i with a missing image fails validation (no network)", Boolean(r.isError) && r.content.includes("validation failed"));
		}
	} finally {
		if (savedKey === undefined) delete process.env.KIE_API_KEY;
		else process.env.KIE_API_KEY = savedKey;
		if (savedLicense === undefined) delete process.env.SVELKA_LICENSE;
		else process.env.SVELKA_LICENSE = savedLicense;
		if (savedGateway === undefined) delete process.env.SVELKA_GATEWAY_BASE_URL;
		else process.env.SVELKA_GATEWAY_BASE_URL = savedGateway;
		if (savedRuntimeHome === undefined) delete process.env.SVELKA_RUNTIME_HOME;
		else process.env.SVELKA_RUNTIME_HOME = savedRuntimeHome;
		if (savedNakataRuntimeHome === undefined) delete process.env.NAKATA_RUNTIME_HOME;
		else process.env.NAKATA_RUNTIME_HOME = savedNakataRuntimeHome;
		rmSync(isolatedHome, { recursive: true, force: true });
	}

	console.error(`\nsmoke-image-command: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
