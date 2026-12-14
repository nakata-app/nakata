// Jail policy: fail-closed execution boundary. An invalid policy throws
// at creation; nothing spawns. Network is loopback-only by construction:
// hosts outside 127.0.0.1/::1/localhost are rejected here, and the target
// adapter re-checks at every call.

import type { TargetAllowlist } from "../target-adapter.ts";

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);

export interface JailPolicy {
	/** Explicit target binding. Ports must be non-empty. */
	allowlist: TargetAllowlist;
	/** Per-execution wall clock budget, 100ms..30s. */
	timeoutMs: number;
	/** Max bytes read back through the evidence channel. */
	maxOutputBytes: number;
	/** Max files the jail dir may hold at cleanup audit. */
	maxFiles: number;
}

export const DEFAULT_JAIL_POLICY: JailPolicy = {
	allowlist: { hosts: [], ports: [] },
	timeoutMs: 5_000,
	maxOutputBytes: 65_536,
	maxFiles: 16,
};

export function validatePolicy(policy: JailPolicy): void {
	if (!Number.isInteger(policy.timeoutMs) || policy.timeoutMs < 100 || policy.timeoutMs > 30_000) {
		throw new Error(`jail policy: timeoutMs out of range: ${policy.timeoutMs}`);
	}
	if (!Number.isInteger(policy.maxOutputBytes) || policy.maxOutputBytes < 1_024 || policy.maxOutputBytes > 1_048_576) {
		throw new Error(`jail policy: maxOutputBytes out of range: ${policy.maxOutputBytes}`);
	}
	if (policy.allowlist.hosts.length === 0 || policy.allowlist.ports.length === 0) {
		throw new Error("jail policy: allowlist must name hosts and ports explicitly");
	}
	for (const host of policy.allowlist.hosts) {
		if (!LOOPBACK.has(host)) throw new Error(`jail policy: non-loopback host refused: ${host}`);
	}
	for (const port of policy.allowlist.ports) {
		if (!Number.isInteger(port) || port < 1 || port > 65535) {
			throw new Error(`jail policy: bad port: ${port}`);
		}
	}
}
