// Modal pickers & overlays: theme, model, effort, skill, wire peer,
// and reverse search.

import { detectProviderType, modelCatalogDisplayName, resolveProviderConfig } from "../provider/index.ts";
import { modelCacheQuote } from "../provider/custom-providers.ts";
import { modelSupportsVision } from "../provider/vision.ts";
import { ANIMATION_TICK_MS } from "./shared/animation-clock.ts";
import { paint, paintBold, RESET } from "./shared/paint.ts";
import {
	computePickerWindow,
	PICKER_DESCRIPTION_MIN_ROWS,
	providerDisplayName,
} from "./shared/picker-layout.ts";
import { colorToAnsi, getTheme, type Theme } from "./shared/theme.ts";
import { filteredThemeNames } from "./shared/theme-picker.ts";
import { wrapLine } from "./shared/wrap-line.ts";
import { paintSelected, renderBorderBox, truncateAnsi } from "./view-chrome.ts";
import { centerPickerWindow, wrapPlainWords } from "./view-panel-overlays.ts";
import type {
	EffortPickerView,
	ModelPickerView,
	SkillPickerView,
	ThemePickerView,
} from "./view-state.ts";

const EFFORT_ULTRA_COLOR = "rgb(255,140,0)";
export const PICKER_ACCENT = "rgb(112,142,170)";
const PICKER_MARKER_FG = "rgb(18,24,30)";
const ULTRA_WAVE = ["▁", "▃", "▅", "▇", "▅", "▃"];
const ULTRA_PULSE_BG = ["rgb(180,95,0)", "rgb(255,140,0)", "rgb(255,178,72)"];

function renderThemeSample(theme: Theme, width: number): string[] {
	const inner = Math.max(10, width - 4);
	const lines: string[] = [];
	lines.push(paintBold(`  ${theme.name}`, theme.header));
	lines.push(`${paint("  Nakata", theme.header)} ${paint("· terminal agent", theme.system)}`);
	lines.push("");
	lines.push(`${paint("  you", theme.user)}  ${paint("hello, what is 2+2?", theme.user)}`);
	lines.push("");
	lines.push(
		paint("  ✦ ", theme.toolOk) +
			paint("bash", theme.toolName ?? theme.toolOk) +
			paint("  echo $((2+2))", theme.system),
	);
	lines.push("");
	lines.push(paint("  Nakata", theme.header));
	lines.push(paint("  4", theme.assistant));
	lines.push("");
	lines.push(paint("  ➜ ", theme.prompt) + paint("_", theme.prompt));
	const wrapped = lines.flatMap((line) => wrapLine(line, inner));
	return renderBorderBox(wrapped, Math.max(4, width), theme, {
		indent: 1,
		borderColor: theme.question,
	});
}

/** Render the theme picker overlay (arrow-key list + live colour preview). */
export function renderThemePicker(
	p: ThemePickerView,
	width: number,
	theme: Theme,
	height?: number,
): string[] {
	const out: string[] = [];
	out.push(paintBold(`Theme · current: ${p.current}`, theme.question));
	out.push(paint("Pick a theme (Enter applies, Esc cancels; preview below):", theme.assistant));
	const filtered = filteredThemeNames(p);
	const { start, end, sel } = centerPickerWindow(
		filtered.length,
		p.selected,
		Math.max(4, (height ?? 20) - 12),
	);
	const searchLine = p.query
		? `${paint(`› ${p.query}`, theme.header)}${paint(`  ${filtered.length}/${p.names.length}`, theme.system)}`
		: paint("› Type to search themes...", theme.system);
	out.push(...renderBorderBox([searchLine], width, theme, { borderColor: PICKER_ACCENT }));
	out.push(
		paint(
			`↑/↓ move · type to search · Enter select · Esc ${p.query ? "clear search" : "cancel"}`,
			theme.system,
		),
	);
	if (filtered.length === 0) {
		out.push(paint(`No themes match "${p.query}"`, theme.system));
		return out;
	}
	if (start > 0) out.push(paint(`  ↑ ${start} more`, theme.system));
	for (let i = start; i < end; i++) {
		const name = filtered[i]!;
		const selected = i === sel;
		const line = `${selected ? "❯ " : "  "}${String(i + 1).padStart(2)}.  ${name}${name === p.current ? "  ·  (current)" : ""}`;
		out.push(paintSelected(line, selected, theme));
	}
	if (end < filtered.length) out.push(paint(`  ↓ ${filtered.length - end} more`, theme.system));
	const sample = renderThemeSample(getTheme(filtered[sel] ?? p.current), width);
	const remaining =
		height !== undefined && Number.isFinite(height)
			? Math.max(0, height - out.length)
			: sample.length;
	out.push(...sample.slice(0, remaining));
	return out;
}

export function renderModelPicker(
	p: ModelPickerView,
	width: number,
	theme: Theme,
	height?: number,
): string[] {
	const out: string[] = [];
	out.push(paintBold("Select model", theme.question));
	if (height === undefined || height >= PICKER_DESCRIPTION_MIN_ROWS) {
		out.push(
			paint(
				"Switches this session and sets the default for new sessions; other open sessions are unaffected.",
				theme.system,
			),
		);
	}
	const q = p.query.trim().toLowerCase();
	const filtered = q
		? p.models.filter((id) => `${id} ${modelCatalogDisplayName(id)}`.toLowerCase().includes(q))
		: p.models;
	const sel = Math.min(p.selected, Math.max(0, filtered.length - 1));
	const { start, end } = computePickerWindow(height, filtered, sel, width);
	out.push("");
	const searchLine = p.query
		? `${paint(`› ${p.query}`, theme.header)}${paint(`  ${filtered.length}/${p.models.length}`, theme.system)}`
		: paint("› Type to search models...", theme.system);
	out.push(...renderBorderBox([searchLine], width, theme, { borderColor: PICKER_ACCENT }));
	out.push("");
	out.push(
		paint(
			`↑/↓ move · type to search · Enter select · Esc ${p.query ? "clear search" : "cancel"}`,
			theme.system,
		),
	);
	if (filtered.length === 0) {
		out.push(paint(`No models match "${p.query}"`, theme.system));
		return out;
	}
	if (start > 0) out.push(paint(`  ↑ ${start} more`, theme.system));
	for (let i = start; i < end; i++) {
		const id = filtered[i]!;
		const type = detectProviderType(id);
		const prevType = i > 0 ? detectProviderType(filtered[i - 1]!) : null;
		if (type !== prevType || i === start) {
			out.push(paintBold(providerDisplayName(id), theme.header));
		}
		const selected = i === sel;
		const isCurrent = id === p.current;
		const cfg = resolveProviderConfig(id);
		const hasKey = Boolean(cfg.apiKey);
		const keyDot = hasKey ? paint("●", "ansi:green") : paint("○", theme.system);
		const noKeyNote = hasKey ? "" : paint(" (no key)", theme.system);
		const visionBadge = modelSupportsVision(id)
			? paint(" 👁", theme.toolTarget ?? theme.system)
			: "";
		const quote = modelCacheQuote(id);
		const star = quote && quote.read === quote.minimum ? paintBold("★ ", "ansi:yellow") : "";
		const line = `${selected ? "  ❯ " : "    "}${keyDot} ${star}${modelCatalogDisplayName(id)}${visionBadge}${isCurrent ? paint(" ✓ current", theme.toolOk) : ""}${noKeyNote}`;
		out.push(paintSelected(line, selected, theme, PICKER_ACCENT, PICKER_MARKER_FG));
	}
	if (end < filtered.length) out.push(paint(`  ↓ ${filtered.length - end} more`, theme.system));
	const selectedId = filtered[sel] ?? p.current;
	const cfg = resolveProviderConfig(selectedId);
	const hasKey = Boolean(cfg.apiKey);
	const selectedVision = modelSupportsVision(selectedId);
	const quote = modelCacheQuote(selectedId);
	const price = quote
		? `${quote.read === quote.minimum ? "★ Lowest " : ""}cache read $${Number(quote.read.toPrecision(8))}/M · ${quote.date}`
		: providerDisplayName(selectedId);
	const detailLines = [
		paintBold(`  ${modelCatalogDisplayName(selectedId)}`, theme.header),
		paint(`  ${price}`, theme.system),
		paint(
			`  ${hasKey ? "● key configured" : "○ no key"}${selectedId === p.current ? "   ✓ current" : ""}`,
			hasKey ? "ansi:green" : theme.toolError,
		),
		paint(
			`  ${selectedVision ? "👁 vision-capable (reads images directly)" : "○ text-only (images captioned by a vision fallback)"}`,
			selectedVision ? (theme.toolTarget ?? theme.system) : theme.system,
		),
		paint("  t (when search empty) = live test · Enter select · Esc cancel", theme.system),
	];
	if (p.test && (p.testFor === undefined || p.testFor === selectedId)) {
		detailLines.push("");
		detailLines.push(
			...p.test
				.split("\n")
				.flatMap((line) => wrapLine(paint(line, theme.assistant), Math.max(10, width - 8))),
		);
	}
	out.push(
		...renderBorderBox(detailLines, Math.max(4, width), theme, {
			indent: 1,
			borderColor: PICKER_ACCENT,
		}),
	);
	return out;
}

export interface WirePickerLayout {
	lines: string[];
	peerRows: Array<{ offset: number; id: string; hostname: string; target: string }>;
}

/** Build the wire peer picker overlay together with 0-based row offsets for click hit-testing. */
export function buildWirePickerLayout(
	p: { peers: Array<{ id: string; hostname: string; client?: string; live: string }>; selected: number },
	width: number,
	theme: Theme,
): WirePickerLayout {
	const out: string[] = [];
	const peerRows: WirePickerLayout["peerRows"] = [];
	out.push(paintBold("Wire · send message", theme.question));
	out.push(paint("Live sessions. Click or press Enter to message.", theme.system));
	if (p.peers.length === 0) {
		out.push(paint("No live peers. Try /wire discover.", theme.system));
		return { lines: out, peerRows };
	}
	const { start, end, sel } = centerPickerWindow(
		p.peers.length,
		p.selected,
		Math.max(4, Math.min(12, width > 0 ? Math.floor(width / 2) : 12)),
	);
	out.push(paint("↑/↓ move · click or Enter select · Esc cancel", theme.system));
	if (start > 0) out.push(paint(`  ↑ ${start} more`, theme.system));
	for (let i = start; i < end; i++) {
		const peer = p.peers[i]!;
		const selected = i === sel;
		const name = peer.hostname || `peer:${peer.id.slice(0, 6)}`;
		const live = peer.live || "idle";
		const liveTag = live.startsWith("tool:") ? live.slice(5) : live === "thinking" ? "thinking" : "idle";
		const line = `${selected ? "  ❯ " : "    "}${name}  [${peer.client || "wire"}]  ${liveTag}`;
		peerRows.push({
			offset: out.length,
			id: peer.id,
			hostname: peer.hostname,
			target: peer.hostname || peer.id,
		});
		out.push(paintSelected(line, selected, theme));
	}
	if (end < p.peers.length) out.push(paint(`  ↓ ${p.peers.length - end} more`, theme.system));
	return { lines: out, peerRows };
}

export function renderWirePicker(
	p: { peers: Array<{ id: string; hostname: string; client?: string; live: string }>; selected: number },
	width: number,
	theme: Theme,
): string[] {
	return buildWirePickerLayout(p, width, theme).lines;
}

/** Render the Ctrl+R reverse-i-search overlay: query line + match list. */
export function renderReverseSearch(
	p: { query: string; results: string[]; selected: number },
	width: number,
	theme: Theme,
): string[] {
	const out: string[] = [];
	out.push(paintBold("Reverse search (Ctrl+R)", theme.question));
	const { start, end, sel } = centerPickerWindow(
		p.results.length,
		p.selected,
		Math.max(4, width - 8),
	);
	const queryLine = p.query
		? `${paint(`› ${p.query}`, theme.header)}${paint(`  ${p.results.length} match${p.results.length === 1 ? "" : "es"}`, theme.system)}`
		: paint("› Type to search history...", theme.system);
	out.push(...renderBorderBox([queryLine], width, theme, { borderColor: theme.system }));
	out.push(paint("↑/↓ move · Enter use · Esc close", theme.system));
	if (p.results.length === 0) {
		out.push(paint(`No history entries match "${p.query}"`, theme.system));
		return out;
	}
	if (start > 0) out.push(paint(`  ↑ ${start} more`, theme.system));
	for (let i = start; i < end; i++) {
		const line = `${i === sel ? "❯ " : "  "}${p.results[i] ?? ""}`;
		out.push(paintSelected(truncateAnsi(line, Math.max(4, width - 2)), i === sel, theme));
	}
	if (end < p.results.length) out.push(paint(`  ↓ ${p.results.length - end} more`, theme.system));
	return out;
}

/** Render the effort picker overlay (horizontal slider). */
export function renderEffortPicker(
	p: EffortPickerView,
	width: number,
	theme: Theme,
	animationTimeMs = 0,
): string[] {
	const out: string[] = [];
	out.push(paintBold("Effort", theme.question));
	const sel = Math.min(p.selected, Math.max(0, p.levels.length - 1));
	const isUltra = p.levels[sel] === "ultracode" || p.current === "ultracode";
	const accent = isUltra ? EFFORT_ULTRA_COLOR : theme.question;
	const legacyStepWidth = 9;
	const exactAxisWidth = "Faster ".length + p.levels.length * legacyStepWidth + " Smarter".length;
	const stepWidth =
		exactAxisWidth <= width
			? legacyStepWidth
			: Math.max(
					5,
					Math.floor((Math.max(20, width) - "Faster ".length - " Smarter".length) / p.levels.length),
				);
	const animationIndex = Math.floor(Math.max(0, animationTimeMs) / ANIMATION_TICK_MS);
	out.push("");
	let axis = "Faster ";
	for (let i = 0; i < p.levels.length; i++) {
		for (let j = 0; j < stepWidth; j++) {
			if (i === sel && j === Math.floor(stepWidth / 2)) {
				axis += isUltra && animationIndex % 2 === 1 ? "△" : "▲";
			} else if (i === p.levels.length - 1 && j === 0) {
				axis += "┆";
			} else if (isUltra) {
				axis += ULTRA_WAVE[(animationIndex + i * stepWidth + j) % ULTRA_WAVE.length];
			} else {
				axis += "─";
			}
		}
	}
	axis += " Smarter";
	out.push(...wrapLine(paint(axis, isUltra ? accent : theme.system), width));
	const labels = p.levels.map((level, i) => {
		const active = i === sel;
		const ultra = level === "ultracode";
		const color = active
			? ultra
				? accent
				: theme.header
			: ultra
				? EFFORT_ULTRA_COLOR
				: theme.assistant;
		const label = level.padStart(Math.floor((stepWidth + level.length) / 2)).padEnd(stepWidth);
		if (active && ultra) {
			const bg = colorToAnsi(ULTRA_PULSE_BG[animationIndex % ULTRA_PULSE_BG.length]!, true);
			return `\x1b[1m${bg}${label}${RESET}`;
		}
		return paint(label, color);
	});
	out.push(`${" ".repeat(7)}${labels.join("")}`);
	const ultraIndent = " ".repeat(7 + Math.max(0, p.levels.length - 1) * stepWidth);
	out.push(
		...wrapPlainWords(`${ultraIndent}xhigh + workflows`, width).map((row) =>
			paint(row, EFFORT_ULTRA_COLOR),
		),
	);
	out.push(paint("←/→ to adjust · Enter to confirm · Esc to cancel", theme.system));
	return out;
}

export function shouldAnimateEffortPicker(p: EffortPickerView | null | undefined): boolean {
	return Boolean(p && p.levels[p.selected] === "ultracode");
}

/** Render the skill picker overlay (arrow-key list). */
export function renderSkillPicker(
	p: SkillPickerView,
	width: number,
	theme: Theme,
	height = Number.POSITIVE_INFINITY,
): string[] {
	const header = [
		...wrapPlainWords("Skills · ↑/↓ to move, Enter to run, Esc to cancel", width).map((row) =>
			paintBold(row, theme.question),
		),
	];
	const nameW = Math.max(...p.skills.map((s) => s.name.length), 0);
	const entries = p.skills.map((s, i) => {
		const selected = i === p.selected;
		const line = `${selected ? "❯ " : "  "}${`/${s.name}`.padEnd(nameW + 2)}${s.description}`;
		return wrapPlainWords(line, width).map((row) => paintSelected(row, selected, theme));
	});
	if (!Number.isFinite(height)) return [...header, ...entries.flat()];

	const footer = paint("↑/↓ move · Enter to run · Esc cancel", theme.system);
	const rowBudget = Math.max(1, Math.floor(height) - header.length - 1);
	if (entries.length === 0) return [...header, paint("(no skills)", theme.system), footer].slice(0, height);

	const selected = Math.max(0, Math.min(p.selected, entries.length - 1));
	let start = selected;
	let end = selected + 1;
	const usedRows = () =>
		entries.slice(start, end).reduce((sum, rows) => sum + rows.length, 0) +
		(start > 0 ? 1 : 0) +
		(end < entries.length ? 1 : 0);
	let preferBefore = true;
	while (true) {
		const candidateStart = preferBefore && start > 0 ? start - 1 : start;
		const candidateEnd = !preferBefore && end < entries.length ? end + 1 : end;
		if (candidateStart === start && candidateEnd === end) {
			preferBefore = !preferBefore;
			const alternateStart = preferBefore && start > 0 ? start - 1 : start;
			const alternateEnd = !preferBefore && end < entries.length ? end + 1 : end;
			if (alternateStart === start && alternateEnd === end) break;
			continue;
		}
		const oldStart = start;
		const oldEnd = end;
		start = candidateStart;
		end = candidateEnd;
		if (usedRows() > rowBudget) {
			start = oldStart;
			end = oldEnd;
			preferBefore = !preferBefore;
			if (
				(start === 0 || entries[start - 1]!.length + usedRows() > rowBudget) &&
				(end === entries.length || entries[end]!.length + usedRows() > rowBudget)
			) {
				break;
			}
			continue;
		}
		preferBefore = !preferBefore;
	}

	const body: string[] = [];
	if (start > 0) body.push(paint(`  ↑ ${start} more`, theme.system));
	const remaining = Math.max(1, rowBudget - (start > 0 ? 1 : 0) - (end < entries.length ? 1 : 0));
	body.push(...entries.slice(start, end).flat().slice(0, remaining));
	if (end < entries.length) body.push(paint(`  ↓ ${entries.length - end} more`, theme.system));
	return [...header, ...body, footer].slice(0, Math.max(1, Math.floor(height)));
}
