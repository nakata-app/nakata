import { closeSync, mkdirSync, openSync, readSync, statSync } from "node:fs";
import { dirname } from "node:path";

export interface MnemonicsProgress {
	label: string;
	pct: number;
}

type Listener = (progress: MnemonicsProgress) => void;

const listeners = new Set<Listener>();
let latest: MnemonicsProgress | null = null;

export function onMnemonicsProgress(listener: Listener): () => void {
	listeners.add(listener);
	// The daemon boots before the TUI subscribes; replay an in-flight load.
	if (latest && latest.pct < 100) listener(latest);
	return () => {
		listeners.delete(listener);
	};
}

export function emitMnemonicsProgress(progress: MnemonicsProgress): void {
	latest = progress;
	for (const listener of [...listeners]) {
		try {
			listener(progress);
		} catch {
			// A broken UI subscriber must never break the memory daemon path.
		}
	}
}

const TQDM_RE = /([A-Za-z][^:\r\n|%]{1,48}?):\s+(\d{1,3})%(?:\||\s*\(\d+\/\d+\))/g;

/** Extract the newest tqdm/git-style progress frame ("Loading weights:  45%|" or "Loading files: 45% (9/20)") from a stderr chunk. */
export function parseProgressChunk(chunk: string): MnemonicsProgress | null {
	let last: MnemonicsProgress | null = null;
	for (const match of chunk.matchAll(TQDM_RE)) {
		const pct = Math.min(100, Number(match[2]));
		last = { label: match[1]!.trim(), pct };
	}
	return last;
}

export function formatMnemonicsProgress(progress: MnemonicsProgress): string {
	const width = 10;
	const filled = Math.round((progress.pct / 100) * width);
	const bar = `${"█".repeat(filled)}${"░".repeat(width - filled)}`;
	return `memory · ${progress.label} ${bar} ${progress.pct}%`;
}

export interface LogTailOptions {
	durationMs?: number;
	intervalMs?: number;
	emit?: Listener;
}

/**
 * Follow a daemon stderr log from its current end and surface progress frames.
 * The daemon writes to a file (not a pipe) so it can outlive this TUI without
 * hitting EPIPE; the tail stops after 100% or `durationMs`.
 */
export function startLogTail(path: string, options: LogTailOptions = {}): () => void {
	const emit = options.emit ?? emitMnemonicsProgress;
	let offset = 0;
	try {
		offset = statSync(path).size;
	} catch {
		offset = 0;
	}
	let stopped = false;
	const stop = (): void => {
		if (stopped) return;
		stopped = true;
		clearInterval(timer);
		clearTimeout(deadline);
	};
	const poll = (): void => {
		if (stopped) return;
		let size: number;
		try {
			size = statSync(path).size;
		} catch {
			return;
		}
		if (size < offset) offset = 0;
		if (size === offset) return;
		let text = "";
		let fd: number | undefined;
		try {
			fd = openSync(path, "r");
			const buf = Buffer.alloc(Math.min(size - offset, 64 * 1024));
			const n = readSync(fd, buf, 0, buf.length, offset);
			offset += n;
			text = buf.subarray(0, n).toString("utf8");
		} catch {
			return;
		} finally {
			if (fd !== undefined) closeSync(fd);
		}
		const progress = parseProgressChunk(text);
		if (!progress) return;
		emit(progress);
		if (progress.pct >= 100) setTimeout(stop, 1500).unref();
	};
	const timer = setInterval(poll, options.intervalMs ?? 120);
	timer.unref();
	const deadline = setTimeout(stop, options.durationMs ?? 120_000);
	deadline.unref();
	return stop;
}

export function openDaemonLogFd(path: string): number | null {
	try {
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		return openSync(path, "a", 0o600);
	} catch {
		return null;
	}
}

/**
 * Turn raw stderr chunks from an MCP server into in-place (`\r`) progress
 * updates for the running tool card, matching OpenCode / terminal tqdm UX.
 * Same label overwrites the current line smoothly; a new label starts on a new
 * line; 100% seals the line with `\n`.
 */
export function progressLineForwarder(onPartial: (chunk: string) => void): (chunk: string) => void {
	let lastKey = "";
	let lastPct = -1;
	let lineOpen = false;
	return (chunk) => {
		const progress = parseProgressChunk(chunk);
		if (!progress) return;
		if (progress.label === lastKey && progress.pct === lastPct) return;
		const labelChanged = lastKey !== "" && progress.label !== lastKey;
		const prefix = labelChanged && lineOpen ? "\n" : lineOpen ? "\r" : "";
		const suffix = progress.pct >= 100 ? "\n" : "";
		lastKey = progress.label;
		lastPct = progress.pct;
		lineOpen = progress.pct < 100;
		onPartial(`${prefix}${progress.label} ${progressBar(progress.pct)} ${progress.pct}%${suffix}`);
	};
}

function progressBar(pct: number): string {
	const width = 10;
	const filled = Math.round((pct / 100) * width);
	return `${"█".repeat(filled)}${"░".repeat(width - filled)}`;
}
