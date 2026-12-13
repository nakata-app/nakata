// Smoke: Svelka-native security discipline. No network or real model calls.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type NativeSecurityAgent,
	type NativeSourceScanDependencies,
	runNativeSourceScan,
} from "../src/security/source.ts";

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

const workspace = mkdtempSync(join(tmpdir(), "svelka-native-security-"));
const root = join(workspace, "project");
const scans = join(workspace, "scans");
mkdirSync(root);
writeFileSync(join(root, "README.md"), "# Example service\nAccepts HTTP requests.");
writeFileSync(join(root, "app.ts"), "export function run(input: string) { return eval(input); }\n");

const phaseCalls: string[] = [];
let discoveryReceiptWasExplicit = false;
const agent: NativeSecurityAgent = {
	type: "test",
	model: "test-security",
	async complete(systemPrompt, userPrompt) {
		const phase = /PHASE: ([A-Z_]+)/.exec(systemPrompt)?.[1] ?? "UNKNOWN";
		phaseCalls.push(phase);
		if (phase === "THREAT_MODEL") {
			return JSON.stringify({
				summary: "A service processes attacker-controlled requests.",
				assets: ["process integrity"],
				trustBoundaries: ["HTTP request to application"],
				attackerCapabilities: ["send crafted input"],
				securityObjectives: ["prevent arbitrary code execution"],
				assumptions: [],
			});
		}
		if (phase === "DISCOVERY") {
			discoveryReceiptWasExplicit =
				userPrompt.includes('Required reviewedFiles receipt: ["README.md","app.ts"]');
			return JSON.stringify({
				reviewedFiles: ["README.md", "app.ts"],
				candidates: [{
					candidateId: "cand-eval",
					ruleId: "code-injection.eval",
					title: "Attacker input reaches eval",
					summary: "The public input is evaluated as code.",
					category: "code-injection",
					cwe: ["CWE-95"],
					locations: [{ path: "app.ts", startLine: 1, role: "sink" }],
					evidence: "run passes input directly to eval",
					remediation: "Replace eval with a constrained parser.",
				}],
			});
		}
		if (phase === "VALIDATION") {
			return JSON.stringify({
				decisions: [{
					candidateId: "cand-eval",
					disposition: "reportable",
					rationale: "Direct source-to-sink trace with no control.",
					confidence: "high",
					counterevidence: "No caller restrictions are present.",
				}],
			});
		}
		if (phase === "ATTACK_PATH") {
			return JSON.stringify({
				decisions: [{
					candidateId: "cand-eval",
					decision: "report",
					severity: "high",
					severityRationale: "Attacker-controlled code can execute in the service process.",
					attackPath: ["attacker supplies input", "run forwards input", "eval executes input"],
					preconditions: ["run is reachable by the request handler"],
					counterevidence: "No sandbox or allowlist is visible.",
				}],
			});
		}
		throw new Error(`unexpected phase ${phase}`);
	},
};

const dependencies: NativeSourceScanDependencies = {
	createAgent: () => agent,
	now: () => new Date("2026-07-29T00:00:00.000Z"),
	scanId: () => "scan-native-test",
};

const outputDir = join(scans, "scan");
const result = await runNativeSourceScan({
	projectDir: root,
	outputDir,
	target: "repository",
	mode: "standard",
	model: "test-security",
}, dependencies);

check(
	"native scan runs threat model, discovery, validation, and attack-path phases",
	phaseCalls.join(",") === "THREAT_MODEL,DISCOVERY,VALIDATION,ATTACK_PATH",
);
check(
	"discovery prompt names the exact files required for a closure receipt",
	discoveryReceiptWasExplicit,
);
check("native scan reports the validated finding", result.findings === 1 && result.coverage === "complete");
check(
	"native scan writes canonical and projected artifacts",
	[
		"scan-manifest.json",
		"findings.json",
		"coverage.json",
		"report.md",
		"exports/results.sarif",
		"lifecycle.json",
		"artifacts/01_context/threat_model.json",
		"artifacts/02_discovery/candidate_ledger.jsonl",
		"artifacts/03_validation/closure.json",
		"artifacts/04_attack_path/decisions.json",
	]
		.every((path) => existsSync(join(outputDir, path))),
);

const findings = JSON.parse(readFileSync(join(outputDir, "findings.json"), "utf8"));
check(
	"finding preserves validation, attack path, location, and stable fingerprint",
	findings.findings[0]?.validation?.disposition === "reportable" &&
		findings.findings[0]?.attackPath?.decision === "report" &&
		findings.findings[0]?.locations[0]?.path === "app.ts" &&
		String(findings.findings[0]?.fingerprints?.primary).startsWith("svelka-security/v1:sha256:"),
);

phaseCalls.length = 0;
const deepResult = await runNativeSourceScan({
	projectDir: root,
	outputDir: join(scans, "deep-scan"),
	target: "repository",
	mode: "deep",
	model: "test-security",
}, dependencies);
check(
	"deep mode performs three independent discovery passes and deduplicates candidates",
	phaseCalls.filter((phase) => phase === "DISCOVERY").length === 3 && deepResult.findings === 1,
);
const lifecycle = JSON.parse(readFileSync(join(scans, "deep-scan", "lifecycle.json"), "utf8"));
check(
	"scan history recognizes a stable finding as persisting",
	lifecycle.findings[0]?.status === "persisting" && lifecycle.resolved.length === 0,
);

let invalidCalls = 0;
const invalidRetryEfforts: Array<string | undefined> = [];
const invalidResult = await runNativeSourceScan({
	projectDir: root,
	outputDir: join(scans, "invalid-scan"),
	target: "repository",
	mode: "standard",
	model: "test-security",
}, {
	...dependencies,
	createAgent: () => ({
		type: "test",
		model: "invalid",
		async complete(_systemPrompt, _userPrompt, _maxTokens, reasoningEffort) {
			invalidCalls++;
			invalidRetryEfforts.push(reasoningEffort);
			return "not json";
		},
	}),
});
check("invalid model output is retried once", invalidCalls === 2);
check(
	"schema retry lowers reasoning effort so reasoning cannot consume the entire response budget",
	invalidRetryEfforts[0] === undefined && invalidRetryEfforts[1] === "low",
);
check(
	"invalid output cannot become a false clean scan",
	invalidResult.coverage === "partial" &&
		readFileSync(invalidResult.reportPath, "utf8").includes("incomplete"),
);
check(
	"invalid model output is retained privately for diagnosis",
	existsSync(join(scans, "invalid-scan", "artifacts", "00_diagnostics", "threat_model-attempt-1.txt")) &&
		readFileSync(
			join(scans, "invalid-scan", "artifacts", "00_diagnostics", "threat_model-attempt-1.txt"),
			"utf8",
		).includes("not json"),
);

const wrongShapeResult = await runNativeSourceScan({
	projectDir: root,
	outputDir: join(scans, "wrong-shape-scan"),
	target: "repository",
	mode: "standard",
	model: "test-security",
}, {
	...dependencies,
	createAgent: () => ({
		type: "test",
		model: "wrong-shape",
		async complete(systemPrompt) {
			const phase = /PHASE: ([A-Z_]+)/.exec(systemPrompt)?.[1];
			if (phase === "THREAT_MODEL") {
				return JSON.stringify({
					summary: "Attacker-controlled service.",
					assets: [],
					trustBoundaries: [],
					attackerCapabilities: [],
					securityObjectives: [],
					assumptions: [],
				});
			}
			return JSON.stringify({ unrelated: [] });
		},
	}),
});
check(
	"valid JSON with the wrong discovery schema cannot become a false clean scan",
	wrongShapeResult.coverage === "partial",
);

const malformedCandidateResult = await runNativeSourceScan({
	projectDir: root,
	outputDir: join(scans, "malformed-candidate-scan"),
	target: "repository",
	mode: "standard",
	model: "test-security",
}, {
	...dependencies,
	createAgent: () => ({
		type: "test",
		model: "malformed-candidate",
		async complete(systemPrompt) {
			const phase = /PHASE: ([A-Z_]+)/.exec(systemPrompt)?.[1];
			if (phase === "THREAT_MODEL") {
				return JSON.stringify({
					summary: "Attacker-controlled service.",
					assets: [],
					trustBoundaries: [],
					attackerCapabilities: [],
					securityObjectives: [],
					assumptions: [],
				});
			}
			return JSON.stringify({
				reviewedFiles: ["README.md", "app.ts"],
				candidates: [{ candidateId: "incomplete-candidate" }],
			});
		},
	}),
});
check(
	"malformed candidates cannot be silently dropped into a clean result",
	malformedCandidateResult.coverage === "partial",
);

const modelFailureResult = await runNativeSourceScan({
	projectDir: root,
	outputDir: join(scans, "model-failure-scan"),
	target: "repository",
	mode: "standard",
	model: "test-security",
}, {
	...dependencies,
	createAgent: () => ({
		type: "test",
		model: "throws",
		async complete() {
			throw new Error("synthetic provider failure");
		},
	}),
});
check(
	"provider failures become explicit partial coverage instead of aborting without evidence",
	modelFailureResult.coverage === "partial" &&
		readFileSync(modelFailureResult.reportPath, "utf8").includes("incomplete"),
);

const zeroPhaseCalls: string[] = [];
const zeroOutputDir = join(scans, "zero-scan");
const zeroResult = await runNativeSourceScan({
	projectDir: root,
	outputDir: zeroOutputDir,
	target: "repository",
	mode: "standard",
	model: "test-security",
}, {
	...dependencies,
	createAgent: () => ({
		type: "test",
		model: "zero",
		async complete(systemPrompt) {
			const phase = /PHASE: ([A-Z_]+)/.exec(systemPrompt)?.[1] ?? "UNKNOWN";
			zeroPhaseCalls.push(phase);
			if (phase === "THREAT_MODEL") {
				return JSON.stringify({
					summary: "Attacker-controlled service.",
					assets: [],
					trustBoundaries: [],
					attackerCapabilities: [],
					securityObjectives: [],
					assumptions: [],
				});
			}
			if (phase === "DISCOVERY") {
				return JSON.stringify({
					reviewedFiles: ["README.md", "app.ts"],
					candidates: [],
				});
			}
			throw new Error(`unexpected phase ${phase}`);
		},
	}),
});
check(
	"zero-candidate scan stays complete without inventing validation calls",
	zeroResult.coverage === "complete" &&
		zeroResult.findings === 0 &&
		zeroPhaseCalls.join(",") === "THREAT_MODEL,DISCOVERY",
);
check(
	"zero-candidate scan still writes empty validation and attack-path closure artifacts",
	existsSync(join(zeroOutputDir, "artifacts", "03_validation", "closure.json")) &&
		existsSync(join(zeroOutputDir, "artifacts", "04_attack_path", "decisions.json")),
);

const lifecycleWorkspace = join(workspace, "lifecycle");
const lifecycleProject = join(lifecycleWorkspace, "project");
const lifecycleScans = join(lifecycleWorkspace, "scans");
mkdirSync(lifecycleProject, { recursive: true });
writeFileSync(join(lifecycleProject, "README.md"), "# Example service\nAccepts HTTP requests.");
writeFileSync(join(lifecycleProject, "app.ts"), "export function run(input: string) { return eval(input); }\n");
await runNativeSourceScan({
	projectDir: lifecycleProject,
	outputDir: join(lifecycleScans, "001-complete"),
	target: "repository",
	mode: "standard",
	model: "test-security",
}, dependencies);
await runNativeSourceScan({
	projectDir: lifecycleProject,
	outputDir: join(lifecycleScans, "002-partial"),
	target: "repository",
	mode: "standard",
	model: "test-security",
}, {
	...dependencies,
	createAgent: () => ({
		type: "test",
		model: "invalid",
		async complete() {
			return "not json";
		},
	}),
});
const partialLifecycle = JSON.parse(
	readFileSync(join(lifecycleScans, "002-partial", "lifecycle.json"), "utf8"),
);
check(
	"incomplete follow-up scans never claim that previous findings were resolved",
	partialLifecycle.resolved.length === 0 &&
		partialLifecycle.unknown.length === 1,
);

const tamperWorkspace = join(workspace, "tamper");
const tamperProject = join(tamperWorkspace, "project");
const tamperScans = join(tamperWorkspace, "scans");
mkdirSync(tamperProject, { recursive: true });
writeFileSync(join(tamperProject, "README.md"), "# Example service\nAccepts HTTP requests.");
writeFileSync(join(tamperProject, "app.ts"), "export function run(input: string) { return eval(input); }\n");
const tamperedPriorDir = join(tamperScans, "001-complete");
await runNativeSourceScan({
	projectDir: tamperProject,
	outputDir: tamperedPriorDir,
	target: "repository",
	mode: "standard",
	model: "test-security",
}, dependencies);
writeFileSync(join(tamperedPriorDir, "findings.json"), JSON.stringify({
	findings: [{
		fingerprints: { primary: "svelka-security/v1:sha256:forged" },
	}],
}));
const tamperFollowUpDir = join(tamperScans, "002-follow-up");
await runNativeSourceScan({
	projectDir: tamperProject,
	outputDir: tamperFollowUpDir,
	target: "repository",
	mode: "standard",
	model: "test-security",
}, {
	...dependencies,
	createAgent: () => ({
		type: "test",
		model: "zero",
		async complete(systemPrompt) {
			const phase = /PHASE: ([A-Z_]+)/.exec(systemPrompt)?.[1];
			if (phase === "THREAT_MODEL") {
				return JSON.stringify({
					summary: "Attacker-controlled service.",
					assets: [],
					trustBoundaries: [],
					attackerCapabilities: [],
					securityObjectives: [],
					assumptions: [],
				});
			}
			return JSON.stringify({
				reviewedFiles: ["README.md", "app.ts"],
				candidates: [],
			});
		},
	}),
});
const tamperLifecycle = JSON.parse(
	readFileSync(join(tamperFollowUpDir, "lifecycle.json"), "utf8"),
);
check(
	"tampered prior findings cannot influence lifecycle status",
	tamperLifecycle.comparable === false &&
		tamperLifecycle.resolved.length === 0,
);

const gitProject = join(workspace, "git-project");
mkdirSync(gitProject);
writeFileSync(join(gitProject, "app.ts"), "export const safe = true;\n");
execFileSync("git", ["init", "-q"], { cwd: gitProject });
execFileSync("git", ["add", "app.ts"], { cwd: gitProject });
execFileSync("git", [
	"-c", "user.name=Svelka Test",
	"-c", "user.email=svelka@example.invalid",
	"commit", "-qm", "initial",
], { cwd: gitProject });
const injectedOutput = join(workspace, "git-option-injection.txt");
let rejectedInjectedRevision = false;
try {
	await runNativeSourceScan({
		projectDir: gitProject,
		outputDir: join(scans, "git-option-scan"),
		target: { base: `--output=${injectedOutput}`, head: "HEAD" },
		mode: "standard",
		model: "test-security",
		dryRun: true,
	}, dependencies);
} catch {
	rejectedInjectedRevision = true;
}
check(
	"revision values that Git could parse as options are rejected before execution",
	rejectedInjectedRevision && !existsSync(injectedOutput),
);

const duplicateIdOutput = join(scans, "duplicate-id-scan");
await runNativeSourceScan({
	projectDir: root,
	outputDir: duplicateIdOutput,
	target: "repository",
	mode: "standard",
	model: "test-security",
}, {
	...dependencies,
	createAgent: () => ({
		type: "test",
		model: "duplicate-id",
		async complete(systemPrompt, userPrompt) {
			const phase = /PHASE: ([A-Z_]+)/.exec(systemPrompt)?.[1];
			if (phase === "THREAT_MODEL") {
				return JSON.stringify({
					summary: "Attacker-controlled service.",
					assets: [],
					trustBoundaries: [],
					attackerCapabilities: [],
					securityObjectives: [],
					assumptions: [],
				});
			}
			if (phase === "DISCOVERY") {
				return JSON.stringify({
					reviewedFiles: ["README.md", "app.ts"],
					candidates: [
						{
							candidateId: "duplicate",
							ruleId: "code-injection.eval",
							title: "Eval injection",
							summary: "Input reaches eval.",
							category: "code-injection",
							cwe: ["CWE-95"],
							locations: [{ path: "app.ts", startLine: 1, role: "sink" }],
							evidence: "eval(input)",
							remediation: "Remove eval.",
						},
						{
							candidateId: "duplicate",
							ruleId: "unsafe-documentation",
							title: "Unsafe documented boundary",
							summary: "A second exact instance.",
							category: "configuration",
							cwe: [],
							locations: [{ path: "README.md", startLine: 1, role: "source" }],
							evidence: "Public request boundary.",
							remediation: "Document and enforce the boundary.",
						},
					],
				});
			}
			const ids = [...new Set(
				[...userPrompt.matchAll(/"candidateId":"([^"]+)"/g)].map((match) => match[1]!),
			)];
			if (phase === "VALIDATION") {
				return JSON.stringify({
					decisions: ids.map((candidateId) => ({
						candidateId,
						disposition: "reportable",
						rationale: "Exact candidate validated.",
						confidence: "high",
						counterevidence: "None.",
					})),
				});
			}
			return JSON.stringify({
				decisions: ids.map((candidateId) => ({
					candidateId,
					decision: "report",
					severity: "medium",
					severityRationale: "Repository-supported path.",
					attackPath: ["source", "sink"],
					preconditions: [],
					counterevidence: "None.",
				})),
			});
		},
	}),
});
const duplicateIdFindings = JSON.parse(
	readFileSync(join(duplicateIdOutput, "findings.json"), "utf8"),
).findings;
check(
	"duplicate model candidate IDs cannot collapse distinct finding instances",
	duplicateIdFindings.length === 2 &&
		new Set(duplicateIdFindings.map((finding: { extensions: { candidateId: string } }) =>
			finding.extensions.candidateId
		)).size === 2,
);

rmSync(workspace, { recursive: true, force: true });
console.error(`\nsmoke-security-native: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
