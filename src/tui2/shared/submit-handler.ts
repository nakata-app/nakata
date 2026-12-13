// Submit (Enter) handling extracted from entry.ts (applyAction case
// "submit"). Controller owns no state: every overlay lives in entry.ts
// closures and is touched through accessor deps, mirroring the
// overlay-keys extraction. A case-internal `break` becomes `return`
// here; after the handler returns, the caller still runs its shared
// post-action work (attachComposerPaths / reconcileAttachments /
// requestRender) unchanged.

import { modelCatalogDisplayName } from "../../provider/index.ts";
import { type ModelPanelView, modelPanelFilteredList } from "../models-panel.ts";
import { hydrateSessionPreviews } from "../session-browser.ts";
import {
	activeSessionPickerTab,
	filteredSessionPickerItems,
	selectedSessionPanelItem,
	selectedSessionPickerItem,
} from "../session-panel-model.ts";
import type {
	AnswerOverlayView,
	BtwOverlayView,
	EffortPickerView,
	ImageWizardView,
	ModelPickerView,
	SessionConflictView,
	SessionPanelView,
	SessionPickerView,
	SkillPickerView,
	ThemePickerView,
} from "../view-state.ts";
import { filteredThemeNames } from "./theme-picker.ts";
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

export type SubmitDeps = {
	// Overlay states. Object-field mutations flow through the getters (same
	// reference); setters are only needed where entry.ts rebinds the binding
	// (pickers/overlays nulled on resolve).
	getReverseSearch: () => { query: string; results: string[]; selected: number } | null;
	setReverseSearch: (v: { query: string; results: string[]; selected: number } | null) => void;
	getBtwOverlay: () => BtwOverlayView | null;
	setBtwOverlay: (v: BtwOverlayView | null) => void;
	getAnswerOverlay: () => AnswerOverlayView | null;
	setAnswerOverlay: (v: AnswerOverlayView | null) => void;
	getImageWizard: () => ImageWizardView | null;
	getWhatsAppSetup: () => WhatsAppSetupState | null;
	getModelPicker: () => ModelPickerView | null;
	setModelPicker: (v: ModelPickerView | null) => void;
	getEffortPicker: () => EffortPickerView | null;
	setEffortPicker: (v: EffortPickerView | null) => void;
	getSkillPicker: () => SkillPickerView | null;
	setSkillPicker: (v: SkillPickerView | null) => void;
	getThemePicker: () => ThemePickerView | null;
	setThemePicker: (v: ThemePickerView | null) => void;
	getSessionConflict?: () => SessionConflictView | null;
	resolveSessionConflict?: (choice: "fork" | "attach" | "cancel") => void;
	getSessionPicker: () => SessionPickerView | null;
	setSessionPicker: (v: SessionPickerView | null) => void;
	getSessionPanel: () => SessionPanelView | null;
	setSessionPanel: (v: SessionPanelView | null) => void;
	getPermission: () => PermissionPrompt | null;
	getQuestion: () => QuestionPrompt | null;

	// Composer state, touched by resolution branches.
	getInputText: () => string;
	setInputText: (text: string) => void;
	setInputCursor: (pos: number) => void;
	getPasteChips: () => Array<{ start: number; end: number; label: string }>;
	setPasteChips: (v: Array<{ start: number; end: number; label: string }>) => void;
	getInputLimitWarned: () => boolean;
	setInputLimitWarned: (v: boolean) => void;
	getPermissionIndex: () => number;

	// External behaviors and entry.ts closures.
	setTranscriptScroll: (next: number) => void;
	getPendingCothinkModel: () => string | null;
	setPendingCothinkModel: (v: string | null) => void;
	applyModel: (id: string) => void;
	getModelPanel: () => ModelPanelView | null;
	setModelPanel: (v: ModelPanelView | null) => void;
	startPanelPull: (p: ModelPanelView) => void;
	applyEffort: (level: string) => void;
	applyTheme: (name: string) => void;
	submit: (text: string) => void;
	handleImageWizardKey: (key: string) => void;
	handleQuestionAction: (action: { type: "enter" }) => void;
	toJid: (digits: string, group: boolean) => string;
	writeWhatsAppPersonal: (jids: string[]) => void;
	startWhatsAppPairing: (jid: string) => Promise<void>;
	deleteSession: (id: string, cwd: string) => void;
	renameSession?: (id: string, title: string, cwd: string) => string | undefined;
	resumeSession?: (id: string, cwd?: string) => void;
	importExternalSession?: (source: "claude" | "codex" | "hermes", id: string) => void;
	loadSessionPickerDetail?: (sp: SessionPickerView) => void;
	listSessions: (cwd: string) => SessionPanelView["sessions"];
	getCwd: () => string;
	requestRender: () => void;
};

export function createSubmitHandler(deps: SubmitDeps) {
	return (): void => {
		// A fresh turn means the transcript grows from the bottom; drop
		// any manual scroll so the new output is immediately visible.
		deps.setTranscriptScroll(0);
		// Backslash-continuation (TUI1 parity): a line ending with "\"
		// inserts a newline instead of submitting, for multi-line prompt
		// entry. Terminal-independent, unlike Shift+Enter.
		const raw = deps.getInputText();
		if (raw.trimEnd().endsWith("\\")) {
			deps.setInputText(`${raw.trimEnd().slice(0, -1)}\n`);
			deps.setInputCursor(deps.getInputText().length);
			deps.setPasteChips([]);
			deps.requestRender();
			return;
		}
		const reverseSearch = deps.getReverseSearch();
		if (reverseSearch) {
			const picked = reverseSearch.results[reverseSearch.selected] ?? null;
			deps.setReverseSearch(null);
			if (picked) {
				deps.setInputText(picked);
				deps.setInputCursor(picked.length);
				deps.setPasteChips([]);
			}
		} else if (deps.getBtwOverlay()) {
			const btw = deps.getBtwOverlay();
			if (btw && btw.status !== "loading") deps.setBtwOverlay(null);
		} else if (deps.getAnswerOverlay()) {
			deps.setAnswerOverlay(null);
		} else if (deps.getImageWizard()) {
			deps.handleImageWizardKey("\r");
		} else if (deps.getWhatsAppSetup()) {
			const wa = deps.getWhatsAppSetup()!;
			if (wa.step === "form") {
				const digits = (wa.cc + wa.number).replace(/[^0-9]/g, "");
				if (digits.length < 8) {
					wa.error = "Enter a valid phone number (at least 8 digits).";
					deps.requestRender();
					return;
				}
				let jid: string;
				try {
					jid = deps.toJid(digits, false);
				} catch (e) {
					wa.error = e instanceof Error ? e.message : String(e);
					deps.requestRender();
					return;
				}
				try {
					deps.writeWhatsAppPersonal([jid]);
				} catch (e) {
					wa.error = e instanceof Error ? e.message : String(e);
					deps.requestRender();
					return;
				}
				wa.step = "pairing";
				wa.status = "Opening WhatsApp socket…";
				deps.requestRender();
				void deps.startWhatsAppPairing(jid).catch((e) => {
					if (deps.getWhatsAppSetup() !== wa) return;
					wa.step = "error";
					wa.error = e instanceof Error ? e.message : String(e);
					deps.requestRender();
				});
			}
		} else if (deps.getModelPicker()) {
			const mp = deps.getModelPicker()!;
			const q = mp.query.trim().toLowerCase();
			const filtered = q
				? mp.models.filter(
						(id) => `${id} ${modelCatalogDisplayName(id)}`.toLowerCase().includes(q),
					)
				: mp.models;
			const picked = filtered[mp.selected] ?? null;
			deps.setModelPicker(null);
			if (picked) {
				if (deps.getPendingCothinkModel() !== null) {
					deps.setPendingCothinkModel(picked);
					deps.setEffortPicker({
						levels: ["off", "low", "medium", "high"],
						current: "low",
						selected: 1,
					});
					deps.requestRender();
				} else deps.applyModel(picked);
			}
		} else if (deps.getModelPanel?.()) {
			const mp = deps.getModelPanel()!;
			if (mp.pullPrompt) {
				const name = mp.pullInput.trim();
				if (name) {
					try {
						// BEFORE clearing pullInput: the entry closure reads the
						// model name from the panel's pull prompt field.
						deps.startPanelPull(mp);
					} catch {
						// A failed pull start must not escape the submit path;
						// the pull state line simply never appears.
					}
				}
				mp.pullPrompt = false;
				mp.pullInput = "";
				deps.requestRender();
				return;
			}
			const filtered = modelPanelFilteredList(mp);
			if (mp.tab === "catalog") {
				const picked = filtered.catalog[mp.catalogSelected] ?? null;
				deps.setModelPanel(null);
				if (picked) deps.applyModel(picked);
			} else {
				const picked = filtered.ollama[mp.ollamaSelected]?.name ?? null;
				deps.setModelPanel(null);
				if (picked) deps.applyModel(`ollama/${picked}`);
			}
		} else if (deps.getEffortPicker()) {
			const ep = deps.getEffortPicker()!;
			const picked = ep.levels[ep.selected] ?? null;
			deps.setEffortPicker(null);
			if (picked) {
				if (deps.getPendingCothinkModel() !== null) {
					const model = deps.getPendingCothinkModel()!;
					deps.setPendingCothinkModel(null);
					deps.submit(`/cothink --model ${model} --effort ${picked}`);
				} else {
				deps.applyEffort(picked);
				// Ultracode select-and-go: secildigi an workflow baslar.
				// Taslak hedef varsa ayni Enter ile tura girer (run-turn
				// ultra nudge + workflow bolumunu ekler); bossa sadece
				// seviye kurulur, hedef yazilinca normal submit alir.
				if (picked === "ultracode" && deps.getInputText().trim()) {
					deps.submit(deps.getInputText());
					deps.setInputText("");
					deps.setInputCursor(0);
					deps.setInputLimitWarned(false);
					deps.setPasteChips([]);
				}
			}
			}
		} else if (deps.getSkillPicker()) {
			const sp = deps.getSkillPicker()!;
			const picked = sp.skills[sp.selected]?.name ?? null;
			deps.setSkillPicker(null);
			if (picked) deps.submit(`/${picked}`);
		} else if (deps.getThemePicker()) {
			const tp = deps.getThemePicker()!;
			const picked = filteredThemeNames(tp)[tp.selected] ?? null;
			if (!picked) return;
			deps.setThemePicker(null);
			deps.applyTheme(picked);
		} else if (deps.getSessionConflict?.()) {
			const conflict = deps.getSessionConflict()!;
			const choices = ["fork", "attach", "cancel"] as const;
			deps.resolveSessionConflict?.(choices[conflict.selected] ?? "cancel");
		} else if (deps.getSessionPicker()) {
			const selp = deps.getSessionPicker()!;
			if (selp.renaming) {
				const { id, cwd, draft } = selp.renaming;
				selp.renaming = null;
				const rowCwd = cwd ?? deps.getCwd();
				try {
					const saved = deps.renameSession?.(id, draft, rowCwd);
					const updateRow = (rows: SessionPickerView["sessions"] | undefined) => {
						const row = rows?.find((r) => r.id === id);
						if (!row) return;
						row.title = saved;
						if (saved) row.label = saved;
					};
					updateRow(selp.sessions);
					updateRow(selp.allSessions);
					selp.statusNote = saved ? `Renamed to "${saved}"` : "Title cleared";
				} catch {
					// Preserve picker on transient I/O errors.
				}
				deps.requestRender();
				return;
			}
			if (selp.confirmDelete) {
				const target = selp.confirmDelete;
				selp.confirmDelete = null;
				const rowCwd = target.cwd ?? deps.getCwd();
				try {
					deps.deleteSession(target.id, rowCwd);
					const tab = activeSessionPickerTab(selp);
					if (tab === "all") {
						selp.allSessions = (selp.allSessions ?? []).filter((s) => s.id !== target.id);
					} else {
						selp.sessions = selp.sessions.filter((s) => s.id !== target.id);
					}
					const remaining = filteredSessionPickerItems(selp).length;
					selp.selected = Math.min(Math.max(0, selp.selected), Math.max(0, remaining - 1));
					selp.statusNote = "Deleted";
				} catch {
					// Preserve picker on transient I/O errors.
				}
				deps.loadSessionPickerDetail?.(selp);
				deps.requestRender();
				return;
			}
			if (selp.confirmImport) {
				const target = selp.confirmImport;
				selp.confirmImport = null;
				deps.setSessionPicker(null);
				deps.importExternalSession?.(target.source, target.id);
				deps.requestRender();
				return;
			}
			const picked = selectedSessionPickerItem(selp);
			if (!picked) {
				deps.requestRender();
				return;
			}
			if (picked.source && picked.source !== "local") {
				selp.confirmImport = {
					source: picked.source,
					id: picked.id,
					label: picked.title || picked.label,
				};
				deps.requestRender();
				return;
			}
			deps.setSessionPicker(null);
			if (deps.resumeSession) {
				deps.resumeSession(picked.id, picked.cwd);
			} else {
				deps.submit(`/resume ${picked.id}`);
			}
		} else if (deps.getSessionPanel()) {
			const panel = deps.getSessionPanel()!;
			if (panel.confirmDelete) {
				const id = panel.confirmDelete;
				panel.confirmDelete = null;
				// This runs synchronously inside the stdin keypress listener. Session
				// deletion/refresh can fail because the file disappeared concurrently,
				// permissions changed, or the backing filesystem is unavailable. Keep
				// those ordinary I/O failures inside the overlay controller; otherwise
				// they escape applyAction() and become an uncaught process exception.
				try {
					deps.deleteSession(id, deps.getCwd());
					panel.sessions = deps.listSessions(deps.getCwd());
					hydrateSessionPreviews(
						deps.getCwd(),
						panel.sessions,
						() => true,
						() => deps.requestRender(),
					);
					panel.index = Math.max(0, panel.index - 1);
					panel.detail = null;
				} catch {
					// Leave the current list/index intact. A subsequent refresh/retry can
					// recover; the TUI itself must remain alive.
				}
				deps.requestRender();
				return;
			}
			if (panel.filtering) {
				panel.filtering = false;
				deps.requestRender();
				return;
			}
			const picked = selectedSessionPanelItem(panel)?.id ?? null;
			deps.setSessionPanel(null);
			if (picked) deps.submit(`/resume ${picked}`);
		} else if (deps.getPermission()) {
			const prompt = deps.getPermission()!;
			const decision = ["allow", "allow-always", "deny"] as const;
			const picked = decision[deps.getPermissionIndex()] ?? "deny";
			try {
				prompt.resolve(picked);
			} catch {
				// "allow always" persists the rule before resolving the pending tool.
				// A read-only/full settings store must not crash the stdin handler or
				// strand that permission forever. Fall back to a one-shot allow; this
				// re-enters the resolver without the persistence write.
				if (picked === "allow-always") prompt.resolve("allow");
				else throw new Error("permission resolution failed");
			}
		} else if (deps.getQuestion()) {
			deps.handleQuestionAction({ type: "enter" });
		} else if (deps.getInputText().trim()) {
			deps.submit(deps.getInputText());
			deps.setInputText("");
			deps.setInputCursor(0);
			deps.setInputLimitWarned(false);
			deps.setPasteChips([]);
		}
	};
}
