import { createHash } from "node:crypto";
import { existsSync, type FSWatcher, watch } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { connect } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { pidAlive } from "../tools/wire-directory.ts";

export { isGhost, isGhostForRelay, pidAlive } from "../tools/wire-directory.ts";

export interface WireAgent {
	id: string;
	hostname: string;
	client: string;
	status: string;
	live: string;
	/** Short public-key fingerprint (first 8 hex chars) so unnamed listeners
	 *  (gateways, MCP bridges) stay distinguishable in the presence band. */
	publicKey?: string;
}

export interface WirePresencePollerOptions {
	liveDir?: string;
	intervalMs?: number;
	onUpdate: (agents: WireAgent[]) => void;
	onClear: () => void;
}

export function wireLiveDir(env: NodeJS.ProcessEnv = process.env): string {
	return join(env.WIRE_DIR?.trim() || join(homedir(), ".wire"), "live");
}

function wireSocketPath(liveDir: string, id: string): string {
	const short = `/tmp/.wire-${process.getuid?.() ?? 0}-${createHash("sha1").update(liveDir).digest("hex").slice(0, 8)}`;
	return join(existsSync(short) ? short : liveDir, `${id}.sock`);
}

function socketAccepts(path: string, timeoutMs = 500): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = connect(path);
		const done = (accepted: boolean) => {
			socket.destroy();
			resolve(accepted);
		};
		socket.setTimeout(timeoutMs, () => done(false));
		socket.once("connect", () => done(true));
		socket.once("error", () => done(false));
	});
}

const probedListeners = new Map<string, boolean>();

/** Read the socket mesh's live directory and keep peers whose process is alive
 *  and whose socket accepted a connection the first time this pid was seen. */
export async function fetchLiveAgents(liveDir: string = wireLiveDir()): Promise<WireAgent[]> {
	const agents = new Map<string, WireAgent>();
	const seen = new Set<string>();
	for (const name of await readdir(liveDir)) {
		if (!name.endsWith(".json")) continue;
		let record: { id?: unknown; hostname?: unknown; pid?: unknown };
		try {
			record = JSON.parse(await readFile(join(liveDir, name), "utf8"));
		} catch {
			continue;
		}
		if (typeof record.id !== "string" || !record.id) continue;
		if (typeof record.pid !== "number" || !pidAlive(record.pid)) continue;
		const probeKey = `${record.id}:${record.pid}`;
		seen.add(probeKey);
		let accepts = probedListeners.get(probeKey);
		if (accepts === undefined) {
			accepts = await socketAccepts(wireSocketPath(liveDir, record.id));
			probedListeners.set(probeKey, accepts);
		}
		if (!accepts) continue;
		const hostname = (typeof record.hostname === "string" && record.hostname ? record.hostname : record.id).slice(0, 256);
		agents.set(record.id, {
			id: record.id.slice(0, 256),
			hostname,
			client: /^(nakata|svelka)-/.test(hostname)
				? "nakata"
				: /^agy-/.test(hostname)
					? "agy"
					: /^opencode-/.test(hostname)
						? "opencode"
						: /^codex-/.test(hostname)
							? "codex"
							: /^claude-/.test(hostname)
								? "claude"
								: "wire",
			status: "online",
			live: "",
		});
	}
	for (const key of probedListeners.keys()) if (!seen.has(key)) probedListeners.delete(key);
	return [...agents.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export function agentsKey(agents: WireAgent[]): string {
	return agents
		.map((a) => `${a.id}:${a.hostname}:${a.client}:${a.live}:${a.publicKey ?? ""}`)
		.join(",");
}

/**
 * Poll the live directory without overlapping requests. A failed observation clears
 * the list immediately; an old success cannot overwrite a newer lifecycle.
 * The one-second fallback bounds unexpected-exit detection.
 */
export function createWirePresencePoller(options: WirePresencePollerOptions): {
	start: () => void;
	stop: () => void;
	refresh: () => void;
} {
	const { liveDir = wireLiveDir(), intervalMs = 1000, onUpdate, onClear } = options;
	let timer: ReturnType<typeof setInterval> | null = null;
	let key: string | null = null;
	let inFlight = false;
	let pendingRefresh: number | null = null;
	let watcher: FSWatcher | null = null;
	// Each start/stop boundary advances the generation. A fetch already in flight
	// may not be abortable from here, but its result must never mutate a stopped
	// or restarted TUI lifecycle after it eventually resolves.
	let generation = 0;
	const poll = async (pollGeneration: number): Promise<void> => {
		if (pollGeneration !== generation) return;
		if (inFlight) { pendingRefresh = pollGeneration; return; }
		inFlight = true;
		try {
			const online = await fetchLiveAgents(liveDir);
			if (pollGeneration !== generation) return;
			const nextKey = agentsKey(online);
			// Only re-render when the visible set actually changed; avoids
			// wasted frames every poll even when the live directory is identical.
			if (nextKey !== key) {
				key = nextKey;
				onUpdate(online);
			}

		} catch {
			if (pollGeneration !== generation) return;
			if (key === null) return;
			key = null;
			onClear();
		} finally {
			inFlight = false;
			const next = pendingRefresh; pendingRefresh = null;
			if (next !== null && next === generation && timer) void poll(next);
		}
	};
	return {
		start: () => {
			if (timer) return;
			const activeGeneration = ++generation;
			void poll(activeGeneration);
			timer = setInterval(() => void poll(activeGeneration), intervalMs);
			try {
				const activeWatcher = watch(liveDir, (_event, filename) => {
					if (filename?.toString().endsWith(".json")) void poll(activeGeneration);
				});
				watcher = activeWatcher;
				activeWatcher.on("error", () => {
					// An old watcher's error must not tear down a watcher created by
					// a later start() after a stop()/restart race.
					if (generation !== activeGeneration) return;
					activeWatcher.close();
					if (watcher === activeWatcher) watcher = null;
				});
			} catch { /* polling remains available before the first registration */ }
		},
		stop: () => {
			// Invalidate callbacks from both the interval and any already-running
			// request before clearing the timer. A later restart gets a new token.
			generation += 1;
			pendingRefresh = null;
			watcher?.close(); watcher = null;
			if (timer) {
				clearInterval(timer);
				timer = null;
			}
		},
		refresh: () => {
			if (!timer) return;
			void poll(generation);
		},
	};
}
