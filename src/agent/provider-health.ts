// Provider health tracking: skip keyed providers that are temporarily unusable.
import type { ProviderType } from "../types/core.ts";
import { logHealthEvent } from "./provider-health-log.ts";
import { loadPersistedHealth, savePersistedHealth } from "./provider-health-store.ts";

const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 60_000;
const DEFAULT_QUOTA_COOLDOWN_MS = 6 * 60 * 60_000;
/** A remote Retry-After is untrusted input. Never let it sideline a provider forever. */
const MAX_SERVER_COOLDOWN_MS = 30 * 24 * 60 * 60_000;

export type FailureKind = "rate_limit" | "quota_exhausted" | "other";

function boundedServerCooldown(value: number | undefined): number | undefined {
	if (value === undefined || !Number.isFinite(value) || value <= 0) return undefined;
	return Math.min(value, MAX_SERVER_COOLDOWN_MS);
}

export function parseRetryAfterMs(message: string, now: number = Date.now()): number | undefined {
	// Absolute reset timestamps use the caller's clock, not the wall clock used
	// by the parser. Require a timezone to avoid ambiguous local-date parsing.
	const resetAt = message.match(/\b(?:resets?|reset)\s+at\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))/i);
	if (resetAt) return boundedServerCooldown(Date.parse(resetAt[1]) - now);

	const marker = /\bretry[\s-]?after\s*:?\s*|\b(?:try\s+)?(?:again|retry|reset|wait)\s+(?:in|after)\s+/gi;
	for (const match of message.matchAll(marker)) {
		const tail = message.slice(match.index + match[0].length);
		const httpDate = tail.match(/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),\s*\d{1,2}\s+[A-Za-z]{3}\s+\d{4}\s+\d{2}:\d{2}:\d{2}\s+GMT\b/i);
		if (httpDate) {
			const wait = boundedServerCooldown(Date.parse(httpDate[0]) - now);
			if (wait !== undefined) return wait;
			continue;
		}

		// Match complete numeric tokens followed by complete units: never allow a
		// regex engine to backtrack "30 seconds" into a spurious "3" seconds.
		let remaining = tail.trimStart();
		let total = 0;
		let segments = 0;
		for (; segments < 8; segments++) {
			const duration = remaining.match(/^(\d+(?:\.\d+)?)\s*(milliseconds?|msecs?|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h)(?![a-z])/i);
			if (!duration) break;
			const unit = duration[2].toLowerCase();
			const multiplier = /^(?:ms|millisecond|msec)/.test(unit) ? 1
				: unit.startsWith("h") ? 3_600_000
				: unit.startsWith("m") ? 60_000 : 1000;
			total = Math.min(MAX_SERVER_COOLDOWN_MS, total + Number(duration[1]) * multiplier);
			remaining = remaining.slice(duration[0].length).trimStart();
		}
		if (segments > 0) return boundedServerCooldown(total);

		// A bare Retry-After number is expressed in seconds (RFC 9110).
		// The lookahead rejects partial digits, decimals and unknown suffixes.
		const bare = tail.match(/^\s*(\d+(?:\.\d+)?)(?![\da-z.])/i);
		if (bare) return boundedServerCooldown(Math.min(MAX_SERVER_COOLDOWN_MS, Number(bare[1]) * 1000));
	}
	return undefined;
}

interface HealthEntry {
	unhealthyUntil: number;
	kind: FailureKind;
	strikes: number;
	lastReason: string;
}

const health = new Map<ProviderType, HealthEntry>();
for (const e of loadPersistedHealth()) {
	health.set(e.provider, {
		unhealthyUntil: e.unhealthyUntil,
		kind: e.kind,
		strikes: e.strikes,
		lastReason: e.lastReason,
	});
}

function persist(): void {
	savePersistedHealth([...health.entries()].map(([provider, e]) => ({ provider, ...e })));
}

function envMs(name: string, fallback: number): number {
	const raw = process.env[name]?.trim();
	const n = raw ? Number(raw) : NaN;
	return Number.isFinite(n) && n > 0 ? n : fallback;
}

function cooldownMs(kind: FailureKind): number {
	if (kind === "quota_exhausted") {
		return envMs("SVELKA_PROVIDER_QUOTA_COOLDOWN_MS", DEFAULT_QUOTA_COOLDOWN_MS);
	}
	return envMs("SVELKA_PROVIDER_COOLDOWN_MS", DEFAULT_RATE_LIMIT_COOLDOWN_MS);
}

export function classifyFailure(err: unknown, statusHint?: number): FailureKind {
	if (err == null && statusHint === undefined) return "other";
	const status = statusHint ?? (err as { status?: number })?.status ?? (err as { statusCode?: number })?.statusCode;
	const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
	if (
		status === 402 || msg.includes("quota") || msg.includes("insufficient_quota") ||
		msg.includes("insufficient balance") || msg.includes("insufficient funds") ||
		msg.includes("insufficient credit") || msg.includes("billing") ||
		msg.includes("exceeded your current quota") || msg.includes("credit") ||
		msg.includes("payment required") || msg.includes("paid plan") ||
		msg.includes("requires a subscription") || msg.includes("upgrade to continue") ||
		msg.includes("upgrade your plan") || msg.includes("plan limit") || msg.includes("usage limit")
	) return "quota_exhausted";
	if (
		status === 429 || msg.includes("429") || msg.includes("rate limit") ||
		msg.includes("rate-limit") || msg.includes("ratelimit") || msg.includes("too many requests")
	) return "rate_limit";
	return "other";
}

export function isRateLimitError(err: unknown): boolean {
	return classifyFailure(err) !== "other";
}

export function recordProviderFailure(
	type: ProviderType,
	err: unknown,
	now: number = Date.now(),
	hints: { retryAfterMs?: number; status?: number } = {},
): void {
	const kind = classifyFailure(err, hints.status);
	if (kind === "other") return;
	const prev = health.get(type);
	const reason = err instanceof Error ? err.message : String(err);
	const structured = boundedServerCooldown(hints.retryAfterMs);
	const parsed = parseRetryAfterMs(reason, now);
	const serverMs = structured ?? parsed;
	const base = cooldownMs(kind);
	const consecutive = kind === "rate_limit" && prev?.kind === "rate_limit" &&
		now <= prev.unhealthyUntil + base * 4;
	const strikes = kind === "rate_limit"
		? (consecutive ? Math.min(prev.strikes + 1, Number.MAX_SAFE_INTEGER) : 1)
		: (prev?.strikes ?? 0) + 1;
	// Never escalate a server-provided wait. Only inferred 429 windows grow,
	// and even a sustained outage tops out at 16x the configured base.
	const cd = serverMs ?? (kind === "rate_limit" && strikes > 1
		? Math.min(base * 2 ** Math.min(strikes - 1, 4), MAX_SERVER_COOLDOWN_MS, Math.max(base, 16 * base))
		: base);
	const unhealthyUntil = now + cd;
	if (!Number.isFinite(unhealthyUntil)) return;
	health.set(type, {
		unhealthyUntil,
		kind,
		strikes,
		lastReason: reason.slice(0, 4096),
	});
	logHealthEvent({
		event: "sidelined",
		provider: type,
		kind,
		cooldownMs: cd,
		reason: (serverMs ? "[server retry-after] " : "") + reason.slice(0, 180),
	});
	persist();
}

export function recordProviderSuccess(type: ProviderType, _now: number = Date.now()): void {
	const entry = health.get(type);
	if (!entry) return;
	// A real successful request overrides any guessed or server-supplied wait.
	health.delete(type);
	logHealthEvent({ event: "recovered", provider: type, kind: entry.kind });
	persist();
}

export function isProviderHealthy(type: ProviderType, now: number = Date.now()): boolean {
	const entry = health.get(type);
	if (!entry) return true;
	if (now >= entry.unhealthyUntil) {
		health.delete(type);
		logHealthEvent({ event: "recovered", provider: type, kind: entry.kind });
		persist();
		return true;
	}
	return false;
}

export function resetProviderHealth(): void {
	health.clear();
	persist();
}
