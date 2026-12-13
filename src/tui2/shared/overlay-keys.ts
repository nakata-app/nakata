// Overlay keyboard handling extracted from entry.ts (applyAction case
// "overlay-key"). Controller owns no state: every overlay lives in entry.ts
// closures and is touched through accessor deps, mirroring the loop-controller
// extraction. A case-internal `break` becomes `return`
// here; after the handler returns, the caller still runs its shared post-action work
// (attachComposerPaths / reconcileAttachments / requestRender) unchanged.

import { INSIGHTS_RANGE_ORDER, INSIGHTS_TABS } from "../insights-panel.ts";
import type { CoreAction } from "../keymap.ts";
import { MODEL_PANEL_TABS, type ModelPanelView, modelPanelFilteredList } from "../models-panel.ts";
import type { QuestionAction } from "../question-state.ts";
import { hydrateSessionPreviews } from "../session-browser.ts";
import {
	activeSessionPickerTab,
	filteredSessionPickerItems,
	handleSessionPickerKey,
	selectedSessionPanelItem,
} from "../session-panel-model.ts";
import type {
	AnswerOverlayView,
	BtwOverlayView,
	DiffViewerView,
	EffortPickerView,
	HelpPanelView,
	ImageWizardView,
	InsightsPanelView,
	ModelPickerView,
	SessionConflictView,
	SessionPanelView,
	SessionPickerView,
	ThemePickerView,
	WireInboxView,
} from "../view.ts";
import { WA_CODES } from "../whatsapp-codes.ts";
import { handleThemePickerKey } from "./theme-picker.ts";
import type { PermissionPrompt, QuestionPrompt } from "./types.ts";

// Inline-typed in entry.ts (whatsAppSetup); restated here for deps typing.
export type WhatsAppSetupState = {
	step: "form" | "pairing" | "done" | "error";
	cc: string;
	number: string;
	field: 0 | 1;
	quickSel: number;
	qr: string;
	status: string;
	error: string;
};

// Inline-typed in entry.ts (wirePicker); restated here for deps typing.
export type WirePickerState = {
	peers: Array<{ id: string; hostname: string; client?: string; live: string }>;
	selected: number;
};

export type OverlayKeyDeps = {
	// Overlay states. Object-field mutations flow through the getters (same
	// reference); setters are only needed where entry.ts rebinds the let
	// variable (usually to null).
	getReverseSearch: () => { query: string; results: string[]; selected: number } | null;
	setReverseSearch: (v: { query: string; results: string[]; selected: number } | null) => void;
	getBtwOverlay: () => BtwOverlayView | null;
	setBtwOverlay: (v: BtwOverlayView | null) => void;
	getBtwAbort: () => AbortController | null;
	setBtwAbort: (v: AbortController | null) => void;
	getAnswerOverlay: () => AnswerOverlayView | null;
	setAnswerOverlay: (v: AnswerOverlayView | null) => void;
	getWhatsAppSetup: () => WhatsAppSetupState | null;
	setWhatsAppSetup: (v: WhatsAppSetupState | null) => void;
	getWhatsAppCleanup: () => (() => void) | null;
	setWhatsAppCleanup: (v: (() => void) | null) => void;
	getThemePicker: () => ThemePickerView | null;
	setThemePicker: (v: ThemePickerView | null) => void;
	getModelPicker: () => ModelPickerView | null;
	setModelPicker: (v: ModelPickerView | null) => void;
	getModelPanel: () => ModelPanelView | null;
	runPanelModelTest: (id: string) => void;
	refreshPanelOllama: (p: ModelPanelView) => void;
	getEffortPicker: () => EffortPickerView | null;
	getHelpPanel: () => HelpPanelView | null;
	getSessionConflict?: () => SessionConflictView | null;
	resolveSessionConflict?: (choice: "fork" | "attach" | "cancel") => void;
	getSessionPicker?: () => SessionPickerView | null;
	setSessionPicker?: (v: SessionPickerView | null) => void;
	getSessionPanel: () => SessionPanelView | null;
	setSessionPanel: (v: SessionPanelView | null) => void;
	getInsightsPanel: () => InsightsPanelView | null;
	setInsightsPanel: (v: InsightsPanelView | null) => void;
	getImageWizard: () => ImageWizardView | null;
	getWirePicker: () => WirePickerState | null;
	setWirePicker: (v: WirePickerState | null) => void;
	getWireInbox: () => WireInboxView | null;
	setWireInbox: (v: WireInboxView | null) => void;
	getDiffViewer: () => DiffViewerView | null;
	setDiffViewer: (v: DiffViewerView | null) => void;
	getPermission: () => PermissionPrompt | null;
	getQuestion: () => QuestionPrompt | null;

	// Composer/input state touched by pickers.
	setInputText: (text: string) => void;
	setInputCursor: (pos: number) => void;
	clearPasteChips: () => void;
	getInputHistory: () => string[];

	// External behaviors and entry.ts closures.
	setPendingCothinkModel: (v: string | null) => void;
	runModelPickTest: (picked: ModelPickerView["models"][number]) => void;
	handleImageWizardKey: (key: string) => void;
	handleQuestionAction: (action: QuestionAction) => void;
	loadSessionPickerDetail?: (sp: SessionPickerView) => void;
	onSessionPickerTabChange?: (sp: SessionPickerView) => void;
	importExternalSession?: (source: "claude" | "codex" | "hermes", id: string) => void;
	loadSessionDetail: (sp: SessionPanelView) => void;
	diffViewerMax: (dv: DiffViewerView) => number;
	insightsPanelMax?: (ip: InsightsPanelView) => number;
	deleteSession: (id: string, cwd: string) => void;
	listSessions: (cwd: string) => SessionPanelView["sessions"];
	getCwd: () => string;
	spawnSync: typeof import("node:child_process").spawnSync;
	requestRender: () => void;
};

export function createOverlayKeyHandler(deps: OverlayKeyDeps) {
	return (action: Extract<CoreAction, { type: "overlay-key" }>): void => {
		const reverseSearch = deps.getReverseSearch();
		if (reverseSearch) {
			if (action.key === "\x7f" || action.key === "\b") {
				reverseSearch.query = reverseSearch.query.slice(0, -1);
				reverseSearch.results = reverseSearch.query
					? deps.getInputHistory().slice().reverse().filter((r) => r.includes(reverseSearch.query))
					: deps.getInputHistory().slice().reverse();
				reverseSearch.selected = 0;
			} else if (action.key === "\r" || action.key === "\n") {
				const picked = reverseSearch.results[reverseSearch.selected] ?? null;
				deps.setReverseSearch(null);
				if (picked) {
					deps.setInputText(picked);
					deps.setInputCursor(picked.length);
					deps.clearPasteChips();
				}
			} else if (action.key === "\x1b") {
				deps.setReverseSearch(null);
			} else if (action.key === "\x1b[A") {
				reverseSearch.selected = Math.max(0, reverseSearch.selected - 1);
			} else if (action.key === "\x1b[B") {
				reverseSearch.selected = Math.min(
					Math.max(0, reverseSearch.results.length - 1),
					reverseSearch.selected + 1,
				);
			} else if (
				/^[^\x00-\x1f\x7f]+$/u.test(action.key) &&
				reverseSearch.query.length < 256
			) {
				reverseSearch.query = (reverseSearch.query + action.key).slice(0, 256);
				reverseSearch.results = deps
					.getInputHistory()
					.slice()
					.reverse()
					.filter((r) => r.includes(reverseSearch.query));
				reverseSearch.selected = 0;
			}
			return;
		}
		const btwOverlay = deps.getBtwOverlay();
		if (btwOverlay) {
			if (action.key === "q") {
				deps.getBtwAbort()?.abort();
				deps.setBtwAbort(null);
				deps.setBtwOverlay(null);
			} else if (action.key === "\x1b[5~") {
				btwOverlay.scroll = Math.max(0, btwOverlay.scroll - 10);
			} else if (action.key === "\x1b[6~") {
				btwOverlay.scroll += 10;
			}
			return;
		}
		const answerOverlay = deps.getAnswerOverlay();
		if (answerOverlay) {
			if (action.key === "q") {
				deps.setAnswerOverlay(null);
			} else if (action.key === "\x1b[5~") {
				answerOverlay.scroll = Math.max(0, answerOverlay.scroll - 10);
			} else if (action.key === "\x1b[6~") {
				answerOverlay.scroll += 10;
			}
			return;
		}
		const imageWizard = deps.getImageWizard();
		if (imageWizard) {
			deps.handleImageWizardKey(action.key);
			return;
		}
		const whatsAppSetup = deps.getWhatsAppSetup();
		if (whatsAppSetup) {
			const wa = whatsAppSetup;
			if (wa.step === "pairing") {
				if (action.key === "\x1b") {
					deps.getWhatsAppCleanup()?.();
					deps.setWhatsAppCleanup(null);
					deps.setWhatsAppSetup(null);
				}
			} else if (wa.step === "done" || wa.step === "error") {
				deps.getWhatsAppCleanup()?.();
				deps.setWhatsAppCleanup(null);
				deps.setWhatsAppSetup(null);
			} else {
				// form step
				if (action.key === "\x1b") {
					deps.setWhatsAppSetup(null);
				} else if (action.key === "\t") {
					wa.field = wa.field === 0 ? 1 : 0;
				} else if (wa.field === 0) {
					if (/^[0-9]+$/.test(action.key)) wa.cc = (wa.cc + action.key).slice(-3);
					else if (action.key === "\x7f" || action.key === "\b") wa.cc = wa.cc.slice(0, -1);
					else if (action.key === "\x1b[A") {
						wa.quickSel = Math.max(0, wa.quickSel - 1);
						wa.cc = WA_CODES[wa.quickSel]!.cc;
					} else if (action.key === "\x1b[B") {
						wa.quickSel = Math.min(WA_CODES.length - 1, wa.quickSel + 1);
						wa.cc = WA_CODES[wa.quickSel]!.cc;
					}
				} else {
					if (/^[0-9]+$/.test(action.key) && wa.number.length < 32) {
						wa.number = (wa.number + action.key).slice(0, 32);
					}
					else if (action.key === "\x7f" || action.key === "\b") wa.number = wa.number.slice(0, -1);
				}
			}
			return;
		}
		const themePicker = deps.getThemePicker();
		if (themePicker) {
			if (handleThemePickerKey(themePicker, action.key)) deps.setThemePicker(null);
			return;
		}
		const modelPicker = deps.getModelPicker();
		if (modelPicker) {
			if (action.key === "\x1b[D" || action.key === "\x1b[C") {
				// left/right: no-op for model picker
			} else if (action.key === "\t") {
				// no-op
			} else if (action.key === "\x1b") {
				if (modelPicker.query.length > 0) {
					modelPicker.query = "";
					modelPicker.selected = 0;
				} else {
					deps.setModelPicker(null);
					// Clear a pending cothink flow on cancel (see the primary
					// escape handler) so the next /model is not hijacked.
					deps.setPendingCothinkModel(null);
				}
			} else if (action.key === "\x7f" || action.key === "\b") {
				modelPicker.query = modelPicker.query.slice(0, -1);
				modelPicker.selected = 0;
			} else if (action.key.toLowerCase() === "t" && modelPicker.query.length === 0) {
				// `t` with an empty search: live-test the selected model
				// (no key switch; result lands in modelPicker.test).
				const picked = modelPicker.models[modelPicker.selected];
				if (picked) deps.runModelPickTest(picked);
			} else if (/^[^\x00-\x1f\x7f]+$/u.test(action.key) && modelPicker.query.length < 256) {
				modelPicker.query = (modelPicker.query + action.key).slice(0, 256);
				modelPicker.selected = 0;
			}
			return;
		}
		const modelPanel = deps.getModelPanel?.() ?? null;
		if (modelPanel) {
			const mp = modelPanel;
			if (action.key === "\t") {
				mp.focus = mp.focus === "tabs" ? "content" : "tabs";
			} else if (mp.focus === "tabs" && (action.key === "\x1b[C" || action.key === "\x1b[D")) {
				const idx = MODEL_PANEL_TABS.indexOf(mp.tab);
				const step = action.key === "\x1b[C" ? 1 : -1;
				mp.tab = MODEL_PANEL_TABS[(idx + step + MODEL_PANEL_TABS.length) % MODEL_PANEL_TABS.length]!;
			} else if (action.key === "\x7f" || action.key === "\b") {
				if (mp.pullPrompt) {
					mp.pullInput = mp.pullInput.slice(0, -1);
				} else if (mp.tab === "catalog") {
					mp.catalogQuery = mp.catalogQuery.slice(0, -1);
					mp.catalogSelected = 0;
				} else {
					mp.ollamaQuery = mp.ollamaQuery.slice(0, -1);
					mp.ollamaSelected = 0;
				}
			} else if (
				action.key.toLowerCase() === "t" &&
				mp.tab === "catalog" &&
				!mp.pullPrompt &&
				mp.catalogQuery.length === 0
			) {
				const picked = modelPanelFilteredList(mp).catalog[mp.catalogSelected];
				if (picked) {
					try {
						deps.runPanelModelTest(picked);
					} catch {
						// A failed ping must not escape the input loop; the test
						// preview simply stays empty (hardening parity).
					}
				}
			} else if (
				action.key.toLowerCase() === "p" &&
				mp.tab === "ollama" &&
				!mp.pullPrompt &&
				mp.ollamaQuery.length === 0
			) {
				mp.pullPrompt = true;
				mp.pullInput = "";
			} else if (action.key.toLowerCase() === "r" && mp.tab === "ollama" && !mp.pullPrompt) {
				try {
					deps.refreshPanelOllama(mp);
				} catch {
					// Refresh failure is contained (hardening parity): the
					// status line keeps its last snapshot.
				}
			} else if (/^[^\x00-\x1f\x7f]+$/u.test(action.key)) {
				if (mp.pullPrompt) {
					mp.pullInput = (mp.pullInput + action.key).slice(0, 256);
				} else if (mp.tab === "catalog" && mp.catalogQuery.length < 256) {
					mp.catalogQuery = (mp.catalogQuery + action.key).slice(0, 256);
					mp.catalogSelected = 0;
				} else if (mp.tab === "ollama" && mp.ollamaQuery.length < 256) {
					mp.ollamaQuery = (mp.ollamaQuery + action.key).slice(0, 256);
					mp.ollamaSelected = 0;
				}
			}
			return;
		}
		const effortPicker = deps.getEffortPicker();
		if (effortPicker) {
			if (action.key === "\x1b[D") {
				effortPicker.selected = Math.max(0, effortPicker.selected - 1);
			} else if (action.key === "\x1b[C") {
				effortPicker.selected = Math.min(
					effortPicker.levels.length - 1,
					effortPicker.selected + 1,
				);
			}
			return;
		}
		const helpPanel = deps.getHelpPanel();
		if (helpPanel) {
			const tabCount = 1 + helpPanel.data.sections.length;
			if (action.key === "\t" || action.key === "\x1b[C") {
				helpPanel.tab = (helpPanel.tab + 1) % tabCount;
				helpPanel.selected = 0;
			} else if (action.key === "\x1b[D") {
				helpPanel.tab = (helpPanel.tab - 1 + tabCount) % tabCount;
				helpPanel.selected = 0;
			}
			return;
		}
		const sessionConflict = deps.getSessionConflict?.() ?? null;
		if (sessionConflict) {
			if (action.key === "1" || action.key === "f" || action.key === "F" || action.key === "y" || action.key === "Y") {
				deps.resolveSessionConflict?.("fork");
			} else if (action.key === "2" || action.key === "a" || action.key === "A") {
				deps.resolveSessionConflict?.("attach");
			} else if (action.key === "3" || action.key === "n" || action.key === "N" || action.key === "\x1b") {
				deps.resolveSessionConflict?.("cancel");
			} else if (action.key === "\x1b[A" || action.key === "k") {
				sessionConflict.selected = Math.max(0, sessionConflict.selected - 1) as 0 | 1 | 2;
				deps.requestRender();
			} else if (action.key === "\x1b[B" || action.key === "j") {
				sessionConflict.selected = Math.min(2, sessionConflict.selected + 1) as 0 | 1 | 2;
				deps.requestRender();
			} else if (action.key === "\r" || action.key === "\n") {
				const choices = ["fork", "attach", "cancel"] as const;
				deps.resolveSessionConflict?.(choices[sessionConflict.selected] ?? "cancel");
			}
			return;
		}
		const sessionPicker = deps.getSessionPicker?.() ?? null;
		if (sessionPicker) {
			const result = handleSessionPickerKey(sessionPicker, action.key);
			if (result.close) {
				deps.setSessionPicker?.(null);
			} else if (result.confirmDelete) {
				const target = result.confirmDelete;
				const rowCwd = target.cwd ?? deps.getCwd();
				try {
					deps.deleteSession(target.id, rowCwd);
					const tab = activeSessionPickerTab(sessionPicker);
					if (tab === "all") {
						sessionPicker.allSessions = (sessionPicker.allSessions ?? []).filter((s) => s.id !== target.id);
					} else {
						sessionPicker.sessions = sessionPicker.sessions.filter((s) => s.id !== target.id);
					}
					const remaining = filteredSessionPickerItems(sessionPicker).length;
					sessionPicker.selected = Math.min(Math.max(0, sessionPicker.selected), Math.max(0, remaining - 1));
					sessionPicker.statusNote = "Deleted";
				} catch {
					// Keep picker open and resilient on transient filesystem failures.
				}
				deps.loadSessionPickerDetail?.(sessionPicker);
			} else if (result.confirmImport) {
				deps.setSessionPicker?.(null);
				deps.importExternalSession?.(result.confirmImport.source, result.confirmImport.id);
			} else {
				if (result.tabChanged) {
					deps.onSessionPickerTabChange?.(sessionPicker);
				}
				deps.loadSessionPickerDetail?.(sessionPicker);
			}
			deps.requestRender();
			return;
		}
		const sessionPanel = deps.getSessionPanel();
		if (sessionPanel) {
			const sp = sessionPanel;
			if (sp.confirmDelete) {
				if (action.key === "y" || action.key === "Y") {
					const id = sp.confirmDelete;
					sp.confirmDelete = null;
					// Overlay-key handling runs synchronously inside the stdin listener.
					// A stale session, permission change or filesystem outage must not
					// escape this handler and terminate the entire TUI process.
					try {
						deps.deleteSession(id, deps.getCwd());
						sp.sessions = deps.listSessions(deps.getCwd());
						hydrateSessionPreviews(
							deps.getCwd(),
							sp.sessions,
							() => true,
							() => deps.requestRender(),
						);
						sp.index = Math.max(0, sp.index - 1);
						sp.detail = null;
					} catch {
						// Preserve the current panel snapshot so the operator can retry or
						// exit normally after the transient I/O failure.
					}
					deps.requestRender();
					return;
				} else {
					sp.confirmDelete = null;
					deps.requestRender();
					return;
				}
			}
			if (sp.filtering) {
				if (action.key === "\x1b") {
					sp.filtering = false;
					sp.filter = "";
				} else if (action.key === "\x7f" || action.key === "\b") {
					sp.filter = sp.filter.slice(0, -1);
				} else if (/^[^\x00-\x1f\x7f]+$/u.test(action.key) && sp.filter.length < 256) {
					sp.filter = (sp.filter + action.key).slice(0, 256);
				}
				sp.index = 0;
				sp.detail = null;
				deps.loadSessionDetail(sp);
				deps.requestRender();
				return;
			}
			if (action.key === "/") {
				sp.filtering = true;
				sp.filter = "";
				deps.requestRender();
				return;
			}
			if (action.key === "d" || action.key === "D") {
				const sel = selectedSessionPanelItem(sp);
				if (sel) {
					sp.confirmDelete = sel.id;
					deps.requestRender();
				}
				return;
			}
			if (action.key === "q") {
				deps.setSessionPanel(null);
				deps.requestRender();
				return;
			}
			deps.loadSessionDetail(sp);
			return;
		}
		const insightsPanel = deps.getInsightsPanel();
		if (insightsPanel) {
			const ip = insightsPanel;
			if (action.key === "\x1b") {
				deps.setInsightsPanel(null);
			} else if (
				ip.focus === "tabs" &&
				(action.key === "\t" || action.key === "\x1b[C")
			) {
				const idx = INSIGHTS_TABS.indexOf(ip.tab);
				ip.tab = INSIGHTS_TABS[(idx + 1) % INSIGHTS_TABS.length]!;
				ip.scroll = 0;
			} else if (
				ip.focus === "tabs" &&
				(action.key === "\x1b[D" || action.key === "\x1b[Z")
			) {
				const idx = INSIGHTS_TABS.indexOf(ip.tab);
				ip.tab = INSIGHTS_TABS[(idx - 1 + INSIGHTS_TABS.length) % INSIGHTS_TABS.length]!;
				ip.scroll = 0;
			} else if (
				ip.focus === "content" &&
				ip.tab === "stats" &&
				(action.key === "\t" || action.key === "\x1b[C" || action.key === "\x1b[D")
			) {
				ip.statsView = ip.statsView === "overview" ? "models" : "overview";
				ip.scroll = 0;
			} else if (action.key === "r" && ip.tab === "stats") {
				ip.range = INSIGHTS_RANGE_ORDER[(INSIGHTS_RANGE_ORDER.indexOf(ip.range) + 1) % INSIGHTS_RANGE_ORDER.length]!;
				ip.scroll = 0;
			} else if (action.key === "j") {
				const max = deps.insightsPanelMax?.(ip) ?? 0;
				if (ip.focus === "tabs") ip.focus = "content";
				else if (max > 0) ip.scroll = Math.min(max, (ip.scroll ?? 0) + 1);
			} else if (action.key === "k") {
				const cur = ip.scroll ?? 0;
				if (ip.focus === "content") {
					if (cur > 0) ip.scroll = cur - 1;
					else ip.focus = "tabs";
				}
			} else if (action.key === "\x1b[6~" || action.key === "\x1b[6;5~") {
				const max = deps.insightsPanelMax?.(ip) ?? 0;
				if (ip.focus === "tabs") ip.focus = "content";
				if (max > 0) ip.scroll = Math.min(max, (ip.scroll ?? 0) + 8);
			} else if (action.key === "\x1b[5~" || action.key === "\x1b[5;5~") {
				ip.scroll = Math.max(0, (ip.scroll ?? 0) - 8);
			} else if (action.key === "\x1b[H") {
				ip.scroll = 0;
			} else if (action.key === "\x1b[F") {
				const max = deps.insightsPanelMax?.(ip) ?? 0;
				if (max > 0) {
					ip.focus = "content";
					ip.scroll = max;
				}
			} else if (action.key === "\x13") {
				const activeDays = [...ip.activity.daily.values()].filter((n) => n > 0).length;
				const copyText = [
					`Nakata ${ip.tab}`,
					`Model: ${ip.model}`,
					`Session tokens: ${ip.usage.input + ip.usage.output}`,
					`${ip.durationTruncated ? "Recent duration (wall)" : "Total duration (wall)"}: ${Math.round(ip.durationMs / 60_000)}m`,
					`Lifetime tokens: ${ip.activity.lifetime}`,
					`Active days: ${activeDays}`,
				].join("\n");
				const copied = deps.spawnSync("pbcopy", [], { input: copyText, encoding: "utf8" });
				ip.copyNote = !copied.error && copied.status === 0
					? "Copied"
					: "Clipboard unavailable";
			}
			deps.requestRender();
			return;
		}
		const wirePicker = deps.getWirePicker();
		if (wirePicker) {
			const wp = wirePicker;
			if (action.key === "\x1b") {
				deps.setWirePicker(null);
			} else if (action.key === "\x1b[B" || action.key === "j") {
				wp.selected = Math.min(
					Math.max(0, wp.peers.length - 1),
					wp.selected + 1,
				);
			} else if (action.key === "\x1b[A" || action.key === "k") {
				wp.selected = Math.max(0, wp.selected - 1);
			} else if (/^[1-9]$/.test(action.key) && Number(action.key) <= wp.peers.length) {
				wp.selected = Number(action.key) - 1;
			} else if (action.key === "\r" || action.key === "\n") {
				const picked = wp.peers[wp.selected];
				deps.setWirePicker(null);
				if (picked) {
					// Fill the input with a ready-to-edit /wire send so the
					// user only types the message body. Use the full hex id
					// (resolveWireTarget accepts 6+ chars, but the full id
					// is unambiguous) when there's no human hostname.
					const target = picked.hostname || picked.id;
					const draft = `/wire send ${target} `;
					deps.setInputText(draft);
					deps.setInputCursor(draft.length);
				}
			}
			deps.requestRender();
			return;
		}
		const wireInbox = deps.getWireInbox();
		if (wireInbox) {
			if (action.key === "\x1b" || action.key === "q") {
				deps.setWireInbox(null);
				deps.requestRender();
			}
			return;
		}
		const diffViewer = deps.getDiffViewer();
		if (diffViewer) {
			const dv = diffViewer;
			if (action.key === "\x1b" || action.key === "q") {
				deps.setDiffViewer(null);
			} else if (action.key === "\x1b[B" || action.key === "j") {
				dv.scroll = Math.min(dv.scroll + 1, deps.diffViewerMax(dv));
			} else if (action.key === "\x1b[A" || action.key === "k") {
				dv.scroll = Math.max(0, dv.scroll - 1);
			} else if (action.key === "g") {
				if (dv.lastG) {
					dv.lastG = false;
					dv.scroll = 0;
				} else {
					dv.lastG = true;
				}
			} else if (action.key === "G") {
				dv.lastG = false;
				dv.scroll = deps.diffViewerMax(dv);
			} else if (action.key === "\x1b[6~" || action.key === "\x1b[6;5~") {
				dv.lastG = false;
				dv.scroll = Math.min(dv.scroll + 20, deps.diffViewerMax(dv));
			} else if (action.key === "\x1b[5~" || action.key === "\x1b[5;5~") {
				dv.lastG = false;
				dv.scroll = Math.max(0, dv.scroll - 20);
			} else if (action.key === "v" || action.key === "\t") {
				dv.lastG = false;
				dv.mode = dv.mode === "unified" ? "split" : dv.mode === "split" ? "unified" : "split";
			} else {
				dv.lastG = false;
			}
			deps.requestRender();
			return;
		}
		const permission = deps.getPermission();
		if (permission) {
			const resolvePermission = (decision: "allow" | "deny" | "allow-always") => {
				try {
					permission.resolve(decision);
				} catch {
					// "allow always" persists the rule before resolving the pending
					// tool. Read-only/full settings storage must not escape this
					// synchronous stdin path or strand the engine permission promise.
					// Match the Enter/select path: degrade to a one-shot allow.
					if (decision === "allow-always") permission.resolve("allow");
					else throw new Error("permission resolution failed");
				}
			};
			if (action.key === "y" || action.key === "Y") resolvePermission("allow");
			else if (action.key === "n" || action.key === "N") resolvePermission("deny");
			else if (action.key === "a" || action.key === "A") resolvePermission("allow-always");
			else if (/^[1-3]$/.test(action.key)) {
				const decisions = ["allow", "allow-always", "deny"] as const;
				resolvePermission(decisions[Number(action.key) - 1] ?? "deny");
			}
			return;
		}
		const question = deps.getQuestion();
		if (question) {
			if (action.key === "\x7f" || action.key === "\b") {
				deps.handleQuestionAction({ type: "backspace" });
			} else if (action.key === "\x1b[3~") {
				deps.handleQuestionAction({ type: "delete" });
			} else {
				deps.handleQuestionAction({ type: "input", text: action.key });
			}
		}
	};
}
