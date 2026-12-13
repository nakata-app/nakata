// Pistachio gateway client: resolve the authenticated account snapshot from the
// gateway using the device bearer. The gateway is authoritative; malformed
// responses are rejected rather than coerced into paid access.
import { createHash } from "node:crypto";
import type {
	AccountEntitlements,
	AccountSnapshot,
	GatewayFailure,
	Subscription,
} from "./types.ts";

export type FetchImpl = (
	url: string,
	init: { headers: Record<string, string>; signal?: AbortSignal },
) => Promise<{
	status: number;
	ok: boolean;
	json: () => Promise<unknown>;
	text: () => Promise<string>;
}>;

export interface GatewayClientOptions {
	baseUrl: string;
	bearer: string;
	fetchImpl?: FetchImpl;
	now?: () => number;
	signal?: AbortSignal;
}

export type WhoamiResult =
	| { ok: true; snapshot: AccountSnapshot }
	| { ok: false; failure: GatewayFailure };

const GATEWAY_TIMEOUT_MS = 20_000;
const MAX_FAILURE_DETAIL_CHARS = 2_000;
const MAX_ID_CHARS = 512;
const MAX_PLAN_CHARS = 128;
const MAX_ENTITLEMENT_ITEMS = 10_000;

function failureForStatus(status: number, detail?: string): GatewayFailure {
	if (status === 401) return { kind: "unauthenticated" };
	if (status === 403) return { kind: "forbidden" };
	if (status === 410) return { kind: "revoked" };
	if (status === 429) return { kind: "quota_exhausted" };
	return {
		kind: "gateway_unavailable",
		...(detail ? { detail: detail.slice(0, MAX_FAILURE_DETAIL_CHARS) } : {}),
	};
}

function recordValue(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function boundedString(value: unknown, max: number): string | null {
	return typeof value === "string" && value.trim() && value.length <= max
		? value
		: null;
}

function coerceSubscription(raw: unknown): Subscription {
	const r = recordValue(raw) ?? {};
	const plan = boundedString(r.plan, MAX_PLAN_CHARS) ?? "free";
	const status =
		typeof r.status === "string" ? (r.status as Subscription["status"]) : "free";
	const allowed: Subscription["status"][] = [
		"active",
		"trialing",
		"grace_period",
		"past_due",
		"cancelled",
		"expired",
		"inactive",
		"free",
	];
	return { plan, status: allowed.includes(status) ? status : "free" };
}

function coerceEntitlements(raw: unknown): AccountEntitlements {
	const r = recordValue(raw) ?? {};
	const asStrArray = (value: unknown): string[] =>
		Array.isArray(value)
			? Array.from(
					new Set(
						value
							.slice(0, MAX_ENTITLEMENT_ITEMS)
							.filter(
								(item): item is string =>
									typeof item === "string" && item.trim().length > 0 && item.length <= 512,
							),
					),
				)
			: [];
	const quotasRaw = recordValue(r.quotas);
	const quotas: Record<string, number> = {};
	if (quotasRaw) {
		for (const [key, value] of Object.entries(quotasRaw).slice(0, 1_000)) {
			if (
				key.length <= 256 &&
				typeof value === "number" &&
				Number.isFinite(value) &&
				value >= 0
			) {
				quotas[key] = value;
			}
		}
	}
	return {
		features: asStrArray(r.features),
		providerAccess: asStrArray(r.providerAccess ?? r.providers),
		...(Object.keys(quotas).length > 0 ? { quotas } : {}),
	};
}

/** A fallback cache identity derived from the authenticated bearer. It is
 * opaque and one-way, so an older gateway that omits account_id cannot cause
 * two same-plan accounts to share the old `gateway:pro` cache identity. */
export function fallbackAccountIdForBearer(bearer: string): string {
	return `gateway-session:${createHash("sha256")
		.update("svelka-account-cache\0")
		.update(bearer)
		.digest("hex")}`;
}

export function snapshotFromModelsResponse(
	body: Record<string, unknown>,
	now: number,
	fallbackAccountId?: string,
): AccountSnapshot {
	const planName = boundedString(body.plan, MAX_PLAN_CHARS) ?? "free";
	const data = Array.isArray(body.data) ? body.data.slice(0, MAX_ENTITLEMENT_ITEMS) : [];
	const items = data.filter(
		(item): item is Record<string, unknown> => recordValue(item) !== null,
	) as Record<string, unknown>[];
	const modelIds = items
		.map((item) => boundedString(item.id, MAX_ID_CHARS))
		.filter((id): id is string => id !== null);
	const providerAccess = Array.from(
		new Set(
			items
				.map((item) => {
					const ownedBy = boundedString(item.owned_by, MAX_ID_CHARS);
					if (ownedBy) return ownedBy;
					const id = boundedString(item.id, MAX_ID_CHARS) ?? "";
					if (!id) return undefined;
					if (id.startsWith("deepseek")) return "deepseek";
					if (id.startsWith("claude") || id.startsWith("anthropic")) return "anthropic";
					return id.split(/[-/]/)[0];
				})
				.filter((provider): provider is string => Boolean(provider)),
		),
	);
	const statusRaw = typeof body.status === "string" ? body.status : undefined;
	const known: Subscription["status"][] = [
		"active",
		"trialing",
		"grace_period",
		"past_due",
		"cancelled",
		"expired",
		"inactive",
		"free",
	];
	const status: Subscription["status"] =
		statusRaw && (known as string[]).includes(statusRaw)
			? (statusRaw as Subscription["status"])
			: planName === "free"
				? "free"
				: "active";
	const realAccountId =
		boundedString(body.account_id, MAX_ID_CHARS) ??
		fallbackAccountId ??
		`gateway:${planName}`;
	return {
		identity: { accountId: realAccountId },
		subscription: { plan: planName, status },
		entitlements: {
			features: planName !== "free" ? ["gateway-models"] : [],
			providerAccess,
			quotas: { entitledModels: modelIds.length },
		},
		source: "gateway",
		fetchedAt: now,
	};
}

function safeGatewayUrl(baseUrl: string): string | null {
	try {
		const url = new URL(baseUrl);
		const loopback =
			url.hostname === "127.0.0.1" ||
			url.hostname === "::1" ||
			url.hostname === "localhost";
		if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
			return null;
		}
		return `${baseUrl.replace(/\/$/, "")}/models`;
	} catch {
		return null;
	}
}

export async function fetchAccountSnapshot(
	opts: GatewayClientOptions,
): Promise<WhoamiResult> {
	if (!opts.bearer.trim()) return { ok: false, failure: { kind: "unauthenticated" } };
	const url = safeGatewayUrl(opts.baseUrl);
	if (!url) {
		return {
			ok: false,
			failure: { kind: "gateway_unavailable", detail: "invalid or insecure gateway URL" },
		};
	}
	const fetchImpl = opts.fetchImpl ?? (globalThis.fetch as unknown as FetchImpl);
	const now = opts.now ?? Date.now;
	let resp: Awaited<ReturnType<FetchImpl>>;
	try {
		resp = await fetchImpl(url, {
			headers: {
				Authorization: `Bearer ${opts.bearer}`,
				Accept: "application/json",
			},
			signal: opts.signal ?? AbortSignal.timeout(GATEWAY_TIMEOUT_MS),
		});
	} catch (error) {
		return {
			ok: false,
			failure: {
				kind: "gateway_unavailable",
				detail: (error instanceof Error ? error.message : String(error)).slice(
					0,
					MAX_FAILURE_DETAIL_CHARS,
				),
			},
		};
	}
	if (!resp.ok) {
		const detail = await resp
			.text()
			.then((text) => text.slice(0, MAX_FAILURE_DETAIL_CHARS))
			.catch(() => undefined);
		return { ok: false, failure: failureForStatus(resp.status, detail) };
	}
	let value: unknown;
	try {
		value = await resp.json();
	} catch {
		return {
			ok: false,
			failure: { kind: "gateway_unavailable", detail: "bad json" },
		};
	}
	const body = recordValue(value);
	if (!body) {
		return {
			ok: false,
			failure: { kind: "gateway_unavailable", detail: "invalid response shape" },
		};
	}
	if ("plan" in body || "data" in body) {
		if (!boundedString(body.plan, MAX_PLAN_CHARS) || !Array.isArray(body.data)) {
			return {
				ok: false,
				failure: { kind: "gateway_unavailable", detail: "invalid models response shape" },
			};
		}
		return {
			ok: true,
			snapshot: snapshotFromModelsResponse(
				body,
				now(),
				fallbackAccountIdForBearer(opts.bearer),
			),
		};
	}
	const account = recordValue(body.account) ?? {};
	const accountId =
		boundedString(account.id, MAX_ID_CHARS) ??
		boundedString(body.accountId, MAX_ID_CHARS) ??
		"";
	if (!accountId) return { ok: false, failure: { kind: "unauthenticated" } };
	const subscription = coerceSubscription(body.subscription);
	const entitlements = coerceEntitlements(body.entitlements);
	return {
		ok: true,
		snapshot: {
			identity: {
				accountId,
				...(boundedString(account.email, 2_048)
					? { email: boundedString(account.email, 2_048)! }
					: {}),
			},
			subscription,
			entitlements,
			source: "gateway",
			fetchedAt: now(),
		},
	};
}
