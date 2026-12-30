// ANSI/VT escape renderer for the terminal pane (xterm.js-class: a streaming
// parser that turns PTY bytes into styled HTML without ever leaking a raw
// escape sequence into the visible output).
//
// Supported:
//   - SGR styling: 16/256/truecolor fg+bg, bold, dim, italic, underline,
//     reverse, strikethrough (blink/conceal are ignored — no CSS mapping)
//   - carriage return overwrite (progress-style `\r` rewrites the line),
//     backspace, tabs (8-column stops)
//   - erase in line (CSI K), erase in display (CSI J), cursor moves
//     (A/B/C/D/G/d, home H/f, save/restore s/u and ESC 7/8)
//   - OSC (ESC ] ... BEL/ST), charset selectors and unknown CSI/private
//     sequences are consumed and dropped so no control byte reaches the DOM
//
// Everything else is HTML-escaped as text. The parser is stateful across
// chunks: an escape split by a stream boundary is held until it completes.
// Lines cache their rendered HTML individually and track dirty rows so
// streaming appends and progress `\r` updates patch only changed lines.

const XTERM16 = [
	"#000000",
	"#cd3131",
	"#0dbc79",
	"#e5e510",
	"#2472c8",
	"#bc3fbc",
	"#11a8cd",
	"#e5e5e5",
	"#666666",
	"#f14c4c",
	"#23d18b",
	"#f5f543",
	"#3b8eea",
	"#d670d6",
	"#29b8db",
	"#ffffff",
];

/** Map an xterm color index (0-255) to a CSS color string. */
function ansiColor(n) {
	if (n < 16) return XTERM16[n];
	if (n < 232) {
		// 6x6x6 color cube.
		const v = n - 16;
		const ramp = [0, 95, 135, 175, 215, 255];
		const r = ramp[Math.floor(v / 36)];
		const g = ramp[Math.floor((v % 36) / 6)];
		const b = ramp[v % 6];
		return `rgb(${r},${g},${b})`;
	}
	// 24-step grayscale ramp.
	const g = 8 + (n - 232) * 10;
	return `rgb(${g},${g},${g})`;
}

function defaultStyle() {
	return {
		fg: null,
		bg: null,
		bold: false,
		dim: false,
		italic: false,
		underline: false,
		strike: false,
		reverse: false,
	};
}

function styleKey(st) {
	return `${st.fg ?? "-"}|${st.bg ?? "-"}|${st.bold ? 1 : 0}${st.dim ? 1 : 0}${
		st.italic ? 1 : 0
	}${st.underline ? 1 : 0}${st.strike ? 1 : 0}${st.reverse ? 1 : 0}`;
}

function styleOpenTag(st) {
	let fg = st.fg;
	let bg = st.bg;
	if (st.reverse) {
		const t = fg;
		fg = bg;
		bg = t;
	}
	const css = [];
	if (fg) css.push(`color:${fg}`);
	if (bg) css.push(`background:${bg}`);
	if (st.bold) css.push("font-weight:700");
	if (st.italic) css.push("font-style:italic");
	if (st.dim) css.push("opacity:0.6");
	const deco = [];
	if (st.underline) deco.push("underline");
	if (st.strike) deco.push("line-through");
	if (deco.length) css.push(`text-decoration:${deco.join(" ")}`);
	return css.length === 0 ? "" : `<span style="${css.join(";")}">`;
}

const HTML_META_RE = /[&<>"']/;
function escapeHtml(s) {
	if (!HTML_META_RE.test(s)) return s;
	return s
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
}

function setLineSpanContent(span, prefix, lineHtml) {
	if (lineHtml.indexOf("<") === -1 && lineHtml.indexOf("&") === -1) {
		span.textContent = prefix + lineHtml;
	} else {
		span.innerHTML = prefix + lineHtml;
	}
}

/**
 * Create a streaming ANSI terminal buffer.
 *
 * @param {{ maxLines?: number }} [opts] maxLines caps the scrollback (oldest
 *   lines are dropped); default 5000.
 * @returns {{ push(chunk: string): void, clear(): void,
 *            syncDom(container: HTMLElement): void,
 *            readonly html: string, readonly text: string }}
 */
export function createAnsiTerminal(opts = {}) {
	const maxLines = opts.maxLines ?? 5000;
	const lines = []; // Array<Array<{ ch: string, s: number }>>, s = style id
	const lineCache = []; // Array<string | null>, cached rendered HTML per line
	const styleOpens = [""]; // id -> `<span style="...">` or ""
	const styleIds = new Map([["-|-|00000000", 0]]);
	let row = 0;
	let col = 0;
	let style = defaultStyle();
	let activeStyleId = 0;
	let pending = ""; // partial escape sequence awaiting more bytes
	let saved = null; // ESC 7 save point

	let cachedHtml = null;
	let dirtyRows = new Set();
	let domTrimmed = 0;
	let domReset = false;
	let domSynced = false;

	function styleId() {
		if (activeStyleId !== -1) return activeStyleId;
		const key = styleKey(style);
		let id = styleIds.get(key);
		if (id === undefined) {
			id = styleOpens.length;
			styleIds.set(key, id);
			styleOpens.push(styleOpenTag(style));
		}
		activeStyleId = id;
		return id;
	}

	function markDirty(r) {
		if (r < lineCache.length) lineCache[r] = null;
		dirtyRows.add(r);
		cachedHtml = null;
	}

	function ensureLine(r) {
		while (lines.length <= r) {
			lines.push([]);
			lineCache.push("");
			dirtyRows.add(lines.length - 1);
			cachedHtml = null;
		}
	}

	function trimScrollback() {
		if (lines.length <= maxLines) return;
		const removed = lines.length - maxLines;
		lines.splice(0, removed);
		lineCache.splice(0, removed);
		row = Math.max(0, row - removed);
		cachedHtml = null;
		if (domSynced && !domReset) {
			domTrimmed += removed;
			if (domTrimmed >= maxLines) {
				domReset = true;
				domTrimmed = 0;
				dirtyRows.clear();
			} else if (dirtyRows.size > 0) {
				const shifted = new Set();
				for (const idx of dirtyRows) {
					if (idx >= removed) shifted.add(idx - removed);
				}
				dirtyRows = shifted;
			}
		}
	}

	function put(ch) {
		ensureLine(row);
		const line = lines[row];
		const sid = styleId();
		// Cursor moves can leave gaps; pad with default-styled spaces so the
		// rendered text keeps its column alignment.
		while (line.length < col) line.push({ ch: " ", s: 0 });
		if (col < line.length) line[col] = { ch, s: sid };
		else line.push({ ch, s: sid });
		col++;
		markDirty(row);
	}

	function eraseLine(mode) {
		ensureLine(row);
		const line = lines[row];
		if (mode === 2) {
			for (let i = 0; i < line.length; i++) line[i] = { ch: " ", s: 0 };
		} else if (mode === 1) {
			for (let i = 0; i <= col && i < line.length; i++) line[i] = { ch: " ", s: 0 };
		} else {
			line.length = Math.min(line.length, col);
		}
		markDirty(row);
	}

	function eraseDisplay(mode) {
		if (mode === 2) {
			lines.length = 0;
			lineCache.length = 0;
			row = 0;
			col = 0;
			cachedHtml = null;
			dirtyRows.clear();
			domTrimmed = 0;
			domReset = true;
			return;
		}
		ensureLine(row);
		if (mode === 0) {
			// Cursor to end of screen: truncate the current line, drop the rest.
			lines[row].length = Math.min(lines[row].length, col);
			lines.length = row + 1;
			lineCache.length = row + 1;
			markDirty(row);
			if (dirtyRows.size > 0) {
				for (const idx of [...dirtyRows]) {
					if (idx > row) dirtyRows.delete(idx);
				}
			}
		} else if (mode === 1) {
			// Start of screen to cursor: blank everything up to and including
			// the cursor column on the current line.
			for (let r = 0; r < row; r++) {
				for (let i = 0; i < lines[r].length; i++) lines[r][i] = { ch: " ", s: 0 };
				markDirty(r);
			}
			const line = lines[row];
			for (let i = 0; i <= col && i < line.length; i++) line[i] = { ch: " ", s: 0 };
			markDirty(row);
		}
		// mode 3 (clear scrollback) has no meaning here — ignored.
	}

	function resetStyle() {
		style = defaultStyle();
		activeStyleId = 0;
	}

	function extColor(params, i) {
		if (i >= params.length) return [false, null, i];
		const mode = params[i];
		if (mode === 5) {
			if (i + 1 >= params.length) return [false, null, i];
			return [true, ansiColor(params[i + 1]), i + 1];
		}
		if (mode === 2) {
			if (i + 3 >= params.length) return [false, null, i];
			const r = Math.max(0, Math.min(255, params[i + 1]));
			const g = Math.max(0, Math.min(255, params[i + 2]));
			const b = Math.max(0, Math.min(255, params[i + 3]));
			return [true, `rgb(${r},${g},${b})`, i + 3];
		}
		return [false, null, i];
	}

	function sgr(params) {
		if (params.length === 0) params = [0];
		for (let i = 0; i < params.length; i++) {
			const p = params[i];
			if (p === 0) resetStyle();
			else if (p === 1) style.bold = true;
			else if (p === 2) style.dim = true;
			else if (p === 3) style.italic = true;
			else if (p === 4) style.underline = true;
			else if (p === 7) style.reverse = true;
			else if (p === 9) style.strike = true;
			else if (p === 21) style.bold = false; // double underline ≈ bold off
			else if (p === 22) {
				style.bold = false;
				style.dim = false;
			} else if (p === 23) style.italic = false;
			else if (p === 24) style.underline = false;
			else if (p === 27) style.reverse = false;
			else if (p === 29) style.strike = false;
			else if (p >= 30 && p <= 37) style.fg = XTERM16[p - 30];
			else if (p === 38) {
				const [ok, color, next] = extColor(params, i + 1);
				if (ok) {
					style.fg = color;
					i = next;
				}
			} else if (p === 39) style.fg = null;
			else if (p >= 40 && p <= 47) style.bg = XTERM16[p - 40];
			else if (p === 48) {
				const [ok, color, next] = extColor(params, i + 1);
				if (ok) {
					style.bg = color;
					i = next;
				}
			} else if (p === 49) style.bg = null;
			else if (p >= 90 && p <= 97) style.fg = XTERM16[p - 90 + 8];
			else if (p >= 100 && p <= 107) style.bg = XTERM16[p - 100 + 8];
			// 5/6 (blink), 8 (conceal), 25/28 (off) have no CSS mapping: ignored.
		}
		activeStyleId = -1;
	}

	function handleCsi(seq) {
		const final = seq[seq.length - 1];
		const raw = seq.slice(0, -1);
		const params = raw === "" ? [] : raw.split(";").map((s) => (s === "" ? 0 : Number(s)));
		const at = (i, def) => {
			const v = params[i];
			return Number.isFinite(v) && v !== 0 ? v : def;
		};
		switch (final) {
			case "m":
				sgr(params);
				break;
			case "K":
				eraseLine(at(0, 0));
				break;
			case "J":
				eraseDisplay(at(0, 0));
				break;
			case "A":
				row = Math.max(0, row - at(0, 1));
				break;
			case "B":
				row = Math.min(Math.max(0, lines.length - 1), row + at(0, 1));
				break;
			case "C":
				col += at(0, 1);
				break;
			case "D":
				col = Math.max(0, col - at(0, 1));
				break;
			case "G":
				col = Math.max(0, at(0, 1) - 1);
				break;
			case "d":
				row = Math.max(0, Math.min(Math.max(0, lines.length - 1), at(0, 1) - 1));
				break;
			case "H":
			case "f":
				row = Math.max(0, Math.min(Math.max(0, lines.length - 1), at(0, 1) - 1));
				col = Math.max(0, at(1, 1) - 1);
				break;
			case "s":
				saved = { row, col };
				break;
			case "u":
				if (saved) {
					row = saved.row;
					col = saved.col;
				}
				break;
			default:
				// Unknown CSI / private sequences (h/l modes, r scroll region,
				// n device status, etc.): consumed and dropped.
				break;
		}
	}

	// Streaming parse. `text` is pending + chunk; if the input ends inside an
	// escape sequence the remainder is kept in `pending` for the next push.
	function push(chunk) {
		const text = pending + chunk;
		pending = "";
		let mode = "text"; // text | esc | csi | osc | oscEsc | charset
		let seq = "";
		let seqStart = -1; // index in `text` where the open sequence began
		let i = 0;
		while (i < text.length) {
			const c = text[i];
			switch (mode) {
				case "text":
					if (c === "\u001b") {
						mode = "esc";
						seqStart = i;
					} else if (c === "\r") col = 0;
					else if (c === "\n") {
						row++;
						col = 0;
						ensureLine(row);
					} else if (c === "\b") col = Math.max(0, col - 1);
					else if (c === "\t") {
						do {
							put(" ");
						} while (col % 8 !== 0);
					} else if (c === "\x07") {
						// BEL: ignored.
					} else if (c === "\x0b" || c === "\x0c") {
						row++;
						col = 0;
						ensureLine(row);
					} else if (c < " " || c === "\x7f") {
						// Remaining C0 controls and DEL: ignored.
					} else put(c);
					break;
				case "esc":
					if (c === "[") {
						mode = "csi";
						seq = "";
					} else if (c === "]") {
						mode = "osc";
						seq = "";
					} else if (c === "(" || c === ")" || c === "*" || c === "+") {
						mode = "charset";
					} else if (c === "7") {
						saved = { row, col };
						mode = "text";
						seqStart = -1;
					} else if (c === "8") {
						if (saved) {
							row = saved.row;
							col = saved.col;
						}
						mode = "text";
						seqStart = -1;
					} else {
						// D/E/H/M/c/=/>/Z and other single-char escapes: ignored.
						mode = "text";
						seqStart = -1;
					}
					break;
				case "csi":
					if (c >= "\x40" && c <= "\x7e") {
						handleCsi(seq + c);
						mode = "text";
						seqStart = -1;
					} else seq += c;
					break;
				case "osc":
					if (c === "\x07") {
						mode = "text";
						seqStart = -1;
					} else if (c === "\u001b") {
						mode = "oscEsc";
					} else seq += c;
					break;
				case "oscEsc":
					if (c === "\\") {
						mode = "text";
						seqStart = -1;
					} else {
						// ESC was not an ST; treat it as OSC content.
						seq += `\u001b${c}`;
						mode = "osc";
					}
					break;
				case "charset":
					mode = "text";
					seqStart = -1;
					break;
			}
			i++;
		}
		if (seqStart >= 0) pending = text.slice(seqStart);
		trimScrollback();
	}

	function renderLine(line) {
		if (line.length === 0) return "";
		let out = "";
		let i = 0;
		while (i < line.length) {
			const sid = line[i].s;
			let run = line[i].ch;
			let j = i + 1;
			while (j < line.length && line[j].s === sid) {
				run += line[j].ch;
				j++;
			}
			const esc = escapeHtml(run);
			const open = styleOpens[sid];
			out += open ? `${open}${esc}</span>` : esc;
			i = j;
		}
		return out;
	}

	function getLineHtml(r) {
		let lh = lineCache[r];
		if (lh === null || lh === undefined) {
			lh = renderLine(lines[r]);
			lineCache[r] = lh;
		}
		return lh;
	}

	function render() {
		if (cachedHtml !== null) return cachedHtml;
		for (let r = 0; r < lines.length; r++) {
			if (lineCache[r] === null) lineCache[r] = renderLine(lines[r]);
		}
		cachedHtml = lineCache.join("\n");
		return cachedHtml;
	}

	/** Incrementally patch a `<pre>` DOM container so only dirty/appended/trimmed
	 *  lines are touched instead of rebuilding the entire 5,000-line innerHTML. */
	function syncDom(container) {
		if (!container) return;
		if (!domSynced || domReset || (container.childNodes.length === 0 && lines.length > 0)) {
			if (lines.length === 0) {
				container.innerHTML = "";
			} else {
				const parts = new Array(lines.length);
				for (let r = 0; r < lines.length; r++) {
					parts[r] = `<span class="term-line">${r > 0 ? "\n" : ""}${getLineHtml(r)}</span>`;
				}
				container.innerHTML = parts.join("");
			}
			domReset = false;
			domTrimmed = 0;
			dirtyRows.clear();
			domSynced = true;
			return;
		}

		if (domTrimmed > 0) {
			for (let i = 0; i < domTrimmed && container.firstChild; i++) {
				container.firstChild.remove();
			}
			domTrimmed = 0;
			if (lines.length > 0) dirtyRows.add(0);
		}

		while (container.childNodes.length > lines.length && container.lastChild) {
			container.lastChild.remove();
		}

		const existingCount = container.childNodes.length;
		if (dirtyRows.size > 0) {
			for (const r of dirtyRows) {
				if (r < existingCount) {
					const node = container.childNodes[r];
					setLineSpanContent(node, r > 0 ? "\n" : "", getLineHtml(r));
				}
			}
		}

		if (lines.length > existingCount) {
			const doc = container.ownerDocument;
			const frag = doc.createDocumentFragment();
			for (let r = existingCount; r < lines.length; r++) {
				const span = doc.createElement("span");
				span.className = "term-line";
				setLineSpanContent(span, r > 0 ? "\n" : "", getLineHtml(r));
				frag.appendChild(span);
			}
			container.appendChild(frag);
		}

		dirtyRows.clear();
		domSynced = true;
	}

	function text() {
		return lines.map((line) => line.map((cell) => cell.ch).join("")).join("\n");
	}

	function clear() {
		lines.length = 0;
		lineCache.length = 0;
		row = 0;
		col = 0;
		style = defaultStyle();
		activeStyleId = 0;
		pending = "";
		saved = null;
		cachedHtml = null;
		dirtyRows.clear();
		domTrimmed = 0;
		domReset = true;
	}

	return {
		push,
		clear,
		syncDom,
		get html() {
			return render();
		},
		get text() {
			return text();
		},
	};
}
