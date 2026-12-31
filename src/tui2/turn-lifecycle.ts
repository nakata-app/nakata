// User-turn media preparation and post-turn settlement extracted from
// src/tui2/entry.ts's `submit()` flow.

import type { AttachedImage, VideoRef } from "../cli/at-mention.ts";
import type { TurnState } from "../interactive-core/turn-state.ts";
import { clearTurnAuthorityGate } from "../permission/mode.ts";
import { modelSupportsVision } from "../provider/vision.ts";
import type { LoraPendingTurn, TurnClosedFacts } from "./engine-event-bridge.ts";
import { buildTurnSummary, turnSummaryLabel } from "./turn-summary.ts";
import type { TurnSummary } from "./view.ts";

export interface PreparedTurnSubmission {
	sentText: string;
	turnImages: AttachedImage[];
	visionWarning: string | null;
}

/**
 * Validate vision support for attached images and format attached video path
 * references into the outgoing model prompt text.
 */
export function prepareTurnSubmission(opts: {
	text: string;
	internalSystem: boolean;
	model: string;
	images: readonly AttachedImage[];
	videos: readonly VideoRef[];
	supportsVision?: (model: string) => boolean;
}): PreparedTurnSubmission {
	if (opts.internalSystem) {
		return { sentText: opts.text, turnImages: [], visionWarning: null };
	}
	const supportsVision = opts.supportsVision ?? modelSupportsVision;
	let turnImages = opts.images.slice();
	let visionWarning: string | null = null;
	if (turnImages.length > 0 && !supportsVision(opts.model)) {
		visionWarning = `Warning: ${opts.model} does not support images; ${turnImages.length} image(s) skipped.`;
		turnImages = [];
	}
	let sentText = opts.text;
	if (opts.videos.length > 0) {
		const refs = opts.videos.map((video, index) =>
			[
				`[Video #${index + 1}] ${video.name}`,
				video.mediaType,
				video.width && video.height ? `${video.width}x${video.height}` : null,
				video.durationSec != null ? `${Math.round(video.durationSec)}s` : null,
				video.codec ?? null,
				`${(video.sizeBytes / (1024 * 1024)).toFixed(1)}MB`,
				video.path,
			]
				.filter(Boolean)
				.join(" · "),
		);
		sentText = `${opts.text}\n\nAttached videos (path references, not viewable as pixels; use ffprobe/ffmpeg):\n${refs.join("\n")}`;
	}
	return { sentText, turnImages, visionWarning };
}

export interface FinalizeTurnDeps {
	setBusy: (busy: boolean) => void;
	isBusy: () => boolean;
	getTurnStartMs: () => number;
	getTurnClosed: () => TurnClosedFacts | null;
	setTurnClosed: (facts: TurnClosedFacts | null) => void;
	getTurnErrored: () => boolean;
	setTurnErrored: (errored: boolean) => void;
	setTurnSummary: (summary: TurnSummary | null) => void;
	getLoraPending: () => LoraPendingTurn | null;
	setLoraPending: (pending: LoraPendingTurn | null) => void;
	getSessionId: () => string;
	turnState: Pick<TurnState, "apply">;
	drainQueued: () => boolean;
	drainPendingSystem?: (opts: { abortedOrFailed: boolean }) => boolean;
	getQueuedLength: () => number;
	dispatchContinuation: () => void;
	armCacheKeepalive: () => void;
	requestRender: () => void;
	now?: () => number;
	clearAuthorityGate?: () => void;
}

/**
 * Settle every TUI turn ending (success, provider error, or Esc abort):
 * build the closing TurnSummary, resolve LoRA voice bridges, disarm the
 * per-turn authority gate, drain queued messages, and trigger continuation.
 */
export function finalizeTurn(deps: FinalizeTurnDeps): void {
	const now = deps.now ?? Date.now;
	deps.setBusy(false);
	const closed = deps.getTurnClosed();
	const errored = deps.getTurnErrored();
	const summary = buildTurnSummary({
		outcome: closed?.outcome,
		errored,
		closed: closed !== null,
		elapsedMs: now() - deps.getTurnStartMs(),
		tokens:
			closed && (closed.input > 0 || closed.output > 0)
				? { input: closed.input, output: closed.output }
				: undefined,
	});
	deps.setTurnSummary(summary);
	deps.setTurnClosed(null);
	deps.setTurnErrored(false);

	const loraTurn = deps.getLoraPending();
	deps.setLoraPending(null);
	if (loraTurn) {
		const error =
			loraTurn.error ||
			(!loraTurn.spoken.trim()
				? "Nakata could not produce a spoken response. Check the session."
				: null);
		loraTurn.resolve({
			spoken: error || loraTurn.spoken.trim(),
			error,
			session_id: deps.getSessionId(),
		});
	}

	// Disarm the user-turn permission gate: it is a per-turn boundary and must
	// never leak into the next turn or into peer-origin work.
	(deps.clearAuthorityGate ?? clearTurnAuthorityGate)();
	deps.turnState.apply({ type: "finish" });
	deps.drainQueued();
	if (!deps.isBusy() && deps.getQueuedLength() === 0) {
		const abortedOrFailed =
			turnSummaryLabel(closed?.outcome, errored, closed !== null).tone === "error";
		deps.drainPendingSystem?.({ abortedOrFailed });
	}
	if (!deps.isBusy() && deps.getQueuedLength() === 0) {
		deps.dispatchContinuation();
		deps.armCacheKeepalive();
	}
	deps.requestRender();
}
