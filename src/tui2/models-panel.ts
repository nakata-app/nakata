/**
 * Full-screen Models panel (bare /models): Catalog + local Ollama tabs.
 *
 * Tab/focus contract mirrors insights-panel.ts (`tab` + `focus: "tabs" |
 * "content"`). The Catalog tab DELEGATES its row rendering to
 * renderModelPicker so the two model surfaces never drift apart — one source
 * of picker row UX (search, key dot, vision badge, detail preview).
 * Presentation only: overlay-keys.ts routes ordinary keys, submit-handler.ts
 * owns Enter, entry.ts owns Esc/arrows and the fetch closures.
 */

import { modelCatalogDisplayName } from "../provider/index.ts";
import type { OllamaTagModel } from "../provider/ollama-tags.ts";
import { paint, paintBold } from "./shared/paint.ts";
import type { Theme } from "./shared/theme.ts";
import { paintSelected } from "./view-chrome.ts";
import { PICKER_ACCENT, renderModelPicker } from "./view-panels.ts";
import type { ModelPickerView } from "./view-state.ts";

export type ModelPanelTab = "catalog" | "ollama";

export interface ModelPanelPullState {
	model: string;
	status: string;
	error?: boolean;
	done?: boolean;
}

export interface ModelPanelView {
	tab: ModelPanelTab;
	focus: "tabs" | "content";
	current: string;
	/** Catalog tab (same fields/semantics as ModelPickerView). */
	catalog: string[];
	catalogQuery: string;
	catalogSelected: number;
	/** Live "t" ping preview for the selected catalog model. Stale-guarded by
	 *  `testFor` under the exact same contract as ModelPickerView.test. */
	test?: string;
	testFor?: string;
	/** Ollama tab: live /api/tags snapshot. */
	ollamaStatus: "checking" | "up" | "down";
	ollamaBase: string;
	ollamaModels: OllamaTagModel[];
	ollamaSelected: number;
	ollamaQuery: string;
	/** True while the user is typing a model id to pull (Enter starts it). */
	pullPrompt: boolean;
	pullInput: string;
	pullState: ModelPanelPullState | null;
}

export const MODEL_PANEL_TABS: ModelPanelTab[] = ["catalog", "ollama"];

const MODEL_PANEL_TAB_LABELS: Record<ModelPanelTab, string> = {
	catalog: "Catalog",
	ollama: "Ollama",
};

/** Filtered lists for both tabs. Key handlers and the renderer both resolve
 *  selection through this so an index can never point into a different list
 *  than the one being rendered. */
export function modelPanelFilteredList(p: ModelPanelView): {
	catalog: string[];
	ollama: OllamaTagModel[];
} {
	const cq = p.catalogQuery.trim().toLowerCase();
	const catalog = cq
		? p.catalog.filter((id) =>
				`${id} ${modelCatalogDisplayName(id)}`.toLowerCase().includes(cq),
			)
		: p.catalog;
	const oq = p.ollamaQuery.trim().toLowerCase();
	const ollama = oq
		? p.ollamaModels.filter((m) => m.name.toLowerCase().includes(oq))
		: p.ollamaModels;
	return { catalog, ollama };
}

export function modelPanelFormatSize(bytes: number): string {
	if (bytes >= 1_000_000_000) return `${(bytes / 1_000_000_000).toFixed(1)} GB`;
	if (bytes >= 1_000_000) return `${Math.round(bytes / 1_000_000)} MB`;
	if (bytes >= 1_000) return `${Math.round(bytes / 1_000)} KB`;
	return `${bytes} B`;
}

function isLocalBase(base: string): boolean {
	try {
		const u = new URL(base);
		return u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "::1";
	} catch {
		return false;
	}
}

/** Centered window for the flat local-model list. Unlike the catalog tab, the
 *  ollama rows carry no provider group headers, so a plain budget-sized slice
 *  around the selection is all the windowing it needs. */
function computeOllamaWindow(
	height: number | undefined,
	total: number,
	sel: number,
): { start: number; end: number } {
	if (total === 0) return { start: 0, end: 0 };
	const budget = Math.max(2, (height ?? 24) - 10);
	const visible = Math.max(2, Math.min(total, budget));
	const start = Math.max(0, Math.min(sel - Math.floor(visible / 2), total - visible));
	return { start, end: Math.min(total, start + visible) };
}

/** Render the full-screen Models panel. */
export function renderModelPanel(
	p: ModelPanelView,
	width: number,
	theme: Theme,
	height?: number,
): string[] {
	const out: string[] = [];
	out.push(paint("─".repeat(Math.max(20, Math.min(width - 2, 110))), theme.system));
	const tabLine = MODEL_PANEL_TABS.map((name) => {
		const title = MODEL_PANEL_TAB_LABELS[name];
		if (name === p.tab) {
			const pill = p.focus === "tabs" ? `[ ● ${title} ]` : `  ● ${title}  `;
			return paintBold(pill, theme.header);
		}
		return paint(`  ${title}  `, theme.system);
	}).join(" ");
	out.push(tabLine);
	out.push("");
	if (p.tab === "catalog") {
		// Zero-drift delegation: the catalog tab IS the model picker (same
		// search, key dot, vision badge, detail preview) — only the selection
		// source differs (panel fields instead of a picker-local object).
		const picker: ModelPickerView = {
			models: p.catalog,
			current: p.current,
			query: p.catalogQuery,
			selected: p.catalogSelected,
			test: p.test,
			testFor: p.testFor,
		};
		out.push(...renderModelPicker(picker, width, theme, height));
		return out;
	}
	// Ollama tab.
	const local = isLocalBase(p.ollamaBase);
	if (p.ollamaStatus === "up") {
		out.push(
			paint(
				`Ollama  ● up — ${p.ollamaBase} · ${p.ollamaModels.length} model${p.ollamaModels.length === 1 ? "" : "s"}`,
				theme.toolOk,
			),
		);
	} else if (p.ollamaStatus === "checking") {
		out.push(paint(`Ollama  … ${p.ollamaBase}`, theme.system));
	} else {
		out.push(paint(`Ollama  ● down — ${p.ollamaBase}`, theme.toolError));
	}
	out.push(
		paint(
			local
				? "Selecting routes to the local daemon (no key needed)"
				: "Selecting routes to Ollama Cloud (set OLLAMA_BASE_URL for local)",
			theme.system,
		),
	);
	out.push("");
	const filtered = modelPanelFilteredList(p).ollama;
	const sel = Math.min(p.ollamaSelected, Math.max(0, filtered.length - 1));
	const searchLine = p.ollamaQuery
		? `${paint(`› ${p.ollamaQuery}`, theme.header)}${paint(`  ${filtered.length}/${p.ollamaModels.length}`, theme.system)}`
		: paint("› Type to search local models...", theme.system);
	out.push(searchLine);
	out.push("");
	if (p.ollamaStatus === "down") {
		out.push(paint("Daemon unreachable — start it with: ollama serve", theme.system));
	} else if (filtered.length === 0) {
		out.push(
			paint(
				p.ollamaQuery
					? `No local models match "${p.ollamaQuery}"`
					: "No models pulled yet — press p to pull one",
				theme.system,
			),
		);
	} else {
		const { start, end } = computeOllamaWindow(height, filtered.length, sel);
		if (start > 0) out.push(paint(`  ↑ ${start} more`, theme.system));
		for (let i = start; i < end; i++) {
			const m = filtered[i]!;
			const selected = i === sel;
			const isCurrent = `ollama/${m.name}` === p.current;
			const meta = modelPanelFormatSize(m.sizeBytes) +
				(m.quantization ? `  ·  ${m.quantization}` : "") +
				(m.family ? `  ·  ${m.family}` : "");
			const line = `${selected ? "  ❯ " : "    "}${m.name}${paint(`  ·  ${meta}`, theme.system)}${isCurrent ? paint("  ✓ current", theme.toolOk) : ""}`;
			out.push(paintSelected(line, selected, theme, PICKER_ACCENT));
		}
		if (end < filtered.length) out.push(paint(`  ↓ ${filtered.length - end} more`, theme.system));
	}
	out.push("");
	if (p.pullPrompt) {
		out.push(`${paint("Pull model › ", theme.prompt)}${paint(p.pullInput, theme.header)}${paint("_", theme.prompt)}`);
	} else if (p.pullState) {
		const s = p.pullState;
		if (s.error) out.push(paint(`✗ ${s.model} — ${s.status.replace(/^✗ /, "")}`, theme.toolError));
		else if (s.done) out.push(paint(`✓ ${s.model} — pulled`, theme.toolOk));
		else out.push(paint(`⠸ pulling ${s.model} — ${s.status}`, theme.header));
	}
	out.push(
		paint(
			"Tab tabs⇄list · ←/→ tab · ↑/↓ select · Enter apply · p pull · r refresh · Esc close",
			theme.system,
		),
	);
	return out;
}
