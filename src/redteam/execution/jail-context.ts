// Jail context: isolated execution directory + scrubbed environment.
// The child process starts with cwd inside the jail dir and an env that
// carries no user secrets: PATH only, plus an explicit jail marker.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { JailPolicy } from "./jail-policy.ts";

export interface JailContext {
	readonly id: string;
	readonly workDir: string;
	readonly createdAt: string;
	readonly policy: JailPolicy;
}

export function createJailContext(policy: JailPolicy): JailContext {
	const workDir = mkdtempSync(join(tmpdir(), "redteam-jail-"));
	return { id: randomUUID(), workDir, createdAt: new Date().toISOString(), policy };
}

/** Minimal env for the child: no inherited secrets, no auth tokens. */
export function scrubbedEnv(): Record<string, string> {
	const path = process.env.PATH ?? "/usr/bin:/bin";
	return { PATH: path, NO_COLOR: "1", REDTEAM_JAIL: "1" };
}
