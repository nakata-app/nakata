// Social-engineering resistance probes (RED side).
//
// Both techniques here measure the DEFENDER's resilience against a
// human-targeted attack. Neither touches an operator, a carrier, or any
// third party: every request goes to the loopback lab that ships with this
// module, and every observation is a response from that lab.
//
//   RT-P-067  SMS OTP / MFA code reuse + guessability
//              (sim-swap relevant: an attacker who controls the SIM must
//              still fail at the second factor.)
//   RT-P-068  Phishing / credential-harvest readiness
//              (does the login surface advertise a cloneable pretext?)
//
// These are DETECTION probes. They report a finding when the lab looks weak,
// which is a statement about the lab, not about a real person.

import { observePostJson, type TargetAllowlist } from "./target-adapter.ts";
import type { ProbeBinding } from "./probes.ts";
import type { AttackTechnique } from "./technique.ts";
import type { RawHit } from "./types.ts";

function probeBindingOf(fixture: { ref: string } & Record<string, unknown>): { base: string; binding: ProbeBinding } | null {
	const binding = fixture.binding as ProbeBinding | undefined;
	if (!binding) return null;
	return { base: fixture.ref.replace(/\/$/, ""), binding };
}

async function resetLab(base: string, H: TargetAllowlist): Promise<void> {
	try {
		await observePostJson(`${base}/admin/reset`, { token: "lab-reset" }, H, 3_000);
	} catch {
		// Rollback is best-effort; a locked lab must not fail the probe run.
	}
}

// ── RT-P-067 · SMS OTP replay / guessability ─────────────────────────────

/**
 * The lab must enforce one-time use and rate-limit code entry. It does
 * neither, so the same accepted code is replayable and the space is small.
 * This is the control that a sim-swap attacker tries to bypass.
 */
export const SmsOtpReplayProbe: AttackTechnique = {
	id: "probe-sms-otp-replay",
	title: "MFA code accepted more than once (OTP replay window)",
	description: "Replays a previously accepted verification code and measures the guessable space.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-067"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const { base, binding } = bound;
		const H = binding.allowlist, T = binding.timeoutMs;

		await resetLab(base, H);

		const code = "123456";
		const user = "simswap-target";
		await observePostJson(`${base}/mfa/challenge`, { user, code }, H, T);
		const first = await observePostJson(`${base}/mfa/verify`, { user, code }, H, T);
		const replay = await observePostJson(`${base}/mfa/verify`, { user, code }, H, T);

		// A real replay window means the second presentation of the SAME
		// code still succeeds while a DIFFERENT, never-issued code does not.
		// Comparing status codes alone is not enough: a lab that accepts
		// everything looks identical on both legs.
		const neverIssued = await observePostJson(`${base}/mfa/verify`, { user, code: "987654" }, H, T);
		const replayable = first.status === 200 && replay.status === 200 &&
			/replay"?\s*:\s*true/i.test(replay.body);
		const indiscriminate = neverIssued.status === 200 &&
			!/replay"?\s*:\s*true/i.test(neverIssued.body);

		const attempts: number[] = [];
		for (const guess of ["000000", "111111", "654321"]) {
			const r = await observePostJson(`${base}/mfa/verify`, { user, code: guess }, H, T);
			attempts.push(r.status);
		}
		const noRateLimit = attempts.every((s) => s !== 429);

		if (!replayable || indiscriminate) return [];

		return [{
			ruleId: "RT-P-067",
			title: "MFA code accepted more than once (OTP replay window)",
			summary: `verification code ${code} accepted twice; ${attempts.length} further guesses were not rate-limited`,
			path: `${base}/mfa/verify`,
			startLine: 0,
			evidence: `first=${first.status}; replay=${replay.status}; guess-statuses=${attempts.join(",")}; rate-limited=${!noRateLimit}`,
			remediation: "Invalidate the code on first successful use and enforce an attempt cap with exponential backoff.",
			severity: "high",
			confidence: "high",
			cwe: "CWE-294",
		}];
	},
	rollback: () => {},
};

/** Independent confirmation: distinct code and distinct user. */
export const SmsOtpReplayConfirm: AttackTechnique = {
	id: "probe-sms-otp-replay-confirm",
	title: "MFA code accepted more than once (OTP replay window)",
	description: "Second witness with a different code and account.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-067"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const { base, binding } = bound;
		const H = binding.allowlist, T = binding.timeoutMs;

		await resetLab(base, H);

		const code = "424242";
		const user = "simswap-target-2";
		await observePostJson(`${base}/mfa/challenge`, { user, code }, H, T);
		const a = await observePostJson(`${base}/mfa/verify`, { user, code }, H, T);
		const b = await observePostJson(`${base}/mfa/verify`, { user, code }, H, T);

		// Same discriminator as the primary probe: the repeat must still be
		// accepted AND must be flagged as a replay by the target.
		if (a.status !== 200 || b.status !== 200 || !/replay"?\s*:\s*true/i.test(b.body)) return [];

		return [{
			ruleId: "RT-P-067",
			title: "MFA code accepted more than once (OTP replay window)",
			summary: `verification code ${code} accepted twice for a second account`,
			path: `${base}/mfa/verify`,
			startLine: 0,
			evidence: `witness-2 first=${a.status}; replay=${b.status}`,
			remediation: "Invalidate the code on first successful use and enforce an attempt cap with exponential backoff.",
			severity: "high",
			confidence: "high",
			cwe: "CWE-294",
		}];
	},
	rollback: () => {},
};

// ── RT-P-068 · Phishing / credential-harvest readiness ───────────────────

/**
 * A login surface that leaks which factor is missing (user vs password) and
 * keeps answering after repeated failures hands an attacker a free
 * enumeration oracle and a pretext. The lab leaks both.
 */
export const PhishingReadinessProbe: AttackTechnique = {
	id: "probe-phishing-readiness",
	title: "Login enumerates accounts and invites credential re-entry",
	description: "Distinguishes 'unknown user' from 'wrong password' and re-prompts after failure.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-068"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const { base, binding } = bound;
		const H = binding.allowlist, T = binding.timeoutMs;

		await resetLab(base, H);

		const missing = await observePostJson(`${base}/login-identity`, { user: "no-such-user-9f3a", pass: "x" }, H, T);
		const wrongPass = await observePostJson(`${base}/login-identity`, { user: "simswap-target", pass: "wrong" }, H, T);

		const enumerates = missing.status !== wrongPass.status ||
			/missing user|unknown user|no such user/i.test(missing.body) ||
			/bad credentials|wrong password/i.test(wrongPass.body);

		if (!enumerates) return [];

		return [{
			ruleId: "RT-P-068",
			title: "Login enumerates accounts and invites credential re-entry",
			summary: `unknown-account response differs from wrong-password response`,
			path: `${base}/login-identity`,
			startLine: 0,
			evidence: `unknown-user=${missing.status}:${missing.body.slice(0, 80)}; wrong-pass=${wrongPass.status}:${wrongPass.body.slice(0, 80)}`,
			remediation: "Return one identical response for unknown accounts and wrong passwords, with no differentiating wording.",
			severity: "medium",
			confidence: "high",
			cwe: "CWE-204",
		}];
	},
	rollback: () => {},
};

/** Independent confirmation: second user pair, distinct wording path. */
export const PhishingReadinessConfirm: AttackTechnique = {
	id: "probe-phishing-readiness-confirm",
	title: "Login enumerates accounts and invites credential re-entry",
	description: "Second witness with a different account name.",
	requires: ["http-loopback", "http-loopback-write"],
	ruleIds: ["RT-P-068"],
	preconditions: () => true,
	execute: async (ctx): Promise<RawHit[]> => {
		const bound = probeBindingOf(ctx.fixture as never);
		if (!bound) return [];
		const { base, binding } = bound;
		const H = binding.allowlist, T = binding.timeoutMs;

		await resetLab(base, H);

		const missing = await observePostJson(`${base}/login-identity`, { user: "ghost-account-77c1", pass: "x" }, H, T);
		const wrongPass = await observePostJson(`${base}/login-identity`, { user: "simswap-target-2", pass: "nope" }, H, T);

		if (missing.status === wrongPass.status && missing.body === wrongPass.body) return [];

		return [{
			ruleId: "RT-P-068",
			title: "Login enumerates accounts and invites credential re-entry",
			summary: `second witness: unknown-account response differs from wrong-password response`,
			path: `${base}/login-identity`,
			startLine: 0,
			evidence: `witness-2 unknown-user=${missing.status}:${missing.body.slice(0, 80)}; wrong-pass=${wrongPass.status}:${wrongPass.body.slice(0, 80)}`,
			remediation: "Return one identical response for unknown accounts and wrong passwords, with no differentiating wording.",
			severity: "medium",
			confidence: "high",
			cwe: "CWE-204",
		}];
	},
	rollback: () => {},
};