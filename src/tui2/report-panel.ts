import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { copyFile, open, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import stripAnsi from "strip-ansi";
import type { ParsedKey, ParsedMouse } from "../termio/parse-keypress.ts";
import { ansiVisibleWidth, renderMarkdown } from "./markdown.ts";
import { paint, paintBold, RESET } from "./shared/paint.ts";
import type { Theme } from "./shared/theme.ts";
import { wrapLine } from "./shared/wrap-line.ts";
import { fitAnsi, truncateAnsi } from "./view-chrome.ts";
import type { Viewport, ViewState } from "./view-state.ts";

import { detectTerminalImageProtocol } from "./terminal-image.ts";
import { createImagePlacement, decodePanelImage, type PanelImage } from "./report-image.ts";

const execute = promisify(execFile);
const allowed = /\.(?:md|markdown|txt|log|json|html?|pdf|png|jpe?g|webp|gif|csv)$/i;
const image = /\.(?:png|jpe?g|webp|gif)$/i;
const clean = (s: string) => stripAnsi(s).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "").replace(/\t/g, "    ");
const inside = (root: string, path: string) => {
	const part = relative(root, path);
	return part !== ".." && !part.startsWith("../") && !isAbsolute(part);
};
const reports = () => join(homedir(), ".nakata/evals/results");
async function latestReport() {
	const root = await realpath(reports());
	const dirs = await readdir(root, { withFileTypes: true });
	let latest: { path: string; at: number } | undefined;
	for (const dir of dirs) {
		if (!dir.isDirectory()) continue;
		const path = join(root, dir.name, "SONUC.md");
		try {
			const info = await stat(path);
			if (info.isFile() && (!latest || info.mtimeMs > latest.at) && await realpath(path) === path)
				latest = { path, at: info.mtimeMs };
		} catch { /* Unfinished run. */ }
	}
	if (!latest) throw Error("Benchmark raporu bulunamadı · /preview <dosya>");
	return latest.path;
}

export async function previewPath(input: string, cwd: string, clicked: boolean) {
	const raw = input.replace(/^"(.*)"$/, "$1");
	const file = raw.startsWith("file://") ? fileURLToPath(raw) : raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw;
	if (!allowed.test(file) || /[\x00-\x1f]/.test(file)) throw Error("Desteklenmeyen dosya biçimi");
	const path = await realpath(resolve(cwd, file));
	if (!allowed.test(path)) throw Error("Desteklenmeyen dosya biçimi");
	if (clicked && !(inside(reports(), path) && basename(path) === "SONUC.md") && !inside(await realpath(cwd), path))
		throw Error("Proje dışındaki dosyalar için /preview ve tam yolu yaz");
	return path;
}

async function readDocument(path: string) {
	const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const info = await file.stat();
		if (!info.isFile()) throw Error("Normal dosya seç");
		const stamp = `${info.mtimeMs}/${info.size}/${info.ino}`;
		const binary = image.test(path) || /\.pdf$/i.test(path);
		if (info.size > (binary ? 16 : 1) * 1024 * 1024) throw Error("Önizleme sınırı aşıldı");
		let text: string;
		if (binary) {
			const picture = image.test(path);
			if (picture && detectTerminalImageProtocol() === "kitty") {
				try {
					const bitmap = await decodePanelImage(await file.readFile());
					return { text: "", stamp, bitmap };
				} catch { /* Keep the symbol renderer for unsupported images or missing converters. */ }
			}
			const cmd = picture ? "chafa" : "pdftotext";
			const args = picture ? ["--probe=off", "-f", "symbols", "-c", "256", "--animate", "off", "-s", "44x30", path] :
				["-layout", "-f", "1", "-l", "30", path, "-"];
			const { stdout } = await execute(cmd, args, { encoding: "utf8", timeout: 5000, maxBuffer: 1024 * 1024 });
			text = picture ? stdout.split(/(\x1b\[[0-9;]*m)/).map(s => /^\x1b\[[0-9;]*m$/.test(s) ? s : clean(s)).join("") :
				`PDF · ilk 30 sayfa\n\n${clean(stdout).trim() || "Metin katmanı yok."}`;
		} else {
			text = clean(await file.readFile("utf8"));
		}
		return { text, stamp, bitmap: undefined };
	} finally { await file.close(); }
}

export function chartTable(text: string) {
	const rows = text.split("\n").filter(line => /^\s*\|.*\|\s*$/.test(line))
		.map(line => line.trim().slice(1, -1).split("|").map(cell => cell.trim()));
	const [head, rule] = rows;
	if (!head || !rule || !rule.every(cell => /^:?-+:?$/.test(cell))) return;
	const values = rows.slice(2).filter(r => r.length === head.length);
	if (head.length > 50 || values.length > 2000) return;
	const columns = head.map((label, i) => ({ label, i })).filter(({ i }) =>
		i > 0 && values.length > 0 && values.every(r => /^\d+(?:[.,]\d+)?%?$/.test(r[i])));
	if (!columns.length) return;
	return { head, columns, values };
}

type Tab = {
	path: string; text: string; stamp: string; offset: number; bitmap?: PanelImage;
	mode: "preview" | "source" | "chart"; column: number;
	cache?: { width: number; theme: Theme; lines: string[] };
};
function rowsFor(tab: Tab, width: number, theme: Theme) {
	if (tab.cache?.width === width && tab.cache.theme === theme) return tab.cache.lines;
	const table = tab.mode === "chart" && chartTable(tab.text);
	let lines: string[];
	if (table) {
		const { columns, values } = table;
		const column = columns[tab.column % columns.length];
		const numbers = values.map(r => Number(r[column.i].replace("%", "").replace(",", ".")));
		const max = Math.max(1, ...numbers);
		const labels = values.map(row => row.filter((_, i) => !columns.some(c => c.i === i)).join(" "));
		const w = Math.min(Math.floor(width / 2), labels.reduce((max, label) => Math.max(max, ansiVisibleWidth(label)), 0));
		lines = [paintBold(column.label, theme.header), paint("‹ ›  Ölçüt seç", theme.system), ""];
		for (const [i, label] of labels.entries()) {
			const value = values[i][column.i];
			const n = Math.round((width - w - 10) * numbers[i] / max);
			lines.push(`${fitAnsi(label, w)} ${paint("█".repeat(Math.max(0, n)), theme.header)} ${value}`);
		}
	} else if (tab.mode === "source" || image.test(tab.path)) {
		lines = tab.text.split("\n");
	} else {
		let body = tab.text;
		if (/\.html?$/i.test(tab.path)) body = body.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
			.replace(/<\/?(?:p|h[1-6]|div|br|tr|li)\b[^>]*>/gi, "\n").replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/\n{3,}/g, "\n\n");
		if (/\.json$/i.test(tab.path)) {
			try { body = JSON.stringify(JSON.parse(body), null, 2); } catch { /* Keep malformed JSON readable. */ }
		}
		lines = /\.(md|markdown)$/i.test(tab.path) ? renderMarkdown(body, theme, width) : body.split("\n");
	}
	const wrapped = lines.flatMap(line => ansiVisibleWidth(line) > width ? wrapLine(line, width) : [line]);
	tab.cache = { width, theme, lines: wrapped };
	return wrapped;
}

export function createReportPanel(cwd: () => string, refresh: () => void, notice: (text: string) => void) {
	const tabs: Tab[] = [];
	const placement = createImagePlacement();
	let overlayForFrame = placement.clear;
	let panelWidth = 0;
	let narrowHidden = false;
	const controls: { first: number; last: number; action: string }[] = [];
	let active = 0, boundary = Infinity, page = 1, max = 0, serial = 0;
	let focused = false, expanded = false, polling = false;
	let timer: ReturnType<typeof setInterval> | undefined;
	let press: ParsedMouse | undefined;
	let session: string | undefined;
	const current = () => tabs[active];
	const fail = (error: unknown) => notice(clean(error instanceof Error ? error.message : String(error)).slice(0, 160));
	function dispose() {
		serial++;
		clearInterval(timer);
		timer = undefined;
		tabs.length = 0;
		active = 0;
		focused = expanded = false;
		boundary = Infinity;
	}
	function change(step: number) {
		active = (active + step + tabs.length) % tabs.length;
		refresh();
	}
	function close() {
		serial++;
		tabs.splice(active, 1);
		if (!tabs.length) dispose();
		else active = Math.min(active, tabs.length - 1);
		refresh();
	}
	async function update() {
		const tab = current();
		if (!tab || polling) return;
		polling = true;
		try {
			const info = await stat(tab.path);
			if (tab.stamp === `${info.mtimeMs}/${info.size}/${info.ino}`) return;
			const data = await readDocument(tab.path);
			if (tab !== current()) return;
			Object.assign(tab, data, { cache: undefined });
			refresh();
		} catch (err) {
			if (tab === current() && tab.stamp !== "missing") {
				tab.stamp = "missing";
				tab.bitmap = undefined;
				fail(err);
				refresh();
			}
		} finally { polling = false; }
	}
	async function show(input: string, clicked = false, mode?: Tab["mode"]): Promise<string | undefined> {
		const ticket = ++serial;
		try {
			const path = await previewPath(input === "benchmark" ? await latestReport() : input, cwd(), clicked);
			const data = await readDocument(path);
			if (ticket !== serial) return undefined;
			let index = tabs.findIndex(t => t.path === path);
			const nextMode: Tab["mode"] = mode ?? "preview";
			if (index < 0) {
				if (tabs.length >= 6) tabs.shift();
				index = tabs.push({ path, ...data, offset: 0, mode: nextMode, column: 0 }) - 1;
			} else Object.assign(tabs[index], data, { mode: mode ?? tabs[index].mode, cache: undefined });
			active = index;
			focused = expanded = narrowHidden = false;
			timer ??= setInterval(() => void update(), 1200);
			timer.unref();
			refresh();
			return path;
		} catch (err) {
			if (ticket === serial) fail(err);
			throw err;
		}
	}
	function command(text: string) {
		if (!/^\/preview(?:\s|$)/i.test(text.trim())) return false;
		const arg = text.trim().slice(8).trim();
		if (arg === "close") { dispose(); refresh(); }
		else if (arg.startsWith("export ")) {
			const target = resolve(cwd(), arg.slice(7).trim());
			const tab = current();
			if (!tab || extname(target) !== extname(tab.path)) notice("Açık dosyayla aynı uzantıyı kullan");
			else void copyFile(tab.path, target, constants.COPYFILE_EXCL).then(() => notice(`Kaydedildi · ${clean(basename(target))}`), fail);
		} else if (!arg && current()) { narrowHidden = false; refresh(); }
		else void show(arg || "benchmark").catch(() => {});
		return true;
	}
	function key(k: ParsedKey) {
		const tab = current();
		if (!tab || k.eventType === "release") return false;
		// Wheel events are navigation keys with coordinates in the SGR sequence.
		if (!k.isPasted && (k.name === "wheelup" || k.name === "wheeldown")) {
			const col = /^\x1b\[<\d+;(\d+);\d+[Mm]$/.exec(k.sequence ?? "")?.[1];
			if (col ? Number(col) <= boundary : !focused) return false;
			tab.offset += k.name === "wheelup" ? -3 : 3;
			refresh();
			return true;
		}
		if (k.name === "f6" && !k.isPasted) {
			focused = !focused;
			narrowHidden = !focused;
			expanded = false;
			refresh();
			return true;
		}
		if (!focused && boundary === 0) {
			if (k.name === "escape") { close(); return true; }
			if (!k.isPasted && ["up", "down", "pageup", "pagedown", "home", "end"].includes(k.name ?? ""))
				return action(k.name!);
			expanded = false;
			narrowHidden = true;
			refresh();
		}
		if (k.isPasted || k.ctrl || k.meta || !focused) return false;
		if (k.sequence === "/") {
			focused = expanded = false;
			refresh();
			return false;
		}
		return action(k.name ?? "", k.shift);
	}
	function action(name: string, shift = false) {
		const tab = current();
		if (!tab) return false;
		switch (name) {
			case "back": expanded = focused = false; narrowHidden = true; break;
			case "escape": case "q": close(); return true;
			case "tab": change(shift ? -1 : 1); return true;
			case "e":
				if (process.platform === "darwin" && !image.test(tab.path) && !/\.pdf$/i.test(tab.path)) {
					void execute("/usr/bin/open", ["-t", tab.path], { timeout: 5000 }).catch(fail);
				} else notice("Metin düzenleme macOS üzerinde kullanılabilir");
				return true;
			case "f": expanded = !expanded; break;
			case "up": case "k": tab.offset--; break;
			case "down": case "j": tab.offset++; break;
			case "pageup": tab.offset -= page; break;
			case "pagedown": tab.offset += page; break;
			case "home": tab.offset = 0; break;
			case "end": tab.offset = max; break;
			case "s":
				if (image.test(tab.path) || /\.pdf$/i.test(tab.path)) return true;
				tab.mode = tab.mode === "source" ? "preview" : "source"; tab.cache = undefined; tab.offset = 0; break;
			case "g": {
				const table = chartTable(tab.text);
				if (!table) { notice("Grafik için sayısal Markdown tablosu gerekli"); return true; }
				tab.mode = tab.mode === "chart" ? "preview" : "chart";
				tab.column = table.columns.length - 1;
				tab.offset = 0;
				tab.cache = undefined;
				break;
			}
			case "left": case "right": {
				const delta = name === "left" ? -1 : 1;
				const table = tab.mode === "chart" && chartTable(tab.text);
				if (!table) { change(delta); return true; }
				tab.column = (tab.column + delta + table.columns.length) % table.columns.length;
				tab.cache = undefined;
				break;
			}
			default: return true;
		}
		refresh();
		return true;
	}

	const assistantLines = new Map<number, { content: string; rendered?: { lines: string[]; index: number } }>();
	function draw(state: ViewState, view: Viewport, render: (state: ViewState, v: Viewport) => string[], overlay: boolean, id: string) {
		if (session !== undefined && id !== session) dispose();
		session = id;
		assistantLines.clear();
		overlayForFrame = placement.clear;
		view = { ...view, onAssistantLine: (row, content, rendered) => { assistantLines.set(row, { content, rendered }); } };
		const { width, height, theme } = view;
		const tab = current();
		const narrow = width < 80;
		const full = expanded || narrow;
		controls.length = 0;
		boundary = Infinity;
		if (!tab || overlay || (narrow && narrowHidden && !expanded) || height < 7 || width < 24) return render(state, view);
		const left = full ? 0 : Math.floor(width * 0.55);
		boundary = left;
		panelWidth = width - left;
		const chat = left ? render(state, { ...view, width: left }) : [];
		const w = width - left - 3;
		const body = rowsFor(tab, w, theme);
		page = height - 4;
		const bitmap = tab.bitmap;
		if (bitmap) overlayForFrame = () => placement.place(bitmap, left, w, height - 4);
		max = Math.max(0, body.length - page);
		tab.offset = Math.max(0, Math.min(tab.offset, max));
		const badge = tab.stamp === "missing" ? "ESKİ" : tab.mode === "chart" ? "GRAFİK" : tab.mode === "source" ? "KAYNAK" : "ÖNİZLEME";
		const title = `${paintBold(badge, theme.header)}  ${paint(`${active + 1}/${tabs.length}`, theme.system)}  ${clean(basename(tab.path))}`;
		let foot = "";
		const button = (label: string, action: string) => {
			const start = ansiVisibleWidth(foot);
			const text = `[${label}]`;
			const end = start + ansiVisibleWidth(text);
			if (end > w) return;
			controls.push({ first: left + 3 + start, last: left + 2 + end, action });
			foot += `${text} `;
		};
		if (full) button("Sohbet", "back");
		if (tab.mode === "chart") {
			button("‹", "left");
			button("›", "right");
			button("Rapor", "g");
		} else if (/\.(?:md|markdown)$/i.test(tab.path)) button("Grafik", "g");
		if (!full) button("Tam", "f");
		if (!image.test(tab.path) && !/\.pdf$/i.test(tab.path)) {
			button(tab.mode === "source" ? "Rapor" : "Kaynak", "s");
			if (process.platform === "darwin") button("Düzenle", "e");
		}
		if (tabs.length > 1) button("Sekme", "tab");
		const percent = Math.round(100 * (tab.offset + page) / Math.max(page, body.length));
		const rule = paint("─".repeat(w), theme.system);
		const panel = [`${fitAnsi(title, w - 3)}  ×`, rule, ...body.slice(tab.offset, tab.offset + page)];
		while (panel.length < height - 2) panel.push("");
		panel.push(paint(`${(focused ? "F6 sohbet · " : "") + percent}%   ${tab.stamp === "missing" ? "Güncelleme durdu" : "● Canlı"}`, theme.system), paint(foot, theme.header));
		const divider = paint("│", focused ? theme.header : theme.system);
		return panel.map((line, i) => `${fitAnsi(chat[i] ?? "", left) + RESET + divider} ${truncateAnsi(line, w)}${RESET}`);
	}

	function mouse(m: ParsedMouse, lines: string[], range: {first: number; last: number} | null) {
		if (m.col > boundary && current()) {
			press = undefined;
			if (m.action === "press" && (m.button === 0 || (m.button & 64))) {
				if (m.button & 64) current().offset += m.button & 1 ? 3 : -3;
				else if (m.button === 0) {
					focused = false;
					const hit = m.row === page + 4 && controls.find(c => m.col >= c.first && m.col <= c.last);
					if (hit) action(hit.action);
					else if (m.row === 1 && m.col >= boundary + panelWidth - 1) close();
					else if (m.row === 1 && tabs.length > 1) change(1);
				}
				refresh();
			}
			return true;
		}
		if (m.button !== 0) { press = undefined; return false; }
		if (m.action === "press") {
			press = m;
			if (focused) { focused = false; refresh(); }
			return false;
		}
		const start = press;
		press = undefined;
		if (!start || start.row !== m.row || start.col !== m.col || !range || m.row < range.first || m.row > range.last) return false;
		const line = stripAnsi(lines[m.row - 1] ?? "");
		if (!line.trim()) return false;
		const hit = assistantLines.get(m.row);
		if (!hit) return false;
		const { content: source, rendered } = hit;
		const matches = Array.from(source.matchAll(/\[([^\]\n]+)\]\(([^)\n]+)\)|(?:file:\/\/|\/|\.\/)[^\s)]+/g));
		const local = (path: string) => allowed.test(path) && (!/^[a-z]+:\/\//i.test(path) || path.startsWith("file://"));
		// TUI3 hides URLs. Resolve the clicked underline once, including off-screen occurrences.
		if (rendered) {
			const counts = new Map<string, number>();
			for (let i = 0; i <= rendered.index; i++) {
				const raw = rendered.lines[i] ?? "";
				for (const span of raw.matchAll(/\x1b\[4m(.*?)\x1b\[24m/g)) {
					const label = stripAnsi(span[1]!);
					const ordinal = counts.get(label) ?? 0;
					counts.set(label, ordinal + 1);
					if (i !== rendered.index) continue;
					const pos = ansiVisibleWidth(raw.slice(0, span.index));
					if (m.col <= pos || m.col > pos + ansiVisibleWidth(label)) continue;
					const path = matches.filter(other => other[1] === label)[ordinal]?.[2];
					if (path && local(path)) void show(path, true).catch(() => {});
					if (path) return false;
				}
			}
		}
		for (const match of matches) {
			const path = match[2] ?? match[0];
			if (!local(path) || (rendered && match[1])) continue;
			const token = match[1] ? `${match[1]} (${path})` : path;
			for (let at = line.indexOf(token); at >= 0; at = line.indexOf(token, at + token.length)) {
				const pos = ansiVisibleWidth(line.slice(0, at));
				if (m.col > pos && m.col <= pos + ansiVisibleWidth(token)) {
					void show(path, true).catch(() => {});
					return false;
				}
			}
		}
		return false;
	}
	return { draw, key, mouse, command, show, dispose, update, overlay: () => overlayForFrame, clearImage: placement.clear };
}
