import { beforeAll, describe, expect, test } from "bun:test";

// Bun has no DOM and the app ships no DOM shim, so this is the minimal real
// object graph markdown.js touches (createElement, createTextNode,
// createDocumentFragment, className, textContent, append, childNodes,
// dataset). Assertions walk the resulting tree, so a parser bug fails the same
// way it would in a browser.
class FakeNode {
	constructor(tag) {
		this.tagName = (tag || "").toUpperCase();
		this.className = "";
		this._text = "";
		this.childNodes = [];
		this.dataset = {};
		this.href = "";
		this.title = "";
		this.onclick = null;
	}
	append(...nodes) {
		for (const n of nodes) this.childNodes.push(typeof n === "string" ? new TextNode(n) : n);
	}
	get textContent() {
		return this.childNodes.length === 0 ? this._text : this.childNodes.map((c) => c.textContent).join("");
	}
	set textContent(v) {
		this._text = v;
		this.childNodes = [];
	}
	setAttribute(name, value) {
		this[name] = value === "" ? "" : String(value);
	}
	get classList() {
		const node = this;
		const read = () => new Set(String(node.className || "").split(/\s+/).filter(Boolean));
		return {
			toggle(cls, force) {
				const set = read();
				if (force === undefined ? set.has(cls) : !force) set.delete(cls);
				else set.add(cls);
				node.className = [...set].join(" ");
			},
			contains(cls) {
				return read().has(cls);
			},
		};
	}
}
class TextNode {
	constructor(text) {
		this.textContent = text;
		this.tagName = "#text";
	}
}
class FakeFragment {
	constructor() {
		this.childNodes = [];
	}
	append(...nodes) {
		for (const n of nodes) this.childNodes.push(typeof n === "string" ? new TextNode(n) : n);
	}
	get textContent() {
		return this.childNodes.map((c) => c.textContent).join("");
	}
}

const findAll = (node, pred, out = []) => {
	if (pred(node)) out.push(node);
	for (const c of node.childNodes ?? []) findAll(c, pred, out);
	return out;
};

let renderMarkdown;
let isOpenableUrl;
let markdownStableBoundary;
let createStreamingMarkdown;
let artifactKind;
let safeHtmlPreviewDoc;
beforeAll(async () => {
	globalThis.document = {
		createElement: (tag) => new FakeNode(tag),
		createTextNode: (text) => new TextNode(text),
		createDocumentFragment: () => new FakeFragment(),
	};
	globalThis.navigator = { clipboard: undefined };
	({ renderMarkdown, isOpenableUrl, markdownStableBoundary, createStreamingMarkdown, artifactKind, safeHtmlPreviewDoc } = await import("./markdown.js"));
});

/** Structural fingerprint of a rendered tree (tag + class + children). */
const shape = (node) =>
	node.tagName === "#text"
		? { text: node.textContent }
		: { tag: node.tagName, cls: node.className, children: (node.childNodes ?? []).map(shape) };

describe("renderMarkdown", () => {
	test("heading levels", () => {
		const root = renderMarkdown("# Title\n## Sub");
		expect(findAll(root, (n) => n.tagName === "H1")[0]?.textContent).toBe("Title");
		expect(findAll(root, (n) => n.tagName === "H2")[0]?.textContent).toBe("Sub");
	});

	test("fenced code block: language label, line numbers, keyword highlight", () => {
		const root = renderMarkdown("```js\nconst x = 1;\nconsole.log(x);\n```");
		expect(findAll(root, (n) => n.className === "md-code-lang")[0]?.textContent).toBe("js");
		expect(findAll(root, (n) => n.className === "md-code-line")).toHaveLength(2);
		const gutters = findAll(root, (n) => n.className === "md-code-gutter").map((n) => n.textContent);
		expect(gutters).toEqual(["1", "2"]);
		const kw = findAll(root, (n) => n.className === "tok-kw").map((n) => n.textContent);
		expect(kw).toContain("const");
	});

	test("Wikimedia thumbnails render as safe image nodes", () => {
		const url = "https://thumb.wikimedia.org/wikipedia/commons/thumb/a/bc/travel.jpg/900px-travel.jpg";
		const root = renderMarkdown("![Belgrade skyline](" + url + ")");
		const images = findAll(root, (node) => node.tagName === "IMG");
		expect(images).toHaveLength(1);
		expect(images[0].src).toBe(url);
		expect(images[0].alt).toBe("Belgrade skyline");
		expect(images[0].loading).toBe("lazy");
		expect(images[0].title).toBe("Open full-size image");
		expect(images[0].tabIndex).toBe(0);
		expect(typeof images[0].onclick).toBe("function");
		const unsafe = renderMarkdown("![bad](https://evil.example/image.jpg)");
		expect(findAll(unsafe, (node) => node.tagName === "IMG")).toHaveLength(0);
	});

	test("GFM table: header, body, inline markup and alignment", () => {
		const root = renderMarkdown(
			"Intro\n\n| Feature | Now | Next |\n|---|:---:|---:|\n| Types | No | `a: float` |\n| Docs | **Yes** |\n\nAfter",
		);
		const ths = findAll(root, (n) => n.tagName === "TH").map((n) => n.textContent);
		expect(ths).toEqual(["Feature", "Now", "Next"]);
		const rows = findAll(root, (n) => n.tagName === "TR");
		expect(rows).toHaveLength(3);
		const tds = findAll(root, (n) => n.tagName === "TD");
		expect(tds.map((n) => n.textContent)).toEqual(["Types", "No", "a: float", "Docs", "Yes", ""]);
		expect(findAll(tds[2], (n) => n.className === "md-inline-code")).toHaveLength(1);
		expect(tds[1].className).toBe("md-align-center");
		expect(tds[2].className).toBe("md-align-right");
		const paras = findAll(root, (n) => n.tagName === "P").map((n) => n.textContent);
		expect(paras).toEqual(["Intro", "After"]);
	});

	test("pipes without a separator row stay a paragraph", () => {
		const root = renderMarkdown("a | b\nc | d");
		expect(findAll(root, (n) => n.tagName === "TABLE")).toHaveLength(0);
		expect(findAll(root, (n) => n.tagName === "P")[0]?.textContent).toBe("a | b\nc | d");
	});

	test("inline code, bold and links", () => {
		const root = renderMarkdown("Use `npm install` and **bold** text with [a link](https://example.com).");
		expect(findAll(root, (n) => n.className === "md-inline-code")[0]?.textContent).toBe("npm install");
		expect(findAll(root, (n) => n.tagName === "STRONG")[0]?.textContent).toBe("bold");
		const link = findAll(root, (n) => n.className === "md-link")[0];
		expect(link?.textContent).toBe("a link");
		expect(link?.dataset.href).toBe("https://example.com");
	});

	test("unordered and ordered lists", () => {
		const root = renderMarkdown("- one\n- two\n\n1. first\n2. second");
		expect(findAll(root, (n) => n.tagName === "UL")[0]?.childNodes).toHaveLength(2);
		expect(findAll(root, (n) => n.tagName === "OL")[0]?.childNodes).toHaveLength(2);
	});


	test("task lists preserve checked state and are read-only", () => {
		const root = renderMarkdown("- [x] Done\n- [ ] In progress");
		const checks = findAll(root, (node) => node.tagName === "INPUT");
		expect(checks).toHaveLength(2);
		expect(checks.map((node) => node.checked)).toEqual([true, false]);
		expect(checks.every((node) => node.disabled)).toBe(true);
		expect(findAll(root, (node) => node.className === "md-task-item")).toHaveLength(2);
	});

	test("chart fences render verified numeric data as accessible DOM", () => {
		const tick = String.fromCharCode(96).repeat(3);
		const source = JSON.stringify({
			chartType: "bar", title: "Monthly sales", xKey: "month",
			series: [{ dataKey: "sales", label: "Sales" }],
			data: [{ month: "Jan", sales: 12 }, { month: "Feb", sales: 20 }],
		});
		const root = renderMarkdown(tick + "chart\n" + source + "\n" + tick);
		const chart = findAll(root, (node) => node.className === "md-chart")[0];
		expect(chart?.textContent).toContain("Monthly sales");
		expect(chart?.textContent).toContain("Jan");
		expect(chart?.textContent).toContain("20");
		expect(findAll(chart, (node) => node.className.startsWith("md-chart-bar"))).toHaveLength(2);
	});

	test("Mermaid flowchart fences render as safe diagram nodes", () => {
		const tick = String.fromCharCode(96).repeat(3);
		const root = renderMarkdown(tick + "mermaid\nflowchart LR\nA[Source] --> B[Analysis] --> C[Result]\n" + tick);
		const diagram = findAll(root, (node) => node.className === "md-diagram")[0];
		expect(diagram?.textContent).toContain("Source");
		expect(diagram?.textContent).toContain("Analysis");
		expect(diagram?.textContent).toContain("Result");
		expect(findAll(diagram, (node) => node.className.startsWith("md-diagram-node"))).toHaveLength(3);
		expect(findAll(diagram, (node) => node.tagName === "SCRIPT")).toHaveLength(0);
	});

	test("Nakata-hosted images and strikethrough render safely", () => {
		const root = renderMarkdown("![Reference photo](https://upload.wikimedia.org/wikipedia/commons/reference.jpg) and ~~old copy~~");
		expect(findAll(root, (node) => node.tagName === "IMG")).toHaveLength(1);
		expect(findAll(root, (node) => node.tagName === "DEL")[0]?.textContent).toBe("old copy");
	});

	test("inline and display TeX render safe MathML", () => {
		const root = renderMarkdown("Energy is $E=mc^2$ and \\(\\frac{a}{b}\\).\n\n$$\n\\sum_{i=1}^{n} i\n$$");
		const inline = findAll(root, (n) => n.className === "md-math-inline");
		const display = findAll(root, (n) => n.className === "md-math-display");
		expect(inline).toHaveLength(2);
		expect(inline[0].innerHTML).toContain("<msup>");
		expect(inline[1].innerHTML).toContain("<mfrac>");
		expect(display).toHaveLength(1);
		expect(display[0].innerHTML).toContain("<msubsup>");
	});

	test("blockquote strips its marker", () => {
		const root = renderMarkdown("> quoted text");
		expect(findAll(root, (n) => n.tagName === "BLOCKQUOTE")[0]?.textContent).toBe("quoted text");
	});

	test("prose and code blocks do not bleed into each other", () => {
		const root = renderMarkdown("Before text.\n\n```\ncode here\n```\n\nAfter text.");
		const paras = findAll(root, (n) => n.className === "md-p").map((n) => n.textContent);
		expect(paras).toContain("Before text.");
		expect(paras).toContain("After text.");
		expect(findAll(root, (n) => n.className === "md-code-content")[0]?.textContent).toBe("code here");
	});

	test("untrusted assistant text stays text: tags are never turned into elements", () => {
		const root = renderMarkdown("<img src=x onerror=alert(1)> and <script>alert(2)</script>");
		expect(findAll(root, (n) => n.tagName === "IMG" || n.tagName === "SCRIPT")).toHaveLength(0);
		expect(root.textContent).toContain("<script>alert(2)</script>");
	});

	test("a javascript: link keeps its target in data-href only, never in href", () => {
		const root = renderMarkdown("[click](javascript:alert(1))");
		const link = findAll(root, (n) => n.className === "md-link")[0];
		expect(link?.href).toBe("#");
		expect(isOpenableUrl(link?.dataset.href)).toBe(false);
	});

	test("empty and nullish input render an empty root", () => {
		expect(renderMarkdown("").childNodes).toHaveLength(0);
		expect(renderMarkdown(undefined).childNodes).toHaveLength(0);
	});
});

describe("isOpenableUrl", () => {
	test("allows only http and https", () => {
		expect(isOpenableUrl("https://example.com/a?b=1")).toBe(true);
		expect(isOpenableUrl("http://localhost:3000")).toBe(true);
		for (const bad of ["javascript:alert(1)", "file:///etc/passwd", "data:text/html,x", "ftp://x.y", "//example.com", "", undefined, null, "not a url"]) {
			expect(isOpenableUrl(bad)).toBe(false);
		}
	});
});

describe("markdownStableBoundary", () => {
	test("only a terminated blank line finalizes the blocks above it", () => {
		expect(markdownStableBoundary("")).toBe(0);
		expect(markdownStableBoundary("para")).toBe(0);
		expect(markdownStableBoundary("para\n")).toBe(0);
		expect(markdownStableBoundary("para\n\n")).toBe(6);
		expect(markdownStableBoundary("a\n\nb")).toBe(3);
		expect(markdownStableBoundary("a\n\n\nb")).toBe(4);
	});

	test("a blank line inside an open fence is content, not a boundary", () => {
		const text = "Intro\n\n```\ncode\n\nmore\n```\n\nAfter";
		expect(markdownStableBoundary(text)).toBe(text.indexOf("```\n\n") + 5);
	});

	test("blank lines inside open display math do not become stable boundaries", () => {
		const open = "Intro\n\n$$\nx^2\n\n+y\n";
		const closed = open + "$$\n\nAfter";
		expect(markdownStableBoundary(open)).toBe(7);
		expect(markdownStableBoundary(closed)).toBe(closed.indexOf("\n\nAfter") + 2);
	});

	test("an unclosed fence never advances past its blank lines", () => {
		const text = "Intro\n\n```\ncode\n\nmore\n";
		expect(markdownStableBoundary(text)).toBe(7);
	});
});

describe("createStreamingMarkdown", () => {
	const sample = [
		"# Title",
		"",
		"Paragraph with `code` and **bold**.",
		"",
		"```ts",
		"const a = 1;",
		"",
		"const b = 2;",
		"```",
		"",
		"- one",
		"- two",
		"",
		"| a | b |",
		"| --- | --- |",
		"| 1 | 2 |",
		"",
		"> quote",
		"",
	].join("\n");

	test("streaming in any chunk size matches the one-shot render exactly", () => {
		const expected = shape(renderMarkdown(sample));
		for (const step of [1, 2, 7, 40]) {
			const stream = createStreamingMarkdown();
			for (let i = step; i < sample.length; i += step) stream.update(sample.slice(0, i));
			stream.update(sample);
			expect(shape(stream.node)).toEqual(expected);
		}
	});

	test("per-token updates never duplicate settled blocks", () => {
		const stream = createStreamingMarkdown();
		stream.update("First para.");
		stream.update("First para.\n\nSecond");
		stream.update("First para.\n\nSecond para.");
		expect(findAll(stream.node, (n) => n.className === "md-p").map((n) => n.textContent)).toEqual([
			"First para.",
			"Second para.",
		]);
	});

	test("re-updating the same text is a no-op", () => {
		const stream = createStreamingMarkdown();
		stream.update("Stable.\n\nTail");
		const before = shape(stream.node);
		stream.update("Stable.\n\nTail");
		expect(shape(stream.node)).toEqual(before);
	});
});

describe("SVG and HTML artifact blocks", () => {
	const fence = (lang, body) => ["```" + lang, ...body, "```"].join("\n");

	test("a complete SVG answer renders as an image, not a wall of code", () => {
		const root = renderMarkdown(fence("svg", ['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">', '<circle cx="5" cy="5" r="4" />', "</svg>"]));
		expect(findAll(root, (n) => n.className === "md-artifact").length).toBe(1);
		const image = findAll(root, (n) => n.tagName === "IMG")[0];
		expect(image?.src.startsWith("data:image/svg+xml;charset=utf-8,")).toBe(true);
		expect(decodeURIComponent(image.src.split(",")[1])).toContain("<circle");
		expect(findAll(root, (n) => n.tagName === "IFRAME").length).toBe(0);
	});

	test("an HTML answer previews in a scriptless, opaque-origin frame", () => {
		const root = renderMarkdown(fence("html", ["<!doctype html><html><head><title>x</title></head><body><p>Preview</p></body></html>"]));
		const frame = findAll(root, (n) => n.tagName === "IFRAME")[0];
		expect(frame?.className).toBe("md-artifact-frame");
		expect(frame?.sandbox).toBe("");
		expect(frame?.referrerpolicy).toBe("no-referrer");
		expect(frame?.srcdoc).toContain("default-src 'none'");
		expect(frame?.srcdoc).toContain("img-src data: blob:");
		expect(frame?.srcdoc).toContain("<p>Preview</p>");
	});

	test("source stays available behind the Source tab and copies the original", () => {
		const root = renderMarkdown(fence("html", ["<p>Hello</p>"]));
		const artifact = findAll(root, (n) => n.className === "md-artifact")[0];
		const sourceView = findAll(artifact, (n) => n.className === "md-artifact-source")[0];
		expect(sourceView.hidden).toBe(true);
		const tabs = findAll(artifact, (n) => typeof n.className === "string" && n.className.split(/\s+/).includes("md-artifact-tab"));
		expect(tabs.map((t) => t.textContent)).toEqual(["Preview", "Source"]);
		tabs[1].onclick();
		expect(sourceView.hidden).toBe(false);
		const preview = findAll(artifact, (n) => n.className === "md-artifact-preview")[0];
		expect(preview.hidden).toBe(true);
		expect(artifact.textContent).toContain("<p>Hello</p>");
		expect(tabs[1]["aria-pressed"]).toBe("true");
	});

	test("unlabelled fences preview only a complete document", () => {
		expect(artifactKind("", "<svg><rect /></svg>")).toBe("svg");
		expect(artifactKind("", "<!doctype html><html><body>x</body></html>")).toBe("html");
		expect(artifactKind("", "<div>fragment</div>")).toBeNull();
		expect(artifactKind("js", "<svg></svg>")).toBeNull();
	});

	test("ordinary code fences are untouched", () => {
		const root = renderMarkdown(fence("js", ["const value = 1;"]));
		expect(findAll(root, (n) => n.className === "md-artifact").length).toBe(0);
		expect(findAll(root, (n) => n.className === "md-code-block").length).toBe(1);
	});

	test("safeHtmlPreviewDoc injects the policy into an existing head", () => {
		const doc = safeHtmlPreviewDoc("<html><head><style>p{color:red}</style></head><body>x</body></html>");
		expect(doc).toContain("<head><meta http-equiv=\"Content-Security-Policy\"");
		expect(doc).toContain("style-src 'unsafe-inline'");
		expect(doc).toContain("default-src 'none'");
		const fragment = safeHtmlPreviewDoc("<p>x</p>");
		expect(fragment.startsWith("<!doctype html>")).toBe(true);
		expect(fragment).toContain("<p>x</p>");
	});
});

describe("createStreamingMarkdown parity, XSS, and incremental scaling", () => {
	test("complex multi-block document matches renderMarkdown across odd chunk sizes and edge transitions", () => {
		const doc = [
			"# Heading 1",
			"## Heading 2",
			"Paragraph line 1",
			"a | b",
			"not-a-separator",
			"",
			"```ts",
			"const x = 1;",
			"",
			"```",
			"Immediately after fence",
			"",
			"```ts",
			"const y = 2;",
			"",
			"",
			"```",
			"",
			"```ts",
			"```",
			"",
			"- [x] Done task",
			"- [ ] Open task",
			"- regular item",
			"1. switched to ordered",
			"2) second ordered",
			"",
			"| Col A | Col B | Col C |",
			"| :--- | :---: | ---: |",
			"| **bold** | `code` | 42 |",
			"| x | y | z |",
			"Paragraph right after table",
			"",
			"> quoted line 1",
			"> quoted line 2",
			"---",
			"",
			"$$",
			"\\frac{1}{2}",
			"$$",
			"",
			"```",
			'<svg xmlns="http://www.w3.org/2000/svg"><rect width="4" height="4"/></svg>',
			"```",
			"",
			'```chart\n{"chartType":"bar","title":"T","xKey":"k","series":[{"dataKey":"v","label":"V"}],"data":[{"k":"A","v":10}]}\n```',
			"",
			"```mermaid\nflowchart LR\nA[Start] --> B[End]\n```",
			"",
		].join("\n");
		const expected = shape(renderMarkdown(doc));
		for (const step of [1, 3, 17, 97]) {
			const stream = createStreamingMarkdown();
			for (let i = step; i < doc.length; i += step) stream.update(doc.slice(0, i));
			stream.update(doc);
			expect(shape(stream.node)).toEqual(expected);
		}
	});

	test("streamed code block copy button copies full final source, not opening chunk", () => {
		let copied = "";
		const origNav = globalThis.navigator;
		globalThis.navigator = { clipboard: { writeText: async (txt) => { copied = txt; } } };
		try {
			const stream = createStreamingMarkdown();
			stream.update("```js\nconst a = 1;");
			stream.update("```js\nconst a = 1;\nconst b = 2;\n```\n");
			const btn = findAll(stream.node, (n) => n.className === "md-code-copy")[0];
			expect(btn).toBeTruthy();
			btn.onclick();
			expect(copied).toBe("const a = 1;\nconst b = 2;");
		} finally {
			globalThis.navigator = origNav;
		}
	});

	test("non-append edit, shrink, or empty reset re-syncs cleanly without stale nodes", () => {
		const stream = createStreamingMarkdown();
		stream.update("```ts\nconst a = 1;\nconst b = 2;\n```\n\n- item 1\n- item 2");
		stream.update("# Replaced\n\nNew content");
		expect(shape(stream.node)).toEqual(shape(renderMarkdown("# Replaced\n\nNew content")));
		stream.update("");
		expect(stream.node.childNodes).toHaveLength(0);
	});

	test("streaming preserves XSS sanitization (tags stay text, javascript: href stays #)", () => {
		const xss = "Hello <script>alert(1)</script> and <img src=x onerror=alert(2)> and [bad](javascript:alert(3))\n\n```html\n<script>alert(4)</script><p>ok</p>\n```\n";
		const stream = createStreamingMarkdown();
		for (let i = 5; i < xss.length; i += 7) stream.update(xss.slice(0, i));
		stream.update(xss);
		expect(shape(stream.node)).toEqual(shape(renderMarkdown(xss)));
		expect(findAll(stream.node, (n) => n.tagName === "SCRIPT" || n.tagName === "IMG")).toHaveLength(0);
		const link = findAll(stream.node, (n) => n.className === "md-link")[0];
		expect(link?.href).toBe("#");
		expect(isOpenableUrl(link?.dataset.href)).toBe(false);
		const frame = findAll(stream.node, (n) => n.tagName === "IFRAME")[0];
		expect(frame?.sandbox).toBe("");
		expect(frame?.srcdoc).toContain("default-src 'none'");
	});

	test("large streamed TS fence and list stay O(N) in node allocations and match one-shot", () => {
		let nodeCount = 0;
		const origCreate = globalThis.document.createElement;
		const origText = globalThis.document.createTextNode;
		globalThis.document.createElement = (tag) => { nodeCount++; return origCreate(tag); };
		globalThis.document.createTextNode = (t) => { nodeCount++; return origText(t); };
		try {
			const line = "const total = items.reduce((a, b) => a + b, 0);\n";
			const fence = "```ts\n" + line.repeat(400) + "```\n";
			nodeCount = 0;
			const stream = createStreamingMarkdown();
			const step = Math.ceil(fence.length / 200);
			for (let p = step; p < fence.length; p += step) stream.update(fence.slice(0, p));
			stream.update(fence);
			expect(nodeCount).toBeLessThan(60_000);
			expect(shape(stream.node)).toEqual(shape(renderMarkdown(fence)));
		} finally {
			globalThis.document.createElement = origCreate;
			globalThis.document.createTextNode = origText;
		}
	});
});
