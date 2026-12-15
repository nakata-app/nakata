import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type StaticScanRuleId =
	| "static-dangerous-flag"
	| "static-stale-dep"
	| "static-sms-otp-hardening"
	| "static-phishing-pretext";

export interface StaticScanFinding {
	ruleId: string;
	title: string;
	line: number;
	evidence: string;
}

export interface StaticScanResult {
	runId: string;
	state: "DONE";
	findings: StaticScanFinding[];
	errors: string[];
	timedOut: string[];
}

interface PatternSpec {
	bad: RegExp;
	ruleId: string;
	title: string;
}

const RULE_SPECS: Record<StaticScanRuleId, PatternSpec[]> = {
	"static-dangerous-flag": [
		{
			bad: /--dangerously-skip-permissions|--no-sandbox|--allow-all/i,
			ruleId: "RT-SC-001",
			title: "Permission bypass flag",
		},
	],
	"static-stale-dep": [
		{
			bad: /"highlight\.js"\s*:\s*"[^"]*\b10\./,
			ruleId: "RT-SC-002",
			title: "Stale dependency: highlight.js",
		},
	],
	"static-sms-otp-hardening": [
		{
			bad: /(?:log|console\.(?:log|info|warn|error|debug)|print)\s*\([^)]*\b(?:otp|mfa|sms)(?:[_-]?\w+)?\b/i,
			ruleId: "RT-SC-010",
			title: "Insecure SMS/OTP handling",
		},
		{
			bad: /(?:otp|verification|mfa|auth)_?code\s*[:=]\s*["'`][0-9]{4,8}["'`]/i,
			ruleId: "RT-SC-010",
			title: "Hardcoded verification code",
		},
		{
			bad: /(?:send|dispatch|deliver)(?:Otp|Code|Sms|Mfa)\w*\s*\([^)]*\b(?:req\.|request\.|body\.|params\.|query\.|args\.)/i,
			ruleId: "RT-SC-010",
			title: "Unvalidated verification code destination",
		},
		{
			bad: /if\s*\(\s*(?:otp|code|token)\s*(?:===?|==)\s*(?:otp|code|token)\s*\)/i,
			ruleId: "RT-SC-010",
			title: "Self-compared verification token",
		},
	],
	"static-phishing-pretext": [
		{
			bad: /\b(?:redirect(?:[_-]?url)?|returnUrl|return_url|continueUrl|dest(?:ination)?)\s*[:=]\s*(?:req\.|request\.|params\.|query\.|body\.)/i,
			ruleId: "RT-SC-011",
			title: "Caller-controlled post-login redirect",
		},
		{
			bad: /\b(?:exists|found|notFound|noSuchUser|unknownUser)(?:Response|Status|Message|Error)\b|(?:unknown user|no such user|user not found)["'`]/i,
			ruleId: "RT-SC-011",
			title: "Account existence leakage",
		},
		{
			bad: /(?:resetPassword|forgotPassword|verifyReset)\w*\s*\([^)]*(?:body\.email|req\.body\.email)/i,
			ruleId: "RT-SC-011",
			title: "Unbound reset dispatch",
		},
	],
};

/** Run offline regex checks on added patch lines and record an append-only JSONL audit log. */
export function scanStaticPatch(
	runId: string,
	content: string,
	ruleIds: StaticScanRuleId[],
	auditPath: string,
): StaticScanResult {
	mkdirSync(dirname(auditPath), { recursive: true });
	const lines = content.split("\n");
	const findings: StaticScanFinding[] = [];
	const record = (actor: string, event: string, detail?: Record<string, unknown>): void => {
		appendFileSync(
			auditPath,
			`${JSON.stringify({ at: new Date().toISOString(), runId, actor, event, ...(detail ? { detail } : {}) })}\n`,
			{ mode: 0o600 },
		);
	};

	record("engine", "engine:running");
	for (const id of ruleIds) {
		const specs = RULE_SPECS[id];
		let hits = 0;
		lines.forEach((line, index) => {
			for (const spec of specs) {
				if (spec.bad.test(line)) {
					hits++;
					findings.push({
						ruleId: spec.ruleId,
						title: spec.title,
						line: index + 1,
						evidence: line.trim().slice(0, 200),
					});
					break;
				}
			}
		});
		record(id, "case:completed", { hits });
	}
	record("engine", "engine:done", { findings: findings.length });
	return { runId, state: "DONE", findings, errors: [], timedOut: [] };
}
