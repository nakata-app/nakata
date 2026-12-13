import { execFileSync } from "node:child_process";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	renameSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export interface ResolveWireBinOptions {
	envPath?: string;
	home?: string;
	exists?: (path: string) => boolean;
	supports?: (path: string) => boolean;
	cachePath?: string | null;
}

type ProbeResult = { kind: "ran"; stdout: string; stderr: string; ok: boolean } | { kind: "transient" };
type ContractStatus = "supported" | "unsupported" | "transient";

interface CachedWireContractEntry {
	ok: boolean;
	mtimeMs: number;
	size: number;
	ino: number;
}

// Executable state the OS states definitively: the file cannot serve any call.
const UNUSABLE_CODES = new Set(["EACCES", "EPERM", "ENOENT", "ENOTDIR", "EISDIR", "ELOOP"]);

export interface ContractProbeOptions {
	timeoutMs?: number;
}

/**
 * A probe that never ran (ETXTBSY right after a write, EAGAIN under fork
 * pressure, timeout under ambient load) says nothing about the contract. Only an
 * executed negative answer may reject a candidate; an unproven one must not
 * downgrade the binary silently to a lower-priority path.
 */
function probe(candidate: string, args: string[], timeoutMs: number): ProbeResult {
	try {
		const stdout = execFileSync(candidate, args, {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			timeout: timeoutMs,
		});
		return { kind: "ran", stdout, stderr: "", ok: true };
	} catch (error) {
		const { status, code, stderr } = error as { status?: unknown; code?: unknown; stderr?: unknown };
		const errText = typeof stderr === "string" ? stderr : "";
		if (typeof status === "number") return { kind: "ran", stdout: "", stderr: errText, ok: status === 0 };
		if (typeof code === "string" && UNUSABLE_CODES.has(code)) {
			return { kind: "ran", stdout: "", stderr: errText, ok: false };
		}
		return { kind: "transient" };
	}
}

function probeWithRetry(candidate: string, args: string[], timeoutMs: number): ProbeResult {
	const first = probe(candidate, args, timeoutMs);
	if (first.kind === "ran") return first;
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
	return probe(candidate, args, timeoutMs);
}

function probeDurableWireContract(
	candidate: string,
	timeoutMs: number,
): ContractStatus {
	const listen = probeWithRetry(candidate, ["listen", "--help"], timeoutMs);
	if (listen.kind === "transient") return "transient";
	if (!listen.ok || !listen.stdout.includes("--json")) return "unsupported";

	const post = probeWithRetry(candidate, ["post", "--help"], timeoutMs);
	if (post.kind === "transient") return "transient";
	return post.ok ? "supported" : "unsupported";
}

/**
 * The durable outbox requires both JSON listener readiness and the post
 * command. Older bundled Rust binaries can expose listen --json while
 * lacking post; accepting them strands durable sends in the outbox.
 */
export function supportsDurableWireContract(
	candidate: string,
	options: ContractProbeOptions = {},
): boolean {
	return probeDurableWireContract(candidate, options.timeoutMs ?? 1500) !== "unsupported";
}

function defaultCachePath(home: string): string {
	return join(home, ".nakata", "cache", "wire-contract.json");
}

function readContractCache(cachePath: string): Record<string, CachedWireContractEntry> {
	try {
		const st = lstatSync(cachePath);
		if (!st.isFile() || st.isSymbolicLink() || st.size > 65_536) return {};
		const parsed: unknown = JSON.parse(readFileSync(cachePath, "utf8"));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
		return parsed as Record<string, CachedWireContractEntry>;
	} catch {
		return {};
	}
}

function writeContractCache(cachePath: string, cache: Record<string, CachedWireContractEntry>): void {
	try {
		const dir = dirname(cachePath);
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const dirStat = lstatSync(dir);
		if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return;
		const tmp = `${cachePath}.${process.pid}.tmp`;
		writeFileSync(tmp, `${JSON.stringify(cache)}\n`, { mode: 0o600 });
		renameSync(tmp, cachePath);
	} catch {
		/* best-effort startup cache */
	}
}

function candidateStat(candidate: string): { mtimeMs: number; size: number; ino: number } | null {
	try {
		const st = statSync(candidate);
		if (!st.isFile()) return null;
		return { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino };
	} catch {
		return null;
	}
}

/** Resolve only a Wire implementation that supports the runtime durable-send contract. */
export function resolveWireBin(options: ResolveWireBinOptions = {}): string {
	const envPath =
		options.envPath ?? (options.home !== undefined ? undefined : process.env.SVELKA_WIRE_BIN);
	if (envPath) return envPath;

	const home = options.home ?? homedir();
	const candidates = [
		join(home, ".nakata", "wire", "wire"),
		join(home, ".svelka", "wire", "wire"),
		join(home, "bin", "wire"),
		join(home, "Projects", "wire", "target", "release", "wire"),
	];
	const exists = options.exists ?? existsSync;
	const useStatCache =
		options.cachePath !== null &&
		options.exists === undefined &&
		options.supports === undefined &&
		(options.home === undefined || options.cachePath !== undefined);
	const cacheFile = useStatCache ? (options.cachePath ?? defaultCachePath(home)) : undefined;
	const cache = cacheFile ? readContractCache(cacheFile) : undefined;
	let cacheDirty = false;

	try {
		for (const candidate of candidates) {
			if (!exists(candidate)) continue;
			if (options.supports) {
				if (options.supports(candidate)) return candidate;
				continue;
			}
			const st = cache ? candidateStat(candidate) : null;
			const cached = st && cache ? cache[candidate] : undefined;
			if (
				cached &&
				st &&
				cached.mtimeMs === st.mtimeMs &&
				cached.size === st.size &&
				cached.ino === st.ino
			) {
				if (cached.ok) return candidate;
				continue;
			}
			const status = probeDurableWireContract(candidate, 1500);
			if (status !== "transient" && cache && st) {
				cache[candidate] = {
					ok: status === "supported",
					mtimeMs: st.mtimeMs,
					size: st.size,
					ino: st.ino,
				};
				cacheDirty = true;
			}
			if (status !== "unsupported") return candidate;
		}
	} finally {
		if (cacheDirty && cacheFile && cache) writeContractCache(cacheFile, cache);
	}

	return candidates[candidates.length - 1]!;
}
