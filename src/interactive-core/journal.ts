import { appendFileSync } from "node:fs";
import type { SupervisorEvent } from "./supervisor.ts";

export interface ExitRecord {
	at: string;
	pid: number;
	sessionId?: string;
	phase: string;
	kind: "normal" | "signal" | "terminal" | "error" | "pressure";
	code?: number;
	signal?: string;
	errorCode?: string;
	rss: number;
	binaryHash?: string;
	lastEvent?: string;
}

export interface LifecycleJournal {
	append(event: SupervisorEvent): void;
	appendExit(record: ExitRecord): void;
}

export function createLifecycleJournal(path: string): LifecycleJournal {
	return {
		append(event) {
			appendFileSync(path, `${JSON.stringify(event)}\n`, {
				encoding: "utf8",
				mode: 0o600,
			});
		},
		appendExit(record) {
			appendFileSync(path, `${JSON.stringify(record)}\n`, {
				encoding: "utf8",
				mode: 0o600,
			});
		},
	};
}
