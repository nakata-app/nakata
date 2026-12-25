// Card → agent delegation. Spawns the REAL user entrypoint (bin/svelka.ts -p)
// in a detached child so the workbench survives browser tabs closing and the
// child survives workbench restarts. Outcome is never invented: the card only
// moves when the OS reports the process exit, and "unknown" is a first-class
// outcome for the case where this server instance died before completion.
//
// Security: the prompt is passed as argv (no shell interpolation), the cwd is
// resolved once here, and stdout/stderr are captured to files under .svelka/
// so a chatty agent can neither block on a full pipe nor leak into the page
// unbounded (only a bounded tail is ever shown).

import { spawn } from "node:child_process";
import { closeSync, openSync, readFileSync } from "node:fs";
import { createCard, findCard, loadBoard, saveBoard, type BoardCard } from "./board.ts";

const MAX_OUTPUT_TAIL = 4000;

export interface DelegateDeps {
	/** Spawn override for tests. Must return a live-ish child or throw. */
	spawn?: typeof spawn;
	/** Entry module override; defaults to the real user CLI. */
	entry?: string;
	now?: () => number;
}

export interface DelegateResult {
	card: BoardCard;
}

function buildPrompt(card: BoardCard): string {
	return [card.title, card.body].filter(Boolean).join("\n\n");
}

export function delegateCard(
	cwd: string,
	board: ReturnType<typeof loadBoard>,
	cardId: string,
	deps: DelegateDeps = {},
): DelegateResult {
	const card = findCard(board, cardId);
	if (!card) throw new Error(`card not found: ${cardId}`);
	if (card.column === "agent") {
		throw new Error("card is already delegated and running");
	}
	const spawnFn = deps.spawn ?? spawn;
	const entry = deps.entry ?? joinEntry();
	const now = deps.now ?? Date.now;

	card.column = "agent";
	const startedAt = now();
	card.startedAt = startedAt;
	delete card.finishedAt;
	delete card.outcome;
	delete card.exitCode;
	delete card.outputTail;
	delete card.pid;

	let child: ReturnType<typeof spawn>;
	const out = logFile(cwd, card.id);
	try {
		child = spawnFn(process.execPath, [entry, "-p", buildPrompt(card)], {
			cwd,
			stdio: ["ignore", out, out],
			detached: true,
		});
	} catch (spawnError) {
		card.column = "backlog";
		delete card.startedAt;
		saveBoard(cwd, board);
		throw new Error(`failed to start agent: ${(spawnError as Error).message}`);
	} finally {
		if (typeof out === "number") {
			try {
				closeSync(out);
			} catch {
				/* best-effort parent fd cleanup after spawn duplicates it */
			}
		}
	}
	const spawnedPid = child.pid;
	// Attach before the pid check: a failed exec emits 'error' asynchronously
	// even when pid is already undefined, and an unlistened 'error' event
	// crashes the process. The no-pid rollback below already restored the card.
	child.on("error", () => {
		if (spawnedPid === undefined) return;
		finishCard(cwd, card.id, null, null);
	});
	if (!child.pid) {
		card.column = "backlog";
		delete card.startedAt;
		saveBoard(cwd, board);
		throw new Error("failed to start agent: no pid");
	}
	card.pid = child.pid;
	child.on("exit", (code, signal) => finishCard(cwd, card.id, code, signal));
	child.unref();
	saveBoard(cwd, board);
	return { card };
}

/** Called from the exit handler; also used by reconcile to adopt orphans. */
export function finishCard(
	cwd: string,
	cardId: string,
	code: number | null,
	signal: NodeJS.Signals | null,
): void {
	const board = loadBoard(cwd);
	const card = findCard(board, cardId);
	if (!card || card.column !== "agent") return;
	card.finishedAt = Date.now();
	card.exitCode = code;
	card.outputTail = readTail(cwd, card.id);
	if (signal) {
		card.outcome = code === null ? "failed" : "unknown";
	} else {
		card.outcome = code === 0 ? "success" : "failed";
	}
	card.column = card.outcome === "success" ? "review" : "backlog";
	delete card.pid;
	saveBoard(cwd, board);
}

/**
 * Startup reconciliation: after a workbench restart, any card stuck in
 * `agent` belongs to a process this instance can no longer observe. Probe it:
 * alive → leave running (multi-instance is allowed but rare); gone → mark
 * outcome unknown, park the card in review with an explicit note. Never guess.
 */
export function reconcileOrphans(cwd: string, probe: (pid: number) => boolean = defaultProbe): number {
	const board = loadBoard(cwd);
	let changed = 0;
	for (const card of board.cards) {
		if (card.column !== "agent" || typeof card.pid !== "number") continue;
		if (probe(card.pid)) continue;
		card.finishedAt = Date.now();
		card.outcome = "unknown";
		card.column = "review";
		card.outputTail = [card.outputTail, "(workbench restarted while the agent was running; outcome unknown)"].filter(Boolean).join(" ");
		delete card.pid;
		changed += 1;
	}
	if (changed > 0) saveBoard(cwd, board);
	return changed;
}

/** Convenience used by tests and future UI "quick add + run" flows. */
export function createAndDelegate(cwd: string, input: { title: string; body?: string }, deps: DelegateDeps = {}): BoardCard {
	const board = loadBoard(cwd);
	const { card } = delegateCard(cwd, board, createCard(board, input).id, deps);
	return card;
}

function defaultProbe(pid: number): boolean {
	try {
		// Signal 0 probes existence without side effects.
		process.kill(pid, 0);
		return true;
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code === "ESRCH") return false;
		if (code === "EPERM") return true; // exists but not ours
		return false;
	}
}

function joinEntry(): string {
	// Resolve relative to this module: src/workbench → ../.. → repo root.
	// In compiled builds SVELKA_ENTRY overrides to the binary itself.
	return process.env.SVELKA_ENTRY ?? new URL("../../bin/svelka.ts", import.meta.url).pathname;
}

function logPath(cwd: string, cardId: string): string {
	return `${cwd}/.svelka/card-${cardId.slice(0, 8)}.log`;
}

function logFile(cwd: string, cardId: string): number | "ignore" {
	try {
		return openSync(logPath(cwd, cardId), "a");
	} catch {
		return "ignore";
	}
}

function readTail(cwd: string, cardId: string): string {
	try {
		const content = readFileSync(logPath(cwd, cardId), "utf8");
		return content.length > MAX_OUTPUT_TAIL ? content.slice(-MAX_OUTPUT_TAIL) : content;
	} catch {
		return "";
	}
}
