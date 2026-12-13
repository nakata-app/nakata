// Nakata TUI display model. The TUI is a presentation layer over the ONE engine
// (runQuery): it never runs a second agent loop. EngineEvents are folded into
// these DisplayMessages by a pure reducer (reducer.ts), and App.tsx renders them.

import type { ActivityPhase } from "../../types/core.ts";

/** image attachment chrome (no base64; display-only). */
export type ImageInfoMeta = {
	name: string;
	mediaType: string;
	path?: string;
	width?: number;
	height?: number;
	sizeBytes?: number;
};

/** video attachment chrome (path ref; display-only). */
export type VideoInfoMeta = {
	name: string;
	path: string;
	mediaType: string;
	sizeBytes: number;
	durationSec?: number;
	width?: number;
	height?: number;
	codec?: string;
	container?: string;
};

/** One tool call rendered inside an assistant turn (inline card, not a separate
 *  transcript row). Subset of the standalone `tool` DisplayMessage. */
export type TurnTool = {
	id: string;
	name: string;
	status: "running" | "ok" | "error";
	/** The salient input arg (file path, command, …), kept after completion. */
	preview: string;
	/** Display-capped tool result (ctrl+o expands this). */
	result?: string;
	/** Line count of the ORIGINAL (pre-display-cap) result. */
	resultLineCount?: number;
	/** Live partial output accumulated while the tool is still running (Bash
	 *  stdout/stderr streaming). Replaced by `result` when the tool seals;
	 *  display-capped so a chatty process cannot grow the transcript unbounded. */
	partialResult?: string;
	/** For Edit/Write/MultiEdit: a +/- unified-style diff built from the call
	 *  input, rendered as a coloured diff card (green adds, red deletes). */
	diff?: string;
};

export type DisplayMessage =
	| {
			kind: "user";
			text: string;
			steered?: boolean;
			images?: ImageInfoMeta[];
			videos?: VideoInfoMeta[];
			createdAt?: number;
	  }
	| {
			kind: "assistant";
			text: string;
			createdAt?: number;
			/** Thinking streamed as part of this turn (collapsible, same chrome as
			 *  the standalone thinking card). Stored inline so a turn's reasoning
			 *  stays glued to its answer. */
			thinking?: string;
			/** Tool calls executed inside this turn, in order. Rendered as compact
			 *  inline cards under the text instead of interleaving as separate
			 *  transcript rows (model output must not be split by tools). */
			tools?: TurnTool[];
			/** True while the engine is still streaming this turn. A live assistant
			 *  is the single mutable cell; done/error closes it. */
			live?: boolean;
			/** Epoch ms when this turn's provider call began (from the engine's
			 *  synchronous `turn_started` event). Anchors a live elapsed clock even
			 *  during time-to-first-token, before any text/tool has arrived. */
			startedAt?: number;
			/** A tool call whose arguments are STILL streaming (not sealed yet). Shows a
			 *  live "writing N chars" line so a large Edit/Write is visibly progressing
			 *  instead of dead air. Cleared when the real tool card is appended. */
			pendingTool?: { name: string; chars: number };
	  }
	| { kind: "thinking"; text: string }
	| {
			kind: "activity";
			id?: string;
			/** The model's brief public interstitial text (narration). */
			text: string;
			/** Deterministic factual phase (derived from tool events). */
			phase?: ActivityPhase;
			/** Display weight: major = labelled beat, quiet = dim aside. */
			importance?: "major" | "quiet";
			createdAt?: number;
	  }
	| {
			kind: "tool";
			id: string;
			name: string;
			status: "running" | "ok" | "error";
			/** The salient input arg (file path, command, …), kept after completion. */
			preview: string;
			/** Display-capped tool result (ctrl+o expands this, not the full engine
			 * payload). Cap is applied in the reducer so React state stays small. */
			result?: string;
			/** Line count of the ORIGINAL (pre-display-cap) result. Stored so the
			 * card never re-scans a multi-hundred-KB string on every spinner frame. */
			resultLineCount?: number;
			/** Live partial output while this tool is RUNNING (Bash streaming).
			 * Replaced by `result` when the tool seals; display-capped tail. */
			partialResult?: string;
			/** For Edit/Write/MultiEdit: a +/- unified-style diff built from the call
			 * input, rendered as a coloured diff card (green adds, red deletes). */
			diff?: string;
	  }
	| {
			kind: "toolGroup";
			/** The tool name shared by all members. */
			name: string;
			/** Aggregate status: "running" if any member is still running. */
			status: "running" | "ok" | "error";
			/** Previews of each member (trimmed for display). */
			previews: string[];
			/** Total count. */
			count: number;
			/** The first member's id, kept for result matching. */
			id: string;
			/** Concrete tools rendered as nested rows under the shared heading.
			 * Full result bodies are NOT stored here (group UI only needs names +
			 * a line-count hint); that kept Zeus-era exploration groups from
			 * re-walking multi-MB strings on every elapsed/status re-render. */
			entries?: {
				name: string;
				preview: string;
				status: "running" | "ok" | "error";
				resultLineCount?: number;
			}[];
	  }
	| {
			kind: "fleetGroup";
			/** Stable id so live updates replace the same card in place. */
			id: string;
			/** Header label after the ● bullet (e.g. "main"). */
			label: string;
			workers: {
				index: number;
				workerType: string;
				task: string;
				phase: "start" | "running" | "done" | "error";
				activity?: string;
				/** Recent activity lines (newest last), capped, for the flowing
				 * mini-history under a running worker row. Consecutive duplicates are
				 * collapsed so a burst of identical tool calls does not spam it. */
				activityLog?: string[];
				summary?: string;
				confidence?: number | null;
				/** Frozen wall-clock ms when the worker finished. */
				elapsedMs?: number;
				/** Epoch ms when the worker started, for live elapsed during running. */
				startedAt?: number;
				tokens?: { input: number; output: number };
				/** Rolling tail (last ~4k chars) of the worker's streamed output,
				 * shown when the user ←-focuses this row. Fleet/Nest/Agent only. */
				outputTail?: string;
			}[];
	  }
	| { kind: "system"; text: string; dismissOnEsc?: boolean; createdAt?: number };

/** An in-flight permission request surfaced to the user as a dialog. "allow-always"
 * is a TUI-internal decision: the Root maps it to a persisted session allow rule
 * and still resolves the engine's onAsk with "allow" (the wire contract is allow/deny). */
export interface PermissionPrompt {
	toolName: string;
	detail: string;
	resolve: (decision: "allow" | "deny" | "allow-always") => void;
}

/** An in-flight AskUserQuestion surfaced as an interactive option picker. */
export interface QuestionPrompt {
	question: string;
	header?: string;
	options: { label: string; description?: string; preview?: string }[];
	multiSelect: boolean;
	/** Show an extra free-text row below the options (default true). Set false
	 *  for closed enums (e.g. the /video wizard's model/aspect/resolution
	 *  steps) where any answer besides the listed options is invalid. */
	allowFreeText?: boolean;
	/** Skip the "Review your answer" confirmation screen and the extra spacing
	 *  between options (default false). Used by simple single-pick internal
	 *  dialogs like the theme picker, where a confirmation step is ceremony. */
	skipReview?: boolean;
	/** Resolve with the selected option labels (empty = cancelled). */
	resolve: (labels: string[]) => void;
}