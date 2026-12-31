// Session continuation and bootstrap resolution for headless (-p / --print)
// runs. Handles --continue/-c, --auto/--auto-mode, --resume/-r <id|seq|source>,
// SVELKA_AUTO_MODE, bounded history loading, and fresh session creation.

import { existsSync } from "node:fs";
import { importExternalSession, sourceFromArg } from "../session/external-import.ts";
import {
	createSession,
	isValidSessionId,
	listSessions,
	readSession,
	readSessionWindow,
	resolveSessionPath,
} from "../session/store.ts";
import type { SessionHandle } from "../session/types.ts";
import type { ConversationMessage } from "../types/core.ts";
import { resumeMaxMessages } from "./headless-auto-resume.ts";

export interface SessionStart {
	handle: SessionHandle;
	prior: ConversationMessage[];
	note: string;
	/** True when the in-memory view was capped (history larger than boundedTail). */
	priorCapped: boolean;
}

export interface ResolveSessionStartOptions {
	args?: string[];
	env?: NodeJS.ProcessEnv;
	home?: string;
	writeStderr?: (text: string) => void;
	exit?: (code: number) => never;
}

/**
 * Decide which session this run writes to, honouring:
 *   --continue / -c           append to the most recent session for this cwd
 *   --resume / -r <sessionId>  append to a specific session
 * Default: a fresh session. Prior messages are loaded so the model continues the
 * conversation; the new turn appends to the SAME file. Must be called before any
 * MCP server starts so a bad id can exit without leaking child processes.
 */
export function resolveSessionStart(
	cwd: string,
	options: ResolveSessionStartOptions = {},
): SessionStart {
	const args = options.args ?? process.argv.slice(2);
	const env = options.env ?? process.env;
	const home = options.home;
	const writeStderr = options.writeStderr ?? ((text: string) => {
		process.stderr.write(text);
	});
	const exit: (code: number) => never =
		options.exit ?? ((code: number) => process.exit(code));

	// Bounded-memory resume: load only the most recent messages into RAM so a
	// session that has grown huge over many --continue runs cannot balloon the
	// process footprint past the swap-guard kill threshold at startup. The
	// on-disk history is NOT truncated here — compactAndPersist shrinks it
	// later; this cap only bounds the in-memory view. Overridable via env.
	const boundedTail = resumeMaxMessages();
	let resume: string | null = null;
	let cont = false;
	// Auto mode env var also triggers auto-resume (same as --auto / --continue).
	const autoMode =
		env.SVELKA_AUTO_MODE === "1" ||
		env.SVELKA_AUTO_MODE === "true";
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (
			a === "--continue" ||
			a === "-c" ||
			a === "--auto" ||
			a === "--auto-mode"
		) {
			cont = true;
		} else if (a === "--resume" || a === "-r") {
			const next = args[i + 1];
			const source = next ? sourceFromArg(next) : undefined;
			if (source) {
				const selector = args[i + 2] && !args[i + 2]!.startsWith("-") ? args[i + 2] : undefined;
				const imported = importExternalSession(source, cwd, selector);
				return {
					handle: imported.handle,
					prior: readSession(imported.handle.id, cwd, home),
					note: `imported ${source} session ${imported.session.id}`,
					priorCapped: false,
				};
			}
			if (next && !next.startsWith("-")) resume = next;
			else {
				// Explicit --resume without an id must not silently fall back to
				// the most recent session: the operator asked for a specific id.
				writeStderr("error: --resume requires a session id.\n");
				exit(2);
			}
		}
	}
	// SVELKA_AUTO_MODE env var also triggers auto-resume.
	if (autoMode) cont = true;

	if (resume) {
		let matched: string | undefined;
		if (/^\d+$/.test(resume)) {
			// Numeric: treat as sequence number.
			const seqNum = Number.parseInt(resume, 10);
			const list = listSessions(cwd, home, {
				includeFirstUserLine: false,
			});
			matched = list.find((s) => s.seq === seqNum)?.id;
			if (!matched) {
				writeStderr(
					`error: no session with sequence number ${seqNum} for this directory.\n`,
				);
				exit(2);
			}
		} else {
			if (!isValidSessionId(resume)) {
				writeStderr(
					`error: invalid --resume session id '${resume}'.\n`,
				);
				exit(2);
			}
			matched = resume;
		}
		const sessionPath = resolveSessionPath(cwd, matched, home);
		const window = readSessionWindow(matched, cwd, home, boundedTail);
		const prior = window.messages as ConversationMessage[];
		if (prior.length === 0 && !existsSync(sessionPath)) {
			writeStderr(`error: no session '${resume}' for this directory.\n`);
			exit(2);
		}
		return {
			handle: { id: matched, path: resolveSessionPath(cwd, matched, home) },
			prior,
			note: `resumed ${matched.slice(0, 8)} (${prior.length} prior msgs)`,
			priorCapped: window.truncated,
		};
	}

	if (cont) {
		const list = listSessions(cwd, home, {
			limit: 1,
			includeFirstUserLine: false,
		});
		if (list.length > 0) {
			const latest = list[0]!;
			const window = readSessionWindow(latest.id, cwd, home, boundedTail);
			const prior = window.messages as ConversationMessage[];
			return {
				handle: { id: latest.id, path: latest.path },
				prior,
				note: `continued ${latest.id} (${prior.length} prior msgs)`,
				priorCapped: window.truncated,
			};
		}
		writeStderr(
			"[session] --continue: no prior session, starting fresh\n",
		);
	}

	return { handle: createSession(cwd, home), prior: [], note: "", priorCapped: false };
}
