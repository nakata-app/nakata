// Persist which trial notifications already fired + optional email for reminders.
// File: ~/.svelka/trial.json extended with notify fields (same file as trial clock).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { trialPath, withTrialLock } from "./trial.ts";

export type TrialNotifyKind = "trial_7d" | "trial_1d" | "trial_ended";

export interface TrialNotifyState {
	startedAt?: number;
	email?: string;
	trial_7d?: boolean;
	trial_1d?: boolean;
	trial_ended?: boolean;
}

function readFile(home: string): TrialNotifyState {
	const path = trialPath(home);
	if (!existsSync(path)) return {};
	try {
		return JSON.parse(readFileSync(path, "utf8")) as TrialNotifyState;
	} catch {
		return {};
	}
}

function writeFile(home: string, state: TrialNotifyState): void {
	const path = trialPath(home);
	withTrialLock(home, () => {
		try {
			mkdirSync(dirname(path), { recursive: true });
			// Preserve startedAt if missing from state but present on disk
			const prev = readFile(home);
			const merged = { ...prev, ...state };
			writeFileSync(path, `${JSON.stringify(merged)}\n`, { mode: 0o600 });
		} catch {
			/* ignore */
		}
	});
}

export function readTrialNotifyState(home: string = homedir()): TrialNotifyState {
	return readFile(home);
}

export function recordTrialNotify(
	kind: TrialNotifyKind,
	home: string = homedir(),
): void {
	const s = readFile(home);
	s[kind] = true;
	writeFile(home, s);
}

/** Store email for trial/purchase reminders (user opt-in via /license email). */
export function setTrialNotifyEmail(
	email: string,
	home: string = homedir(),
): boolean {
	const cleaned = email.trim().toLowerCase();
	if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleaned)) return false;
	const s = readFile(home);
	s.email = cleaned;
	writeFile(home, s);
	return true;
}

export function getTrialNotifyEmail(home: string = homedir()): string | undefined {
	return readFile(home).email;
}
