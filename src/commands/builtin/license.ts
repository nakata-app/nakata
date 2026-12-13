import type { LocalCommand } from "../types.ts";
import { resolveEntitlement, saveLicenseToken } from "../../license/store.ts";
import { verifyLicense } from "../../license/verify.ts";
import {
	PRICING_URL,
	activeEntitlementsProfile,
} from "../../license/entitlements.ts";
import { formatAccessSummary } from "../../license/access.ts";
import { getTrialNotifyEmail } from "../../license/trial-notify.ts";
import { getTrialWarning } from "../../license/trial-warnings.ts";
import { registerEmail } from "../../license/register.ts";

function nowSeconds(): number {
	return Math.floor(Date.now() / 1000);
}

function fmtExpiry(exp: number | null): string {
	if (exp === null) return "perpetual";
	return new Date(exp * 1000).toISOString().slice(0, 10);
}

// /license [<token>]
// /license email <addr>  — opt-in for trial reminders (webhook + future email)
export const licenseCommand: LocalCommand = {
	type: "local",
	name: "license",
	description:
		"Show plan/trial, set notify email, or activate: /license [<key>|email <addr>].",
	async execute(input) {
		const now = nowSeconds();
		const args = input.args.map((a) => a.trim()).filter(Boolean);

		if (args[0]?.toLowerCase() === "email") {
			const addr = args.slice(1).join(" ").trim();
			if (!addr) {
				const cur = getTrialNotifyEmail();
				return {
					content: cur
						? `Notify email: ${cur}\n  Change: /license email you@domain.com`
						: "No email on file.\n  Set: /license email you@domain.com\n  Optional. Used for release notes and a reminder before your free year ends.",
				};
			}
			// Saves locally AND posts to the vendor list. A network failure still
			// keeps the local copy, so the user never has to retype it.
			const reg = await registerEmail(addr);
			if (!reg.ok && reg.error === "invalid email") {
				return { content: `Invalid email: ${addr}`, isError: true };
			}
			if (!reg.ok) {
				return {
					content:
						`Saved locally: ${addr}\n` +
						`  Could not reach the list right now (${reg.error}); it will be sent on a later run.`,
				};
			}
			return {
				content:
					(reg.existing
						? `Already on the list: ${addr}`
						: `Signed up: ${addr}`) +
					"\n  You will get release notes and one reminder before the free year ends. Unsubscribe any time by replying.",
			};
		}

		const token = args.join(" ").trim();

		if (!token) {
			const ent = resolveEntitlement(now);
			const profile = activeEntitlementsProfile();
			const w = getTrialWarning(now, undefined, { startTrial: false });
			const lines = [`Plan: ${ent.tier} (Apache-2.0 Open Source)`, `  Profile: ${profile}`];
			if (ent.sub) lines.push(`  Licensed to: ${ent.sub}`);
			if (ent.expired) {
				lines.push("  Cloud license expired; local open-source BYOK mode active.");
			}
			if (w.line) lines.push(`  ${w.line}`);
			lines.push(...formatAccessSummary(now));
			const notify = getTrialNotifyEmail();
			if (notify) lines.push(`  Notify email: ${notify}`);
			if (ent.tier === "free" && !ent.sub) {
				lines.push("  Local BYOK usage requires no license key.");
				lines.push(`  Optional cloud gateway & media credits: ${PRICING_URL}`);
			}
			return { content: lines.join("\n") };
		}

		const res = verifyLicense(token, now);
		if (!res.valid) {
			return { content: `License rejected: ${res.reason}`, isError: true };
		}
		if (res.expired) {
			return {
				content: `That license expired on ${fmtExpiry(res.payload.exp)}. Renew to activate.`,
				isError: true,
			};
		}
		if (!saveLicenseToken(token, now)) {
			return { content: "Could not save the license (write failed).", isError: true };
		}
		const lines = [
			`Activated ${res.payload.tier} plan for ${res.payload.sub} (expires ${fmtExpiry(res.payload.exp)}).`,
		];
		return { content: lines.join("\n") };
	},
};
