// Raw stdin byte-stream -> keypress / mouse / escape-burst router extracted
// from src/tui2/entry.ts. Unifies live data dispatch and incomplete-escape
// timeout flushing into one shared item-dispatch loop.

import {
	INITIAL_STATE,
	type ParsedKey,
	type ParsedMouse,
	parseMultipleKeypresses,
} from "../termio/parse-keypress.ts";
import { type CoreAction, mapKey } from "./keymap.ts";

export interface StdinKeyRouterDeps {
	setInputFrame: (active: boolean) => void;
	isBusy: () => boolean;
	abortTurn: () => void;
	markActivity: () => void;
	handleMouse: (mouse: ParsedMouse) => void;
	handleVoiceKey: (key: ParsedKey) => boolean;
	hasAnyOverlay: () => boolean;
	isInputEmpty: () => boolean;
	isVimEnabled: () => boolean;
	getVimMode: () => "normal" | "insert";
	isPendingVideoActive: () => boolean;
	isMenuOpen: () => boolean;
	onAction: (action: CoreAction) => void;
	requestRender: () => void;
	now?: () => number;
	escapeFlushMs?: number;
}

export function createStdinKeyRouter(deps: StdinKeyRouterDeps) {
	const now = deps.now ?? Date.now;
	const escapeFlushMs = deps.escapeFlushMs ?? 30;
	let keyParseState = INITIAL_STATE;
	let incompleteEscapeTimer: ReturnType<typeof setTimeout> | null = null;
	let rawEscBurst = 0;
	let rawEscAt = 0;

	const dispatchParsed = (
		parsed: ReturnType<typeof parseMultipleKeypresses>[0],
		recordActivity: boolean,
	): void => {
		for (const item of parsed) {
			if (recordActivity) deps.markActivity();
			if (item.kind === "mouse") {
				deps.handleMouse(item);
				continue;
			}
			if (item.kind !== "key") continue;
			const key = item as ParsedKey;
			if (deps.handleVoiceKey(key)) continue;
			const action = mapKey(key, {
				busy: deps.isBusy(),
				overlay: deps.hasAnyOverlay(),
				empty: deps.isInputEmpty(),
				vim: deps.isVimEnabled(),
				vimMode: deps.getVimMode(),
				pendingVideoActive: deps.isPendingVideoActive(),
				menu: deps.isMenuOpen(),
			});
			deps.onAction(action);
		}
	};

	const flushIncomplete = (): void => {
		incompleteEscapeTimer = null;
		const [parsed, newState] = parseMultipleKeypresses(keyParseState, null);
		keyParseState = newState;
		dispatchParsed(parsed, false);
	};

	const onData = (chunk: Buffer): void => {
		deps.setInputFrame(true);
		queueMicrotask(() => {
			deps.setInputFrame(false);
		});
		const raw = chunk.toString("utf8");
		const ts = now();
		if (deps.isBusy() && raw.length > 0 && /^\x1b+$/.test(raw)) {
			rawEscBurst = ts - rawEscAt < 500 ? rawEscBurst + raw.length : raw.length;
			rawEscAt = ts;
			if (rawEscBurst >= 3) {
				rawEscBurst = 0;
				rawEscAt = 0;
				if (incompleteEscapeTimer) clearTimeout(incompleteEscapeTimer);
				incompleteEscapeTimer = null;
				keyParseState = INITIAL_STATE;
				deps.abortTurn();
				deps.requestRender();
				return;
			}
		} else {
			rawEscBurst = 0;
			rawEscAt = 0;
		}
		const [parsed, newState] = parseMultipleKeypresses(keyParseState, chunk);
		keyParseState = newState;
		dispatchParsed(parsed, true);
		if (keyParseState.incomplete) {
			if (incompleteEscapeTimer) clearTimeout(incompleteEscapeTimer);
			incompleteEscapeTimer = setTimeout(flushIncomplete, escapeFlushMs);
		}
	};

	const dispose = (): void => {
		if (incompleteEscapeTimer) {
			clearTimeout(incompleteEscapeTimer);
			incompleteEscapeTimer = null;
		}
	};

	return {
		onData,
		flushIncomplete,
		dispose,
	};
}
