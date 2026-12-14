#!/usr/bin/env bun
// Smoke test for src/utils/envUtils.ts: env-var parsing/coercion helpers used
// across auth, bash, and provider region selection. Pure logic (no network).
// 0 coverage before this. Pins the subtle contracts: the truthy/falsy token sets
// are asymmetric and NOT complements (empty/unknown strings are neither), the
// "defined falsy" check returns false for undefined, parseEnvVars throws on
// malformed input but keeps '=' inside values, hasNodeOption matches whole
// tokens (no substring false-positive), and the Vertex region override list is
// scanned most-specific-prefix-first (claude-opus-4-1 before claude-opus-4).
//
// Env-reading helpers snapshot + restore the exact keys they touch so the real
// process environment is never left mutated.

import {
	getAWSRegion,
	getConfigHomeDir,
	getDefaultVertexRegion,
	getTeamsDir,
	getVertexRegionForModel,
	hasNodeOption,
	isBareMode,
	isEnvDefinedFalsy,
	isEnvTruthy,
	parseEnvVars,
	shouldMaintainProjectWorkingDir,
} from "../src/utils/envUtils.ts";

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
function throws(fn: () => unknown): boolean {
	try {
		fn();
		return false;
	} catch {
		return true;
	}
}
const TOUCHED = [
	"NODE_OPTIONS", "AWS_REGION", "AWS_DEFAULT_REGION", "CLOUD_ML_REGION",
	"VERTEX_REGION_CLAUDE_4_1_OPUS", "VERTEX_REGION_CLAUDE_4_0_OPUS",
	"NAKATA_CONFIG_DIR", "NAKATA_SIMPLE",
	"SVELKA_CONFIG_DIR", "SVELKA_SIMPLE",
	"SVELKA_BASH_MAINTAIN_PROJECT_WORKING_DIR",
];
function setEnv(k: string, v: string | undefined): void {
	if (v === undefined) delete process.env[k];
	else process.env[k] = v;
}

function main(): void {
	const snapshot: Record<string, string | undefined> = {};
	for (const k of TOUCHED) snapshot[k] = process.env[k];
	const argvSnapshot = process.argv.slice(); // isBareMode reads process.argv
	try {
		// ── isEnvTruthy ──────────────────────────────────────────────────────────
		check("truthy undefined → false", isEnvTruthy(undefined) === false);
		check("truthy '' → false", isEnvTruthy("") === false);
		check("truthy bool true → true", isEnvTruthy(true) === true);
		check("truthy bool false → false", isEnvTruthy(false) === false);
		check("truthy '1'/'true'/'yes'/'on'", ["1", "true", "yes", "on"].every((v) => isEnvTruthy(v)));
		check("truthy is case-insensitive ('TRUE','On')", isEnvTruthy("TRUE") && isEnvTruthy("On"));
		check("truthy trims surrounding space ('  yes ')", isEnvTruthy("  yes ") === true);
		check("truthy '0'/'false'/'no' → false", ["0", "false", "no"].every((v) => !isEnvTruthy(v)));
		check("truthy unknown 'maybe' → false", isEnvTruthy("maybe") === false);

		// ── isEnvDefinedFalsy (defined AND a falsy token; undefined → false) ──────
		check("definedFalsy undefined → false (not defined)", isEnvDefinedFalsy(undefined) === false);
		check("definedFalsy '' → false (empty, no token)", isEnvDefinedFalsy("") === false);
		check("definedFalsy bool false → true", isEnvDefinedFalsy(false) === true);
		check("definedFalsy bool true → false", isEnvDefinedFalsy(true) === false);
		check("definedFalsy '0'/'false'/'no'/'off' → true", ["0", "false", "no", "off"].every((v) => isEnvDefinedFalsy(v)));
		check("definedFalsy case-insensitive + trim (' OFF ')", isEnvDefinedFalsy(" OFF ") === true);
		check("definedFalsy '1'/'true' → false", ["1", "true"].every((v) => !isEnvDefinedFalsy(v)));
		// asymmetry: the two are NOT complements (unknown/empty are neither)
		check("truthy & definedFalsy are not complements ('maybe' neither)", !isEnvTruthy("maybe") && !isEnvDefinedFalsy("maybe"));
		check("'' is neither truthy nor definedFalsy", !isEnvTruthy("") && !isEnvDefinedFalsy(""));

		// ── parseEnvVars ─────────────────────────────────────────────────────────
		check("parse undefined → {}", JSON.stringify(parseEnvVars(undefined)) === "{}");
		check("parse [] → {}", JSON.stringify(parseEnvVars([])) === "{}");
		check("parse ['A=B'] → {A:'B'}", parseEnvVars(["A=B"]).A === "B");
		check("parse keeps '=' inside value ('A=B=C')", parseEnvVars(["A=B=C"]).A === "B=C");
		check("parse empty value allowed ('K=')", parseEnvVars(["K="]).K === "");
		check("parse multiple", (() => { const r = parseEnvVars(["X=1", "Y=2"]); return r.X === "1" && r.Y === "2"; })());
		check("parse throws on no '=' ('NOEQ')", throws(() => parseEnvVars(["NOEQ"])));
		check("parse throws on empty key ('=v')", throws(() => parseEnvVars(["=v"])));

		// ── hasNodeOption (whole-token match, no substring false-positive) ───────
		setEnv("NODE_OPTIONS", undefined);
		check("hasNodeOption unset → false", hasNodeOption("--anything") === false);
		setEnv("NODE_OPTIONS", "--enable-source-maps --max-old-space-size=4096");
		check("hasNodeOption present token → true", hasNodeOption("--enable-source-maps") === true);
		check("hasNodeOption substring is NOT a match", hasNodeOption("--max-old-space-size") === false);
		check("hasNodeOption absent token → false", hasNodeOption("--inspect") === false);

		// ── getAWSRegion (AWS_REGION > AWS_DEFAULT_REGION > 'us-east-1') ──────────
		setEnv("AWS_REGION", undefined);
		setEnv("AWS_DEFAULT_REGION", undefined);
		check("AWS region default us-east-1", getAWSRegion() === "us-east-1");
		setEnv("AWS_DEFAULT_REGION", "eu-west-9");
		check("AWS_DEFAULT_REGION fallback", getAWSRegion() === "eu-west-9");
		setEnv("AWS_REGION", "ap-south-7");
		check("AWS_REGION takes precedence", getAWSRegion() === "ap-south-7");

		// ── getDefaultVertexRegion (CLOUD_ML_REGION > 'us-east5') ─────────────────
		setEnv("CLOUD_ML_REGION", undefined);
		check("Vertex default us-east5", getDefaultVertexRegion() === "us-east5");
		setEnv("CLOUD_ML_REGION", "europe-west1");
		check("CLOUD_ML_REGION override", getDefaultVertexRegion() === "europe-west1");
		setEnv("CLOUD_ML_REGION", undefined);

		// ── getVertexRegionForModel (most-specific prefix first) ─────────────────
		setEnv("VERTEX_REGION_CLAUDE_4_1_OPUS", undefined);
		setEnv("VERTEX_REGION_CLAUDE_4_0_OPUS", undefined);
		check("unknown model → default region", getVertexRegionForModel("gpt-9") === "us-east5");
		check("undefined model → default region", getVertexRegionForModel(undefined) === "us-east5");
		check("matched prefix, env unset → default region", getVertexRegionForModel("claude-opus-4-1-20250805") === "us-east5");
		setEnv("VERTEX_REGION_CLAUDE_4_1_OPUS", "region-4-1");
		setEnv("VERTEX_REGION_CLAUDE_4_0_OPUS", "region-4-0");
		// "claude-opus-4-1-..." must hit the 4-1 override, NOT the 4-0 (less-specific) one
		check("opus-4-1 matches 4-1 override (specific-first)", getVertexRegionForModel("claude-opus-4-1-20250805") === "region-4-1");
		check("opus-4-0 matches 4-0 override", getVertexRegionForModel("claude-opus-4-20250101") === "region-4-0");

		// ── getConfigHomeDir precedence (SVELKA_CONFIG_DIR > ~/.nakata) ──────────
		// memoize is keyed on the env var, so unique values get fresh results.
		setEnv("SVELKA_CONFIG_DIR", "/tmp/zz-svelka-dir");
		check("config dir: SVELKA_CONFIG_DIR remains a legacy fallback", getConfigHomeDir() === "/tmp/zz-svelka-dir");
		setEnv("NAKATA_CONFIG_DIR", "/tmp/zz-nakata-dir");
		check("config dir: NAKATA_CONFIG_DIR wins over legacy", getConfigHomeDir() === "/tmp/zz-nakata-dir");
		setEnv("NAKATA_CONFIG_DIR", undefined);
		setEnv("SVELKA_CONFIG_DIR", undefined);
		check("config dir: default ends with /.nakata", getConfigHomeDir().endsWith("/.nakata"));

		// ── isBareMode (env SVELKA_SIMPLE truthy OR --bare in argv) ──────────────
		// A security-relevant gate: bare mode skips ALL keychain/credential reads
		// (~30 gates). It checks argv directly because some gates run before the env
		// var is set. Both inputs must independently flip it on.
		setEnv("SVELKA_SIMPLE", undefined);
		process.argv = argvSnapshot.filter((a) => a !== "--bare");
		check("isBareMode false when neither the env var nor --bare is present", isBareMode() === false);
		setEnv("SVELKA_SIMPLE", "1");
		check("isBareMode true from legacy SVELKA_SIMPLE", isBareMode() === true);
		setEnv("NAKATA_SIMPLE", "0");
		check("NAKATA_SIMPLE takes precedence over legacy SVELKA_SIMPLE", isBareMode() === false);
		setEnv("NAKATA_SIMPLE", "1");
		setEnv("SVELKA_SIMPLE", "0");
		check("isBareMode true from NAKATA_SIMPLE", isBareMode() === true);
		setEnv("NAKATA_SIMPLE", undefined);
		setEnv("SVELKA_SIMPLE", "0"); // explicitly falsy env, no flag -> still off
		check("isBareMode false when SVELKA_SIMPLE is falsy and no --bare", isBareMode() === false);
		setEnv("SVELKA_SIMPLE", undefined);
		process.argv = [...argvSnapshot, "--bare"];
		check("isBareMode true from a --bare argv flag even with the env var unset", isBareMode() === true);
		process.argv = argvSnapshot.slice();

		// ── shouldMaintainProjectWorkingDir (truthy SVELKA_BASH_MAINTAIN_...) ────
		setEnv("SVELKA_BASH_MAINTAIN_PROJECT_WORKING_DIR", undefined);
		check("shouldMaintainProjectWorkingDir false when the env var is unset", shouldMaintainProjectWorkingDir() === false);
		setEnv("SVELKA_BASH_MAINTAIN_PROJECT_WORKING_DIR", "yes");
		check("shouldMaintainProjectWorkingDir true for a truthy value", shouldMaintainProjectWorkingDir() === true);

		// ── getTeamsDir (the 'teams' subdir of the resolved config home) ─────────
		setEnv("SVELKA_CONFIG_DIR", "/tmp/zz-teams-cfg"); // unique -> memoize gives a fresh value
		check("getTeamsDir is the 'teams' child of the config home", getTeamsDir() === "/tmp/zz-teams-cfg/teams");
	} finally {
		for (const k of TOUCHED) setEnv(k, snapshot[k]);
		process.argv = argvSnapshot;
	}

	console.error(`\nsmoke-env-utils: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
