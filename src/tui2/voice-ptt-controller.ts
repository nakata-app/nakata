// Push-to-talk (PTT) live voice dictation controller extracted from
// src/tui2/entry.ts. Encapsulates recording/transcribing state, abort handles,
// SSH guard, transcript merging, and voice toggle key handling.

import type { TurnState } from "../interactive-core/turn-state.ts";
import type { ParsedKey } from "../termio/parse-keypress.ts";
import { loadVoiceConfig } from "../voice/config.ts";
import { startLiveDictation } from "../voice/live.ts";
import { mergeVoiceTranscript } from "./shared/voice-input.ts";
import { voiceToggleAction } from "./shared/voice-toggle.ts";

export interface VoicePttControllerDeps {
	isVoiceInputEnabled: () => boolean;
	isBusy: () => boolean;
	isVimNormal: () => boolean;
	hasAnyOverlay: () => boolean;
	hasPendingWizard: () => boolean;
	getInput: () => { text: string; cursor: number };
	getSelAnchor: () => number | null;
	clearSelectionAndPasteChips: () => void;
	turnState: Pick<TurnState, "apply">;
	requestRender: () => void;
	env?: NodeJS.ProcessEnv;
	loadConfig?: typeof loadVoiceConfig;
	dictate?: typeof startLiveDictation;
}

export function createVoicePttController(deps: VoicePttControllerDeps) {
	const env = deps.env ?? process.env;
	const loadConfig = deps.loadConfig ?? loadVoiceConfig;
	const dictate = deps.dictate ?? startLiveDictation;

	let active = false;
	let busy = false;
	let cancelAc: AbortController | null = null;
	let stopAc: AbortController | null = null;

	const start = (): void => {
		if (!deps.isVoiceInputEnabled() || active || busy || deps.isBusy()) return;
		if (env.SSH_CONNECTION || env.SSH_TTY) {
			deps.turnState.apply({
				type: "system",
				content:
					"SSH does not forward your phone microphone. With /voice enabled, tap Start talking on the HTML page on your phone.",
				isError: true,
			});
			deps.requestRender();
			return;
		}
		const cfg = loadConfig();
		active = true;
		busy = true;
		const cancel = new AbortController();
		const stop = new AbortController();
		cancelAc = cancel;
		stopAc = stop;
		deps.requestRender();
		void (async () => {
			try {
				const text = (await dictate(cfg, cancel.signal, stop.signal)).trim();
				cancel.signal.throwIfAborted();
				if (!text) {
					deps.turnState.apply({
						type: "system",
						content: "No speech detected.",
						isError: false,
					});
				} else {
					const input = deps.getInput();
					const next = mergeVoiceTranscript(
						input.text,
						input.cursor,
						deps.getSelAnchor(),
						text,
					);
					input.text = next.value;
					input.cursor = next.cursor;
					deps.clearSelectionAndPasteChips();
				}
			} catch (e) {
				if (e instanceof Error && e.name === "AbortError") {
					// cancelled: no message, the draft is untouched
				} else {
					deps.turnState.apply({
						type: "system",
						content: `Record failed: ${e instanceof Error ? e.message : String(e)}`,
						isError: true,
					});
				}
			} finally {
				cancelAc = null;
				stopAc = null;
				active = false;
				busy = false;
				deps.requestRender();
			}
		})();
	};

	const end = (): void => {
		if (!active) return;
		stopAc?.abort();
		active = false;
		deps.requestRender();
	};

	const cancel = (): void => {
		if (!busy) return;
		cancelAc?.abort();
	};

	const handleVoiceKey = (key: ParsedKey): boolean => {
		const action = voiceToggleAction(key, {
			enabled: deps.isVoiceInputEnabled() && !env.SSH_CONNECTION && !env.SSH_TTY,
			text: deps.getInput().text,
			eligible:
				!deps.isBusy() &&
				!deps.isVimNormal() &&
				!deps.hasAnyOverlay() &&
				!deps.hasPendingWizard(),
			recording: active,
			transcribing: busy && !active,
		});
		if (action === "start") start();
		if (action === "stop") end();
		return action !== null;
	};

	const dispose = (): void => {
		cancelAc?.abort();
		stopAc?.abort();
		cancelAc = null;
		stopAc = null;
		active = false;
		busy = false;
	};

	return {
		isActive: () => active,
		isBusy: () => busy,
		isTranscribing: () => busy && !active,
		start,
		end,
		cancel,
		handleVoiceKey,
		dispose,
	};
}
