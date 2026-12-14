// Kanban board persisted per-project at <cwd>/.svelka/board.json. Cards are
// plain data; the only state machine is the column field. Writes are atomic
// (temp file + rename) so a crash never leaves a half-written board behind.
// A corrupted file is moved aside (kept for inspection) and a fresh board
// starts — the workbench must never die because of a bad JSON hand-edit.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const BOARD_COLUMNS = ["backlog", "agent", "review", "done"] as const;
export type BoardColumn = (typeof BOARD_COLUMNS)[number];

export type CardOutcome = "success" | "failed" | "unknown";

export interface BoardCard {
	id: string;
	title: string;
	body?: string;
	column: BoardColumn;
	createdAt: number;
	updatedAt: number;
	/** Present while/after a delegation ran for this card. */
	pid?: number;
	startedAt?: number;
	finishedAt?: number;
	outcome?: CardOutcome;
	exitCode?: number | null;
	outputTail?: string;
}

export interface Board {
	cards: BoardCard[];
}
export function boardPath(cwd: string): string {
	return join(cwd, ".svelka", "board.json");
}

function emptyBoard(): Board {
	return { cards: [] };
}

export function isValidColumn(value: unknown): value is BoardColumn {
	return typeof value === "string" && (BOARD_COLUMNS as readonly string[]).includes(value);
}
/**
 * Load the board for `cwd`. Missing file → empty board. Corrupted file →
 * renamed to board.json.corrupt-<ts> and an empty board returned (the old
 * bytes are preserved next to it, never silently deleted).
 *
 * `report` receives the one-line corrupt-file notice; it defaults to stderr so
 * production keeps its behavior, while callers that own the terminal (the TUI)
 * or that exercise this path on purpose (tests) can pass a silent sink.
 */
export function loadBoard(cwd: string, report: (message: string) => void = (message) => process.stderr.write(message)): Board {
	const path = boardPath(cwd);
	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return emptyBoard();
		throw err;
	}
	try {
		const parsed = JSON.parse(raw) as { cards?: unknown };
		if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.cards)) {
			throw new Error("board root must be an object with a cards array");
		}
		const cards: BoardCard[] = [];
		for (const candidate of parsed.cards) {
			const card = candidate as Partial<BoardCard>;
			if (typeof card?.id !== "string" || typeof card?.title !== "string" || !isValidColumn(card.column)) {
				throw new Error("card is missing id/title/column");
			}
			cards.push({
				id: card.id,
				title: card.title,
				body: typeof card.body === "string" ? card.body : undefined,
				column: card.column,
				createdAt: Number(card.createdAt) || 0,
				updatedAt: Number(card.updatedAt) || 0,
				pid: typeof card.pid === "number" ? card.pid : undefined,
				startedAt: typeof card.startedAt === "number" ? card.startedAt : undefined,
				finishedAt: typeof card.finishedAt === "number" ? card.finishedAt : undefined,
				outcome: card.outcome === "success" || card.outcome === "failed" || card.outcome === "unknown" ? card.outcome : undefined,
				exitCode: card.exitCode === null || typeof card.exitCode === "number" ? card.exitCode : undefined,
				outputTail: typeof card.outputTail === "string" ? card.outputTail : undefined,
			});
		}
		return { cards };
	} catch (parseError) {
		const stamp = new Date().toISOString().replace(/[:.]/g, "-");
		try {
			mkdirSync(join(cwd, ".svelka"), { recursive: true });
			renameSync(path, `${path}.corrupt-${stamp}`);
		} catch {
			/* best effort; original file stays where it is */
		}
		report(
			`[workbench] board.json was unreadable (${(parseError as Error).message}); moved aside as board.json.corrupt-${stamp}\n`,
		);
		return emptyBoard();
	}
}

/** Atomically persist `board` for `cwd`. */
export function saveBoard(cwd: string, board: Board): void {
	const dir = join(cwd, ".svelka");
	mkdirSync(dir, { recursive: true });
	const path = boardPath(cwd);
	const tmp = `${path}.tmp-${process.pid}`;
	writeFileSync(tmp, `${JSON.stringify(board, null, "\t")}\n`, "utf8");
	renameSync(tmp, path);
}

export function createCard(board: Board, input: { title: string; body?: string }): BoardCard {
	const title = input.title.trim();
	if (!title) throw new Error("card title is required");
	const now = Date.now();
	const card: BoardCard = {
		id: crypto.randomUUID(),
		title: title.slice(0, 200),
		body: input.body?.trim() ? input.body.trim().slice(0, 4000) : undefined,
		column: "backlog",
		createdAt: now,
		updatedAt: now,
	};
	board.cards.push(card);
	return card;
}

export function findCard(board: Board, id: string): BoardCard | undefined {
	return board.cards.find((card) => card.id === id);
}

/** Patch mutable fields. Column moves are validated; timestamps always refresh. */
export function updateCard(board: Board, id: string, patch: { title?: string; body?: string; column?: string }): BoardCard {
	const card = findCard(board, id);
	if (!card) throw new Error(`card not found: ${id}`);
	if (patch.column !== undefined) {
		if (!isValidColumn(patch.column)) throw new Error(`invalid column: ${patch.column}`);
		card.column = patch.column;
	}
	if (patch.title !== undefined) {
		const title = patch.title.trim();
		if (!title) throw new Error("card title cannot be empty");
		card.title = title.slice(0, 200);
	}
	if (patch.body !== undefined) {
		card.body = patch.body.trim() ? patch.body.trim().slice(0, 4000) : undefined;
	}
	card.updatedAt = Date.now();
	return card;
}

export function deleteCard(board: Board, id: string): boolean {
	const index = board.cards.findIndex((card) => card.id === id);
	if (index === -1) return false;
	board.cards.splice(index, 1);
	return true;
}

/**
 * Remove every card in a column and return how many were removed. Used to clear
 * finished work in bulk (e.g. the `done` column) so completed tasks do not pile
 * up forever — the board had no way to purge them before, only one-by-one delete.
 * A card that is currently running (`agent`) is never removed by this.
 */
export function clearColumn(board: Board, column: BoardColumn): number {
	const before = board.cards.length;
	board.cards = board.cards.filter(
		(card) => card.column !== column || card.column === "agent",
	);
	return before - board.cards.length;
}
