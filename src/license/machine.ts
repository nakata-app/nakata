// Stable machine fingerprint for trial seal + license device binding.
// Not a security proof by itself (spoofable with effort); raises cost of
// casual multi-machine license share and trial reset clones.

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { arch, hostname, platform, userInfo } from "node:os";

function hash(parts: string[]): string {
	return createHash("sha256").update(parts.join("|"), "utf8").digest("base64url").slice(0, 32);
}

/**
 * Resolve the account username deterministically. Bun's os.userInfo() returns
 * the USER env var (or "unknown" when it is unset), so a GUI-spawned process
 * that inherits almost no env would compute a DIFFERENT fingerprint than the
 * login shell that created the license bind / trial seal — flipping a valid
 * license into "device_mismatch". Prefer the OS/`userInfo` answer, then fall
 * back to LOGNAME/USER (what login shells set) so the identity is stable
 * regardless of how the process was launched.
 */
function currentUsername(env: NodeJS.ProcessEnv = process.env): string {
	try {
		const u = userInfo().username;
		if (u && u !== "unknown") return u;
	} catch {
		/* fall through to env fallbacks */
	}
	return env.LOGNAME?.trim() || env.USER?.trim() || "nouser";
}

/** Best-effort hardware/OS identity bits (no network). */
export function machineFingerprint(env: NodeJS.ProcessEnv = process.env): string {
	// Explicit override for hermetic tests only. Release binaries must ignore a
	// bare SVELKA_TEST_MACHINE_ID: on its own it reset the device identity (and
	// therefore any server-side trial) with one env var. SVELKA_DEV=1 is the
	// same gate the other vendor escape hatches use (see access.ts).
	const forced = env.SVELKA_TEST_MACHINE_ID?.trim();
	if (forced && env.SVELKA_DEV === "1") return hash(["test", forced]);

	const bits: string[] = [platform(), arch(), hostname()];
	bits.push(currentUsername(env));

	// Linux machine-id (stable across reboots when present).
	for (const p of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
		try {
			if (existsSync(p)) {
				const id = readFileSync(p, "utf8").trim();
				if (id) bits.push(id);
				break;
			}
		} catch {
			/* ignore */
		}
	}

	// macOS: kern.uuid when available.
	if (platform() === "darwin") {
		try {
			const out = execFileSync("/usr/sbin/sysctl", ["-n", "kern.uuid"], {
				encoding: "utf8",
				timeout: 1500,
			}).trim();
			if (out) bits.push(out);
		} catch {
			/* ignore */
		}
	}

	return hash(bits);
}
