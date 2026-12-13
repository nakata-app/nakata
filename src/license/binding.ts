// Local license → device binding. First successful activation binds a license id
// to this machine. Rebinding is a development/support escape hatch and must not
// be available from a single release-process environment variable.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { atomicWriteFile } from "../utils/atomic-write.ts";
import { machineFingerprint } from "./machine.ts";
import { bindSeal, sealsEqual } from "./seal.ts";

export interface BindRecord {
	id: string;
	mid: string;
	seal: string;
	boundAt: number;
}

export function bindPath(home: string = homedir()): string {
	return join(home, ".svelka", "license.bind");
}

function readBind(home: string): BindRecord | null {
	const path = bindPath(home);
	if (!existsSync(path)) return null;
	try {
		const value = JSON.parse(readFileSync(path, "utf8")) as unknown;
		if (!value || typeof value !== "object" || Array.isArray(value)) return null;
		const raw = value as Record<string, unknown>;
		if (
			typeof raw.id !== "string" ||
			!raw.id ||
			raw.id.length > 128 ||
			typeof raw.mid !== "string" ||
			!raw.mid ||
			raw.mid.length > 256 ||
			typeof raw.seal !== "string" ||
			!raw.seal ||
			raw.seal.length > 256 ||
			typeof raw.boundAt !== "number" ||
			!Number.isSafeInteger(raw.boundAt) ||
			raw.boundAt <= 0
		) {
			return null;
		}
		return {
			id: raw.id,
			mid: raw.mid,
			seal: raw.seal,
			boundAt: raw.boundAt,
		};
	} catch {
		return null;
	}
}

function writeBind(home: string, rec: BindRecord, exclusive = false): boolean {
	try {
		const path = bindPath(home);
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		const body = `${JSON.stringify(rec)}\n`;
		if (exclusive) {
			// Exclusive first-bind prevents two machines sharing the same home from
			// both winning the initial activation race.
			writeFileSync(path, body, { mode: 0o600, flag: "wx" });
		} else {
			atomicWriteFile(path, body);
		}
		return true;
	} catch {
		return false;
	}
}

export type BindCheck =
	| { ok: true; bound: boolean }
	| { ok: false; reason: "seal_bad" | "device_mismatch" };

export function ensureLicenseBinding(
	licenseId: string,
	nowSeconds: number,
	home: string = homedir(),
	env: NodeJS.ProcessEnv = process.env,
): BindCheck {
	const mid = machineFingerprint(env);
	const expectSeal = bindSeal(licenseId, mid);
	let existing = readBind(home);
	// A bare rebind variable in a release process would make device binding
	// trivial to bypass. Keep the support/dev escape hatch behind the same
	// explicit SVELKA_DEV gate used by other license overrides.
	const allowRebind =
		env.SVELKA_ALLOW_REBIND === "1" && env.SVELKA_DEV === "1";
	const rec = { id: licenseId, mid, seal: expectSeal, boundAt: nowSeconds };

	if (allowRebind) {
		return writeBind(home, rec)
			? { ok: true, bound: true }
			: { ok: false, reason: "seal_bad" };
	}

	if (!existing) {
		if (writeBind(home, rec, true)) return { ok: true, bound: true };
		existing = readBind(home);
		if (!existing) return { ok: false, reason: "seal_bad" };
	}

	if (!sealsEqual(existing.seal, bindSeal(existing.id, existing.mid))) {
		return { ok: false, reason: "seal_bad" };
	}

	if (existing.id !== licenseId) {
		// A newly issued license may replace the previous binding on this same
		// machine, but access is granted only after the replacement is durable.
		return writeBind(home, rec)
			? { ok: true, bound: true }
			: { ok: false, reason: "seal_bad" };
	}

	if (existing.mid !== mid) {
		return { ok: false, reason: "device_mismatch" };
	}

	return { ok: true, bound: true };
}
