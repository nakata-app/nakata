// Transcript & chrome mouse-effect dispatcher extracted from src/tui2/entry.ts.
// Executes MouseEffect values emitted by handleMouseEvent (scroll, copy,
// fold toggles, wire panel/peer picking, session tab switching/closing,
// attachment removal, timestamp cycling, and 60fps hover tracking).

import type { TurnState } from "../interactive-core/turn-state.ts";
import { copyToClipboard } from "./clipboard.ts";
import {
	isWireTriggerClick,
	type MouseDragState,
	type MouseEffect,
	markDragMoved,
} from "./mouse-handler.ts";
import type { SessionTabItem, SessionTabsHitMap, WireHitMap } from "./view.ts";
import { composeWireSendInput, WIRE_DOCK_MIN_TERMINAL_WIDTH } from "./view-wire-dock.ts";
import { removeSessionTab } from "./welcome-sessions.ts";
import type { WireAgent } from "./wire-presence.ts";

export interface WirePickerState {
	peers: Array<{ id: string; hostname: string; client?: string; live: string }>;
	selected: number;
}

export interface MouseEffectsDeps {
	getColumns: () => number;
	isBusy: () => boolean;
	getTranscriptScroll: () => number;
	setTranscriptScroll: (next: number) => void;
	getMouseDrag: () => MouseDragState;
	setMouseDrag: (next: MouseDragState) => void;
	copyText?: (text: string) => void;
	showCopyHint: (hint: string, durationMs: number) => void;
	triggerInterrupt: () => void;
	turnState: Pick<TurnState, "toggleCollapsed" | "snapshot">;
	toggleVisibleTools: () => void;
	getWirePicker: () => WirePickerState | null;
	setWirePicker: (next: WirePickerState | null) => void;
	getWireDockOpen: () => boolean;
	setWireDockOpen: (open: boolean) => void;
	toggleCronPanel?: () => void;
	refreshWirePresence: () => void;
	getWireAgents: () => readonly WireAgent[];
	getInput: () => { text: string; cursor: number };
	clearSelectionAndPasteChips: () => void;
	clearPasteChips: () => void;
	reconcileAttachments: () => void;
	getSessionTabsCache: () => SessionTabItem[];
	setSessionTabsCache: (tabs: SessionTabItem[]) => void;
	setSessionTabsOpen: (open: boolean) => void;
	setLastSessionTabsHitMap: (map: SessionTabsHitMap | null) => void;
	activateSession: (id: string) => void;
	startFreshSession: () => void;
	getTimestampStage: () => number;
	setTimestampStage: (stage: number) => void;
	getLastSessionTabsHitMap: () => SessionTabsHitMap | null;
	getLastWireHitMap: () => WireHitMap | null;
	getLastRenderedPlainLines: () => readonly string[];
	getHoveredSessionTabId: () => string | null;
	setHoveredSessionTabId: (id: string | null) => void;
	getHoveredWirePeerId: () => string | null;
	setHoveredWirePeerId: (id: string | null) => void;
	getHoveredWireTrigger: () => boolean;
	setHoveredWireTrigger: (hovered: boolean) => void;
	getHoveredOutputRow: () => number | null;
	setHoveredOutputRow: (row: number | null) => void;
	hoverBlockAtRow: (row: number) => number | null;
	requestRender: () => void;
}

/**
 * Apply the side effects emitted by `handleMouseEvent`.
 * Returns `true` when a `hover` effect short-circuited rendering (so the caller
 * must NOT emit an unconditional trailing `requestRender()` during 60fps mouse
 * motion); returns `false` otherwise.
 */
export function applyMouseEffects(
	effects: readonly MouseEffect[],
	deps: MouseEffectsDeps,
): boolean {
	const copyText = deps.copyText ?? copyToClipboard;
	for (const effect of effects) {
		switch (effect.type) {
			case "scroll": {
				deps.setTranscriptScroll(deps.getTranscriptScroll() + effect.delta);
				// Wheel during a drag: the viewport moves, the SELECTION END
				// does not. retargetDragToPointer would re-anchor the moving
				// end to the content under the still pointer — one content row
				// per wheel tick — turning the wheel into an ever-growing
				// selection loop. Mark the drag as moved (so release counts
				// as a selection, not a click) but leave the span untouched;
				// the highlight rides along with its own text.
				deps.setMouseDrag(markDragMoved(deps.getMouseDrag()));
				deps.requestRender();
				break;
			}
			case "copy": {
				copyText(effect.text);
				deps.showCopyHint(`✓ copied to clipboard (${effect.text.length} chars)`, 1500);
				break;
			}
			case "copy-url": {
				copyText(effect.url);
				deps.showCopyHint(`✓ copied link to clipboard: ${effect.url}`, 2000);
				break;
			}
			case "interrupt": {
				deps.triggerInterrupt();
				break;
			}
			case "toggle-thinking": {
				deps.turnState.toggleCollapsed("thinking");
				deps.requestRender();
				break;
			}
			case "toggle-tool": {
				deps.toggleVisibleTools();
				deps.requestRender();
				break;
			}
			case "toggle-wire-panel": {
				if (deps.getWirePicker() !== null) {
					deps.setWirePicker(null);
					deps.setHoveredWirePeerId(null);
				} else if (deps.getColumns() >= WIRE_DOCK_MIN_TERMINAL_WIDTH) {
					const nextOpen = !deps.getWireDockOpen();
					deps.setWireDockOpen(nextOpen);
					if (nextOpen) deps.refreshWirePresence();
					else deps.setHoveredWirePeerId(null);
				} else {
					deps.refreshWirePresence();
					const peers = deps
						.getWireAgents()
						.filter((a) => a.status === "online")
						.map(({ id, hostname, client, live }) => ({ id, hostname, client, live }));
					deps.setWirePicker({ peers, selected: 0 });
				}
				deps.requestRender();
				break;
			}
			case "close-wire-panel": {
				deps.setWireDockOpen(false);
				deps.setWirePicker(null);
				deps.setHoveredWirePeerId(null);
				deps.requestRender();
				break;
			}
			case "toggle-cron-panel": {
				deps.toggleCronPanel?.();
				break;
			}
			case "wire-pick-peer": {
				if (effect.fromOverlay) deps.setWirePicker(null);
				const input = deps.getInput();
				const draft = composeWireSendInput(input.text, effect.target);
				input.text = draft.text;
				input.cursor = draft.cursor;
				deps.clearSelectionAndPasteChips();
				deps.showCopyHint(`→ wire: ${effect.target}`, 2000);
				break;
			}
			case "switch-session": {
				if (deps.isBusy()) {
					deps.showCopyHint("wait for turn or press Esc to switch session", 1800);
					break;
				}
				deps.setHoveredSessionTabId(null);
				deps.activateSession(effect.id);
				break;
			}
			case "close-session-tab": {
				if (deps.isBusy()) {
					deps.showCopyHint("wait for turn or press Esc to close tab", 1800);
					break;
				}
				const { tabs, nextActiveId } = removeSessionTab(deps.getSessionTabsCache(), effect.id);
				deps.setSessionTabsCache(tabs);
				deps.setHoveredSessionTabId(null);
				if (tabs.length <= 1) {
					deps.setSessionTabsOpen(false);
					deps.setLastSessionTabsHitMap(null);
				}
				if (nextActiveId) {
					deps.activateSession(nextActiveId);
				} else {
					deps.requestRender();
				}
				break;
			}
			case "new-session": {
				if (deps.isBusy()) {
					deps.showCopyHint("wait for turn or press Esc to start new session", 1800);
					break;
				}
				const hasConversation = deps.turnState
					.snapshot()
					.rows.some((r) => r.kind === "user" || r.kind === "assistant" || r.kind === "tool");
				if (!hasConversation) {
					deps.showCopyHint("Already on a new session", 1500);
					break;
				}
				deps.setHoveredSessionTabId(null);
				deps.startFreshSession();
				break;
			}
			case "remove-attachment": {
				const input = deps.getInput();
				input.text = input.text
					.replace(new RegExp(`\\[${effect.kind} #${effect.n}\\]`, "g"), "")
					.replace(/[ \t]{2,}/g, " ")
					.trimStart();
				input.cursor = Math.min(input.cursor, input.text.length);
				deps.clearPasteChips();
				deps.reconcileAttachments();
				deps.requestRender();
				break;
			}
			case "timestamp-cycle": {
				// 0 = time (pm), 1 = full date + time. One click switches to the date,
				// one click back to the time. No intermediate (short date) state: 1
				// click instead of 2.
				deps.setTimestampStage(deps.getTimestampStage() === 0 ? 1 : 0);
				deps.requestRender();
				break;
			}
			case "hover": {
				// Any line of a transcript card/message, session tab, or wire trigger
				// is a hover target; pointer motion within the same target returns
				// without repainting so any-motion (1003) stays smooth at 60 FPS.
				const lastSessionTabsHitMap = deps.getLastSessionTabsHitMap();
				const matchedTab =
					effect.row !== null &&
					effect.col !== undefined &&
					lastSessionTabsHitMap &&
					effect.row === lastSessionTabsHitMap.row
						? lastSessionTabsHitMap.items.find(
								(item) => effect.col! >= item.startCol && effect.col! <= item.endCol,
							)
						: undefined;
				const nextHoveredTabId = matchedTab
					? matchedTab.action === "close"
						? `close:${matchedTab.id}`
						: !matchedTab.active || matchedTab.id === "__new__"
							? matchedTab.id
							: null
					: null;
				const tabHoverChanged = nextHoveredTabId !== deps.getHoveredSessionTabId();
				const lastWireHitMap = deps.getLastWireHitMap();
				const nextHoveredWireId =
					nextHoveredTabId === null &&
					effect.row !== null &&
					effect.col !== undefined &&
					lastWireHitMap &&
					effect.col >= lastWireHitMap.leftCol &&
					effect.col <= lastWireHitMap.rightCol
						? (lastWireHitMap.rows.find((entry) => entry.row === effect.row)?.id ?? null)
						: null;
				const wireHoverChanged = nextHoveredWireId !== deps.getHoveredWirePeerId();
				const nextHoveredWireTrigger = Boolean(
					nextHoveredTabId === null &&
						nextHoveredWireId === null &&
						effect.row !== null &&
						effect.col !== undefined &&
						isWireTriggerClick(deps.getLastRenderedPlainLines()[effect.row - 1] ?? "", effect.col),
				);
				const wireTriggerHoverChanged = nextHoveredWireTrigger !== deps.getHoveredWireTrigger();
				const targetBlock =
					nextHoveredTabId === null &&
					nextHoveredWireId === null &&
					!nextHoveredWireTrigger &&
					effect.row !== null
						? deps.hoverBlockAtRow(effect.row)
						: null;
				const currentRow = deps.getHoveredOutputRow();
				const currentBlock = currentRow !== null ? deps.hoverBlockAtRow(currentRow) : null;
				const blockHoverChanged =
					targetBlock !== currentBlock || (targetBlock === null && currentRow !== null);
				if (tabHoverChanged || wireHoverChanged || wireTriggerHoverChanged || blockHoverChanged) {
					deps.setHoveredSessionTabId(nextHoveredTabId);
					deps.setHoveredWirePeerId(nextHoveredWireId);
					deps.setHoveredWireTrigger(nextHoveredWireTrigger);
					deps.setHoveredOutputRow(targetBlock !== null ? effect.row : null);
					deps.requestRender();
				}
				return true;
			}
		}
	}
	return false;
}
