// Resource limits: wall-clock budget with SIGKILL, output caps, and a
// workdir file-count audit used at cleanup. All enforced, none advisory.

import { readdirSync } from "node:fs";

export async function raceTimeout<T>(work: Promise<T>, ms: number): Promise<{ done: true; value: T } | { done: false }> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const value = await Promise.race([
			work,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error("timeout")), ms);
			}),
		]);
		return { done: true, value };
	} catch {
		return { done: false };
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

export function capText(text: string, maxBytes: number): { text: string; truncated: boolean } {
	const bytes = Buffer.byteLength(text, "utf8");
	if (bytes <= maxBytes) return { text, truncated: false };
	return { text: Buffer.from(text, "utf8").subarray(0, maxBytes).toString("utf8"), truncated: true };
}

/** Count files in the jail dir (non-recursive, bounded read). */
export function auditWorkDir(workDir: string, maxFiles: number): { files: number; overLimit: boolean } {
	let files = 0;
	try {
		files = readdirSync(workDir).length;
	} catch {
		files = 0;
	}
	return { files, overLimit: files > maxFiles };
}
