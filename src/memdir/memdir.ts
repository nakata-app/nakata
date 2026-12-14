// Persistent memory loaded into the system prompt. Only regular, non-symlink
// files owned by the memory directory are eligible; writes use atomic replace
// so an existing symlink can never redirect a model-authorized write.
import {
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { scanInjection } from "../agent/input-guard.ts";
import { nakataEnv } from "../compat/nakata-env.ts";
import { runtimeHome } from "../profile/runtime.ts";
import { atomicWriteFile } from "../utils/atomic-write.ts";
import { withDirLock } from "../utils/dir-lock.ts";

export function memoryDir(homeDir: string = runtimeHome()): string {
	return join(homeDir, ".svelka", "memory");
}

const MAX_MEMORY_BYTES = 1_000_000;

export function sanitizeMemoryName(name: string): string | null {
	let slug = name.trim();
	if (slug.toLowerCase().endsWith(".md")) slug = slug.slice(0, -3);
	if (!slug || slug.length > 100) return null;
	if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(slug)) return null;
	if (slug.includes("..")) return null;
	return slug;
}

export interface MemoryEntry {
	name: string;
	path: string;
	preview: string;
	revision: string;
	tier: MemoryTier;
}

export type MemoryTier = "semantic" | "procedural";

function tierDirName(tier: MemoryTier): string {
	return tier === "procedural" ? "procedural" : "memory";
}

export function memoryTierDir(
	tier: MemoryTier,
	homeDir: string = runtimeHome(),
): string {
	return join(homeDir, ".svelka", tierDirName(tier));
}

function isRegularFile(path: string): boolean {
	try {
		const stats = lstatSync(path);
		return stats.isFile() && !stats.isSymbolicLink();
	} catch {
		return false;
	}
}

function isDir(path: string): boolean {
	try {
		const stats = lstatSync(path);
		return stats.isDirectory() && !stats.isSymbolicLink();
	} catch {
		return false;
	}
}

export function writeMemory(
	name: string,
	content: string,
	homeDir: string = runtimeHome(),
	tier: MemoryTier = "semantic",
	expectedRevision?: string,
): { ok: true; path: string; name: string } | { ok: false; error: string } {
	const slug = sanitizeMemoryName(name);
	if (!slug) {
		return {
			ok: false,
			error:
				"invalid memory name: use letters, digits, '.', '-', '_', starting with a letter or digit (no slashes, no '..', no leading dot)",
		};
	}
	const body = content.trim();
	if (!body) return { ok: false, error: "memory content is empty" };
	const injection = scanInjection(body);
	if (injection.flagged) {
		return {
			ok: false,
			error: `memory content rejected: unsafe control language (${injection.categories.join(", ")})`,
		};
	}
	if (Buffer.byteLength(body, "utf8") > MAX_MEMORY_BYTES) {
		return { ok: false, error: `memory content exceeds ${MAX_MEMORY_BYTES} bytes` };
	}
	const dir = memoryTierDir(tier, homeDir);
	try {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const path = join(dir, `${slug}.md`);
		return withDirLock(join(dir, ".write.lock"), () => {
			const current = isRegularFile(path) ? readFileSync(path, "utf8") : null;
			const next = `${body}\n`;
			if (current === next) return { ok: true as const, path, name: slug };
			const revision = current === null ? undefined : memoryRevision(current);
			if ((current !== null || expectedRevision !== undefined) && expectedRevision !== revision) {
				return { ok: false as const, error: "memory conflict: list memories and pass the current expectedRevision before replacing this fact" };
			}
			// Atomic rename replaces a pre-existing symlink itself, never its target.
			atomicWriteFile(path, next);
			return { ok: true as const, path, name: slug };
		});
	} catch (error) {
		return {
			ok: false,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

function memoryRevision(content: string): string {
	return createHash("sha256").update(content).digest("hex");
}

export function listMemory(homeDir: string = runtimeHome()): MemoryEntry[] {
	const out: MemoryEntry[] = [];
	for (const tier of ["procedural", "semantic"] as const) {
		const dir = memoryTierDir(tier, homeDir);
		if (!isDir(dir)) continue;
		let entries: string[] = [];
		try {
			entries = readdirSync(dir).sort();
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (!entry.toLowerCase().endsWith(".md")) continue;
			const path = join(dir, entry);
			if (!isRegularFile(path)) continue;
			let preview = "";
			let revision = "";
			try {
				if (lstatSync(path).size > MAX_MEMORY_BYTES) continue;
				const content = readFileSync(path, "utf8");
				preview = content.trim().split("\n")[0]?.slice(0, 100) ?? "";
				revision = memoryRevision(content);
			} catch {
				continue;
			}
			out.push({ name: entry.slice(0, -3), path, preview, revision, tier });
		}
	}
	return out;
}

export function deleteMemory(
	name: string,
	homeDir: string = runtimeHome(),
	expectedRevision?: string,
	targetTier?: MemoryTier,
): { ok: true; deleted: boolean } | { ok: false; error: string } {
	const slug = sanitizeMemoryName(name);
	if (!slug) return { ok: false, error: "invalid memory name" };
	for (const tier of targetTier ? [targetTier] : ["procedural", "semantic"] as const) {
		const dir = memoryTierDir(tier, homeDir);
		if (!isDir(dir)) continue;
		const path = join(dir, `${slug}.md`);
		try {
			const result = withDirLock(join(dir, ".write.lock"), () => {
				if (!isRegularFile(path)) return null;
				const revision = memoryRevision(readFileSync(path, "utf8"));
				if (revision !== expectedRevision) {
					return { ok: false as const, error: "memory conflict: list memories and pass the current expectedRevision before deleting this fact" };
				}
				rmSync(path, { force: true });
				return { ok: true as const, deleted: true };
			});
			if (result) return result;
		} catch (error) {
			return {
				ok: false,
				error: error instanceof Error ? error.message : String(error),
			};
		}
	}
	return { ok: true, deleted: false };
}

export async function loadMemoryPrompt(
	homeDir: string = runtimeHome(),
): Promise<string | null> {
	const base = join(homeDir, ".svelka");
	const rawBudget = nakataEnv("MEMORY_BUDGET")?.trim();
	const parsedBudget = rawBudget ? Number(rawBudget) : 4_000;
	const budget =
		Number.isFinite(parsedBudget) && parsedBudget >= 0
			? parsedBudget === 0
				? 0
				: Math.max(1, Math.floor(parsedBudget))
			: 4_000;
	const useBudget = budget > 0;

	const semanticFiles: string[] = [];
	const single = join(base, "memory.md");
	if (isRegularFile(single)) semanticFiles.push(single);
	const memDir = join(base, "memory");
	if (isDir(memDir)) {
		try {
			for (const entry of readdirSync(memDir).sort()) {
				if (!entry.endsWith(".md")) continue;
				const path = join(memDir, entry);
				if (isRegularFile(path)) semanticFiles.push(path);
			}
		} catch {
			/* ignore */
		}
	}
	const proceduralFiles: string[] = [];
	const procDir = join(base, "procedural");
	if (isDir(procDir)) {
		try {
			for (const entry of readdirSync(procDir).sort()) {
				if (!entry.endsWith(".md")) continue;
				const path = join(procDir, entry);
				if (isRegularFile(path)) proceduralFiles.push(path);
			}
		} catch {
			/* ignore */
		}
	}

	const readCapped = (path: string): string | null => {
		try {
			const stats = lstatSync(path);
			if (!stats.isFile() || stats.isSymbolicLink() || stats.size > MAX_MEMORY_BYTES) {
				return null;
			}
			const content = readFileSync(path, "utf8").trim();
			if (!content) return null;
			// Legacy files predate the write-time guard. Never promote stored
			// prompt-control language into the system role on read.
			if (scanInjection(content).flagged) return null;
			return content;
		} catch {
			return null;
		}
	};

	const calibration =
		"Memory rules:\n" +
		"- File only what a future session would want primed: durable identities, preferences, decisions, recurring workflow facts.\n" +
		"- Never store one-off task state, passwords, tokens, or private data. A fact implied by something already stored or by the conversation is not new material; do not re-file it.\n" +
		"- Fetch results stay in your answer, not in memory: anything web search or a tool retrieved is re-queryable, so it is re-derivable; memory is for what is not re-queryable (the user's own stated facts and decisions).\n" +
		"- Calibrate claims to evidence: one mention earns \"mentioned once\", not \"is an enthusiast\"; never upgrade a single mention into a generalization.\n" +
		"- Correct an old entry in place instead of appending a duplicate.\n" +
		"- Horizon test: would this line still be true and worth reading a month from now in a conversation about something else? If not, leave it out.";
	let remaining = useBudget ? budget - calibration.length - 2 : Infinity;
	const parts: string[] = [];
	const truncation = "\n[…truncated by NAKATA_MEMORY_BUDGET…]";
	const drain = (files: string[], header: string): void => {
		let section = "";
		for (const path of files) {
			const prefix = section
				? "\n\n"
				: `${parts.length ? "\n\n" : ""}${header}\n\n`;
			const available = remaining - prefix.length;
			if (available <= truncation.length) break;
			const content = readCapped(path);
			if (!content) continue;
			const clipped = content.length > available;
			const body = clipped
				? content.slice(0, available - truncation.length) + truncation
				: content;
			section += prefix + body;
			remaining -= prefix.length + body.length;
			if (clipped) break;
		}
		if (section) parts.push(section);
	};
	drain(proceduralFiles, "# Procedural Memory");
	drain(semanticFiles, "# Memory");
	return parts.length ? `${parts.join("")}\n\n${calibration}` : null;
}
