/**
 * Right-rail panes and layout controllers:
 * - Drag pane resizers (left sidebar, right rail, bottom terminal)
 * - Embedded Live & Web (WKWebView) panes + tab switching
 * - Session Timeline rail
 * - Terminal PTY pane
 * - Git Review pane (worktrees, status, diff, stage/revert, commit)
 */

export const GIT_STATUS_LABELS = {
	M: "modified",
	A: "added",
	D: "deleted",
	R: "renamed",
	C: "copied",
	U: "updated",
	"?": "untracked",
};

/** Human-readable label for a short git status code. */
export function gitStatusLabel(code) {
	return GIT_STATUS_LABELS[code] ?? code;
}

/** First non-empty line of a timeline entry, capped for the rail. */
export function tlSnippet(text, max = 64) {
	const firstLine = (text ?? "").split("\n").find((line) => line.trim()) ?? "";
	const trimmed = firstLine.trim();
	return trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed;
}

/** Normalize user-entered URL or search query for the embedded Web pane. */
export function normalizeWebUrl(raw) {
	const s = (raw ?? "").trim();
	if (!s) return "";
	if (/^https?:\/\//i.test(s)) return s;
	if (/^[^\s]+\.[^\s]+$/.test(s)) return `https://${s}`;
	return `https://www.google.com/search?q=${encodeURIComponent(s)}`;
}

/** Return the visible tail of a timeline along with any trimmed count. */
export function visibleTimelineEntries(timeline = [], maxEntries = 200) {
	if (timeline.length <= maxEntries) return { visible: timeline, trimmed: 0 };
	return {
		visible: timeline.slice(-maxEntries),
		trimmed: timeline.length - maxEntries,
	};
}

/**
 * Wire a drag handle to resize a grid pane. `apply` receives the new pane
 * dimension and persists it. Vertical handles (axis "x") resize width; the
 * bottom handle (axis "y") resizes height.
 */
export function setupPaneResizer(handle, targetSelector, apply, dragSign = -1, axis = "x") {
	if (!handle) return;
	handle.addEventListener("pointerdown", (event) => {
		event.preventDefault();
		handle.classList.add("dragging");
		const startPos = axis === "y" ? event.clientY : event.clientX;
		const rect = document.querySelector(targetSelector).getBoundingClientRect();
		const startSize = axis === "y" ? rect.height : rect.width;
		const onMove = (moveEvent) => {
			const pos = axis === "y" ? moveEvent.clientY : moveEvent.clientX;
			apply(startSize + dragSign * (pos - startPos));
		};
		const onUp = () => {
			handle.classList.remove("dragging");
			window.removeEventListener("pointermove", onMove);
			window.removeEventListener("pointerup", onUp);
		};
		window.addEventListener("pointermove", onMove);
		window.addEventListener("pointerup", onUp);
	});
}

/**
 * Create a CSS-variable pane dimension applier backed by `prefs`.
 */
export function makePaneWidthApplier(prefs, cssVar, prefKey, clampFn) {
	const apply = (width) => {
		const clamped = clampFn(width, window.innerWidth);
		document.documentElement.style.setProperty(cssVar, `${clamped}px`);
		prefs.set(prefKey, String(clamped));
		return clamped;
	};
	const saved = Number(prefs.get(prefKey, ""));
	if (Number.isFinite(saved) && saved > 0) apply(saved);
	return apply;
}

/**
 * Setup right-rail tabs, resizers, Web/Live panes, Timeline, Terminal, and Git review.
 */
export function setupRailPanes(deps) {
	const {
		invoke,
		listenEvents,
		prefs,
		createAnsiTerminal,
		extractToolFilePath,
		clampLeftWidth,
		clampRailWidth,
		clampWebRailWidth,
		webRailMin,
		clampTermHeight,
		workspaceCwd,
		getState,
		getArtifacts,
		getInputEl,
		resizeInput,
		getAppSandboxed,
	} = deps;

	const messages = document.querySelector("#messages");
	const railTabs = [...document.querySelectorAll(".rail-tab")];
	const explorerPane = document.querySelector("#explorer");
	const previewPane = document.querySelector("#preview-pane");
	const timelinePane = document.querySelector("#timeline-pane");
	const timelineList = document.querySelector("#timeline-list");
	const terminalPane = document.querySelector("#terminal-pane");
	const termOutput = document.querySelector("#term-output");
	const termInput = document.querySelector("#term-input");
	const termKill = document.querySelector("#term-kill");
	const termAddChat = document.querySelector("#term-add-chat");
	const termStart = document.querySelector("#term-start");
	const termStatus = document.querySelector("#term-status");
	const terminalTab = document.querySelector('[data-rail-tab="terminal"]');
	const gitPane = document.querySelector("#git-pane");
	const livePane = document.querySelector("#live-pane");
	const webPane = document.querySelector("#web-pane");
	const gitList = document.querySelector("#git-list");
	const gitRefresh = document.querySelector("#git-refresh");
	const gitMessage = document.querySelector("#git-message");
	const gitCommitBtn = document.querySelector("#git-commit");
	const gitBranch = document.querySelector("#git-branch");
	const gitLastTurn = document.querySelector("#git-last-turn");
	const gitWorktree = document.querySelector("#git-worktree");

	let timelineDirty = false;
	let termId = null;
	let termBuffer = createAnsiTerminal();
	let termUnlisten = null;
	let termExitUnlisten = null;
	let termStarting = false;
	let terminalState = "idle";

	let gitChanges = [];
	let gitBranchName = "—";
	let gitLastTurnOnly = false;
	let gitSelected = null;
	let gitWorktrees = [];
	let gitWorktreePath = "";
	let gitError = "";
	let gitRequest = 0;
	let gitBusy = false;

	let maybeLoadLive = () => {};
	let syncWebBounds = () => {};
	let hideWebView = () => {};
	let showWebTab = () => {};
	let openMultiChat = () => {};
	let captureMultiChatUrl = async () => null;
	let ensureWebRailWidth = () => {};

	function setupResizers() {
		const railResizer = document.querySelector("#rail-resizer");
		const leftResizer = document.querySelector("#left-resizer");
		const bottomResizer = document.querySelector("#bottom-resizer");
		const applyRailWidthRaw = makePaneWidthApplier(prefs, "--rail-width", "railWidth", (width, viewport) =>
			webPane.hidden ? clampRailWidth(width, viewport) : clampWebRailWidth(width, viewport),
		);
		const applyRailWidth = (width) => {
			const clamped = applyRailWidthRaw(width);
			syncWebBounds();
			return clamped;
		};
		ensureWebRailWidth = () => {
			if (document.querySelector("#right-rail").getBoundingClientRect().width < webRailMin) {
				applyRailWidth(webRailMin);
			}
		};
		setupPaneResizer(railResizer, "#right-rail", applyRailWidth);
		setupPaneResizer(leftResizer, "#left-panel", makePaneWidthApplier(prefs, "--left-width", "leftWidth", clampLeftWidth), 1);
		setupPaneResizer(bottomResizer, "#terminal-pane", makePaneWidthApplier(prefs, "--term-height", "termHeight", clampTermHeight), -1, "y");
	}

	function webSlotRect() {
		const pane = document.querySelector("#web-pane").getBoundingClientRect();
		const head = document.querySelector("#web-pane .webpane-head").getBoundingClientRect();
		const cocoaInset = /Mac/i.test(navigator.platform) ? head.height : 0;
		return {
			x: pane.left,
			y: head.bottom + cocoaInset,
			width: pane.width,
			height: Math.max(1, pane.bottom - head.bottom - cocoaInset),
		};
	}

	function setupWebPanes() {
		const tauriInvoke = window.__TAURI__?.core?.invoke;
		const liveUrl = document.querySelector("#live-url");
		const liveFrame = document.querySelector("#live-frame");
		const webUrl = document.querySelector("#web-url");
		const webFrame = document.querySelector("#web-frame");

		const navLive = () => {
			const u = liveUrl.value.trim();
			if (u) liveFrame.src = u;
		};
		maybeLoadLive = () => {
			if (liveFrame.src === "about:blank" && liveUrl.value.trim()) navLive();
		};
		document.querySelector("#live-go").addEventListener("click", navLive);
		document.querySelector("#live-reload").addEventListener("click", navLive);
		liveUrl.addEventListener("keydown", (e) => {
			if (e.key === "Enter") navLive();
		});

		let webLoaded = false;
		const showWeb = (raw) => {
			const u = normalizeWebUrl(raw);
			if (!u) return;
			webLoaded = true;
			tauriInvoke?.("web_show", { url: u, ...webSlotRect() });
		};
		let boundsFrame = 0;
		let boundsRunning = false;
		let boundsDirty = false;
		const flushWebBounds = async () => {
			if (!webLoaded || webPane.hidden) return;
			if (boundsRunning) { boundsDirty = true; return; }
			boundsRunning = true;
			try {
				do {
					boundsDirty = false;
					await tauriInvoke?.("web_show", { url: "", ...webSlotRect() });
				} while (boundsDirty && !webPane.hidden);
			} finally { boundsRunning = false; }
		};
		syncWebBounds = () => {
			if (!webLoaded || webPane.hidden || boundsFrame) return;
			boundsFrame = requestAnimationFrame(() => {
				boundsFrame = 0;
				void flushWebBounds();
			});
		};
		hideWebView = () => {
			if (webLoaded) tauriInvoke?.("web_hide", {});
		};
		showWebTab = async () => {
			if (webLoaded) { syncWebBounds(); return; }
			try {
				const existing = await tauriInvoke?.("web_current_url", {});
				if (existing) {
					webLoaded = true;
					webUrl.value = existing;
					syncWebBounds();
					return;
				}
			} catch { /* Browser hasn't been opened yet. */ }
			if (webLoaded) { syncWebBounds(); return; }
			showWeb("https://www.google.com");
		};
		openMultiChat = (url) => { showRailTab("web"); showWeb(url); };
		captureMultiChatUrl = async () => tauriInvoke ? tauriInvoke("web_current_url", {}) : null;

		document.querySelector("#web-go").addEventListener("click", () => showWeb(webUrl.value));
		document.querySelector("#web-reload").addEventListener("click", () => showWeb(webUrl.value));
		webUrl.addEventListener("keydown", (e) => {
			if (e.key === "Enter") showWeb(webUrl.value);
		});
		document.querySelector("#web-back").addEventListener("click", () => tauriInvoke?.("web_back", {}));
		document.querySelector("#web-fwd").addEventListener("click", () => tauriInvoke?.("web_forward", {}));
		const webExpand = document.querySelector("#web-expand");
		webExpand.addEventListener("click", () => {
			const maximized = document.body.classList.toggle("web-max");
			webExpand.title = maximized ? "WEB panelini küçült" : "WEB panelini büyüt";
			webExpand.setAttribute("aria-label", webExpand.title);
			webExpand.setAttribute("aria-pressed", String(maximized));
			syncWebBounds();
		});
		new ResizeObserver(() => {
			if (!webPane.hidden) syncWebBounds();
		}).observe(webFrame);
		window.addEventListener("resize", () => {
			if (!webPane.hidden) syncWebBounds();
		});
	}

	function scrollToMessage(messageIndex) {
		const target = messages.querySelector(`.message[data-msg-index="${Number(messageIndex)}"]`);
		target?.scrollIntoView({ behavior: "smooth", block: "end" });
	}

	function timelineNode(entry) {
		const row = document.createElement("button");
		row.type = "button";
		row.className = "tl-entry";
		const dot = document.createElement("span");
		dot.className = "tl-dot";
		const body = document.createElement("span");
		body.className = "tl-body";
		const who = document.createElement("span");
		who.className = "tl-who";
		const text = document.createElement("span");
		text.className = "tl-text";
		if (entry.kind === "user") {
			row.classList.add("tl-user");
			who.textContent = "YOU";
			text.textContent = tlSnippet(entry.text);
			row.dataset.messageIndex = String(entry.messageIndex ?? "");
			row.addEventListener("click", () => scrollToMessage(entry.messageIndex));
		} else if (entry.kind === "assistant") {
			row.classList.add("tl-assistant");
			who.textContent = "NAKATA";
			text.textContent = tlSnippet(entry.text);
			row.dataset.messageIndex = String(entry.messageIndex ?? "");
			row.addEventListener("click", () => scrollToMessage(entry.messageIndex));
		} else if (entry.kind === "tool") {
			row.classList.add("tl-tool");
			row.disabled = true;
			who.textContent = "TOOL";
			const detail = extractToolFilePath(entry.name, entry.input) ?? entry.input?.command ?? "";
			text.textContent = entry.name
				? `${entry.name}${detail ? ` · ${tlSnippet(String(detail), 48)}` : ""}`
				: "tool";
			if ((entry.count ?? 1) > 1) text.textContent += ` ×${entry.count}`;
		} else if (entry.kind === "verify") {
			row.classList.add("tl-verify");
			row.disabled = true;
			who.textContent = "VERIFY";
			text.textContent = entry.verdict ?? "";
		} else if (entry.kind === "error") {
			row.classList.add("tl-error");
			who.textContent = "ERROR";
			text.textContent = tlSnippet(entry.text);
			row.dataset.messageIndex = String(entry.messageIndex ?? "");
			row.addEventListener("click", () => scrollToMessage(entry.messageIndex));
		}
		body.append(who, text);
		row.append(dot, body);
		return row;
	}

	function renderTimeline() {
		if (!timelineList) return;
		if (timelinePane?.hidden) {
			timelineDirty = true;
			return;
		}
		timelineDirty = false;
		timelineList.replaceChildren();
		const timeline = getState().timeline;
		if (timeline.length === 0) {
			const p = document.createElement("p");
			p.className = "tl-empty";
			p.textContent = "Run a session to see its chronology here.";
			timelineList.append(p);
			return;
		}
		const { visible, trimmed } = visibleTimelineEntries(timeline, 200);
		if (trimmed > 0) {
			const p = document.createElement("p");
			p.className = "tl-empty";
			p.textContent = `…${trimmed} earlier entries`;
			timelineList.append(p);
		}
		for (const entry of visible) {
			timelineList.append(timelineNode(entry));
		}
		timelineList.scrollTop = timelineList.scrollHeight;
	}

	// ---- Terminal pane ----------------------------------------------------
	function termAppend(chunk) {
		termBuffer.push(chunk);
		termOutput.innerHTML = termBuffer.html;
		termOutput.scrollTop = termOutput.scrollHeight;
	}

	function syncTerminalUi() {
		const signature = document.documentElement.classList.contains("ui-signature");
		if (signature) {
			const open = !terminalPane.hidden;
			terminalTab.setAttribute("role", "tab");
			terminalTab.setAttribute("aria-selected", "false");
			terminalTab.setAttribute("aria-expanded", String(open));
			terminalTab.setAttribute("aria-label", open ? "Hide terminal" : "Show terminal");
			termStatus.textContent = {
				idle: "Not started",
				starting: "Starting shell",
				running: "Shell running",
				ended: "Shell ended",
				error: "Shell unavailable",
			}[terminalState];
			termStatus.dataset.state = terminalState;
			termStart.hidden = terminalState === "running" || terminalState === "starting";
			termKill.disabled = terminalState !== "running";
			termInput.disabled = terminalState !== "running";
		} else {
			terminalTab.setAttribute("role", "tab");
			terminalTab.setAttribute("aria-selected", "false");
			terminalTab.removeAttribute("aria-expanded");
			terminalTab.removeAttribute("aria-label");
			termInput.disabled = false;
			termKill.disabled = false;
			termStart.hidden = true;
		}
	}

	function terminalEnded(id) {
		if (id !== termId) return;
		const hadFocus = termInput === document.activeElement;
		termUnlisten?.();
		termExitUnlisten?.();
		termUnlisten = null;
		termExitUnlisten = null;
		termId = null;
		terminalState = "ended";
		syncTerminalUi();
		if (hadFocus && !terminalPane.hidden && document.documentElement.classList.contains("ui-signature")) termStart.focus();
	}

	async function ensureTerminal() {
		if (termId || termStarting) {
			if (termId && !terminalPane.hidden && document.documentElement.classList.contains("ui-signature")) termInput.focus();
			return;
		}
		termStarting = true;
		terminalState = "starting";
		syncTerminalUi();
		const earlyChunks = [];
		let earlyExit = null;
		try {
			termUnlisten = listenEvents("svelka://term-output", (raw) => {
				const payload = raw?.payload ?? raw;
				if (!termId) { earlyChunks.push(payload); return; }
				if (payload.termId !== termId) return;
				termAppend(payload.chunk);
			});
			termExitUnlisten = listenEvents("svelka://term-exit", (raw) => {
				const payload = raw?.payload ?? raw;
				if (!termId) { earlyExit = payload.termId; return; }
				terminalEnded(payload.termId);
			});
			await Promise.all([termUnlisten.ready, termExitUnlisten.ready]);
			termId = await invoke("spawn_terminal", { cwd: workspaceCwd() });
			for (const payload of earlyChunks) if (payload.termId === termId) termAppend(payload.chunk);
			terminalState = "running";
			if (earlyExit === termId) terminalEnded(termId);
			else {
				syncTerminalUi();
				if (!terminalPane.hidden && document.documentElement.classList.contains("ui-signature")) termInput.focus();
			}
		} catch (error) {
			termUnlisten?.();
			termExitUnlisten?.();
			termUnlisten = null;
			termExitUnlisten = null;
			terminalState = "error";
			termAppend(`[terminal] could not start shell: ${error instanceof Error ? error.message : String(error)}\n`);
			syncTerminalUi();
		} finally {
			termStarting = false;
		}
	}

	async function termSend() {
		const line = termInput.value;
		if (!line.trim() || !termId) return;
		try {
			await invoke("term_input", { termId, line });
			if (!document.documentElement.classList.contains("ui-signature")) termAppend(`❯ ${line}\n`);
			termInput.value = "";
		} catch (error) {
			termAppend(`[terminal] ${error instanceof Error ? error.message : String(error)}\n`);
			if (document.documentElement.classList.contains("ui-signature")) {
				await termClose();
				terminalState = "error";
				syncTerminalUi();
			}
		}
	}

	async function termClose() {
		const hadFocus = terminalPane.contains(document.activeElement);
		if (termId) {
			try { await invoke("term_kill", { termId }); } catch {}
		}
		termUnlisten?.();
		termExitUnlisten?.();
		termUnlisten = null;
		termExitUnlisten = null;
		termId = null;
		if (!document.documentElement.classList.contains("ui-signature")) {
			termBuffer = createAnsiTerminal();
			termOutput.innerHTML = "";
		}
		terminalState = "ended";
		syncTerminalUi();
		if (hadFocus && !terminalPane.hidden && document.documentElement.classList.contains("ui-signature")) termStart.focus();
	}

	function termAddToChat() {
		const selected = window.getSelection();
		const selection = termOutput.contains(selected?.anchorNode) && termOutput.contains(selected?.focusNode)
			? selected.toString().trim()
			: "";
		const payload = selection || termOutput.textContent.trim();
		if (!payload) return;
		const input = getInputEl();
		input.value = (input.value ? input.value + "\n" : "") + payload;
		resizeInput();
		input.focus();
	}

	// ---- Git review pane --------------------------------------------------
	function gitPayload(worktree = gitWorktreePath) {
		return { cwd: workspaceCwd(), worktree: worktree || null };
	}

	function renderGitWorktrees() {
		gitWorktree.replaceChildren();
		for (const item of gitWorktrees) {
			const option = document.createElement("option");
			option.value = item.path;
			option.textContent = item.locked ? `${item.branch} · locked` : item.branch;
			option.title = item.path;
			gitWorktree.append(option);
		}
		gitWorktree.value = gitWorktreePath;
		gitWorktree.hidden = gitWorktrees.length < 2;
	}

	function gitActionButton(label, onClick) {
		const button = document.createElement("button");
		button.type = "button";
		button.className = "git-action";
		button.textContent = label;
		button.disabled = gitBusy;
		button.addEventListener("click", onClick);
		return button;
	}

	async function gitAct(path, command) {
		if (gitBusy) return;
		gitBusy = true;
		const worktree = gitWorktreePath;
		try {
			await invoke(command, { ...gitPayload(worktree), path });
		} catch (error) {
			gitError = error instanceof Error ? error.message : String(error);
		} finally {
			gitBusy = false;
		}
		void loadGit();
	}

	function gitChangeRow(change) {
		const row = document.createElement("div");
		row.className = "git-change";
		const code = change.worktree === " " ? change.index : change.worktree;
		const badge = document.createElement("span");
		badge.className = `git-badge${change.index !== " " ? " staged" : ""}`;
		badge.textContent = gitStatusLabel(code || change.index);
		const name = document.createElement("button");
		name.type = "button";
		name.className = "git-name";
		name.textContent = change.path;
		name.title = "Toggle diff";
		name.addEventListener("click", () => {
			gitSelected = gitSelected === change.path ? null : change.path;
			renderGit();
		});
		const actions = document.createElement("div");
		actions.className = "git-actions";
		actions.append(
			gitActionButton("Stage", () => void gitAct(change.path, "git_stage")),
			gitActionButton("Revert", () => void gitAct(change.path, "git_revert")),
		);
		row.append(badge, name, actions);
		if (gitSelected === change.path) {
			const diff = document.createElement("pre");
			diff.className = "git-diff";
			diff.textContent = "Loading diff…";
			row.append(diff);
			const worktree = gitWorktreePath;
			void invoke("git_diff", { ...gitPayload(worktree), path: change.path })
				.then((text) => {
					if (gitWorktreePath === worktree && gitSelected === change.path) {
						diff.textContent = text || "(no diff)";
					}
				})
				.catch((error) => {
					if (gitWorktreePath === worktree && gitSelected === change.path) {
						diff.textContent = error instanceof Error ? error.message : String(error);
					}
				});
		}
		return row;
	}

	function renderGit() {
		gitList.replaceChildren();
		const selectedWorktree = gitWorktrees.find((item) => item.path === gitWorktreePath);
		const canFilterLastTurn = selectedWorktree?.current === true;
		gitLastTurn.disabled = !canFilterLastTurn || gitBusy;
		gitLastTurn.title = canFilterLastTurn
			? "Only show files the agent touched this session"
			: "Last turn is only available for the active workspace worktree";
		if (gitError) {
			const error = document.createElement("p");
			error.className = "git-error";
			error.textContent = gitError;
			gitList.append(error);
		}
		const artifacts = getArtifacts();
		const scoped = gitLastTurnOnly && canFilterLastTurn
			? gitChanges.filter((change) => artifacts.includes(change.path))
			: gitChanges;
		gitLastTurn.classList.toggle("active", gitLastTurnOnly);
		if (scoped.length === 0) {
			const p = document.createElement("p");
			p.className = "git-empty";
			p.textContent = gitLastTurnOnly
				? "No working-tree changes from this session's files"
				: "Working tree clean";
			gitList.append(p);
			return;
		}
		for (const change of scoped) gitList.append(gitChangeRow(change));
	}

	async function loadGit() {
		const request = ++gitRequest;
		const cwd = workspaceCwd();
		gitError = "";
		try {
			const worktrees = await invoke("git_worktrees", { cwd });
			if (request !== gitRequest) return;
			gitWorktrees = worktrees;
			if (!gitWorktrees.some((item) => item.path === gitWorktreePath)) {
				gitWorktreePath = gitWorktrees.find((item) => item.current)?.path ?? gitWorktrees[0]?.path ?? "";
			}
			renderGitWorktrees();
			const payload = { cwd, worktree: gitWorktreePath || null };
			const [changes, branch] = await Promise.all([
				invoke("git_status", payload),
				invoke("git_branch", payload),
			]);
			if (request !== gitRequest) return;
			gitChanges = changes;
			gitBranchName = branch;
		} catch (error) {
			if (request !== gitRequest) return;
			gitChanges = [];
			gitBranchName = "—";
			gitError = error instanceof Error ? error.message : String(error);
		}
		gitBranch.textContent = gitBranchName;
		renderGit();
	}

	async function gitCommit() {
		const message = gitMessage.value.trim();
		if (!message || gitBusy) return;
		gitBusy = true;
		const worktree = gitWorktreePath;
		try {
			await invoke("git_commit", { ...gitPayload(worktree), message });
			gitMessage.value = "";
		} catch (error) {
			gitError = error instanceof Error ? error.message : String(error);
		} finally {
			gitBusy = false;
		}
		void loadGit();
	}

	function showRailTab(name) {
		if (name === "terminal") {
			if (getAppSandboxed()) return;
			const wasOpen = !terminalPane.hidden;
			terminalPane.hidden = wasOpen;
			syncTerminalUi();
			if (!wasOpen) void ensureTerminal();
			else if (document.activeElement === termInput) terminalTab.focus();
			return;
		}
		const terminalHadFocus = terminalPane.contains(document.activeElement);
		document.body.classList.toggle("multi-max", name === "multi");
		if (name !== "web" && document.body.classList.contains("web-max")) {
			document.body.classList.remove("web-max");
			const expand = document.querySelector("#web-expand");
			if (expand) {
				expand.setAttribute("aria-pressed", "false");
				expand.setAttribute("aria-label", "WEB panelini büyüt");
				expand.title = "WEB panelini büyüt";
			}
		}
		for (const button of railTabs) {
			const active = button.dataset.railTab === name;
			button.classList.toggle("active", active);
			button.setAttribute("aria-selected", String(active));
		}
		explorerPane.hidden = name !== "files";
		previewPane.hidden = name !== "preview";
		gitPane.hidden = name !== "git";
		timelinePane.hidden = name !== "timeline";
		livePane.hidden = name !== "live";
		webPane.hidden = name !== "web";
		document.querySelector("#multi-pane").hidden = name !== "multi";
		terminalPane.hidden = true;
		syncTerminalUi();
		if (name === "timeline" && timelineDirty) renderTimeline();
		if (terminalHadFocus && document.documentElement.classList.contains("ui-signature")) {
			railTabs.find((button) => button.dataset.railTab === name)?.focus();
		}
		if (name === "git") void loadGit();
		if (name === "live") maybeLoadLive();
		if (name === "web") {
			ensureWebRailWidth();
			showWebTab();
		} else hideWebView();
	}

	// ---- Wiring -----------------------------------------------------------
	railTabs.forEach((button) => button.addEventListener("click", () => showRailTab(button.dataset.railTab)));
	document.querySelector("#multi-exit")?.addEventListener("click", () => showRailTab("preview"));
	document.addEventListener("nakata-interface-change", syncTerminalUi);
	termInput?.addEventListener("keydown", (event) => {
		if (event.key === "Enter") {
			event.preventDefault();
			void termSend();
		}
	});
	termKill?.addEventListener("click", () => void termClose());
	termStart?.addEventListener("click", () => void ensureTerminal());
	termAddChat?.addEventListener("click", termAddToChat);
	gitRefresh?.addEventListener("click", () => void loadGit());
	gitLastTurn?.addEventListener("click", () => {
		gitLastTurnOnly = !gitLastTurnOnly;
		renderGit();
	});
	gitWorktree?.addEventListener("change", () => {
		gitWorktreePath = gitWorktree.value;
		gitSelected = null;
		gitLastTurnOnly = false;
		void loadGit();
	});
	gitCommitBtn?.addEventListener("click", () => void gitCommit());
	gitMessage?.addEventListener("keydown", (event) => {
		if (event.key === "Enter") {
			event.preventDefault();
			void gitCommit();
		}
	});

	return {
		showRailTab,
		setupResizers,
		setupWebPanes,
		syncTerminalUi,
		renderTimeline,
		loadGit,
		renderGit,
		openMultiChat: (url) => openMultiChat(url),
		captureMultiChatUrl: () => captureMultiChatUrl(),
	};
}
