import { afterAll, beforeAll, describe, expect, test } from "bun:test";

function createTestDom() {
	const stats = {
		nodesCreated: 0,
		innerHTMLSets: 0,
		cloneNodeCalls: 0,
		lsGets: 0,
		lsSets: 0,
	};

	class TextNode {
		constructor(text) {
			this.tagName = "#text";
			this.nodeType = 3;
			this.textContent = String(text ?? "");
			this.parentNode = null;
			stats.nodesCreated++;
		}
		cloneNode() {
			stats.nodesCreated++;
			return new TextNode(this.textContent);
		}
	}

	class FakeNode {
		constructor(tag) {
			this.tagName = String(tag || "div").toUpperCase();
			this.nodeType = 1;
			this.id = "";
			this.className = "";
			this._text = "";
			this._innerHTML = "";
			this.childNodes = [];
			this.parentNode = null;
			this.dataset = {};
			this.style = {
				setProperty(k, v) { this[k] = v; },
				removeProperty(k) { delete this[k]; },
			};
			this.attrs = {};
			this.listeners = new Map();
			this.hidden = false;
			this.disabled = false;
			this.value = "";
			this.checked = false;
			this.open = false;
			this.tabIndex = 0;
			this.title = "";
			this.href = "";
			this.src = "";
			this.alt = "";
			this.selectedOptions = [];
			this.options = [];
			this.scrollTop = 0;
			this.scrollHeight = 1000;
			this.clientHeight = 500;
			this.isConnected = true;
			stats.nodesCreated++;
		}
		get children() { return this.childNodes.filter((c) => c.nodeType === 1); }
		get childElementCount() { return this.children.length; }
		get firstChild() { return this.childNodes[0] ?? null; }
		get lastChild() { return this.childNodes[this.childNodes.length - 1] ?? null; }
		get lastElementChild() { const ch = this.children; return ch[ch.length - 1] ?? null; }
		get nextElementSibling() {
			if (!this.parentNode) return null;
			const ch = this.parentNode.children;
			const idx = ch.indexOf(this);
			return idx >= 0 ? ch[idx + 1] ?? null : null;
		}
		_detach(n) {
			if (n.parentNode) {
				const idx = n.parentNode.childNodes.indexOf(n);
				if (idx !== -1) n.parentNode.childNodes.splice(idx, 1);
			}
			n.parentNode = null;
		}
		_insert(nodes, index = this.childNodes.length) {
			let i = index;
			for (const raw of nodes) {
				const n = typeof raw === "string" ? new TextNode(raw) : raw;
				if (n.nodeType === 11) {
					const items = [...n.childNodes];
					n.childNodes = [];
					for (const item of items) {
						this._detach(item);
						item.parentNode = this;
						this.childNodes.splice(i++, 0, item);
					}
				} else {
					this._detach(n);
					n.parentNode = this;
					this.childNodes.splice(i++, 0, n);
				}
			}
		}
		append(...nodes) { this._insert(nodes, this.childNodes.length); }
		prepend(...nodes) { this._insert(nodes, 0); }
		appendChild(n) { this._insert([n], this.childNodes.length); return n; }
		insertBefore(n, ref) {
			if (!ref) return this.appendChild(n);
			const idx = this.childNodes.indexOf(ref);
			this._insert([n], idx === -1 ? this.childNodes.length : idx);
			return n;
		}
		removeChild(n) {
			const idx = this.childNodes.indexOf(n);
			if (idx !== -1) {
				this.childNodes.splice(idx, 1);
				n.parentNode = null;
			}
			return n;
		}
		remove() { this.parentNode?.removeChild(this); }
		replaceWith(...nodes) {
			if (!this.parentNode) return;
			const parent = this.parentNode;
			const idx = parent.childNodes.indexOf(this);
			if (idx === -1) return;
			parent.childNodes.splice(idx, 1);
			this.parentNode = null;
			parent._insert(nodes, idx);
		}
		replaceChildren(...nodes) {
			for (const c of this.childNodes) c.parentNode = null;
			this.childNodes = [];
			this._insert(nodes, 0);
		}
		after(...nodes) {
			if (!this.parentNode) return;
			const idx = this.parentNode.childNodes.indexOf(this);
			if (idx !== -1) this.parentNode._insert(nodes, idx + 1);
		}
		get textContent() {
			if (this.childNodes.length === 0) return this._text;
			return this.childNodes.map((c) => c.textContent).join("");
		}
		set textContent(v) {
			for (const c of this.childNodes) c.parentNode = null;
			this.childNodes = [];
			this._text = String(v ?? "");
		}
		get innerHTML() { return this._innerHTML; }
		set innerHTML(v) {
			stats.innerHTMLSets++;
			this._innerHTML = String(v ?? "");
			for (const c of this.childNodes) c.parentNode = null;
			this.childNodes = [];
			const tagRe = /<([a-zA-Z][a-zA-Z0-9-]*)([^>]*?)(\/?)>/g;
			const stack = [this];
			let m;
			while ((m = tagRe.exec(this._innerHTML))) {
				const tag = m[1];
				const attrStr = m[2] || "";
				const selfClose = m[3] === "/" || /^(path|circle|rect|line|polygon|ellipse|stop|br|hr|img|input)$/i.test(tag);
				const node = new FakeNode(tag);
				const clsM = attrStr.match(/\bclass=["']([^"']*)["']/);
				if (clsM) node.className = clsM[1];
				const idM = attrStr.match(/\bid=["']([^"']*)["']/);
				if (idM) node.id = idM[1];
				const parent = stack[stack.length - 1];
				node.parentNode = parent;
				parent.childNodes.push(node);
				if (!selfClose) stack.push(node);
			}
		}
		cloneNode(deep = false) {
			stats.cloneNodeCalls++;
			const copy = new FakeNode(this.tagName.toLowerCase());
			copy.className = this.className;
			copy.attrs = { ...this.attrs };
			copy.dataset = { ...this.dataset };
			copy._text = this._text;
			if (deep) {
				for (const c of this.childNodes) {
					const cc = c.cloneNode(true);
					cc.parentNode = copy;
					copy.childNodes.push(cc);
				}
			}
			return copy;
		}
		setAttribute(k, v) {
			const val = v === "" ? "" : String(v);
			this.attrs[k] = val;
			if (k === "id") this.id = val;
			else if (k === "class") this.className = val;
			else this[k] = val;
		}
		getAttribute(k) { return this.attrs[k] ?? null; }
		removeAttribute(k) { delete this.attrs[k]; }
		hasAttribute(k) { return k in this.attrs; }
		addEventListener(type, fn) {
			if (!this.listeners.has(type)) this.listeners.set(type, []);
			this.listeners.get(type).push(fn);
		}
		removeEventListener(type, fn) {
			const arr = this.listeners.get(type);
			if (!arr) return;
			const idx = arr.indexOf(fn);
			if (idx !== -1) arr.splice(idx, 1);
		}
		dispatchEvent(ev) {
			const arr = this.listeners.get(ev.type) || [];
			for (const fn of [...arr]) fn(ev);
			return true;
		}
		click() {
			this.onclick?.({ stopPropagation() {}, preventDefault() {}, target: this });
			this.dispatchEvent({ type: "click", stopPropagation() {}, preventDefault() {}, target: this });
		}
		focus() {}
		select() {}
		closest() { return null; }
		contains(other) {
			let cur = other;
			while (cur) {
				if (cur === this) return true;
				cur = cur.parentNode;
			}
			return false;
		}
		getBoundingClientRect() { return { top: 0, left: 0, bottom: 20, right: 100, width: 100, height: 20 }; }
		get classList() {
			const node = this;
			const read = () => new Set(String(node.className || "").split(/\s+/).filter(Boolean));
			return {
				add(...cls) {
					const set = read();
					for (const c of cls) if (c) set.add(c);
					node.className = [...set].join(" ");
				},
				remove(...cls) {
					const set = read();
					for (const c of cls) set.delete(c);
					node.className = [...set].join(" ");
				},
				toggle(cls, force) {
					const set = read();
					if (force === undefined ? set.has(cls) : !force) set.delete(cls);
					else set.add(cls);
					node.className = [...set].join(" ");
					return set.has(cls);
				},
				contains(cls) { return read().has(cls); },
			};
		}
		querySelectorAll(sel) {
			const out = [];
			const parts = sel.split(",").map((s) => s.trim());
			const matchOne = (n, s) => {
				if (n.nodeType !== 1) return false;
				const tokens = s.trim().split(/\s+/);
				const last = tokens[tokens.length - 1];
				const mId = last.match(/#([A-Za-z0-9_-]+)/);
				if (mId && n.id !== mId[1]) return false;
				const clsMatches = [...last.matchAll(/\.([A-Za-z0-9_-]+)/g)].map((m) => m[1]);
				const nodeCls = String(n.className || "").split(/\s+/);
				for (const c of clsMatches) if (!nodeCls.includes(c)) return false;
				const mTag = last.match(/^([A-Za-z0-9_-]+)/);
				if (mTag && n.tagName.toLowerCase() !== mTag[1].toLowerCase()) return false;
				if (last.includes(":not(.live-tail)") && nodeCls.includes("live-tail")) return false;
				const attrMatches = [...last.matchAll(/\[([A-Za-z0-9_-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/g)];
				for (const am of attrMatches) {
					const attrName = am[1];
					const attrVal = am[2] ?? am[3] ?? am[4];
					if (attrName.startsWith("data-")) {
						const dsKey = attrName.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
						if (!(dsKey in n.dataset)) return false;
						if (attrVal !== undefined && String(n.dataset[dsKey]) !== attrVal) return false;
					} else {
						const cur = n.attrs[attrName] ?? n[attrName];
						if (cur === undefined || cur === null) return false;
						if (attrVal !== undefined && String(cur) !== attrVal) return false;
					}
				}
				return true;
			};
			const walk = (node) => {
				for (const c of node.children) {
					if (parts.some((p) => matchOne(c, p))) out.push(c);
					walk(c);
				}
			};
			walk(this);
			return out;
		}
		querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
	}

	class FakeFragment {
		constructor() {
			this.nodeType = 11;
			this.tagName = "#fragment";
			this.childNodes = [];
			stats.nodesCreated++;
		}
		append(...nodes) {
			for (const n of nodes) {
				if (typeof n === "string") this.childNodes.push(new TextNode(n));
				else if (n.nodeType === 11) {
					this.childNodes.push(...n.childNodes);
					n.childNodes = [];
				} else this.childNodes.push(n);
			}
		}
		get textContent() { return this.childNodes.map((c) => c.textContent).join(""); }
	}

	const elementsById = new Map();
	const docListeners = new Map();
	const winListeners = new Map();
	const docElement = new FakeNode("html");
	const body = new FakeNode("body");

	const reg = (id, tag = "div") => {
		const el = new FakeNode(tag);
		el.id = id;
		el.attrs.id = id;
		elementsById.set(id, el);
		body.append(el);
		return el;
	};

	const document = {
		documentElement: docElement,
		body,
		createElement: (tag) => new FakeNode(tag),
		createElementNS: (_ns, tag) => new FakeNode(tag),
		createTextNode: (t) => new TextNode(t),
		createDocumentFragment: () => new FakeFragment(),
		getElementById(id) { return elementsById.get(id) ?? reg(id); },
		querySelector(sel) {
			if (sel.startsWith("#") && !sel.includes(" ") && !sel.includes(".")) {
				const id = sel.slice(1);
				return elementsById.get(id) ?? reg(id);
			}
			return body.querySelector(sel);
		},
		querySelectorAll(sel) { return body.querySelectorAll(sel); },
		addEventListener(type, fn) {
			if (!docListeners.has(type)) docListeners.set(type, []);
			docListeners.get(type).push(fn);
		},
		removeEventListener() {},
		dispatchEvent(ev) {
			for (const fn of docListeners.get(ev.type) || []) fn(ev);
		},
	};

	const store = new Map();
	const localStorage = {
		getItem(k) { stats.lsGets++; return store.has(k) ? store.get(k) : null; },
		setItem(k, v) { stats.lsSets++; store.set(k, String(v)); },
		removeItem(k) { store.delete(k); },
		clear() { store.clear(); },
	};

	const windowObj = {
		innerWidth: 1280,
		innerHeight: 820,
		localStorage,
		location: { reload() {} },
		matchMedia: () => ({ matches: false, addEventListener() {} }),
		addEventListener(type, fn) {
			if (!winListeners.has(type)) winListeners.set(type, []);
			winListeners.get(type).push(fn);
		},
		removeEventListener() {},
		dispatchEvent(ev) {
			for (const fn of winListeners.get(ev.type) || []) fn(ev);
		},
	};

	return { stats, resetStats: () => { for (const k of Object.keys(stats)) stats[k] = 0; }, document, localStorage, window: windowObj, reg };
}

describe("sessions-panel + bots-ui memoization & 1,000-session parity", () => {
	let setupBotsUi;
	let setupSessionsPanel;
	let dom;
	let origDoc;
	let origWin;
	let origLS;

	beforeAll(async () => {
		dom = createTestDom();
		origDoc = globalThis.document;
		origWin = globalThis.window;
		origLS = globalThis.localStorage;
		globalThis.document = dom.document;
		globalThis.window = dom.window;
		globalThis.localStorage = dom.localStorage;
		globalThis.navigator = { clipboard: undefined };
		({ setupBotsUi } = await import("./bots-ui.js"));
		({ setupSessionsPanel } = await import("./sessions-panel.js"));
	});

	afterAll(() => {
		globalThis.document = origDoc;
		globalThis.window = origWin;
		globalThis.localStorage = origLS;
	});

	function createPrefs() {
		return {
			get(key, fallback) {
				const v = dom.localStorage.getItem(`svelka.prefs.${key}`);
				return v === null ? fallback : v;
			},
			set(key, value) {
				dom.localStorage.setItem(`svelka.prefs.${key}`, value);
			},
		};
	}

	test("memoizes botSessionMap across 1,000x10 renders, clones SVG templates, and invalidates on write & storage event", () => {
		const prefs = createPrefs();
		const now = Date.now();
		const sessions = [];
		const botMap = {};
		for (let i = 0; i < 1000; i++) {
			const id = `sess-${String(i).padStart(4, "0")}`;
			sessions.push({
				id,
				firstUserLine: `Session task ${i}`,
				mtimeMs: now - (i % 30) * 86_400_000,
				scope: "work",
				archivedAt: null,
				path: `/tmp/${id}.jsonl`,
			});
			if (i % 10 === 0) botMap[id] = i % 20 === 0 ? "Atlas" : "Lens";
		}
		dom.localStorage.setItem("svelka.prefs.botSessions", JSON.stringify(botMap));

		let activeThreadId = 1;
		const threads = { tabs: [{ id: 1, sessionId: "sess-0001", state: { messages: [] } }] };
		const botsUi = setupBotsUi({
			invoke: async () => [],
			prefs,
			i18n: (s) => s,
			appAlert: () => {},
			showToast: () => {},
			getOpenSessionMenu: () => null,
			getActiveThreadId: () => activeThreadId,
			getThreads: () => threads,
			setThreads: () => {},
			updateThread: () => {},
			getStateMessages: () => [],
			newThread: () => {},
			switchThread: () => {},
			currentScope: () => "work",
			workspaceCwd: () => "/w",
			pinThreadCwd: () => {},
			runnerById: () => null,
			isActiveRunnerRunning: () => false,
			resumeSession: async () => {},
			getRenderStatusBar: () => () => {},
			renderConversation: () => {},
			getThreadModel: () => "m",
			getSessions: () => sessions,
			input: dom.document.createElement("textarea"),
			resizeInput: () => {},
			runPrompt: async () => {},
			modelPicker: dom.document.createElement("select"),
			getPendingOrb: () => null,
			getReplyOrb: () => null,
			getRunOwner: () => null,
		});
		botsUi.setBotCache([
			{ name: "Atlas", color: "#34d399" },
			{ name: "Lens", color: "#a78bfa" },
		]);

		const sp = setupSessionsPanel({
			invoke: async () => [],
			prefs,
			i18n: (s) => s,
			chatDir: "~/Nakata Chat",
			untitledLabel: "Untitled thread",
			workspaceCwd: () => "/w",
			getThreads: () => threads,
			getActiveThreadId: () => activeThreadId,
			getRunningThreads: () => new Set(),
			runnerById: () => null,
			switchThread: () => {},
			getPermissionModeValue: () => "acceptEdits",
			setMode: () => {},
			resumeSession: async () => {},
			rawTitle: () => "Untitled",
			getBotCache: () => botsUi.getBotCache(),
			getBotSessionMap: () => botsUi.botSessionMap(),
			appPrompt: async () => null,
			updateThread: () => {},
			setThreads: () => {},
			setTitle: () => {},
			renderThreadTabs: () => {},
			getStateMessages: () => [],
			onNewThread: () => {},
		});
		sp.setSessions(sessions);

		const origParse = JSON.parse;
		let parseCalls = 0;
		JSON.parse = (...args) => { parseCalls++; return origParse(...args); };
		try {
			dom.resetStats();
			for (let r = 0; r < 10; r++) sp.renderSessions();
			expect(parseCalls).toBe(1);
			expect(dom.stats.lsGets).toBe(1);
			expect(dom.stats.innerHTMLSets).toBe(2);
			// 1,000 pin SVGs (3 nodes each) + 1,000 more SVGs (4 nodes each) on render #1; 0 on renders #2..#10
			expect(dom.stats.cloneNodeCalls).toBe(7000);
			const groupsEl = dom.document.getElementById("session-groups");
			expect(groupsEl.querySelectorAll(".session-thread")).toHaveLength(1000);
			expect(groupsEl.querySelectorAll(".session-bot-dot")).toHaveLength(100);

			// Invalidate via write helper: rememberBotForThread -> immediate visibility
			botsUi.threadBots.set(1, { name: "Atlas", color: "#34d399" });
			botsUi.rememberBotForThread(1);
			sp.renderSessions();
			expect(botsUi.botSessionMap()["sess-0001"]).toBe("Atlas");
			expect(groupsEl.querySelectorAll(".session-bot-dot")).toHaveLength(101);

			// forgetBotSession removes binding
			botsUi.forgetBotSession("sess-0001");
			sp.renderSessions();
			expect(botsUi.botSessionMap()["sess-0001"]).toBeUndefined();
			expect(groupsEl.querySelectorAll(".session-bot-dot")).toHaveLength(100);

			// Invalidate via external window storage event (replace map with 1 entry -> drops 100 old dots & adds 1 new dot)
			dom.localStorage.setItem("svelka.prefs.botSessions", JSON.stringify({ "sess-0001": "Lens" }));
			dom.window.dispatchEvent({ type: "storage", key: "svelka.prefs.botSessions" });
			sp.renderSessions();
			expect(botsUi.botSessionMap()["sess-0001"]).toBe("Lens");
			expect(groupsEl.querySelectorAll(".session-bot-dot")).toHaveLength(1);

			// Bad condition: corrupt JSON in storage caches {} safely without repeated parses
			dom.localStorage.setItem("svelka.prefs.botSessions", "{not valid json");
			dom.window.dispatchEvent({ type: "storage", key: "svelka.prefs.botSessions" });
			parseCalls = 0;
			for (let r = 0; r < 5; r++) expect(botsUi.botSessionMap()).toEqual({});
			expect(parseCalls).toBe(1);
			sp.renderSessions();
			expect(groupsEl.querySelectorAll(".session-bot-dot")).toHaveLength(0);

			// Pin toggle moves session into PINNED group
			const pinBtn = groupsEl.querySelectorAll(".session-thread")[5].querySelector(".session-pin");
			pinBtn.click();
			expect(groupsEl.querySelector(".session-group")?.textContent).toBe("PINNED");
		} finally {
			JSON.parse = origParse;
		}
	});
});

describe("app.js renderLedger + refreshRunChain 500-tool parity & edge cases", () => {
	let dom;
	let runEventCb = null;
	let capturedReqId = null;
	let resolveRun = null;
	const timers = new Set();

	beforeAll(async () => {
		dom = createTestDom();
		globalThis.document = dom.document;
		globalThis.window = dom.window;
		globalThis.localStorage = dom.localStorage;
		globalThis.navigator = { clipboard: undefined };
		globalThis.MutationObserver = class { observe() {} disconnect() {} };
		globalThis.ResizeObserver = class { observe() {} disconnect() {} };
		globalThis.getComputedStyle = () => ({ getPropertyValue: () => "" });
		globalThis.history = { replaceState() {} };
		globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
		globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
		globalThis.Event = class Event { constructor(type) { this.type = type; } };
		globalThis.CustomEvent = class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } };

		for (const id of [
			"messages", "conversation", "ledger-items", "plan-card", "plan-list",
			"prompt-input", "prompt-form", "permission-mode", "model-picker", "effort-picker",
			"onboarding", "onboarding-workspace", "onboarding-model", "onboarding-start",
			"workspace", "settings-workspace", "settings-theme", "settings-dialog",
			"palette-input", "palette-backdrop", "new-thread", "stop-button",
			"session-groups", "session-empty", "session-search", "session-title",
			"account-label", "account-label-2", "session-label", "meta-session",
			"meta-mode", "sb-mode", "toast", "plus-menu", "scroll-latest",
			"artifacts-list", "timeline-list", "timeline-pane", "status-bar",
			"terminal-pane", "terminal-output", "terminal-status", "terminal-start", "terminal-kill", "terminal-input",
		]) {
			dom.reg(id);
		}
		dom.document.getElementById("timeline-pane").hidden = true;
		dom.document.getElementById("conversation").append(dom.document.getElementById("messages"));
		const perm = dom.document.getElementById("permission-mode");
		perm.value = "acceptEdits";
		perm.selectedOptions = [{ textContent: "Edit" }];
		const mp = dom.document.getElementById("model-picker");
		mp.value = "deepseek-v4-pro";

		for (const tab of ["files", "preview", "terminal", "git", "web"]) {
			const b = dom.document.createElement("button");
			b.dataset.railTab = tab;
			dom.document.body.append(b);
		}
		for (const view of ["sessions", "artifacts", "settings", "multi", "swarm"]) {
			const b = dom.document.createElement("button");
			b.className = "nav-btn";
			b.dataset.view = view;
			dom.document.body.append(b);
		}

		globalThis.window.__TAURI__ = {
			core: {
				invoke: async (cmd, args) => {
					if (cmd === "run_svelka") {
						capturedReqId = args.requestId;
						return new Promise((r) => { resolveRun = r; });
					}
					if (cmd === "is_sandboxed") return false;
					if (cmd === "read_file") return "line 1\nline 2\nline 3\n";
					return [];
				},
			},
			event: {
				listen: async (ch, fn) => {
					if (ch === "svelka://run-event") runEventCb = fn;
					return () => { if (ch === "svelka://run-event") runEventCb = null; };
				},
			},
		};

		const origSetInterval = globalThis.setInterval;
		const origSetTimeout = globalThis.setTimeout;
		globalThis.setInterval = (fn, ms) => { const id = origSetInterval(fn, ms); timers.add(id); return id; };
		globalThis.setTimeout = (fn, ms) => { const id = origSetTimeout(fn, ms); if (ms >= 100) timers.add(id); return id; };

		await import("./app.js");
		globalThis.setInterval = origSetInterval;
		globalThis.setTimeout = origSetTimeout;
	});

	afterAll(() => {
		resolveRun?.({ sessionId: "s-done", isError: false, result: "Done", steered: [] });
		for (const id of timers) { clearInterval(id); clearTimeout(id); }
	});

	test("500 streamed tools keep lazy feed-detail, preserve openSteps & signatureShellGroups, and isolate threads", async () => {
		dom.document.getElementById("prompt-input").value = "Run 500 tool parity check";
		dom.document.getElementById("prompt-form").dispatchEvent({ type: "submit", preventDefault() {} });
		await new Promise((r) => setTimeout(r, 20));
		expect(runEventCb).toBeTruthy();
		expect(capturedReqId).toBeTruthy();

		const origStringify = JSON.stringify;
		let stringifyCount = 0;
		JSON.stringify = (...args) => { stringifyCount++; return origStringify(...args); };

		try {
			dom.resetStats();
			for (let i = 0; i < 500; i++) {
				const id = `parity-tool-${i}`;
				const isEdit = i % 50 === 0;
				const name = isEdit ? "Edit" : "Bash";
				const input = isEdit
					? { file_path: `src/f${i}.ts`, old_string: "line 2", new_string: `line 2 // ${i}` }
					: { command: `echo ${i}` };
				runEventCb({ payload: { runId: capturedReqId, event: { type: "tool_call", id, name, input } } });
				// Open step #5 while streaming to verify openSteps survives subsequent 494 tools
				if (i === 5) {
					const stepRow = dom.document.getElementById("messages").querySelectorAll(".run-step-row")[5];
					stepRow.click();
				}
				runEventCb({
					payload: {
						runId: capturedReqId,
						event: { type: "tool_result", id, name, content: `out-${i}`, is_error: i === 123 },
					},
				});
			}

			const ledger = dom.document.getElementById("ledger-items");
			const feedRows = ledger.querySelectorAll(".feed-tool");
			expect(feedRows).toHaveLength(500);
			// Lazy detail: JSON.stringify was NOT run 250,000 times during streaming
			expect(stringifyCount).toBeLessThan(1500);
			expect(dom.stats.nodesCreated).toBeLessThan(20_000);

			// Feed detail is empty/hidden until clicked, then lazily formatted on click
			const row0 = feedRows[0];
			expect(row0.querySelector(".feed-detail")?.hidden).toBe(true);
			expect(row0.querySelector(".feed-detail")?.textContent).toBe("");
			row0.click();
			expect(row0.classList.contains("expanded")).toBe(true);
			expect(row0.getAttribute("aria-expanded")).toBe("true");
			expect(row0.querySelector(".feed-detail")?.hidden).toBe(false);
			expect(row0.querySelector(".feed-detail")?.textContent).toContain("in  {");
			expect(row0.querySelector(".feed-detail")?.textContent).toContain("out out-0");

			// Step #5 stayed open across 494 subsequent tool calls/results
			const steps = dom.document.getElementById("messages").querySelectorAll(".run-step");
			expect(steps).toHaveLength(500);
			expect(steps[5].classList.contains("open")).toBe(true);
			expect(steps[5].querySelector(".run-step-detail")?.textContent).toContain("echo 5");

			// Edit step #0 rendered diff-card, and error step #123 rendered error + step-face
			expect(steps[0].querySelector(".diff-card")?.textContent).toContain("src/f0.ts");
			expect(steps[123].classList.contains("error")).toBe(true);
			expect(steps[123].querySelector(".step-face")).toBeTruthy();

			// Signature mode: contiguous settled shell steps fold into command groups while keeping failed step #123 outside
			dom.document.documentElement.classList.add("ui-signature");
			runEventCb({ payload: { runId: capturedReqId, event: { type: "tool_call", id: "sig-extra-1", name: "Bash", input: { command: "pwd" } } } });
			runEventCb({ payload: { runId: capturedReqId, event: { type: "tool_result", id: "sig-extra-1", name: "Bash", content: "/w", is_error: false } } });
			const groups = dom.document.getElementById("messages").querySelectorAll(".run-step-command-group");
			expect(groups.length).toBeGreaterThan(0);
			const detailsEl = groups[0].querySelector(".run-command-details");
			detailsEl.open = true;
			// Next settled Bash extends existing group and preserves details.open
			runEventCb({ payload: { runId: capturedReqId, event: { type: "tool_call", id: "sig-extra-2", name: "Bash", input: { command: "ls" } } } });
			runEventCb({ payload: { runId: capturedReqId, event: { type: "tool_result", id: "sig-extra-2", name: "Bash", content: "a", is_error: false } } });
			const groupsAfter = dom.document.getElementById("messages").querySelectorAll(".run-step-command-group");
			expect(groupsAfter[0].querySelector(".run-command-details")?.open).toBe(true);

			// Thread switch resets ledger cleanly without leaking previous thread's 500 rows
			dom.document.documentElement.classList.remove("ui-signature");
			dom.document.getElementById("new-thread").click();
			expect(ledger.querySelectorAll(".feed-tool")).toHaveLength(0);
			expect(ledger.querySelector("#proof-state")).toBeTruthy();
		} finally {
			JSON.stringify = origStringify;
		}
	});
});
