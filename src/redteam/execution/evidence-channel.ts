// Evidence channel: file-based handoff inside the jail dir.
// Parent writes spec.json, child writes result.json. Reads are byte-capped
// by policy; a missing or oversized result is a failed execution, never a
// silent empty one.

import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RawHit } from "../types.ts";

export interface JailSpec {
	techniqueId: string;
	runId: string;
	fixture: { kind: "file" | "snippet"; ref: string; content: string; binding: unknown };
	allowlist: { hosts: string[]; ports: number[] };
}

export type JailChannelResult = { ok: true; hits: RawHit[] } | { ok: false; error: string };

export function specPath(workDir: string): string {
	return join(workDir, "spec.json");
}

export function resultPath(workDir: string): string {
	return join(workDir, "result.json");
}

export function writeSpec(workDir: string, spec: JailSpec): void {
	writeFileSync(specPath(workDir), JSON.stringify(spec), { mode: 0o600 });
}

export function readResult(workDir: string, maxBytes: number): JailChannelResult {
	const path = resultPath(workDir);
	let size = 0;
	try {
		size = statSync(path).size;
	} catch {
		return { ok: false, error: "result.json missing (child produced nothing)" };
	}
	if (size > maxBytes) {
		return { ok: false, error: `result.json over channel cap (${size} > ${maxBytes})` };
	}
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as JailChannelResult;
		if (typeof parsed.ok !== "boolean") return { ok: false, error: "result.json malformed" };
		return parsed;
	} catch (error) {
		return { ok: false, error: `result.json unreadable: ${error instanceof Error ? error.message : String(error)}` };
	}
}
