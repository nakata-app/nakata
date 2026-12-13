/**
 * WhatsApp customer registry sync (pull side).
 *
 * The registry lives on the operator's machine (where the daemon runs), but
 * subscriptions happen on Lemon Squeezy -> a Cloudflare worker. The worker
 * exposes the authoritative customer list (fed by the Lemon webhook, incl.
 * subscription_cancelled -> active:false). The daemon PULLS it on a short
 * interval and reconciles into customers.json, so a cancellation is revoked
 * within one interval without any inbound connection to the operator's Mac.
 *
 * Fail-safe posture: a failed/garbage fetch changes NOTHING (returns null),
 * it never wipes the local registry. Reconcile only overwrites subscriber
 * records (tier/active); the local monthly `usage` counters are preserved, so
 * the sync can never hand a customer a fresh quota by reappearing.
 */
import type { CustomerRegistry, Tier } from "./whatsapp-customers.ts";
import {
	boundedText,
	exactHandle,
	gatewayResponseJson,
	hasControl,
	plainRecord,
	validJid,
	validToken,
} from "./security.ts";

/** One subscriber record as served by the worker. `renewsOn` (ISO date) is the
 *  Lemon billing-renewal day, used later to anchor the quota reset. */
export interface RemoteCustomer {
	jid: string;
	email: string;
	tier: Tier;
	active: boolean;
	renewsOn?: string;
}

function isTier(v: unknown): v is Tier {
	return v === "pro" || v === "team";
}

function validIsoDate(value: string): boolean {
	return (
		!hasControl(value) &&
		/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2}))?$/.test(
			value,
		) &&
		Number.isFinite(Date.parse(value))
	);
}

function validEmail(value: unknown): value is string {
	return (
		typeof value === "string" &&
		!hasControl(value) &&
		exactHandle(value.trim()) !== null &&
		value.includes("@")
	);
}

function validEndpoint(value: string): boolean {
	if (
		typeof value !== "string" ||
		hasControl(value) ||
		value.trim() !== value ||
		value.length > 4096
	)
		return false;
	try {
		const url = new URL(value);
		return (
			url.protocol === "https:" && !url.username && !url.password && !url.hash
		);
	} catch {
		return false;
	}
}

/** Validate + normalize the worker payload into RemoteCustomer[], or null if
 *  any part of the snapshot is wrong. Snapshot validation is intentionally
 *  all-or-nothing: silently dropping one malformed row would make reconcile
 *  treat that customer as absent and revoke a valid local subscription. */
export function parseCustomerList(payload: unknown): RemoteCustomer[] | null {
	if (!plainRecord(payload)) return null;
	const rows = (payload as { customers?: unknown }).customers;
	if (!Array.isArray(rows) || rows.length > 10_000) return null;
	const out: RemoteCustomer[] = [];
	const seen = new Set<string>();
	for (const raw of rows) {
		if (!plainRecord(raw)) return null;
		const row = raw as Record<string, unknown>;
		if (
			typeof row.jid !== "string" ||
			!validJid(row.jid) ||
			typeof row.email !== "string" ||
			!validEmail(row.email) ||
			!isTier(row.tier) ||
			typeof row.active !== "boolean" ||
			(row.renewsOn !== undefined &&
				(typeof row.renewsOn !== "string" || !validIsoDate(row.renewsOn))) ||
			seen.has(row.jid)
		) {
			return null;
		}
		seen.add(row.jid);
		const customer: RemoteCustomer = {
			jid: row.jid,
			email: row.email.trim(),
			tier: row.tier,
			active: row.active,
		};
		if (typeof row.renewsOn === "string") customer.renewsOn = row.renewsOn;
		out.push(customer);
	}
	return out;
}

/** Reconcile a remote list into the registry. Overwrites subscriber records
 *  (add/update tier + active), and marks any local customer ABSENT from the
 *  remote list as inactive (a delete on the worker = revoke, never a lingering
 *  grant). Monthly usage counters are preserved. Mutates reg; caller persists.
 *  Returns how many records were applied. */
export function reconcileCustomers(
	reg: CustomerRegistry,
	remote: RemoteCustomer[],
	now: Date = new Date(),
): number {
	if (
		!(now instanceof Date) ||
		!Number.isFinite(now.getTime()) ||
		now.getTime() < 0
	)
		throw new Error("invalid sync timestamp");
	const validated = parseCustomerList({ customers: remote });
	if (!validated) throw new Error("invalid sync snapshot");
	const linkedAt = now.toISOString();
	const seen = new Set<string>();
	for (const r of validated) {
		seen.add(r.jid);
		const prev = reg.byJid.get(r.jid);
		reg.byJid.set(r.jid, {
			email: r.email,
			tier: r.tier,
			active: r.active,
			linkedAt: prev?.linkedAt ?? linkedAt,
		});
	}
	// A customer the worker no longer lists is revoked (inactive), not deleted,
	// so their usage history survives for audit.
	for (const [jid, c] of reg.byJid) {
		if (!seen.has(jid) && c.active) reg.byJid.set(jid, { ...c, active: false });
	}
	return remote.length;
}

/** Fetch + parse the worker's customer list. Returns null on any network,
 *  auth, or shape failure so the caller leaves the local registry as-is. */
export async function fetchCustomerList(
	url: string,
	token: string,
	fetchImpl: typeof fetch = fetch,
): Promise<RemoteCustomer[] | null> {
	try {
		if (!validEndpoint(url) || !validToken(token)) return null;
		const signal = AbortSignal.timeout(10_000);
		const res = await fetchImpl(url, {
			headers: { authorization: `Bearer ${token}` },
			signal,
			redirect: "error",
		});
		return parseCustomerList(await gatewayResponseJson(res, signal));
	} catch {
		return null;
	}
}

// A linking code has a distinctive fixed shape (SVK-XXXXXX, 6 upper alnum) so
// the bot can tell a verification attempt from ordinary chatter and reply ONLY
// to real attempts, never to random strangers (a personal-number ban vector).
const CODE_RE = /\bSVK-([0-9A-Z]{6})\b/i;

/** Extract a linking code from a message, normalized to upper-case, or null. */
export function parseVerifyCode(
	text: string | null | undefined,
): string | null {
	if (!boundedText(text) || !text || hasControl(text)) return null;
	const m = CODE_RE.exec(text.trim());
	return m ? `SVK-${m[1].toUpperCase()}` : null;
}

export type VerifyResult =
	| { ok: true; email: string; tier: Tier }
	| { ok: false };

/** Redeem a linking code for a WhatsApp number against the worker: the worker
 *  binds the (WhatsApp-authenticated) jid to the subscription behind the code
 *  and returns the plan. Returns null on any network/shape failure (caller
 *  treats null as "try again", NOT as a grant). */
export async function verifyCode(
	url: string,
	token: string,
	jid: string,
	code: string,
	fetchImpl: typeof fetch = fetch,
): Promise<VerifyResult | null> {
	try {
		if (
			!validEndpoint(url) ||
			!validToken(token) ||
			!validJid(jid) ||
			typeof code !== "string" ||
			!/^SVK-[0-9A-Z]{6}$/.test(code) ||
			hasControl(code)
		)
			return null;
		const signal = AbortSignal.timeout(10_000);
		const res = await fetchImpl(url, {
			method: "POST",
			headers: {
				authorization: `Bearer ${token}`,
				"content-type": "application/json",
			},
			body: JSON.stringify({ jid, code }),
			signal,
			redirect: "error",
		});
		const body = await gatewayResponseJson(res, signal);
		if (body?.ok === true && validEmail(body.email) && isTier(body.tier)) {
			return { ok: true, email: body.email.trim(), tier: body.tier };
		}
		if (body?.ok === false) return { ok: false };
		return null;
	} catch {
		return null;
	}
}
