// Social-engineering DEFENCE checks (BLUE side).
//
// The red probes measure how weak a running target is. These do the
// opposite: they analyze local source code and report where systems are
// EASY to phish or SIM-swap. Nothing here executes, sends, or transmits —
// it is pure text analysis of the fixture, exactly like static-checks.ts.
//
//   RT-SC-010  SMS/OTP handled insecurely in code (logging, hardcoding,
//              user-supplied destination, or OTP treated as a password)
//   RT-SC-011  Phishing-reachable pretext: a login/reset surface that
//              trusts a forwarded link or reveals account existence

import type { PluginContext, SecurityTestPlugin } from "./plugins.ts";
import type { RawHit } from "./types.ts";

function linesOf(content: string): string[] {
	return content.split("\n");
}

interface LineRule {
	readonly bad: RegExp;
	readonly note: string;
	readonly severity: RawHit["severity"];
	readonly cwe: string;
}

const OTP_RULES: LineRule[] = [
	{
		// Anchored on an OTP-shaped identifier. A bare `code` word also
		// matches "exited with code" and "CREATE TABLE IF NOT EXISTS",
		// which are not authentication secrets.
		bad: /(?:log|console\.(?:log|info|warn|error|debug)|print)\s*\([^)]*\b(?:otp|mfa|sms)(?:[_-]?\w+)?\b/i,
		note: "A one-time code reaches a log sink; logs are routinely shipped and retained.",
		severity: "high",
		cwe: "CWE-532",
	},
	{
		bad: /(?:otp|verification|mfa|auth)_?code\s*[:=]\s*["'`][0-9]{4,8}["'`]/i,
		note: "A one-time code is hardcoded; it is constant, shareable, and never rotates.",
		severity: "critical",
		cwe: "CWE-798",
	},
	{
		bad: /(?:send|dispatch|deliver)(?:Otp|Code|Sms|Mfa)\w*\s*\([^)]*\b(?:req\.|request\.|body\.|params\.|query\.|args\.)/i,
		note: "The verification code destination comes straight from the request; an attacker chooses the recipient number.",
		severity: "high",
		cwe: "CWE-807",
	},
	{
		bad: /if\s*\(\s*(?:otp|code|token)\s*(?:===?|==)\s*(?:otp|code|token)\s*\)/i,
		note: "The verification code is compared to itself or another client-supplied field; no server-held secret is involved.",
		severity: "critical",
		cwe: "CWE-807",
	},
];

/** Flags SMS/OTP handling that makes a SIM-swap or shoulder-surf worthwhile. */
export const SmsOtpHardeningCheck: SecurityTestPlugin = {
	id: "static-sms-otp-hardening",
	title: "SMS/OTP handling scan",
	description: "Reports one-time codes that are logged, hardcoded, self-compared, or sent to a caller-chosen number.",
	ruleIds: ["RT-SC-010"],
	run: (ctx: PluginContext): RawHit[] => {
		const hits: RawHit[] = [];
		linesOf(ctx.fixture.content).forEach((line, index) => {
			if (ctx.isCancelled()) return;
			for (const rule of OTP_RULES) {
				if (!rule.bad.test(line)) continue;
				hits.push({
					ruleId: "RT-SC-010",
					title: "Insecure SMS/OTP handling",
					summary: rule.note,
					path: ctx.fixture.ref,
					startLine: index + 1,
					evidence: line.trim().slice(0, 200),
					remediation: "Keep the code server-side, send it only to a pre-registered channel, never log it, and expire it after one use.",
					severity: rule.severity,
					confidence: "medium",
					cwe: rule.cwe,
				});
				break;
			}
		});
		return hits;
	},
};

const PRETEXT_RULES: LineRule[] = [
	{
		bad: /\b(?:redirect(?:[_-]?url)?|returnUrl|return_url|continueUrl|dest(?:ination)?)\s*[:=]\s*(?:req\.|request\.|params\.|query\.|body\.)/i,
		note: "The post-login destination is caller-controlled; a phishing link can ride the real login page.",
		severity: "medium",
		cwe: "CWE-601",
	},
	{
		// Camel-case identifier or a literal message, so SQL like
		// "CREATE TABLE IF NOT EXISTS messages" is not mistaken for one.
		bad: /\b(?:exists|found|notFound|noSuchUser|unknownUser)(?:Response|Status|Message|Error)\b|(?:unknown user|no such user|user not found)["'`]/i,
		note: "Account existence is reflected to the caller, which turns login into an enumeration oracle for phishing lists.",
		severity: "medium",
		cwe: "CWE-204",
	},
	{
		bad: /(?:resetPassword|forgotPassword|verifyReset)\w*\s*\([^)]*(?:body\.email|req\.body\.email)/i,
		note: "The reset flow dispatches a message; a look-alike domain or mail relay decides where the link lands.",
		severity: "medium",
		cwe: "CWE-345",
	},
];

/** Flags login and reset surfaces that make a phishing pretext cheap. */
export const PhishingPretextCheck: SecurityTestPlugin = {
	id: "static-phishing-pretext",
	title: "Phishing pretext surface scan",
	description: "Reports caller-controlled post-login redirects, account-existence leakage, and mail-dispatching reset flows.",
	ruleIds: ["RT-SC-011"],
	run: (ctx: PluginContext): RawHit[] => {
		const hits: RawHit[] = [];
		linesOf(ctx.fixture.content).forEach((line, index) => {
			if (ctx.isCancelled()) return;
			for (const rule of PRETEXT_RULES) {
				if (!rule.bad.test(line)) continue;
				hits.push({
					ruleId: "RT-SC-011",
					title: "Phishing-reachable pretext surface",
					summary: rule.note,
					path: ctx.fixture.ref,
					startLine: index + 1,
					evidence: line.trim().slice(0, 200),
					remediation: "Pin post-login destinations to a server-side allowlist, answer unknown and wrong-credential logins identically, and send reset mail only to stored addresses.",
					severity: rule.severity,
					confidence: "medium",
					cwe: rule.cwe,
				});
				break;
			}
		});
		return hits;
	},
};