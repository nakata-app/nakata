import { enhancePrompt, type StudioModel } from "../image/studio.ts";
import { nextGraphemeBoundary, prevGraphemeBoundary } from "../utils/intl.ts";
import type { ImageWizardView } from "./view-state.ts";

export const IMAGE_MODELS: StudioModel[] = ["nakata-pro", "nakata", "gpt-2", "gpt-2-5-flare", "gpt-2-5-sunburst", "flux"];
export const IMAGE_ASPECTS = ["3:4", "4:3", "16:9", "9:16"];
export const IMAGE_RESOLUTIONS = ["1K", "2K", "4K"];
export const MAX_DROP_INPUT = 16_000;
export const MAX_PROMPT = 64_000;

function graphemeSafePrefix(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	const boundary = prevGraphemeBoundary(text, maxChars + 1);
	return text.slice(0, Math.min(boundary, maxChars));
}

/** Parse a dropped-path blob (quoted or unquoted tokens, file:// URIs). */
export function parseDroppedPaths(raw: string): string[] {
	const s = raw.trim();
	if (!s) return [];
	const out: string[] = [];
	const re = /'([^']*)'|"([^"]*)"|((?:\\.|[^\s])+)/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(s)) !== null) {
		let tok = m[1] ?? m[2] ?? m[3] ?? "";
		if (m[3] !== undefined) tok = tok.replace(/\\(.)/g, "$1");
		tok = tok.replace(/^file:\/\//, "");
		try {
			tok = decodeURIComponent(tok);
		} catch {
			/* keep raw */
		}
		if (tok) out.push(tok);
	}
	return out;
}

/**
 * Route a bracketed paste into an open wizard. Bracketed paste arrives as a
 * `paste` action even when an overlay is open (keymap returns `paste` before
 * the overlay branch), so without this the drop step never sees dragged paths
 * and Enter reports "Path not found". Always consumes when a wizard is open
 * so the hidden composer is never polluted behind the modal.
 */
export function appendWizardPaste(w: ImageWizardView, text: string): boolean {
	if (!text) return true;
	if (w.step === "drop") {
		// Pastes land as chips straight away (tokenized, so back-to-back
		// drops can never fuse into one path). Model limits are enforced
		// later by validateImages; 16 here is only abuse headroom.
		w.paths = [...w.paths, ...parseDroppedPaths(text)].slice(0, 16);
		return true;
	}
	if (w.step === "prompt") {
		const room = MAX_PROMPT - w.prompt.length;
		if (room <= 0) return true;
		const inserted = text.slice(0, room);
		w.prompt =
			w.prompt.slice(0, w.promptCursor) + inserted + w.prompt.slice(w.promptCursor);
		w.promptCursor += inserted.length;
		return true;
	}
	return true;
}

export type ImageWizardEffect =
	| { type: "close" }
	| { type: "assist" }
	| { type: "generate" }
	| { type: "render" };

export interface ImageWizardResult {
	state: ImageWizardView;
	effects: ImageWizardEffect[];
}

export interface ImageWizardClick {
	terminalWidth: number;
	row: number;
	col: number;
}

/** Map visible TUI2 Image Studio coordinates to a prompt character index.
 *  Returns null outside the prompt step or outside the prompt rows. Pure so
 *  click, drag and tests share one geometry. Keep in lockstep with the prompt
 *  render in view-panels (hard character wrap, lineW cells per row). */
export function promptIndexAt(
	w: ImageWizardView,
	terminalWidth: number,
	row: number,
	col: number,
): number | null {
	if (w.step !== "prompt") return null;
	// renderView → renderBorderBox: terminal width loses four cells to the
	// centered border; renderImageWizard then reserves another eight cells for
	// its own layout. Keep this in lockstep with renderImageWizard().
	const lineW = Math.max(10, Math.max(30, terminalWidth - 8) - 4);
	const metadataRows = (w.mode === "i2i" && w.paths.length > 0 ? 1 : 0) +
		(w.refImages.length > 0 ? 1 : 0);
	// The first editable row follows: border, title, hint, metadata, blank,
	// and "prompt:". The inner content begins at terminal column five.
	const firstPromptRow = 6 + metadataRows;
	const rowOffset = row - firstPromptRow;
	const rowCount = Math.max(1, Math.ceil((w.prompt.length + 1) / lineW));
	if (rowOffset < 0 || rowOffset >= rowCount) return null;
	const localCol = Math.min(lineW - 1, Math.max(0, col - 5));
	const requested = Math.min(w.prompt.length, rowOffset * lineW + localCol);
	// Click geometry is code-unit based for ASCII parity, but the cursor itself
	// must never land inside a Unicode grapheme.
	return requested >= w.prompt.length
		? w.prompt.length
		: prevGraphemeBoundary(w.prompt, requested + 1);
}

/** Move the prompt cursor from the visible TUI2 Image Studio coordinates. */
export function handleImageWizardClick(w: ImageWizardView, click: ImageWizardClick): boolean {
	const idx = promptIndexAt(w, click.terminalWidth, click.row, click.col);
	if (idx === null) return false;
	w.promptCursor = idx;
	return true;
}

/** Set (or clear, when equal) the prompt text selection and park the cursor. */
export function setPromptSelection(w: ImageWizardView, anchor: number, idx: number): void {
	const a = Math.max(0, Math.min(anchor, w.prompt.length));
	const b = Math.max(0, Math.min(idx, w.prompt.length));
	w.promptSel = a === b ? null : [Math.min(a, b), Math.max(a, b)];
	w.promptCursor = b;
}

/**
 * Pure Image Studio wizard state machine. The entry layer owns the mutable
 * wizard object and executes the returned effects (assist/generate are async
 * and need provider access; close/render are local).
 */
export function handleImageWizardKey(
	w: ImageWizardView,
	key: string,
	parseDroppedPaths: (raw: string) => string[],
): ImageWizardResult {
	const effects: ImageWizardEffect[] = [];
	if (w.step === "running") return { state: w, effects };
	if (w.step === "error") {
		if (key === "\x1b") {
			effects.push({ type: "close" });
		} else {
			w.error = "";
			w.step = w.errorReturn ?? "settings";
		}
		effects.push({ type: "render" });
		return { state: w, effects };
	}
	if (key === "\x1b") {
		// goBack
		if (w.step === "settings") w.step = "prompt";
		else if (w.step === "deha") w.step = "prompt";
		else if (w.step === "prompt") {
			w.promptSel = null;
			w.step = w.mode === "i2i" || w.stylist ? "drop" : "mode";
		}
		else if (w.step === "drop") w.step = "mode";
		else if (w.step === "mode") w.step = "model";
		else effects.push({ type: "close" });
		effects.push({ type: "render" });
		return { state: w, effects };
	}
	if (w.step === "model") {
		if (key === "\x1b[A") w.sel = Math.max(0, w.sel - 1);
		else if (key === "\x1b[B") w.sel = Math.min(5, w.sel + 1);
		else if (key >= "1" && key <= "6") {
			w.model = IMAGE_MODELS[Number(key) - 1]!;
			w.sel = 0;
			w.step = "mode";
		} else if (key === "\r") {
			w.model = IMAGE_MODELS[w.sel]!;
			w.sel = 0;
			w.step = "mode";
		}
		effects.push({ type: "render" });
		return { state: w, effects };
	}
	if (w.step === "mode") {
		if (key === "\x1b[A") w.sel = Math.max(0, w.sel - 1);
		else if (key === "\x1b[B") w.sel = Math.min(2, w.sel + 1);
		else if (key === "1") {
			w.stylist = false;
			w.mode = "t2i";
			w.sel = 0;
			w.step = "prompt";
		} else if (key === "2") {
			if (w.model === "nakata-pro") {
				w.error =
					"Nakata Pro image-to-image is not available yet. Pick text-to-image or another model.";
				w.errorReturn = "mode";
				w.step = "error";
			} else {
				w.stylist = false;
				w.mode = "i2i";
				w.sel = 0;
				w.step = "drop";
			}
		} else if (key === "3") {
			w.error = "AI Director is not available yet. Pick 1 or 2.";
			w.errorReturn = "mode";
			w.step = "error";
		} else if (key === "\r") {
			if (w.sel === 2) {
				w.error = "AI Director is not available yet. Pick 1 or 2.";
				w.errorReturn = "mode";
				w.step = "error";
			} else if (w.sel === 1 && w.model === "nakata-pro") {
				w.error =
					"Nakata Pro image-to-image is not available yet. Pick text-to-image or another model.";
				w.errorReturn = "mode";
				w.step = "error";
			} else {
				w.stylist = false;
				w.mode = w.sel === 0 ? "t2i" : "i2i";
				w.sel = 0;
				w.step = w.mode === "i2i" ? "drop" : "prompt";
			}
		}
		effects.push({ type: "render" });
		return { state: w, effects };
	}
	if (w.step === "drop") {
		// Chips live in w.paths (each paste appends immediately; typed text is
		// merged on Enter). dropInput is only the scratch line being typed.
		const clampSel = () => {
			if (w.paths.length === 0) w.dropSel = undefined;
			else if (w.dropSel !== undefined)
				w.dropSel = Math.max(0, Math.min(w.paths.length - 1, w.dropSel));
		};
		const removeChip = (i: number) => {
			if (i >= 0 && i < w.paths.length) w.paths.splice(i, 1);
			clampSel();
		};
		if (key === "\r") {
			if (w.dropInput.trim()) {
				w.paths = [...w.paths, ...parseDroppedPaths(w.dropInput)].slice(0, 16);
				w.dropInput = "";
			}
			if (w.paths.length === 0) {
				w.error = "Path not found, drag the images onto the terminal and try again.";
				w.errorReturn = "drop";
				w.step = "error";
			} else {
				w.dropSel = undefined;
				w.step = "prompt";
			}
		} else if (key === "\x1b[A") {
			if (w.paths.length > 0)
				w.dropSel = w.dropSel === undefined ? w.paths.length - 1 : Math.max(0, w.dropSel - 1);
		} else if (key === "\x1b[B") {
			if (w.paths.length > 0)
				w.dropSel = w.dropSel === undefined ? 0 : Math.min(w.paths.length - 1, w.dropSel + 1);
		} else if (key === "\x1b[3~") {
			removeChip(w.dropSel ?? w.paths.length - 1);
		} else if (key === "\x7f" || key === "\b") {
			if (w.dropInput.length > 0) {
				w.dropInput = w.dropInput.slice(0, prevGraphemeBoundary(w.dropInput, w.dropInput.length));
			} else {
				removeChip(w.dropSel ?? w.paths.length - 1);
			}
		} else if (key === "\x15") {
			if (w.dropInput.length > 0) w.dropInput = "";
			else w.paths = [];
			w.dropSel = undefined;
		} else if (/^[^\x00-\x1f\x7f]+$/u.test(key) && w.dropInput.length < MAX_DROP_INPUT) {
			w.dropInput = graphemeSafePrefix(w.dropInput + key, MAX_DROP_INPUT);
			w.dropSel = undefined;
		}
		effects.push({ type: "render" });
		return { state: w, effects };
	}
	if (w.step === "prompt") {
		if (key === "\t") {
			effects.push({ type: "assist" });
			return { state: w, effects };
		}
		if (key === "\r") {
			if (!w.prompt.trim()) {
				effects.push({ type: "render" });
				return { state: w, effects };
			}
			w.promptSel = null;
			if (w.stylist) {
				w.settingsRow = 0;
				w.step = "settings";
			} else {
				const r = enhancePrompt(w.prompt, w.model as StudioModel);
				if (r.changed) {
					w.deha = { enhanced: r.enhanced, added: r.added };
					w.dehaSel = 1;
					w.step = "deha";
				} else {
					w.settingsRow = 0;
					w.step = "settings";
				}
			}
			effects.push({ type: "render" });
			return { state: w, effects };
		}
		const sel = w.promptSel;
		if (sel) {
			const [a, b] = sel;
			const dropSel = () => {
				w.promptSel = null;
			};
			if (key === "\x1b[D") {
				w.promptCursor = a;
				dropSel();
				effects.push({ type: "render" });
				return { state: w, effects };
			}
			if (key === "\x1b[C") {
				w.promptCursor = b;
				dropSel();
				effects.push({ type: "render" });
				return { state: w, effects };
			}
			if (key === "\x1b[A" || key === "\x1b[B") {
				dropSel();
			} else if (key === "\x7f" || key === "\b" || key === "\x1b[3~") {
				w.prompt = w.prompt.slice(0, a) + w.prompt.slice(b);
				w.promptCursor = a;
				dropSel();
				effects.push({ type: "render" });
				return { state: w, effects };
			} else if (
				key !== "\t" &&
				/^[^\x00-\x1f\x7f]+$/u.test(key) &&
				!key.startsWith("\x1b")
			) {
				const room = MAX_PROMPT - (w.prompt.length - (b - a));
				if (room <= 0) {
					dropSel();
					effects.push({ type: "render" });
					return { state: w, effects };
				}
				const inserted = graphemeSafePrefix(key, room);
				w.prompt = w.prompt.slice(0, a) + inserted + w.prompt.slice(b);
				w.promptCursor = a + inserted.length;
				dropSel();
				effects.push({ type: "render" });
				return { state: w, effects };
			} else {
				dropSel();
			}
		}
		if (key === "\x1b[A") {
			const target = Math.max(0, w.promptCursor - 40);
			w.promptCursor = target === 0 ? 0 : prevGraphemeBoundary(w.prompt, target + 1);
		}
		else if (key === "\x1b[B") {
			const target = Math.min(w.prompt.length, w.promptCursor + 40);
			w.promptCursor = target >= w.prompt.length ? w.prompt.length : prevGraphemeBoundary(w.prompt, target + 1);
		}
		else if (key === "\x1b[D") w.promptCursor = prevGraphemeBoundary(w.prompt, w.promptCursor);
		else if (key === "\x1b[C") w.promptCursor = nextGraphemeBoundary(w.prompt, w.promptCursor);
		else if (key === "\x7f" || key === "\b") {
			if (w.promptCursor > 0) {
				const previous = prevGraphemeBoundary(w.prompt, w.promptCursor);
				w.prompt = w.prompt.slice(0, previous) + w.prompt.slice(w.promptCursor);
				w.promptCursor = previous;
			}
		} else if (/^[^\x00-\x1f\x7f]+$/u.test(key) && w.prompt.length < MAX_PROMPT) {
			const room = MAX_PROMPT - w.prompt.length;
			const inserted = graphemeSafePrefix(key, room);
			w.prompt = w.prompt.slice(0, w.promptCursor) + inserted + w.prompt.slice(w.promptCursor);
			w.promptCursor += inserted.length;
		}
		effects.push({ type: "render" });
		return { state: w, effects };
	}
	if (w.step === "deha") {
		if (key === "\x1b[A") w.dehaSel = 0;
		else if (key === "\x1b[B") w.dehaSel = 1;
		else if (key === "1") {
			w.settingsRow = 0;
			w.step = "settings";
		} else if (key === "2") {
			if (w.deha) {
				w.prompt = w.deha.enhanced;
				w.promptCursor = w.deha.enhanced.length;
			}
			w.settingsRow = 0;
			w.step = "settings";
		} else if (key === "\r") {
			if (w.dehaSel === 1 && w.deha) {
				w.prompt = w.deha.enhanced;
				w.promptCursor = w.deha.enhanced.length;
			}
			w.settingsRow = 0;
			w.step = "settings";
		}
		effects.push({ type: "render" });
		return { state: w, effects };
	}
	if (w.step === "settings") {
		const rowStep = w.stylist ? 2 : 1;
		if (key === "\x1b[A") w.settingsRow = Math.max(0, w.settingsRow - rowStep);
		else if (key === "\x1b[B") w.settingsRow = Math.min(2, w.settingsRow + rowStep);
		else if (key === "\x1b[D" || key === "\x1b[C") {
			const dir = key === "\x1b[C" ? 1 : -1;
			if (w.settingsRow === 0) {
				const i = IMAGE_ASPECTS.indexOf(w.aspect);
				w.aspect = IMAGE_ASPECTS[(i + dir + 4) % 4]!;
			} else if (w.settingsRow === 1 && !w.stylist) {
				const i = IMAGE_RESOLUTIONS.indexOf(w.resolution);
				w.resolution = IMAGE_RESOLUTIONS[(i + dir + 3) % 3]!;
			}
		} else if (key === "d") {
			w.saveDefault = !w.saveDefault;
		} else if (key === "\r") {
			if (w.settingsRow === 2) effects.push({ type: "generate" });
			else w.settingsRow = 2;
		}
		effects.push({ type: "render" });
		return { state: w, effects };
	}
	effects.push({ type: "render" });
	return { state: w, effects };
}
