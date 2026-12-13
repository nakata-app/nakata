// Append-only audit trail (JSONL). Every engine transition and every
// agent/director call is recorded with run id and actor.

import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { AuditEvent } from "./types.ts";

export class AuditTrail {
	constructor(readonly path: string) {}

	append(runId: string, actor: string, event: string, detail?: Record<string, unknown>): void {
		const record: AuditEvent = {
			at: new Date().toISOString(),
			runId,
			actor,
			event,
			...(detail ? { detail } : {}),
		};
		mkdirSync(dirname(this.path), { recursive: true });
		appendFileSync(this.path, `${JSON.stringify(record)}\n`, { mode: 0o600 });
	}
}
