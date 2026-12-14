#!/usr/bin/env bun
// Smoke test for the verification-agent core (src/agent/verification.ts). Hermetic:
// verdict parsing is pure; the auditor model call is exercised against a mock, so no
// live model / balance is needed.

import {
	applyVerificationToJsonResult,
	crossModelVerifier,
	defaultVerificationModel,
	formatVerdictCard,
	parseVerdict,
	runVerification,
} from "../src/agent/verification.ts";
import { detectProviderType } from "../src/provider/index.ts";
import type { LLMProvider } from "../src/provider/provider.ts";
import type { ConversationMessage } from "../src/types/core.ts";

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

const user = (c: string): ConversationMessage => ({ type: "user", content: c });
const mock = (out: string): LLMProvider =>
	({ completeSync: async () => out }) as unknown as LLMProvider;

async function main(): Promise<void> {
	// ── parseVerdict (pure) ─────────────────────────────────────────────────────
	check("parseVerdict reads PASS", parseVerdict("looks good\nVERDICT: PASS").verdict === "PASS");
	check("parseVerdict rejects trailing verdict text", parseVerdict("VERDICT: FAIL, tests red").verdict === "PARTIAL");
	check("parseVerdict reads PARTIAL", parseVerdict("VERDICT: PARTIAL").verdict === "PARTIAL");
	check("parseVerdict is case-insensitive", parseVerdict("verdict: pass").verdict === "PASS");
	check("parseVerdict defaults to PARTIAL when absent (never a false PASS)", parseVerdict("no verdict line at all").verdict === "PARTIAL");
	check("parseVerdict keeps the full evidence text", parseVerdict("EVIDENCE_BODY\nVERDICT: PASS").evidence.includes("EVIDENCE_BODY"));
	// Regression: the verdict is the LAST line per the prompt; a verdict token echoed
	// inside the justification must NOT override the real final verdict (was a false PASS).
	check("parseVerdict takes the LAST verdict, not an echoed one (no false PASS)", parseVerdict("I cannot give VERDICT: PASS here, no proof.\nVERDICT: FAIL").verdict === "FAIL");
	check("parseVerdict takes the LAST verdict (no false PARTIAL under-report)", parseVerdict("not merely a VERDICT: PARTIAL case; fully proven.\nVERDICT: PASS").verdict === "PASS");

	// ── runVerification against a mock provider ─────────────────────────────────
	{
		const r = await runVerification([user("do X")], mock("Tests pass: 12/12.\nVERDICT: PASS"), "deepseek-v4-flash");
		check("runVerification returns the parsed verdict", r?.verdict === "PASS");
		check("runVerification keeps the auditor evidence", (r?.evidence ?? "").includes("Tests pass"));
	}
	check("runVerification blocks empty history", (await runVerification([], mock("VERDICT: PASS"), "m"))?.verdict === "PARTIAL");
	{
		// A verifier that cannot be REACHED (402 empty balance) is not a judgement of
		// the work: with no working candidate it must be UNAVAILABLE, never PARTIAL.
		const boom = { completeSync: async () => { throw new Error("402 no balance"); } } as unknown as LLMProvider;
		const r = await runVerification([user("x")], boom, "m");
		check("unreachable verifier (402) is UNAVAILABLE, not a PARTIAL judgement", r?.verdict === "UNAVAILABLE");
		check("UNAVAILABLE evidence names the last reachability error", (r?.evidence ?? "").includes("402 no balance"));
	}
	{
		// A model that RUNS but genuinely refuses (non-reachability error) is a real
		// inability to verify: PARTIAL stays, not UNAVAILABLE.
		const refuse = { completeSync: async () => { throw new Error("model refused: unsafe request"); } } as unknown as LLMProvider;
		check("reachable-but-failing verifier stays PARTIAL", (await runVerification([user("x")], refuse, "m"))?.verdict === "PARTIAL");
	}
	{
		// Primary verifier unreachable, fallback reachable: the verdict comes from the
		// fallback, no UNAVAILABLE, no PARTIAL.
		let call = 0;
		const withFallback = { completeSync: async () => {
			call++;
			if (call === 1) throw new Error("402 extra usage balance is empty");
			return "Tests pass.\nVERDICT: PASS";
		} } as unknown as LLMProvider;
		const r = await runVerification([user("x")], withFallback, "primary", { fallbackModels: ["backup"] });
		check("primary unreachable + reachable fallback yields the fallback verdict", r?.verdict === "PASS");
	}
	check("runVerification blocks blank auditor output", (await runVerification([user("x")], mock("   "), "m"))?.verdict === "PARTIAL");
	// With no reachable provider credentials, no independent verifier is a
	// valid result; silently reusing the actor would falsely imply independence.
	// Also exercise the explicit, credentialless OAuth route deterministically.
	{
		const previousDev = process.env.SVELKA_DEV;
		process.env.SVELKA_DEV = "1";
		try {
			const v = defaultVerificationModel("deepseek-v4-pro");
			check(
				"automatic verifier never reuses actor when no independent provider is reachable",
				v === undefined || v !== "deepseek-v4-pro",
			);
			const forced = crossModelVerifier(
				"deepseek-v4-pro",
				{ SVELKA_DEV: "1", SVELKA_VERIFIER_PROVIDER: "oauth" } as NodeJS.ProcessEnv,
			);
			check(
				"explicit OAuth verifier selects a distinct cross-provider model",
				forced !== undefined && forced !== "deepseek-v4-pro" && detectProviderType(forced) === "oauth",
			);
		} finally {
			if (previousDev === undefined) delete process.env.SVELKA_DEV;
			else process.env.SVELKA_DEV = previousDev;
		}
	}
	// Explicit override wins and is trusted as-is.
	check(
		"SVELKA_VERIFIER_MODEL override is honored verbatim",
		crossModelVerifier("deepseek-v4-pro", { SVELKA_VERIFIER_MODEL: "claude-sonnet-5" } as NodeJS.ProcessEnv) === "claude-sonnet-5",
	);
	// SVELKA_VERIFIER_PROVIDER selects a reachable model of that provider.
	process.env.SVELKA_DEV = "1";
	check(
		"SVELKA_VERIFIER_PROVIDER selects that provider",
		detectProviderType(
			crossModelVerifier("deepseek-v4-pro", {
				SVELKA_VERIFIER_PROVIDER: "oauth",
			} as NodeJS.ProcessEnv) ?? "",
		) === "oauth",
	);
	delete process.env.SVELKA_DEV;
	const blockedJson = applyVerificationToJsonResult(
		{ subtype: "success", isError: false, result: "claimed success" },
		{ verdict: "PARTIAL", evidence: "independent proof missing" },
	);
	check("JSON success is withheld when final verification is non-pass", blockedJson.isError && blockedJson.subtype === "error" && blockedJson.result.includes("independent proof missing"));

	// ── formatVerdictCard (pure) ────────────────────────────────────────────────
	{
		const card = formatVerdictCard({ verdict: "FAIL", evidence: "FAIL_EVIDENCE_BODY\nVERDICT: FAIL" });
		check("formatVerdictCard shows the verdict", card.includes("VERDICT: FAIL"));
		check("formatVerdictCard includes the evidence", card.includes("FAIL_EVIDENCE_BODY"));
	}

	console.error(`\nsmoke-verification: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
