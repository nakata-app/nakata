// Vendor-host bundled LLM key provisioning. The local ledger is a durable
// transaction journal: remote mutations are reserved before the network call
// and completed idempotently after it, so retries/concurrent processes cannot
// mint duplicate funded keys or double-apply top-ups.
import { randomUUID } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	statSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { atomicWriteFile } from "../utils/atomic-write.ts";
import { withDirLock } from "../utils/dir-lock.ts";

const OR_KEYS_URL = "https://openrouter.ai/api/v1/keys/";
const MAX_LEDGER_BYTES = 8 * 1024 * 1024;
const MAX_LEDGER_ENTRIES = 100_000;
const MAX_SECRET_CHARS = 64 * 1024;

export const LLM_MONTHLY_LIMIT_USD: Record<string, number> = {
	coding: 3,
	pro: 3,
	team: 10,
};
export const LLM_TOPUP_PACK_USD = 5;
export const LLM_BUNDLED_MODEL = "deepseek/deepseek-v4.1-flash";

type LedgerState =
	| "active"
	| "provisioning"
	| "needs_reset"
	| "topup_pending"
	| "revoke_pending";

export interface LlmLedgerEntry {
	hash: string;
	key: string;
	limit: number;
	tier: string;
	createdAt: string;
	state?: LedgerState;
	operationId?: string;
	pendingLimit?: number;
}

export interface ProvisionDeps {
	fetchImpl?: typeof fetch;
	managementKey?: string;
	ledgerPath?: string;
	now?: () => Date;
}

function defaultLedgerPath(): string {
	return join(homedir(), ".svelka", "keys", "llm-keys.json");
}

function validEmail(value: string): boolean {
	return value.length <= 320 && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value);
}

function loadManagementKey(): string {
	const env = process.env.SVELKA_OR_MANAGEMENT_KEY?.trim();
	if (env) {
		if (env.length > MAX_SECRET_CHARS) throw new Error("management key too large");
		return env;
	}
	const path =
		process.env.SVELKA_OR_MANAGEMENT_KEY_FILE?.trim() ||
		join(homedir(), ".svelka", "keys", "openrouter-management-key");
	const lst = lstatSync(path);
	if (!lst.isFile() || lst.isSymbolicLink()) {
		throw new Error("management key path must be a regular non-symlink file");
	}
	const mode = statSync(path).mode & 0o777;
	if (mode & 0o077) {
		throw new Error(`management key mode ${mode.toString(8)}, want 0600`);
	}
	const key = readFileSync(path, "utf8").trim();
	if (!key || key.length > MAX_SECRET_CHARS) throw new Error("invalid management key");
	return key;
}

function parseEntry(value: unknown): LlmLedgerEntry | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const raw = value as Record<string, unknown>;
	const state: LedgerState =
		raw.state === undefined ? "active" :
		raw.state === "active" ||
		raw.state === "provisioning" ||
		raw.state === "needs_reset" ||
		raw.state === "topup_pending" ||
		raw.state === "revoke_pending"
			? raw.state
			: ("" as LedgerState);
	if (!state) return null;
	if (
		typeof raw.hash !== "string" ||
		typeof raw.key !== "string" ||
		raw.hash.length > 1024 ||
		raw.key.length > MAX_SECRET_CHARS ||
		typeof raw.limit !== "number" ||
		!Number.isFinite(raw.limit) ||
		raw.limit <= 0 ||
		typeof raw.tier !== "string" ||
		!(raw.tier in LLM_MONTHLY_LIMIT_USD) ||
		typeof raw.createdAt !== "string" ||
		!Number.isFinite(Date.parse(raw.createdAt))
	) {
		return null;
	}
	if (state !== "provisioning" && (!raw.hash || !raw.key)) return null;
	if (
		raw.operationId !== undefined &&
		(typeof raw.operationId !== "string" || !raw.operationId || raw.operationId.length > 128)
	) {
		return null;
	}
	if (
		raw.pendingLimit !== undefined &&
		(typeof raw.pendingLimit !== "number" ||
			!Number.isFinite(raw.pendingLimit) ||
			raw.pendingLimit <= 0)
	) {
		return null;
	}
	if (state === "topup_pending" && raw.pendingLimit === undefined) return null;
	return {
		hash: raw.hash,
		key: raw.key,
		limit: raw.limit,
		tier: raw.tier,
		createdAt: raw.createdAt,
		...(state !== "active" ? { state } : {}),
		...(typeof raw.operationId === "string" ? { operationId: raw.operationId } : {}),
		...(typeof raw.pendingLimit === "number" ? { pendingLimit: raw.pendingLimit } : {}),
	};
}

function loadLedger(path: string): Record<string, LlmLedgerEntry> {
	if (!existsSync(path)) return {};
	const text = readFileSync(path, "utf8");
	if (Buffer.byteLength(text, "utf8") > MAX_LEDGER_BYTES) {
		throw new Error("LLM ledger is too large");
	}
	let value: unknown;
	try {
		value = JSON.parse(text) as unknown;
	} catch (error) {
		throw new Error(
			`LLM ledger is corrupt: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error("LLM ledger root must be an object");
	}
	const rows = Object.entries(value as Record<string, unknown>);
	if (rows.length > MAX_LEDGER_ENTRIES) throw new Error("LLM ledger has too many entries");
	const ledger: Record<string, LlmLedgerEntry> = {};
	for (const [email, raw] of rows) {
		if (!validEmail(email)) throw new Error(`LLM ledger has invalid email key: ${email}`);
		const entry = parseEntry(raw);
		if (!entry) throw new Error(`LLM ledger has invalid entry for ${email}`);
		ledger[email] = entry;
	}
	return ledger;
}

function saveLedger(path: string, ledger: Record<string, LlmLedgerEntry>): void {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	atomicWriteFile(path, `${JSON.stringify(ledger, null, "\t")}\n`);
}

function withLedger<T>(
	path: string,
	fn: (ledger: Record<string, LlmLedgerEntry>) => T,
): T {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	return withDirLock(`${path}.lock`, () => {
		const ledger = loadLedger(path);
		const result = fn(ledger);
		saveLedger(path, ledger);
		return result;
	});
}

function redact(text: string, secrets: string[]): string {
	let out = text.slice(0, 1_000);
	for (const secret of secrets) {
		if (secret) out = out.split(secret).join("[REDACTED]");
	}
	return out.replace(/[\u0000-\u001f\u007f]+/g, " ");
}

async function orRequest(
	doFetch: typeof fetch,
	managementKey: string,
	method: string,
	path: string,
	body?: unknown,
): Promise<Record<string, unknown>> {
	const response = await doFetch(`${OR_KEYS_URL}${path}`, {
		method,
		headers: {
			Authorization: `Bearer ${managementKey}`,
			"Content-Type": "application/json",
		},
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
		signal: AbortSignal.timeout(20_000),
	});
	if (!response.ok) {
		const text = await response.text().catch(() => "");
		throw new Error(
			`openrouter keys ${method} ${path || "/"} HTTP ${response.status}: ${redact(text, [managementKey])}`,
		);
	}
	const value = (await response.json()) as unknown;
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error("openrouter keys returned an invalid JSON object");
	}
	return value as Record<string, unknown>;
}

async function finishReset(
	normalized: string,
	ledgerPath: string,
	entry: LlmLedgerEntry,
	doFetch: typeof fetch,
	mgmt: string,
): Promise<void> {
	await orRequest(doFetch, mgmt, "PATCH", entry.hash, { limit_reset: "monthly" });
	withLedger(ledgerPath, (ledger) => {
		const current = ledger[normalized];
		if (!current || current.hash !== entry.hash || current.key !== entry.key) {
			throw new Error("LLM ledger changed during reset finalization");
		}
		ledger[normalized] = {
			...current,
			state: undefined,
			operationId: undefined,
			pendingLimit: undefined,
		};
	});
}

/** Create (or recover/return the existing) bundled-LLM key for a customer. */
export async function provisionLlmKey(
	email: string,
	tier: string,
	deps: ProvisionDeps = {},
): Promise<{ key: string; limit: number; model: string; created: boolean }> {
	const normalized = email.trim().toLowerCase();
	if (!validEmail(normalized)) throw new Error("invalid email");
	const limit = LLM_MONTHLY_LIMIT_USD[tier];
	if (limit === undefined) throw new Error(`tier '${tier}' has no bundled LLM`);
	const ledgerPath = deps.ledgerPath ?? defaultLedgerPath();
	const operationId = randomUUID();
	const now = deps.now?.() ?? new Date();

	const reservation = withLedger(ledgerPath, (ledger) => {
		const existing = ledger[normalized];
		if (existing) {
			const state = existing.state ?? "active";
			if (state === "active") return { kind: "existing" as const, entry: existing };
			if (state === "needs_reset") return { kind: "needs_reset" as const, entry: existing };
			throw new Error(
				`LLM provisioning for ${normalized} is in '${state}' state; retry/repair that operation before minting another key`,
			);
		}
		ledger[normalized] = {
			hash: "",
			key: "",
			limit,
			tier,
			createdAt: now.toISOString(),
			state: "provisioning",
			operationId,
		};
		return { kind: "reserved" as const };
	});

	if (reservation.kind === "existing") {
		return {
			key: reservation.entry.key,
			limit: reservation.entry.limit,
			model: LLM_BUNDLED_MODEL,
			created: false,
		};
	}

	const doFetch = deps.fetchImpl ?? fetch;
	const mgmt = deps.managementKey ?? loadManagementKey();
	if (reservation.kind === "needs_reset") {
		await finishReset(normalized, ledgerPath, reservation.entry, doFetch, mgmt);
		return {
			key: reservation.entry.key,
			limit: reservation.entry.limit,
			model: LLM_BUNDLED_MODEL,
			created: false,
		};
	}

	// Ambiguous network failures may have created a remote key. Keep the
	// provisioning reservation so an automatic retry cannot mint a second one.
	const created = await orRequest(doFetch, mgmt, "POST", "", {
		name: `svelka:${normalized}`,
		limit,
	});
	const key = typeof created.key === "string" ? created.key : "";
	const data =
		created.data && typeof created.data === "object" && !Array.isArray(created.data)
			? (created.data as Record<string, unknown>)
			: created;
	const hash = typeof data.hash === "string" ? data.hash : "";
	if (!key || key.length > MAX_SECRET_CHARS || !hash || hash.length > 1024) {
		throw new Error("openrouter create returned invalid key/hash");
	}

	try {
		withLedger(ledgerPath, (ledger) => {
			const current = ledger[normalized];
			if (
				!current ||
				current.state !== "provisioning" ||
				current.operationId !== operationId
			) {
				throw new Error("LLM provisioning reservation changed before key persistence");
			}
			ledger[normalized] = {
				...current,
				hash,
				key,
				state: "needs_reset",
			};
		});
	} catch (error) {
		// The remote key exists but could not be journaled. Disable it best-effort
		// before surfacing the failure, avoiding an untracked funded credential.
		await orRequest(doFetch, mgmt, "PATCH", hash, { disabled: true }).catch(() => undefined);
		throw error;
	}

	const pending: LlmLedgerEntry = {
		hash,
		key,
		limit,
		tier,
		createdAt: now.toISOString(),
		state: "needs_reset",
		operationId,
	};
	await finishReset(normalized, ledgerPath, pending, doFetch, mgmt);
	return { key, limit, model: LLM_BUNDLED_MODEL, created: true };
}

/** Raise a customer key's limit by one top-up pack (or a custom amount). */
export async function topupLlmKey(
	email: string,
	amountUsd: number = LLM_TOPUP_PACK_USD,
	deps: ProvisionDeps = {},
): Promise<{ limit: number }> {
	const normalized = email.trim().toLowerCase();
	if (!validEmail(normalized)) throw new Error("invalid email");
	if (!Number.isFinite(amountUsd) || amountUsd <= 0 || amountUsd > 100) {
		throw new Error("invalid top-up amount");
	}
	const ledgerPath = deps.ledgerPath ?? defaultLedgerPath();
	const operationId = randomUUID();
	const pending = withLedger(ledgerPath, (ledger) => {
		const entry = ledger[normalized];
		if (!entry) throw new Error(`no provisioned LLM key for ${normalized}`);
		const state = entry.state ?? "active";
		if (state === "topup_pending") {
			return { entry, target: entry.pendingLimit as number };
		}
		if (state !== "active") {
			throw new Error(`cannot top up key while ledger state is '${state}'`);
		}
		const target = entry.limit + amountUsd;
		ledger[normalized] = {
			...entry,
			state: "topup_pending",
			operationId,
			pendingLimit: target,
		};
		return { entry: ledger[normalized], target };
	});
	const doFetch = deps.fetchImpl ?? fetch;
	const mgmt = deps.managementKey ?? loadManagementKey();
	await orRequest(doFetch, mgmt, "PATCH", pending.entry.hash, { limit: pending.target });
	withLedger(ledgerPath, (ledger) => {
		const entry = ledger[normalized];
		if (!entry || entry.hash !== pending.entry.hash || entry.state !== "topup_pending") {
			throw new Error("LLM ledger changed during top-up finalization");
		}
		ledger[normalized] = {
			...entry,
			limit: pending.target,
			state: undefined,
			operationId: undefined,
			pendingLimit: undefined,
		};
	});
	return { limit: pending.target };
}