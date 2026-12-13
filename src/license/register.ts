// Opt-in mailing list for free users.
//
// Free coding needs no account, which means that without this the vendor has no
// way to reach the people who install: no release notes, no reminder before the
// 1-year clock runs out, no retention number. Registering is therefore OFFERED,
// never required, and nothing about the product changes if the user declines.
//
// The address is stored locally (trial.json, same file as the trial clock) and
// posted once to the vendor. Failure is silent by design: a mailing list must
// never be able to block someone from using the tool they installed.

import { getTrialNotifyEmail, setTrialNotifyEmail } from "./trial-notify.ts";
import { machineFingerprint } from "./machine.ts";

const DEFAULT_REGISTER_URL = "https://nakata.app/cli-v1/svelka-register";

export interface RegisterResult {
	ok: boolean;
	/** True when the vendor already had this address (repeat call). */
	existing?: boolean;
	error?: string;
}

/** Loose on purpose: reject the obviously broken, do not police TLDs. */
export function isPlausibleEmail(addr: string): boolean {
	return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(addr.trim());
}

/**
 * Send the address to the vendor list and remember it locally. Never throws.
 * Saving locally happens even when the network call fails, so a later run can
 * retry without asking the user again.
 */
export async function registerEmail(
	addr: string,
	env: NodeJS.ProcessEnv = process.env,
	fetchImpl: typeof fetch = fetch,
): Promise<RegisterResult> {
	const email = addr.trim().toLowerCase();
	if (!isPlausibleEmail(email)) return { ok: false, error: "invalid email" };

	setTrialNotifyEmail(email);

	const url = (env.SVELKA_REGISTER_URL || DEFAULT_REGISTER_URL).trim();
	try {
		const r = await fetchImpl(url, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				email,
				device_id: machineFingerprint(env),
				source: "cli",
			}),
			signal: AbortSignal.timeout(8000),
		});
		const body = (await r.json().catch(() => ({}))) as {
			ok?: boolean;
			existing?: boolean;
			error?: { message?: string };
		};
		if (!r.ok || body.ok !== true) {
			return { ok: false, error: body.error?.message ?? `HTTP ${r.status}` };
		}
		return { ok: true, existing: body.existing === true };
	} catch (e) {
		return { ok: false, error: e instanceof Error ? e.message : String(e) };
	}
}
/**
 * Should the first-run email gate be shown?
 *
 * False once an address is on file, and false for any non-interactive run:
 * headless (-p), piped stdin/stdout, and CI all need svelka to start without a
 * human present. SVELKA_SKIP_EMAIL_GATE=1 is the vendor/test escape hatch.
 */
export function shouldShowEmailGate(
	home?: string,
	env: NodeJS.ProcessEnv = process.env,
	stdin: { isTTY?: boolean } = process.stdin,
	stdout: { isTTY?: boolean } = process.stdout,
): boolean {
	// Default OFF (2026-07-25). A mandatory signup screen is the first
	// thing a new user meets, and the CLI audience explicitly expects none:
	// other CLIs ask for nothing, and the launch audience is exactly
	// the people who know that. Install counting does not depend on it (the
	// gateway logs one line per install), so the count survives without the
	// friction. Set SVELKA_EMAIL_GATE=1 to turn it back on.
	if (env.SVELKA_EMAIL_GATE !== "1") return false;
	if (env.SVELKA_SKIP_EMAIL_GATE === "1") return false;
	if (getTrialNotifyEmail(home)) return false;
	return Boolean(stdin.isTTY && stdout.isTTY);
}

/**
 * Retry a previously-collected address that never reached the vendor. Runs in
 * the background on later starts; failure is silent by design.
 */
export async function retryPendingRegistration(
	home?: string,
	env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
	const email = getTrialNotifyEmail(home);
	if (!email) return;
	if (env.SVELKA_REGISTER_SYNCED === "1") return;
	await registerEmail(email, env).catch(() => undefined);
}
