import { appendFileSync } from "node:fs";
import { applyTerminalChunk } from "../interactive-core/turn-state.ts";
import type { ToolOverlayView } from "./view.ts";

const OVERLAY_OUTPUT_CAP = 6_000;
const OVERLAY_MAX_ENTRIES = 12;
// Clear the live tool overlay almost immediately once the turn ends. The
// transcript already carries the finished tool rows, so keeping the overlay
// up for seconds double-rendered every tool (live band + 'done' rows at once).
// A short delay avoids a jarring flash for sub-second tools without the long
// overlap window.
const OVERLAY_CLEAR_DELAY_MS = 250;

// The automatic card is a short preview. The live status and Ctrl+B details
// have independent lifetimes. Use the frame clock so output never restarts it.
export function shellPreviewExpired(overlay: ToolOverlayView | undefined, startedAt: number | undefined, nowMs: number): boolean {
	return !overlay?.visible && startedAt !== undefined && nowMs - startedAt >= 2_000;
}

export interface ToolOverlayController {
	readonly overlay: ToolOverlayView;
	clearBatch: () => void;
	scheduleClear: (requestRender: () => void) => void;
	upsertTool: (id: string, name: string, preview: string | undefined) => void;
	appendOutput: (id: string, chunk: string) => void;
	finishTool: (id: string, isError: boolean) => void;
}

/**
 * Live tool-execution overlay: one entry per tool call of the current
 * batch. Auto-appears while tools run, Ctrl+B toggles visibility. Entries
 * are added on tool_call, streamed via tool_output, and marked done on
 * tool_result. A batch spans the whole turn: sequential tool calls keep
 * accumulating (grouped into one band) instead of replacing each other, so
 * a long tool chain never reads as a stack of separate paragraphs. The
 * batch clears when the turn ends (done/error, after a short readability
 * delay) or when the next user message starts a new turn.
 *
 * Default OFF for the large banded panel: a prior change flipped it on and
 * dumped a giant green tool-history panel + `● Bash … running` into every
 * turn. The default live surface is the compact `renderActivity` phase line;
 * Ctrl+B opts into the raw stream.
 */
export function createToolOverlayController(now: () => number = Date.now): ToolOverlayController {
	const overlay: ToolOverlayView = { entries: [], visible: false };
	let clearTimer: ReturnType<typeof setTimeout> | null = null;

	// Debug-only band tracing (SVELKA_DEBUG_BAND=1): proves the live command band
	// receives concrete commands and clears correctly, without touching normal UX.
	const debugBand = (event: string, id: string, extra = ""): void => {
		if (process.env.SVELKA_DEBUG_BAND !== "1") return;
		try {
			appendFileSync(
				"/tmp/nakata-band.log",
				`${Date.now()} ${event} id=${id} ${extra}\n`,
			);
		} catch {
			/* best-effort */
		}
	};

	const clearBatch = (): void => {
		if (clearTimer) {
			clearTimeout(clearTimer);
			clearTimer = null;
		}
		overlay.entries = [];
	};

	const scheduleClear = (requestRender: () => void): void => {
		if (clearTimer) clearTimeout(clearTimer);
		clearTimer = setTimeout(() => {
			clearTimer = null;
			overlay.entries = [];
			requestRender();
		}, OVERLAY_CLEAR_DELAY_MS);
	};

	const upsertTool = (id: string, name: string, preview: string | undefined): void => {
		debugBand("upsert", id, `name=${name} preview=${JSON.stringify(preview ?? "")}`);
		if (clearTimer) {
			clearTimeout(clearTimer);
			clearTimer = null;
		}
		const existing = overlay.entries.find((e) => e.id === id);
		if (existing) {
			if (existing.status !== "live") {
				existing.startedAt = now();
				existing.lastOutputAt = undefined;
				existing.output = "";
			}
			existing.name = name;
			existing.preview = preview ?? existing.preview;
			existing.status = "live";
		} else {
			overlay.entries.push({
				id,
				name,
				preview,
				output: "",
				status: "live",
				startedAt: now(),
			});
			if (overlay.entries.length > OVERLAY_MAX_ENTRIES) {
				overlay.entries = overlay.entries.slice(-OVERLAY_MAX_ENTRIES);
			}
		}
	};

	const appendOutput = (id: string, chunk: string): void => {
		if (!chunk) return;
		const entry = overlay.entries.find((e) => e.id === id);
		if (!entry || entry.status !== "live") return;
		entry.lastOutputAt = now();
		const next = applyTerminalChunk(entry.output, chunk);
		entry.output = next.length > OVERLAY_OUTPUT_CAP ? next.slice(-OVERLAY_OUTPUT_CAP) : next;
	};

	const finishTool = (id: string, isError: boolean): void => {
		const entry = overlay.entries.find((e) => e.id === id);
		if (!entry) return;
		debugBand("finish", id, `isError=${isError}`);
		entry.status = isError ? "error" : "complete";
		// The batch stays put: the next tool call of the same turn accumulates
		// on top, and the whole group clears at the turn boundary (done/error
		// event or the next submit), not between sequential tool calls — a
		// thinking gap longer than a few seconds must never split the batch.
	};

	return { overlay, clearBatch, scheduleClear, upsertTool, appendOutput, finishTool };
}
