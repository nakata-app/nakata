import { expect, test } from "bun:test";
import { createAnsiTerminal } from "./ansi.js";

function buf(opts) {
	return createAnsiTerminal(opts);
}

test("plain text passes through without styling", () => {
	const t = buf();
	t.push("hello\nworld");
	expect(t.text).toBe("hello\nworld");
	expect(t.html).toBe("hello\nworld");
});

test("SGR color wraps text in a styled span and drops escapes", () => {
	const t = buf();
	t.push("\u001b[31mred\u001b[0m plain");
	expect(t.text).toBe("red plain");
	expect(t.html).toContain('style="color:#cd3131"');
	expect(t.html).not.toContain("\u001b");
});

test("escape sequence split across chunk boundaries still parses", () => {
	const t = buf();
	t.push("ok \u001b[3");
	t.push("2mgrn\u001b[0m");
	expect(t.text).toBe("ok grn");
	expect(t.html).toContain('style="color:#0dbc79"');
});

test("lone ESC at end of a chunk consumes one following char as a dropped escape", () => {
	const t = buf();
	t.push("x\u001b");
	t.push("y");
	expect(t.text).toBe("x");
});

test("256-color palette index maps to a css color", () => {
	const t = buf();
	t.push("\u001b[38;5;196mX\u001b[0m");
	expect(t.html).toContain("color:rgb(255,0,0)");
});

test("truecolor SGR maps to an rgb() css color", () => {
	const t = buf();
	t.push("\u001b[38;2;10;20;30mX\u001b[0m");
	expect(t.html).toContain("color:rgb(10,20,30)");
});

test("combined attributes produce combined css", () => {
	const t = buf();
	t.push("\u001b[1;4mB\u001b[0m");
	expect(t.html).toContain("font-weight:700");
	expect(t.html).toContain("text-decoration:underline");
});

test("reverse video swaps foreground and background", () => {
	const t = buf();
	t.push("\u001b[7;31mX\u001b[0m");
	expect(t.html).toContain("background:#cd3131");
	expect(t.html).not.toContain("color:#cd3131");
});

test("carriage return overwrites the line in place", () => {
	const t = buf();
	t.push("Progress: 10%\rProgress: 20%");
	expect(t.text).toBe("Progress: 20%");
});

test("shorter overwrite keeps the previous tail like a real terminal", () => {
	const t = buf();
	t.push("abc\rXY");
	expect(t.text).toBe("XYc");
});

test("backspace moves the cursor left and overwrites", () => {
	const t = buf();
	t.push("abc\b\bXY");
	expect(t.text).toBe("aXY");
});

test("erase-in-line truncates from the cursor", () => {
	const t = buf();
	t.push("abc\u001b[1D\u001b[K");
	expect(t.text).toBe("ab");
});

test("erase-in-line clears an overwrite tail", () => {
	const t = buf();
	t.push("Loading...\rDone\u001b[K");
	expect(t.text).toBe("Done");
});

test("erase whole line then rewrite from the start", () => {
	const t = buf();
	t.push("abc\u001b[2K\rXY");
	expect(t.text).toBe("XY ");
});

test("OSC sequences are dropped (BEL terminator)", () => {
	const t = buf();
	t.push("\u001b]0;window title\x07rest");
	expect(t.text).toBe("rest");
});

test("OSC sequences are dropped (ST terminator)", () => {
	const t = buf();
	t.push("\u001b]0;title\u001b\\rest");
	expect(t.text).toBe("rest");
});

test("unknown CSI and private sequences are dropped", () => {
	const t = buf();
	t.push("\u001b[?25ltext\u001b[?25h");
	expect(t.text).toBe("text");
});

test("tabs advance to the next 8-column stop", () => {
	const t = buf();
	t.push("a\tb");
	expect(t.text).toBe("a       b");
});

test("cursor forward pads the gap with spaces", () => {
	const t = buf();
	t.push("ab\u001b[2CD");
	expect(t.text).toBe("ab  D");
});

test("carriage return + newline pair produces one line break", () => {
	const t = buf();
	t.push("a\r\nb");
	expect(t.text).toBe("a\nb");
});

test("erase-in-display clears the whole screen", () => {
	const t = buf();
	t.push("abc\u001b[2Jdef");
	expect(t.text).toBe("def");
});

test("text content is HTML-escaped, styles come only from SGR", () => {
	const t = buf();
	t.push('<b>&"\'');
	expect(t.text).toBe('<b>&"\'');
	expect(t.html).toContain("&lt;b&gt;&amp;&quot;&#39;");
});

test("scrollback is capped at maxLines", () => {
	const t = buf({ maxLines: 3 });
	t.push("line1\nline2\nline3\nline4\nline5");
	expect(t.text.split("\n")).toEqual(["line3", "line4", "line5"]);
});

test("char-by-char pushes render identically to one push", () => {
	const raw = "\u001b[1;36mcyan bold\u001b[0m and \u001b[38;5;208morange\u001b[0m\nnext";
	const one = buf();
	one.push(raw);
	const many = buf();
	for (const ch of raw) many.push(ch);
	expect(many.html).toBe(one.html);
	expect(many.text).toBe(one.text);
});

test("clear resets the buffer and style", () => {
	const t = buf();
	t.push("\u001b[31mred\u001b[0m");
	t.clear();
	expect(t.text).toBe("");
	t.push("plain");
	expect(t.html).toBe("plain");
});

test("save/restore cursor across a styled write", () => {
	const t = buf();
	t.push("abcd\u001b7ef\u001b8XY");
	// write abcd (col 4), save, ef (col 6), restore to col 4, XY overwrite e,f
	expect(t.text).toBe("abcdXY");
});

test("syncDom incrementally updates dirty, appended, and trimmed lines", () => {
	function makeFakeNode(tag, doc) {
		return {
			tagName: tag,
			className: "",
			childNodes: [],
			ownerDocument: doc,
			_html: "",
			_text: "",
			get firstChild() {
				return this.childNodes[0] ?? null;
			},
			get lastChild() {
				return this.childNodes[this.childNodes.length - 1] ?? null;
			},
			set innerHTML(val) {
				this._html = val;
				if (this.tagName === "pre") {
					this.childNodes = [];
					const matches = val.matchAll(/<span class="term-line">([\s\S]*?)<\/span>(?=<span class="term-line">|$)/g);
					for (const m of matches) {
						const span = makeFakeNode("span", doc);
						span.className = "term-line";
						span.innerHTML = m[1];
						this.childNodes.push(span);
					}
				}
				this._text = val.replace(/<[^>]+>/g, "")
					.replaceAll("&lt;", "<")
					.replaceAll("&gt;", ">")
					.replaceAll("&amp;", "&")
					.replaceAll("&quot;", '"')
					.replaceAll("&#39;", "'");
			},
			get innerHTML() {
				return this._html;
			},
			set textContent(val) {
				this._text = val;
				this._html = val;
			},
			get textContent() {
				return this.childNodes.length
					? this.childNodes.map((c) => c.textContent).join("")
					: this._text;
			},
			appendChild(node) {
				if (node.tagName === "#fragment") {
					for (const c of node.childNodes) this.childNodes.push(c);
				} else {
					this.childNodes.push(node);
				}
			},
			remove() {
				const idx = container.childNodes.indexOf(this);
				if (idx !== -1) container.childNodes.splice(idx, 1);
			},
		};
	}
	const doc = {
		createElement: (tag) => makeFakeNode(tag, doc),
		createDocumentFragment: () => makeFakeNode("#fragment", doc),
	};
	const container = makeFakeNode("pre", doc);
	const t = buf({ maxLines: 3 });

	t.push("l1\nl2");
	t.syncDom(container);
	expect(container.childNodes).toHaveLength(2);
	expect(container.textContent).toBe("l1\nl2");

	// Overwrite line 2 via \r — line 1 node must remain untouched.
	const firstNodeRef = container.childNodes[0];
	t.push("\r\u001b[32mok\u001b[0m");
	t.syncDom(container);
	expect(container.childNodes[0]).toBe(firstNodeRef);
	expect(container.textContent).toBe("l1\nok");
	expect(container.childNodes[1].innerHTML).toContain('style="color:#0dbc79"');

	// Scrollback trim drops l1 and keeps line 0 without leading newline.
	t.push("\nl3\nl4");
	t.syncDom(container);
	expect(container.childNodes).toHaveLength(3);
	expect(container.textContent).toBe("ok\nl3\nl4");

	// Erase display clears container cleanly.
	t.push("\u001b[2Jfresh");
	t.syncDom(container);
	expect(container.childNodes).toHaveLength(1);
	expect(container.textContent).toBe("fresh");
});
