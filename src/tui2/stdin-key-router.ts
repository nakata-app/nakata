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
	isMenuOpen: () => boolean;
	onAction: (action: CoreAction) => void;
	requestRender: () => void;
	now?: () => number;
	escapeFlushMs?: number;
}

// Splits a byte chunk into [complete, incompleteTail]: the tail is a trailing
// partial UTF-8 sequence (lead byte plus missing continuation bytes) that must
// wait for the next chunk. Non-UTF-8 bytes (0x80-0xbf lead, invalid leads) are
// kept in `complete` so existing meta/escape handling is unchanged.
function splitIncompleteUtf8Tail(buf: Buffer): [Buffer, Buffer] {
	for (let back = 1; back <= 3 && back <= buf.length; back++) {
		const lead = buf[buf.length - back];
		if (lead === undefined) break;
		if (lead >= 0xc0) {
			const expected =
				lead >= 0xf0 && lead <= 0xf4
					? 4
					: lead >= 0xe0 && lead <= 0xef
						? 3
						: lead >= 0xc2 && lead <= 0xdf
							? 2
							: 0;
			if (expected === 0) return [buf, Buffer.alloc(0)];
			for (let j = buf.length - back + 1; j < buf.length; j++) {
				const c = buf[j]!;
				if (c < 0x80 || c > 0xbf) return [buf, Buffer.alloc(0)];
			}
			if (expected > back) return [buf.subarray(0, buf.length - back), buf.subarray(buf.length - back)];
			return [buf, Buffer.alloc(0)];
		}
		if (lead < 0x80) return [buf, Buffer.alloc(0)];
	}
	return [buf, Buffer.alloc(0)];
}

export function createStdinKeyRouter(deps: StdinKeyRouterDeps) {
	const now = deps.now ?? Date.now;
	const escapeFlushMs = deps.escapeFlushMs ?? 30;
	let pendingUtf8 = Buffer.alloc(0);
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
				menu: deps.isMenuOpen(),
			});
			deps.onAction(action);
		}
	};

	const flushIncomplete = (): void => {
		incompleteEscapeTimer = null;
		// This timer belongs to the ESC parse state only. A pending partial UTF-8
		// tail is left alone so a slow terminal's continuation byte can still
		// complete the character; it is cleared only on dispose.
		const [parsed, newState] = parseMultipleKeypresses(keyParseState, null);
		keyParseState = newState;
		dispatchParsed(parsed, false);
	};

	const onData = (chunk: Buffer): void => {
		deps.setInputFrame(true);
		queueMicrotask(() => {
			deps.setInputFrame(false);
		});
		// Hold back an incomplete trailing UTF-8 sequence: per-chunk decoding would
		// feed raw lead/continuation bytes to the keypress parser, where the 8-bit
		// meta encoding turns them into two bogus Alt chords instead of the typed char.
		const [complete, tail] = splitIncompleteUtf8Tail(pendingUtf8.length ? Buffer.concat([pendingUtf8, chunk]) : chunk);
		pendingUtf8 = Buffer.from(tail);
		if (complete.length === 0) return;
		const raw = complete.toString("utf8");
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
		const [parsed, newState] = parseMultipleKeypresses(keyParseState, complete);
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
		pendingUtf8 = Buffer.alloc(0);
	};

	return {
		onData,
		flushIncomplete,
		dispose,
	};
}
