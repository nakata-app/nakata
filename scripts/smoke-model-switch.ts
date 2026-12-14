#!/usr/bin/env bun
// Smoke: the model-picker SELECTION path, end to end but hermetic.
//
// The picker itself (arrow-key nav, Enter, type-to-filter) is covered by
// smoke-tui.tsx against the real Ink render. What that does not check is the
// resolve() callback the TUI runs when you press Enter: it must resolve the
// chosen id to a provider config, persist it so the choice survives a restart,
// and produce a human "Switched to ..." line. This pins those three links with
// the real functions (resolveProviderConfig, saveModelName/loadModelName,
// modelSwitchMessage) and a temp HOME, no network, no keys required.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let pass = 0;
let fail = 0;
function check(name: string, condition: boolean): void {
	if (condition) {
		pass++;
		console.error(`  ok   ${name}`);
	} else {
		fail++;
		console.error(`  FAIL ${name}`);
	}
}

const { loadModelName, saveModelName } = await import("../src/tui2/shared/modelPersist.ts");
const { modelSwitchMessage } = await import("../src/tui2/shared/index.tsx");
const { resolveProviderConfig, modelCatalog, detectProviderType } = await import(
	"../src/provider/index.ts"
);

const home = mkdtempSync(join(tmpdir(), "svelka-modelswitch-"));

try {
	// Isolate from the operator's real runtime home: a stored
	// ~/.nakata/.svelka/auth.json (pst_ token + gateway_base_url) makes
	// gatewayBaseUrl() truthy, which suppresses the no-key warning the
	// bare-machine assertions below pin down.
	process.env.NAKATA_RUNTIME_HOME = home;
	process.env.SVELKA_RUNTIME_HOME = home;
	delete process.env.SVELKA_GATEWAY_BASE_URL;

	// ── persistence round-trip (the "sticky model" the picker writes) ──────────
	check("loadModelName is undefined before any save", loadModelName(home) === undefined);

	const picked = "gpt-5.5";
	check("saveModelName reports success", saveModelName(picked, home) === true);
	check("loadModelName round-trips the picked model", loadModelName(home) === picked);

	// A second pick overwrites, so the picker always reopens on the LAST choice.
	saveModelName("deepseek-v4-pro", home);
	check("saveModelName overwrites the previous pick", loadModelName(home) === "deepseek-v4-pro");

	// Empty / whitespace ids are rejected (the picker never resolves to one, but
	// the persistence layer must not write garbage either).
	check("saveModelName rejects an empty id", saveModelName("   ", home) === false);
	check("loadModelName still returns the last valid pick", loadModelName(home) === "deepseek-v4-pro");

	// ── switch message (what the TUI appends after a real selection) ───────────
	const xai = modelCatalog().find((id) => detectProviderType(id) === "xai");
	check("catalog exposes at least one xAI model to switch to", Boolean(xai));

	// No key on a bare machine -> the message must warn, not pretend success.
	const priorKey = process.env.XAI_API_KEY;
	delete process.env.XAI_API_KEY;
	const gatewayWasSet = process.env.SVELKA_GATEWAY_BASE_URL;
	delete process.env.SVELKA_GATEWAY_BASE_URL;
	// The picker's Enter callback resolves the chosen id EXPLICITLY, so a stale
	// SVELKA_PROVIDER (openai here on a real machine) must NOT drag the xAI pick
	// onto the openai provider and borrow its key. Match that real call shape.
	const pcNoKey = resolveProviderConfig(xai!, { explicit: true });
	const msgNoKey = modelSwitchMessage({ model: pcNoKey.model, type: pcNoKey.type, apiKey: pcNoKey.apiKey });
	check("switch message names the model being switched to", msgNoKey.includes(xai!));
	check(
		"switch message warns when the provider has no key",
		msgNoKey.toLowerCase().includes("no api key") || msgNoKey.includes("401"),
	);

	// With a key present, the message must NOT carry the no-key warning.
	process.env.XAI_API_KEY = "sk-test-xai";
	const pcKey = resolveProviderConfig(xai!, { explicit: true });
	const msgKey = modelSwitchMessage({ model: pcKey.model, type: pcKey.type, apiKey: pcKey.apiKey });
	check("switch message drops the warning once a key exists", !msgKey.includes("401"));

	// Restore env so we do not leak into sibling suites under test-all.
	if (priorKey === undefined) delete process.env.XAI_API_KEY;
	else process.env.XAI_API_KEY = priorKey;
	if (gatewayWasSet !== undefined) process.env.SVELKA_GATEWAY_BASE_URL = gatewayWasSet;

	// No em-dash anywhere in the user-facing switch copy (house rule).
	check("switch message contains no em-dash", !/[\u2013\u2014]/.test(msgNoKey + msgKey));
} finally {
	rmSync(home, { recursive: true, force: true });
}

// ── Provider drift on an EXPLICIT switch (Gemini <-> GLM bug) ───────────────
// A stale SVELKA_PROVIDER left pinned to the previous provider used to override
// prefix detection even for an explicit /model pick, so the newly chosen id ran
// at the OLD provider's endpoint (drift; the id looked "lost"). An explicit
// pick of a self-identifying id must derive its provider from the id.
{
	const priorProvider = process.env.SVELKA_PROVIDER;
	try {
		process.env.SVELKA_PROVIDER = "gemini"; // user was on Gemini
		const glm = resolveProviderConfig("glm-5.2", { explicit: true });
		check("explicit GLM pick under stale SVELKA_PROVIDER=gemini -> type glm", glm.type === "glm");
		check("explicit GLM pick keeps its own model id", glm.model === "glm-5.2");

		process.env.SVELKA_PROVIDER = "glm"; // now user is on GLM
		const gem = resolveProviderConfig("gemini-3.1-pro-preview", { explicit: true });
		check("explicit Gemini pick under stale SVELKA_PROVIDER=glm -> type gemini", gem.type === "gemini");
		check("explicit Gemini pick keeps its own model id", gem.model === "gemini-3.1-pro-preview");

		// Non-explicit (startup/auto) path STILL honors the override (needed for
		// OpenRouter/NIM ids that can't be inferred).
		process.env.SVELKA_PROVIDER = "gemini";
		const auto = resolveProviderConfig("glm-5.2");
		check("non-explicit resolve still honors SVELKA_PROVIDER override", auto.type === "gemini");
	} finally {
		if (priorProvider === undefined) delete process.env.SVELKA_PROVIDER;
		else process.env.SVELKA_PROVIDER = priorProvider;
	}
}

console.error(`\nsmoke-model-switch: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
