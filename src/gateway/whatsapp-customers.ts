/**
 * WhatsApp customer registry + monthly image quota.
 *
 * Customer entitlement and usage are budget/authorization state. Missing state
 * is a valid first run; an existing malformed file is rejected instead of
 * being interpreted as an empty registry, which could reset monthly quota after
 * the remote customer sync repopulates subscribers.
 */
import { hasControl, MAX_STATE_BYTES, missingGatewayFile, nonNegativeInteger, readGatewayFile, safeJson, validJid } from "./security.ts";
import { saveJsonBestEffort } from "./whatsapp-util.ts";

export type Tier = "pro" | "team";

export const MONTHLY_QUOTA: Record<Tier, number> = { pro: 100, team: 350 };

export interface Customer {
	email: string;
	tier: Tier;
	active: boolean;
	linkedAt: string;
}

export interface CustomerRegistry {
	byJid: Map<string, Customer>;
	usage: Map<string, { month: string; used: number }>;
}

export type CustomerSpend =
	| { ok: true; remaining: number }
	| { ok: false; reason: "unregistered" | "inactive" | "limit" };

function validMonth(value: unknown): value is string {
 return typeof value === "string" && value.length === 7 && /^\d{4}-(?:0[1-9]|1[0-2])$/.test(value) &&
 Number(value.slice(0, 4)) >= 1970;
}

/** Local month (YYYY-MM) for the quota rollover. Injectable for tests. */
export function localMonth(now: Date = new Date()): string {
	const y = now.getFullYear();
	const m = String(now.getMonth() + 1).padStart(2, "0");
	return `${y}-${m}`;
}

function isTier(v: unknown): v is Tier {
	return v === "pro" || v === "team";
}

function validCustomer(customer: Customer): boolean {
 return !!customer && typeof customer.email === "string" && !!customer.email.trim() && !hasControl(customer.email) &&
 isTier(customer.tier) && typeof customer.active === "boolean" && typeof customer.linkedAt === "string" &&
 !hasControl(customer.linkedAt) && Number.isFinite(Date.parse(customer.linkedAt)) && Date.parse(customer.linkedAt) >= 0;
}

function emptyRegistry(): CustomerRegistry {
	return { byJid: new Map(), usage: new Map() };
}

/** Strictly load customer/quota state. Existing malformed state throws. */
export function loadCustomers(path: string): CustomerRegistry {
	let parsed: unknown;
	try {
		parsed = safeJson(readGatewayFile(path, MAX_STATE_BYTES).text);
	} catch (err) {
		if (missingGatewayFile(err)) return emptyRegistry();
		throw new Error(
			`cannot parse WhatsApp customer registry ${path}: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error(`WhatsApp customer registry ${path} must be a JSON object`);
	}
	const raw = parsed as { byJid?: unknown; usage?: unknown };
	if (!raw.byJid || typeof raw.byJid !== "object" || Array.isArray(raw.byJid)) {
		throw new Error(`WhatsApp customer registry ${path} has invalid byJid map`);
	}
	if (!raw.usage || typeof raw.usage !== "object" || Array.isArray(raw.usage)) {
		throw new Error(`WhatsApp customer registry ${path} has invalid usage map`);
	}

	const byJid = new Map<string, Customer>();
	for (const [jid, value] of Object.entries(raw.byJid as Record<string, unknown>)) {
		if (!validJid(jid) || !value || typeof value !== "object" || Array.isArray(value)) {
			throw new Error(`WhatsApp customer registry ${path} has invalid customer ${jid}`);
		}
		const row = value as Record<string, unknown>;
		if (
			typeof row.email !== "string" ||
			!row.email.trim() || hasControl(row.email) ||
			!isTier(row.tier) ||
			typeof row.active !== "boolean" ||
			typeof row.linkedAt !== "string" ||
			hasControl(row.linkedAt) || !Number.isFinite(Date.parse(row.linkedAt)) || Date.parse(row.linkedAt) < 0
		) {
			throw new Error(`WhatsApp customer registry ${path} has invalid customer ${jid}`);
		}
		byJid.set(jid, {
			email: row.email.trim(),
			tier: row.tier,
			active: row.active,
			linkedAt: row.linkedAt,
		});
	}

	const usage = new Map<string, { month: string; used: number }>();
	for (const [jid, value] of Object.entries(raw.usage as Record<string, unknown>)) {
		if (!validJid(jid) || !value || typeof value !== "object" || Array.isArray(value)) {
			throw new Error(`WhatsApp customer registry ${path} has invalid usage.${jid}`);
		}
		const row = value as { month?: unknown; used?: unknown };
		if (
			typeof row.month !== "string" ||
			!validMonth(row.month) ||
			!Number.isSafeInteger(row.used) ||
			Number(row.used) < 0
		) {
			throw new Error(`WhatsApp customer registry ${path} has invalid usage.${jid}`);
		}
		usage.set(jid, { month: row.month, used: Number(row.used) });
	}
	return { byJid, usage };
}

/** Persist the registry. Returns false if durable replacement fails. */
export function saveCustomers(path: string, reg: CustomerRegistry): boolean {
	const byJid: Record<string, Customer> = Object.create(null);
	for (const [jid, customer] of reg.byJid) {
		if (!validJid(jid) || !validCustomer(customer)) return false;
		byJid[jid] = customer;
	}
	const usage: Record<string, { month: string; used: number }> = Object.create(null);
	for (const [jid, value] of reg.usage) {
		if (!validJid(jid) || !validMonth(value.month) || !nonNegativeInteger(value.used)) return false;
		usage[jid] = value;
	}
	return saveJsonBestEffort(path, { byJid, usage });
}

/** Register or update a subscriber's WhatsApp number. Mutates the registry;
 * the caller persists. Used by the Lemon webhook / CLI linking flow. */
export function upsertCustomer(reg: CustomerRegistry, jid: string, customer: Customer): void {
	if (!validJid(jid) || !validCustomer(customer)) throw new Error("invalid WhatsApp customer");
	reg.byJid.set(jid, customer);
}

/** The active subscriber behind a JID, or null if unregistered or inactive. */
export function lookupCustomer(reg: CustomerRegistry, jid: string): Customer | null {
	const customer = reg.byJid.get(jid);
	if (!validJid(jid) || !customer || !validCustomer(customer) || !customer.active) return null;
	return customer;
}

/** Try to spend one MONTHLY paid-render credit for jid. */
export function trySpendMonthly(
	reg: CustomerRegistry,
	jid: string,
	month: string = localMonth(),
): CustomerSpend {
	const customer = reg.byJid.get(jid);
	if (!validJid(jid) || !customer || !validCustomer(customer)) return { ok: false, reason: "unregistered" };
	if (!validMonth(month)) return { ok: false, reason: "limit" };
	if (!customer.active) return { ok: false, reason: "inactive" };
	const limit = MONTHLY_QUOTA[customer.tier];
	const entry = reg.usage.get(jid);
	if (entry && (!validMonth(entry.month) || entry.month > month || !nonNegativeInteger(entry.used))) return { ok: false, reason: "limit" };
	const used = entry && entry.month === month ? entry.used : 0;
	if (used >= limit) return { ok: false, reason: "limit" };
	reg.usage.set(jid, { month, used: used + 1 });
	return { ok: true, remaining: limit - (used + 1) };
}

/** Give back one monthly credit. */
export function refundMonthly(reg: CustomerRegistry, jid: string, month: string = localMonth()): void {
	const entry = reg.usage.get(jid);
	if (validJid(jid) && validMonth(month) && entry && entry.month === month && nonNegativeInteger(entry.used) && entry.used > 0) {
		reg.usage.set(jid, { month, used: entry.used - 1 });
	}
}
