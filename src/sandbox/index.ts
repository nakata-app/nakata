// Sandbox resolution (plan §13). A SandboxSpec turns a bash script into the
// {file, args} that runs it confined. The Bash/background tools consult ctx.sandbox:
// when present and available, they spawn the wrapped form instead of /bin/bash directly.
//
// Fail-CLOSED: if the user enables a sandbox that is not usable on this host
// (e.g. docker missing, Seatbelt on Linux), `unavailableReason()` returns a string and
// the Bash tool refuses to run rather than silently executing UNSANDBOXED. A security
// expectation that cannot be met must surface, not be downgraded in silence.

import { dockerUnavailableReason, dockerWrap } from "./docker.ts";
import { seatbeltUnavailableReason, seatbeltWrap } from "./seatbelt.ts";

export type SandboxKind = "seatbelt" | "docker";

export interface SandboxSpec {
	kind: SandboxKind;
	/** null if usable on this host, else a human-readable reason (surfaced as an error). */
	unavailableReason(): string | null;
	/** Build the spawn target that runs `bashScript` confined, working dir = `cwd`. */
	wrap(bashScript: string, cwd: string): { file: string; args: string[] };
}

/** The sandbox-relevant slice of settings (kept narrow so any settings shape fits). */
export interface SandboxSettings {
	enabled?: boolean;
	type?: string; // "seatbelt" | "docker" | "auto"
	allowNetwork?: boolean;
	image?: string; // docker image override
}

function pick(
	settings: { sandbox?: SandboxSettings } | undefined,
): SandboxSettings {
	return settings?.sandbox ?? {};
}

/** Default sandbox type by platform when `type` is unset or "auto". */
function defaultKind(): SandboxKind {
	return process.platform === "darwin" ? "seatbelt" : "docker";
}

/**
 * Resolve a SandboxSpec from settings, or null when sandboxing is disabled.
 * Does NOT check availability here, that is deferred to `unavailableReason()` so the
 * caller (Bash tool) can surface a precise error at execution time.
 */
export function resolveSandbox(
	settings: { sandbox?: SandboxSettings } | undefined,
	denyWritePaths: readonly string[] = [],
): SandboxSpec | null {
	const sb = pick(settings);
	if (!sb.enabled) return null;

	const requested = sb.type;
	let kind: SandboxKind;
	if (requested === undefined || requested === "" || requested === "auto") {
		kind = defaultKind();
	} else if (requested === "seatbelt" || requested === "docker") {
		kind = requested;
	} else {
		const value =
			typeof requested === "string"
				? JSON.stringify(requested)
				: "(expected a string)";
		const reason = `Unsupported sandbox type ${value}. Expected "auto", "seatbelt", or "docker".`;
		return {
			// Preserve SandboxKind and keep the independent macOS bot guard enabled.
			kind: "docker",
			unavailableReason: () => reason,
			wrap: () => {
				throw new Error(reason);
			},
		};
	}

	const allowNetwork = sb.allowNetwork === true;

	if (kind === "seatbelt") {
		return {
			kind,
			unavailableReason: seatbeltUnavailableReason,
			wrap: (script, cwd) => seatbeltWrap(script, cwd, allowNetwork, denyWritePaths),
		};
	}
	return {
		kind,
		unavailableReason: () => dockerUnavailableReason(sb.image),
		wrap: (script, cwd) => dockerWrap(script, cwd, allowNetwork, sb.image),
	};
}
