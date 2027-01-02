// Terminal kanban runtime: a full-screen board INSIDE the terminal. Immediate
// mode like the core TUI: parse keys → mutate state/board.json → render ANSI
// lines → frame-write. Reuses the core TUI's primitives (frame-writer trust
// boundary, keypress parser) and the same delegate pipeline as before.

import { statSync } from "node:fs";
import { createFrameWriter } from "../interactive-core/frame-writer.ts";
import { INITIAL_STATE, parseMultipleKeypresses, type ParsedInput, type ParsedKey } from "../termio/parse-keypress.ts";
import { type BoardCard, boardPath, createCard, deleteCard, findCard, loadBoard, saveBoard, clearColumn, BOARD_COLUMNS } from "./board.ts";
import { delegateCard, reconcileOrphans } from "./delegate.ts";
import { boardLines } from "./board-view.ts";
import { gitLines } from "./git-view.ts";
import { commit, stage, status, unstage, type GitStatus } from "./git-actions.ts";
import { worktreesLines } from "./worktrees-view.ts";
import { createWorktree, listWorktrees, removeWorktree, type Worktree } from "./worktrees.ts";
import { sessionsLines } from "./sessions-view.ts";
import { chatLines } from "./chat-view.ts";
import { runChatPrompt } from "./chat-run.ts";
import { filesLines } from "./files-view.ts";
import { workbenchLines, type WorkbenchFocus } from "./workbench-view.ts";
import type { WorkbenchChange, WorkbenchDiff } from "./snapshot.ts";
import { buildWorkbenchSnapshot, type WorkbenchSession, type WorkbenchChatMessage } from "./snapshot.ts";
import { sanitizeTerminalLine } from "../interactive-core/frame-writer.ts";

export interface BoardTuiOptions {
	cwd: string;
	/** Dependency overrides for tests. */
	deps?: BoardTuiDeps;
}

export interface BoardTuiDeps {
	input?: NodeJS.ReadableStream;
	output?: { write(chunk: string): boolean; on(ev: string, fn: () => void): unknown; off(ev: string, fn: () => void): unknown; columns?: number; rows?: number };
	setRawMode?: (raw: boolean) => void;
	onExit?: () => void;
	now?: () => number;
}

interface BoardTuiState {
	board: ReturnType<typeof loadBoard>;
	focusColumn: number;
	focusCard: number;
	message?: string;
	/** Which panel is on screen. `g`/`w` toggle git / worktree views.
	 *  Optional so the pure applyKey() tests can build a minimal board state. */
	panel?: "board" | "git" | "worktrees" | "sessions" | "chat" | "files" | "combined";
	/** Which column has focus in the combined 3-column view. */
	combinedFocus?: WorkbenchFocus;
	/** Git panel state (lazily populated the first time the panel opens). */
	git?: GitStatus | null;
	gitFocus?: number;
	/** Non-null while a commit message is being typed on the git status line. */
	commitPrompt?: string | null;
	/** Worktree panel state. */
	worktrees?: Worktree[];
	worktreeFocus?: number;
	/** Non-null while a new-worktree name is being typed. */
	createPrompt?: string | null;
	/** Non-null while a new task title is being typed on the board. */
	addPrompt?: string | null;
	/** Sessions panel state (videodaki sol çoklu-oturum sütünu). */
	sessions?: WorkbenchSession[];
	sessionFocus?: number;
	/** Chat panel state (videodaki orta sohbet sütünu). */
	chatSessionId?: string;
	chatTitle?: string;
	chatMessages?: WorkbenchChatMessage[];
	/** Non-null while a chat message is being typed. */
	chatInput?: string | null;
	/** True while a chat agent turn is running. */
	chatBusy?: boolean;
	/** Files panel state (videodaki sağ dosya/diff sütünu). */
	files?: WorkbenchChange[];
	fileFocus?: number;
	fileDiff?: WorkbenchDiff;
}

/** Files shown in the git panel, staged-first — the same order git-view renders,
 *  so the focus index maps 1:1 to what the user sees. */
export function gitOrderedFiles(git: GitStatus | null): GitStatus["files"] {
	if (!git) return [];
	return [...git.files.filter((f) => f.staged), ...git.files.filter((f) => !f.staged)];
}

function focusedCards(state: BoardTuiState): number {
	return state.board.cards.filter((card) => card.column === BOARD_COLUMNS[state.focusColumn]).length;
}

function selectedCardId(state: BoardTuiState): string | undefined {
	const column = BOARD_COLUMNS[state.focusColumn];
	const card = state.board.cards.filter((candidate) => candidate.column === column)[state.focusCard];
	return card?.id;
}

/** Pure key → state transition. Exported for tests; no I/O here. */
export function applyKey(
	state: BoardTuiState,
	key: ParsedKey,
): { action: "quit" | "delegate" | "move-left" | "move-right" | "none"; cardId?: string } {
	if (key.kind !== "key") return { action: "none" };
	if (key.name === "q" && !key.ctrl) return { action: "quit" };
	if (key.ctrl && key.name === "c") return { action: "quit" };
	const hasSelection = selectedCardId(state) !== undefined;

	// Navigation always works.
	if (key.name === "right") {
		state.focusColumn = Math.min(BOARD_COLUMNS.length - 1, state.focusColumn + 1);
		state.focusCard = -1;
		return { action: "none" };
	}
	if (key.name === "left") {
		state.focusColumn = Math.max(0, state.focusColumn - 1);
		state.focusCard = -1;
		return { action: "none" };
	}
	if (key.name === "down") {
		state.focusCard = Math.min(focusedCards(state) - 1, state.focusCard + 1);
		return { action: "none" };
	}
	if (key.name === "up") {
		state.focusCard = Math.max(-1, state.focusCard - 1);
		return { action: "none" };
	}

	// Actions need a selection.
	if (!hasSelection) {
		if (key.name === "a") return { action: "none" }; // handled by caller (needs I/O)
		return { action: "none" };
	}
	if (key.name === "return" || key.name === "d") return { action: "delegate", cardId: selectedCardId(state) };
	if (key.name === "]") return { action: "move-right", cardId: selectedCardId(state) };
	if (key.name === "[") return { action: "move-left", cardId: selectedCardId(state) };
	if (key.name === "x") return { action: "none" }; // deletion handled by caller (I/O)
	return { action: "none" };
}

function readBoardStamp(cwd: string): string | null {
	try {
		const st = statSync(boardPath(cwd));
		return `${st.mtimeMs}:${st.size}`;
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return "missing";
		return null;
	}
}

function boardSignatureChanged(prev: readonly BoardCard[], next: readonly BoardCard[]): boolean {
	if (prev.length !== next.length) return true;
	for (let i = 0; i < prev.length; i += 1) {
		const a = prev[i]!;
		const b = next[i]!;
		if (a.id !== b.id || a.column !== b.column || a.outcome !== b.outcome || a.pid !== b.pid) {
			return true;
		}
	}
	return false;
}

/**
 * Poll `board.json` with an `mtimeMs:size` stat guard so idle ticks avoid
 * re-reading and re-parsing the board unless the file changed or an active
 * `agent` card PID needs orphan reconciliation.
 */
export function pollBoardUpdate(
	cwd: string,
	state: BoardTuiState,
	prevStamp: string | null,
): { changed: boolean; stamp: string | null } {
	const hasActiveAgentPid = state.board.cards.some(
		(card) => card.column === "agent" && typeof card.pid === "number",
	);
	const currentStamp = readBoardStamp(cwd);
	if (!hasActiveAgentPid && currentStamp !== null && currentStamp === prevStamp) {
		return { changed: false, stamp: currentStamp };
	}

	if (hasActiveAgentPid) {
		reconcileOrphans(cwd);
	}
	const fresh = loadBoard(cwd);
	const nextStamp = readBoardStamp(cwd);
	if (boardSignatureChanged(state.board.cards, fresh.cards)) {
		state.board = fresh;
		return { changed: true, stamp: nextStamp };
	}
	return { changed: false, stamp: nextStamp };
}

export function startBoardTui(options: BoardTuiOptions): void {
	const cwd = options.cwd;
	const deps = options.deps ?? {};
	const input = (deps.input ?? process.stdin) as NodeJS.ReadableStream & {
		setRawMode?: (raw: boolean) => void;
	};
	const output = deps.output ?? process.stdout;
	const setRawMode =
		deps.setRawMode ??
		((raw: boolean) => {
			input.setRawMode?.(raw);
		});
	const onExit = deps.onExit ?? (() => process.exit(0));

	reconcileOrphans(cwd);

	const state: BoardTuiState = {
		board: loadBoard(cwd),
		focusColumn: 0,
		focusCard: -1,
		panel: "combined",
		combinedFocus: "chat",
		git: null,
		gitFocus: 0,
		commitPrompt: null,
		worktrees: [],
		worktreeFocus: 0,
		createPrompt: null,
		addPrompt: null,
		sessions: [],
		sessionFocus: 0,
	};

	const writer = createFrameWriter({
		output: output as Parameters<typeof createFrameWriter>[0]["output"],
		synchronized: true,
		onClose: () => {},
		onError: () => {},
	});

	function frame(): void {
		const width = output.columns ?? 120;
		const height = output.rows ?? 32;
		const lines = (
			state.panel === "combined"
				? workbenchLines({
						sessions: state.sessions ?? [],
						sessionFocus: state.sessionFocus ?? 0,
						chatTitle: state.chatTitle ?? "",
						chatMessages: state.chatMessages ?? [],
						chatInput: state.chatInput != null ? state.chatInput : undefined,
						chatBusy: state.chatBusy,
						changes: state.files ?? [],
						fileFocus: state.fileFocus ?? 0,
						diff: state.fileDiff ?? { content: "", truncated: false },
						focus: state.combinedFocus ?? "chat",
						message: state.message,
						width,
						height,
					})
				: state.panel === "files"
				? filesLines({
						changes: state.files ?? [],
						diff: state.fileDiff ?? { content: "", truncated: false },
						focus: state.fileFocus ?? 0,
						message: state.message,
						width,
						height,
					})
				: state.panel === "chat"
				? chatLines({
						title: state.chatTitle ?? "",
						messages: state.chatMessages ?? [],
						inputPrompt: state.chatInput != null ? state.chatInput : undefined,
						busy: state.chatBusy,
						message: state.message,
						width,
						height,
					})
				: state.panel === "sessions"
				? sessionsLines({
						sessions: state.sessions ?? [],
						focus: state.sessionFocus ?? 0,
						message: state.message,
						width,
						height,
					})
				: state.panel === "worktrees"
				? worktreesLines({
						worktrees: state.worktrees ?? [],
						focus: state.worktreeFocus ?? 0,
						createPrompt: state.createPrompt != null ? state.createPrompt : undefined,
						message: state.message,
						width,
						height,
					})
				: state.panel === "git"
				? gitLines({
						status: state.git ?? { branch: null, ahead: 0, behind: 0, files: [], clean: true },
						focusFile: state.gitFocus ?? 0,
						commitPrompt:
							state.commitPrompt != null ? { message: state.commitPrompt } : undefined,
						message: state.message,
						width,
						height,
					})
				: boardLines({
						board: state.board,
						focusColumn: state.focusColumn,
						focusCard: state.focusCard,
						message: state.message,
						addPrompt: state.addPrompt != null ? state.addPrompt : undefined,
						cwd,
						width,
						height,
					})
		).map(sanitizeTerminalLine);
		writer.writeFrame({ version: Date.now(), lines, cursor: { row: lines.length, col: 1, visible: false } });
	}

	/** Re-read git status from disk into state (best-effort; never throws). */
	function reloadGit(message?: string): void {
		try {
			state.git = status(cwd);
		} catch (err) {
			state.git = { branch: null, ahead: 0, behind: 0, files: [], clean: true };
			message = `git error: ${(err as Error).message}`;
		}
		const n = gitOrderedFiles(state.git ?? null).length;
		state.gitFocus = Math.max(0, Math.min(state.gitFocus ?? 0, n - 1));
		if (message !== undefined) state.message = message;
		frame();
	}

	/** Re-read worktrees from disk into state (best-effort; never throws). */
	function reloadWorktrees(message?: string): void {
		try {
			state.worktrees = listWorktrees(cwd);
		} catch (err) {
			state.worktrees = [];
			message = `worktree error: ${(err as Error).message}`;
		}
		const n = (state.worktrees ?? []).length;
		state.worktreeFocus = Math.max(0, Math.min(state.worktreeFocus ?? 0, n - 1));
		if (message !== undefined) state.message = message;
		frame();
	}

	/** Re-read Svelka sessions for the sessions panel (best-effort; never throws). */
	function reloadSessions(message?: string): void {
		try {
			state.sessions = buildWorkbenchSnapshot({
				cwd,
				include: { sessions: true, chat: false, git: false },
			}).sessions;
		} catch (err) {
			state.sessions = [];
			message = `sessions error: ${(err as Error).message}`;
		}
		const n = (state.sessions ?? []).length;
		state.sessionFocus = Math.max(0, Math.min(state.sessionFocus ?? 0, n - 1));
		if (message !== undefined) state.message = message;
		frame();
	}

	/** Load ALL three columns (sessions, selected chat, files+diff) for the
	 *  combined view in a single snapshot pass. Best-effort; never throws. */
	function reloadCombined(message?: string): void {
		try {
			const sessionId = state.chatSessionId;
			const files = state.files ?? [];
			const selectedFile = files[state.fileFocus ?? 0]?.path;
			const snap = buildWorkbenchSnapshot({ cwd, selectedSessionId: sessionId, selectedFile });
			state.sessions = snap.sessions;
			state.sessionFocus = Math.max(0, Math.min(state.sessionFocus ?? 0, snap.sessions.length - 1));
			// Chat: adopt the snapshot's selected session if none is pinned yet.
			const sel = snap.selectedSession;
			if (sel) {
				state.chatSessionId = sel.id;
				state.chatTitle = sel.title;
				state.chatMessages = snap.chat;
			}
			state.files = snap.changes;
			state.fileDiff = snap.diff;
			state.fileFocus = Math.max(0, Math.min(state.fileFocus ?? 0, snap.changes.length - 1));
		} catch (err) {
			message = `workbench error: ${(err as Error).message}`;
		}
		if (message !== undefined) state.message = message;
		frame();
	}

	/** Load changed files + the focused file's diff into the files panel. */
	function reloadFiles(message?: string): void {
		try {
			const files = state.files ?? [];
			const focus = state.fileFocus ?? 0;
			const selectedFile = files[focus]?.path;
			const snap = buildWorkbenchSnapshot({
				cwd,
				selectedFile,
				include: { sessions: false, chat: false, git: true },
			});
			state.files = snap.changes;
			state.fileDiff = snap.diff;
			const n = snap.changes.length;
			state.fileFocus = Math.max(0, Math.min(focus, n - 1));
		} catch (err) {
			state.files = [];
			state.fileDiff = { content: "", truncated: false };
			message = `files error: ${(err as Error).message}`;
		}
		if (message !== undefined) state.message = message;
		frame();
	}

	/** Load a session's conversation into the chat panel (best-effort). */
	function reloadChat(sessionId: string, title: string, message?: string): void {
		try {
			const snap = buildWorkbenchSnapshot({
				cwd,
				selectedSessionId: sessionId,
				include: { sessions: false, chat: true, git: false },
			});
			state.chatSessionId = sessionId;
			state.chatTitle = title;
			state.chatMessages = snap.chat;
		} catch (err) {
			state.chatMessages = [];
			message = `chat error: ${(err as Error).message}`;
		}
		if (message !== undefined) state.message = message;
		frame();
	}

	function reload(message?: string): void {
		state.board = loadBoard(cwd);
		if (message !== undefined) state.message = message;
		frame();
	}

	function doDelegate(cardId: string): void {
		const card = findCard(state.board, cardId);
		if (!card) return;
		try {
			delegateCard(cwd, state.board, cardId);
			reload(`delegated: ${card.title} (moves on real exit)`);
		} catch (err) {
			reload(`delegate failed: ${(err as Error).message}`);
		}
	}

	// `a` opens an inline title editor instead of dropping a blank "task N" card,
	// so the user actually types what the task IS (e.g. "fix the login bug"). The
	// typed title is what gets sent to the agent verbatim on delegate.
	function doAddStart(): void {
		state.addPrompt = "";
		state.message = undefined;
		frame();
	}

	function doAddSubmit(title: string): void {
		const clean = title.trim();
		if (!clean) {
			reload("add cancelled (empty title)");
			return;
		}
		const board = loadBoard(cwd);
		createCard(board, { title: clean });
		saveBoard(cwd, board);
		state.focusColumn = 0;
		state.focusCard = board.cards.filter((c) => c.column === BOARD_COLUMNS[0]).length - 1;
		reload(`added: ${clean.length > 40 ? `${clean.slice(0, 39)}…` : clean}`);
	}

	function doDelete(): void {
		const cardId = selectedCardId(state);
		if (!cardId) return;
		deleteCard(state.board, cardId);
		saveBoard(cwd, state.board);
		state.focusCard = Math.max(-1, Math.min(state.focusCard, focusedCards(state) - 1));
		reload("card deleted");
	}

	// Bulk-clear finished cards so completed tasks don't pile up forever. Clears
	// the DONE column (and REVIEW, which is also finished work), never AGENT.
	function doClearDone(): void {
		const board = loadBoard(cwd);
		const removed = clearColumn(board, "done") + clearColumn(board, "review");
		saveBoard(cwd, board);
		state.focusCard = -1;
		reload(removed > 0 ? `cleared ${removed} finished card${removed === 1 ? "" : "s"}` : "nothing to clear");
	}

	function doMove(direction: 1 | -1): void {
		const cardId = selectedCardId(state);
		if (!cardId) return;
		const targetIndex = Math.max(0, Math.min(BOARD_COLUMNS.length - 1, state.focusColumn + direction));
		const target = BOARD_COLUMNS[targetIndex];
		const card = findCard(state.board, cardId)!;
		card.column = target;
		card.updatedAt = (deps.now ?? Date.now)();
		saveBoard(cwd, state.board);
		state.focusColumn = targetIndex;
		state.focusCard = Math.max(
			0,
			state.board.cards.filter((candidate) => candidate.column === target).length - 1,
		);
		reload(`moved to ${target}`);
	}

	function doGitStage(): void {
		const f = gitOrderedFiles(state.git ?? null)[state.gitFocus ?? 0];
		if (!f) return;
		try {
			stage(cwd, [f.path]);
			reloadGit(`staged ${f.path}`);
		} catch (err) {
			reloadGit(`stage failed: ${(err as Error).message}`);
		}
	}

	function doGitUnstage(): void {
		const f = gitOrderedFiles(state.git ?? null)[state.gitFocus ?? 0];
		if (!f) return;
		try {
			unstage(cwd, [f.path]);
			reloadGit(`unstaged ${f.path}`);
		} catch (err) {
			reloadGit(`unstage failed: ${(err as Error).message}`);
		}
	}

	function doGitCommit(message: string): void {
		try {
			const res = commit(cwd, message);
			reloadGit(res.exitCode === 0 ? "committed" : `commit failed (exit ${res.exitCode})`);
		} catch (err) {
			reloadGit(`commit failed: ${(err as Error).message}`);
		}
	}

	/** Git-panel key handling, including the inline commit-message editor.
	 *  Returns true when the key was consumed by the git panel. */
	function handleGitKey(key: ParsedKey): boolean {
		// Inline commit prompt captures text until Enter (submit) or Esc (cancel).
		if (state.commitPrompt != null) {
			const current = state.commitPrompt;
			if (key.name === "escape") {
				state.commitPrompt = null;
				reloadGit("commit cancelled");
			} else if (key.name === "return") {
				state.commitPrompt = null;
				if (current.trim()) doGitCommit(current);
				else reloadGit("commit cancelled (empty message)");
			} else if (key.name === "backspace") {
				state.commitPrompt = current.slice(0, -1);
				frame();
			} else if (key.sequence && !key.ctrl && key.sequence.length === 1 && key.sequence >= " ") {
				state.commitPrompt = current + key.sequence;
				frame();
			}
			return true;
		}
		const files = gitOrderedFiles(state.git ?? null);
		const focus = state.gitFocus ?? 0;
		if (key.name === "down") {
			state.gitFocus = Math.min(files.length - 1, focus + 1);
			frame();
			return true;
		}
		if (key.name === "up") {
			state.gitFocus = Math.max(0, focus - 1);
			frame();
			return true;
		}
		if (key.name === "s") {
			doGitStage();
			return true;
		}
		if (key.name === "u") {
			doGitUnstage();
			return true;
		}
		if (key.name === "c") {
			state.commitPrompt = "";
			state.message = undefined;
			frame();
			return true;
		}
		if (key.name === "r") {
			reloadGit("refreshed");
			return true;
		}
		return false;
	}

	function doWorktreeCreate(name: string): void {
		try {
			const res = createWorktree(cwd, name);
			reloadWorktrees(res.exitCode === 0 ? `created ${name}` : `create failed (exit ${res.exitCode})`);
		} catch (err) {
			reloadWorktrees(`create failed: ${(err as Error).message}`);
		}
	}

	function doWorktreeRemove(): void {
		const wt = (state.worktrees ?? [])[state.worktreeFocus ?? 0];
		if (!wt) return;
		if (wt.main) {
			reloadWorktrees("cannot remove the main worktree");
			return;
		}
		try {
			const res = removeWorktree(cwd, wt);
			reloadWorktrees(res.exitCode === 0 ? "removed" : `remove failed (dirty? use git directly)`);
		} catch (err) {
			reloadWorktrees(`remove failed: ${(err as Error).message}`);
		}
	}

	/** Worktree-panel key handling incl. the inline new-name editor. */
	function handleWorktreeKey(key: ParsedKey): boolean {
		if (state.createPrompt != null) {
			const current = state.createPrompt;
			if (key.name === "escape") {
				state.createPrompt = null;
				reloadWorktrees("cancelled");
			} else if (key.name === "return") {
				state.createPrompt = null;
				if (current.trim()) doWorktreeCreate(current.trim());
				else reloadWorktrees("cancelled (empty name)");
			} else if (key.name === "backspace") {
				state.createPrompt = current.slice(0, -1);
				frame();
			} else if (key.sequence && !key.ctrl && key.sequence.length === 1 && key.sequence >= " ") {
				state.createPrompt = current + key.sequence;
				frame();
			}
			return true;
		}
		const wts = state.worktrees ?? [];
		const focus = state.worktreeFocus ?? 0;
		if (key.name === "down") {
			state.worktreeFocus = Math.min(wts.length - 1, focus + 1);
			frame();
			return true;
		}
		if (key.name === "up") {
			state.worktreeFocus = Math.max(0, focus - 1);
			frame();
			return true;
		}
		if (key.name === "n") {
			state.createPrompt = "";
			state.message = undefined;
			frame();
			return true;
		}
		if (key.name === "x") {
			doWorktreeRemove();
			return true;
		}
		if (key.name === "r") {
			reloadWorktrees("refreshed");
			return true;
		}
		return false;
	}

	const typingPrompt = (): boolean =>
		state.commitPrompt != null ||
		state.createPrompt != null ||
		state.addPrompt != null ||
		state.chatInput != null;

	// Send a chat message as a real svelka -p turn, then refresh the pane with the
	// updated conversation. Optimistically shows the user's line + a running state.
	function doChatSend(text: string): void {
		const sid = state.chatSessionId;
		if (!sid) return;
		state.chatMessages = [...(state.chatMessages ?? []), { role: "user", text }];
		state.chatBusy = true;
		state.message = undefined;
		frame();
		void runChatPrompt(cwd, text)
			.then((res) => {
				state.chatBusy = false;
				state.chatMessages = [
					...(state.chatMessages ?? []),
					{ role: "assistant", text: res.reply },
				];
				// Re-read from disk so tool lines / persisted turn replace the optimistic
				// view when the session actually recorded them.
				if (state.chatSessionId === sid) reloadChat(sid, state.chatTitle ?? "");
				else frame();
			})
			.catch((err) => {
				state.chatBusy = false;
				state.message = `chat failed: ${(err as Error).message}`;
				frame();
			});
	}

	// Board's inline "new task title" editor. Returns true when it consumed the key.
	function handleAddPromptKey(key: ParsedKey): boolean {
		if (state.addPrompt == null) return false;
		const current = state.addPrompt;
		if (key.name === "escape") {
			state.addPrompt = null;
			reload("add cancelled");
		} else if (key.name === "return") {
			state.addPrompt = null;
			doAddSubmit(current);
		} else if (key.name === "backspace") {
			state.addPrompt = current.slice(0, -1);
			frame();
		} else if (key.sequence && !key.ctrl && key.sequence.length === 1 && key.sequence >= " ") {
			state.addPrompt = current + key.sequence;
			frame();
		}
		return true;
	}

	function handleEvent(event: ParsedInput): boolean {
		if (event.kind !== "key") return true;
		const key = event as ParsedKey;
		// While typing a new task title, the board editor owns EVERY key first
		// (so letters like q/g/w become text, not commands).
		if (state.addPrompt != null) {
			handleAddPromptKey(key);
			return true;
		}
		// Quit works from any panel (but not while typing a prompt).
		if (!typingPrompt() && ((key.name === "q" && !key.ctrl) || (key.ctrl && key.name === "c"))) {
			return false;
		}
		// `g` toggles the git panel (ignored mid-prompt so the letter can be typed).
		if (!typingPrompt() && key.name === "g" && !key.ctrl) {
			if (state.panel === "git") {
				state.panel = "board";
				state.message = undefined;
				frame();
			} else {
				state.panel = "git";
				state.gitFocus = 0;
				reloadGit();
			}
			return true;
		}
		// `w` toggles the worktree panel.
		if (!typingPrompt() && key.name === "w" && !key.ctrl) {
			if (state.panel === "worktrees") {
				state.panel = "board";
				state.message = undefined;
				frame();
			} else {
				state.panel = "worktrees";
				state.worktreeFocus = 0;
				reloadWorktrees();
			}
			return true;
		}
		// `s` toggles the sessions panel (the multi-session left column, ported).
		if (!typingPrompt() && key.name === "s" && !key.ctrl) {
			if (state.panel === "sessions") {
				state.panel = "board";
				state.message = undefined;
				frame();
			} else {
				state.panel = "sessions";
				state.sessionFocus = 0;
				reloadSessions();
			}
			return true;
		}
		// `f` toggles the files panel (the right files/diff column, ported).
		if (!typingPrompt() && key.name === "f" && !key.ctrl) {
			if (state.panel === "files") {
				state.panel = "board";
				state.message = undefined;
				frame();
			} else {
				state.panel = "files";
				state.fileFocus = 0;
				reloadFiles();
			}
			return true;
		}
		// `b` returns to the board from any sub-panel.
		if (!typingPrompt() && key.name === "b" && !key.ctrl && state.panel !== "board") {
			state.panel = "board";
			state.message = undefined;
			frame();
			return true;
		}
		// Sub-panels own all remaining keys while open.
		if (state.panel === "git") {
			handleGitKey(key);
			return true;
		}
		if (state.panel === "worktrees") {
			handleWorktreeKey(key);
			return true;
		}
		if (state.panel === "sessions") {
			const list = state.sessions ?? [];
			const n = list.length;
			const focus = state.sessionFocus ?? 0;
			if (key.name === "down") {
				state.sessionFocus = Math.min(n - 1, focus + 1);
				frame();
			} else if (key.name === "up") {
				state.sessionFocus = Math.max(0, focus - 1);
				frame();
			} else if (key.name === "return") {
				// Enter opens the focused session's conversation in the chat pane.
				const sel = list[focus];
				if (sel) {
					state.panel = "chat";
					reloadChat(sel.id, sel.title);
				}
			} else if (key.name === "r") {
				reloadSessions("refreshed");
			}
			return true;
		}
		if (state.panel === "files") {
			const n = (state.files ?? []).length;
			const focus = state.fileFocus ?? 0;
			if (key.name === "down") {
				state.fileFocus = Math.min(n - 1, focus + 1);
				reloadFiles(); // re-read the newly focused file's diff
			} else if (key.name === "up") {
				state.fileFocus = Math.max(0, focus - 1);
				reloadFiles();
			} else if (key.name === "r") {
				reloadFiles("refreshed");
			}
			return true;
		}
		if (state.panel === "combined") {
			// While composing a chat message, the chat editor owns every key.
			if (state.chatInput != null) {
				const current = state.chatInput;
				if (key.name === "escape") {
					state.chatInput = null;
					frame();
				} else if (key.name === "return") {
					state.chatInput = null;
					if (current.trim()) doChatSend(current.trim());
					else frame();
				} else if (key.name === "backspace") {
					state.chatInput = current.slice(0, -1);
					frame();
				} else if (key.sequence && !key.ctrl && key.sequence.length === 1 && key.sequence >= " ") {
					state.chatInput = current + key.sequence;
					frame();
				}
				return true;
			}
			const col = state.combinedFocus ?? "chat";
			// Tab cycles column focus: sessions -> chat -> files -> sessions.
			if (key.name === "tab") {
				state.combinedFocus = col === "sessions" ? "chat" : col === "chat" ? "files" : "sessions";
				frame();
				return true;
			}
			if (key.name === "r") {
				reloadCombined("refreshed");
				return true;
			}
			if (col === "sessions") {
				const list = state.sessions ?? [];
				const focus = state.sessionFocus ?? 0;
				if (key.name === "down") {
					state.sessionFocus = Math.min(list.length - 1, focus + 1);
					frame();
				} else if (key.name === "up") {
					state.sessionFocus = Math.max(0, focus - 1);
					frame();
				} else if (key.name === "return") {
					const sel = list[focus];
					if (sel) {
						reloadChat(sel.id, sel.title); // updates chat column; panel stays combined
						state.combinedFocus = "chat";
						frame();
					}
				}
				return true;
			}
			if (col === "files") {
				const n = (state.files ?? []).length;
				const focus = state.fileFocus ?? 0;
				if (key.name === "down") {
					state.fileFocus = Math.min(n - 1, focus + 1);
					reloadCombined();
				} else if (key.name === "up") {
					state.fileFocus = Math.max(0, focus - 1);
					reloadCombined();
				}
				return true;
			}
			// col === chat
			if (key.name === "i" && !state.chatBusy) {
				state.chatInput = "";
				state.message = undefined;
				frame();
			}
			return true;
		}
		if (state.panel === "chat") {
			// Inline message editor.
			if (state.chatInput != null) {
				const current = state.chatInput;
				if (key.name === "escape") {
					state.chatInput = null;
					frame();
				} else if (key.name === "return") {
					state.chatInput = null;
					if (current.trim()) doChatSend(current.trim());
					else frame();
				} else if (key.name === "backspace") {
					state.chatInput = current.slice(0, -1);
					frame();
				} else if (key.sequence && !key.ctrl && key.sequence.length === 1 && key.sequence >= " ") {
					state.chatInput = current + key.sequence;
					frame();
				}
				return true;
			}
			if (key.name === "i" && !state.chatBusy) {
				state.chatInput = "";
				state.message = undefined;
				frame();
			} else if (key.name === "r" && state.chatSessionId) {
				reloadChat(state.chatSessionId, state.chatTitle ?? "", "refreshed");
			}
			return true;
		}
		// I/O-bound actions handled here; pure navigation inside applyKey.
		if (key.name === "r") {
			reload();
			return true;
		}
		if (key.name === "a" && !key.ctrl) {
			doAddStart();
			return true;
		}
		if (key.name === "c" && !key.ctrl) {
			doClearDone(); // bulk-clear finished (done+review) cards
			return true;
		}
		if (selectedCardId(state) !== undefined && key.name === "x" && !key.ctrl) {
			doDelete();
			return true;
		}
		const result = applyKey(state, key);
		if (result.action === "quit") return false;
		if (result.action === "delegate" && result.cardId) doDelegate(result.cardId);
		else if (result.action === "move-right" && result.cardId) doMove(1);
		else if (result.action === "move-left" && result.cardId) doMove(-1);
		else frame();
		return true;
	}

	let keyState = INITIAL_STATE;
	const onData = (chunk: Buffer | string): void => {
		let inputs: ParsedInput[];
		[inputs, keyState] = parseMultipleKeypresses(keyState, chunk);
		for (const event of inputs) {
			if (!handleEvent(event)) {
				stop();
				onExit();
				return;
			}
		}
	};

	let poll: ReturnType<typeof setInterval> | null = null;
	function stop(): void {
		if (poll) clearInterval(poll);
		poll = null;
		input.off("data", onData);
		try {
			setRawMode(false);
		} catch {
			/* stdin may already be closed */
		}
	}

	input.on("data", onData);
	setRawMode(true);
	// Combined view is the default screen: load all three columns up front.
	reloadCombined();

	// Background refresh: delegate exits happen in child 'exit' events inside
	// this same process, but board.json may also change on disk; skip disk parse
	// when mtimeMs+size are unchanged and no delegated agent PID is running.
	let lastBoardStamp = readBoardStamp(cwd);
	poll = setInterval(() => {
		const res = pollBoardUpdate(cwd, state, lastBoardStamp);
		lastBoardStamp = res.stamp;
		if (res.changed) frame();
	}, 1000);

	process.once("SIGINT", () => {
		stop();
		onExit();
	});
	process.once("exit", () => stop());
}
