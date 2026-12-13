import { createHash, randomUUID } from "node:crypto";
import {
	mkdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

interface InstallState {
	count: number;
	seen: string[];
	ignored: string[];
}

export interface InstallNotifyResult {
	notified: boolean;
	count: number;
}

function readState(path: string): InstallState {
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<InstallState>;
		const seen = Array.isArray(parsed.seen)
			? parsed.seen.filter((item): item is string => typeof item === "string")
			: [];
		const ignored = Array.isArray(parsed.ignored)
			? parsed.ignored.filter((item): item is string => typeof item === "string")
			: [];
		return {
			count:
				Number.isInteger(parsed.count) && Number(parsed.count) >= seen.length
					? Number(parsed.count)
					: seen.length,
			seen,
			ignored,
		};
	} catch {
		return { count: 0, seen: [], ignored: [] };
	}
}

function saveState(path: string, state: InstallState): void {
	mkdirSync(dirname(path), { recursive: true });
	const temp = `${path}.${process.pid}.tmp`;
	writeFileSync(temp, JSON.stringify(state), { mode: 0o600 });
	renameSync(temp, path);
}

/**
 * Queue one WhatsApp notification per device. Only a SHA-256 digest is kept;
 * the raw machine fingerprint never enters the notification or state file.
 *
 * Synchronous by design: two concurrent lease requests cannot both pass the
 * read/check/write section on the same Bun event loop.
 */
export function notifyFirstInstall(
	deviceId: string,
	statePath: string,
	outboxPath: string,
	jid: string,
): InstallNotifyResult {
	const normalized = deviceId.trim();
	if (normalized.length < 8) return { notified: false, count: readState(statePath).count };

	const digest = createHash("sha256").update(normalized).digest("hex");
	const state = readState(statePath);
	if (state.seen.includes(digest) || state.ignored.includes(digest)) {
		return { notified: false, count: state.count };
	}

	const next = {
		count: state.count + 1,
		seen: [...state.seen, digest],
		ignored: state.ignored,
	};
	saveState(statePath, next);

	try {
		mkdirSync(outboxPath, { recursive: true });
		const job = join(
			outboxPath,
			`${Math.floor(Date.now() / 1000)}-${randomUUID().slice(0, 8)}.json`,
		);
		writeFileSync(
			job,
			JSON.stringify({
				jid,
				text: `[Nakata] Yeni kurulum #${next.count}`,
			}),
			{ mode: 0o600 },
		);
	} catch (error) {
		// Do not permanently suppress a device whose WhatsApp job was never
		// created. Restore the previous state so its next lease can retry.
		saveState(statePath, state);
		throw error;
	}
	return { notified: true, count: next.count };
}
