/**
 * Left-sidebar persisted session list, session actions menu, pin/archive/delete,
 * transcript expansion, bulk selection, and full-text session search.
 */

import {
	groupSessions,
	groupSignatureSessions,
	parseTranscript,
	readableTitle,
	relativeTime,
	visibleUserText,
} from "./sessions-ui.js";

export const SESSION_GROUP_LABELS = [
	["pinned", "PINNED"],
	["today", "TODAY"],
	["yesterday", "YESTERDAY"],
	["week", "THIS WEEK"],
	["older", "OLDER"],
];

/** Capitalize first letter unless the title begins with code/path/identifier syntax. */
export function capitalizeFirst(text) {
	if (!text) return text;
	const first = text.split(/\s/, 1)[0];
	if (/[._/@$`]|\d|[a-z][A-Z]/.test(first)) return text;
	const locale = /[çğıöşüÇĞİÖŞÜ]/.test(text) ? "tr" : undefined;
	return text.charAt(0).toLocaleUpperCase(locale) + text.slice(1);
}

/** Return true if `session` matches the search query by title, id, or backend hits. */
export function sessionMatchesFilter(session, filter = "", contentHits = null) {
	const q = String(filter || "").trim().toLowerCase();
	if (!q) return true;
	const title = `${session.firstUserLine ?? ""} ${session.id}`.toLowerCase();
	return title.includes(q) || Boolean(contentHits?.has(session.id));
}

/** Map transcript entry role to compact sidebar badge text. */
export function transcriptRoleLabel(role) {
	if (role === "user") return "YOU";
	if (role === "assistant") return "AI";
	if (role === "tool_result") return "TOOL";
	return String(role || "LINE").toUpperCase();
}

const PIN_SVG_HTML =
	'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 4h6l-1 6 3.5 3.5H6.5L10 10z"/><path d="M12 13.5V20"/></svg>';
const MORE_SVG_HTML =
	'<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="12" cy="5.5" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="12" cy="18.5" r="1.6"/></svg>';

let cachedSvgDoc = null;
let pinSvgTemplate = null;
let moreSvgTemplate = null;

function appendSvgTemplate(target, which) {
	if (cachedSvgDoc !== document) {
		cachedSvgDoc = document;
		const pinHost = document.createElement("span");
		pinHost.innerHTML = PIN_SVG_HTML;
		pinSvgTemplate = pinHost.firstChild;
		const moreHost = document.createElement("span");
		moreHost.innerHTML = MORE_SVG_HTML;
		moreSvgTemplate = moreHost.firstChild;
	}
	const tpl = which === "pin" ? pinSvgTemplate : moreSvgTemplate;
	if (tpl && typeof tpl.cloneNode === "function") {
		target.append(tpl.cloneNode(true));
	} else {
		target.innerHTML = which === "pin" ? PIN_SVG_HTML : MORE_SVG_HTML;
	}
}

/**
 * Wire the persisted sessions sidebar, context menus, bulk actions, and search.
 */
export function setupSessionsPanel(deps) {
	const {
		invoke,
		prefs,
		i18n,
		chatDir,
		untitledLabel,
		workspaceCwd,
		getThreads,
		getActiveThreadId,
		getRunningThreads,
		runnerById,
		switchThread,
		getPermissionModeValue,
		setMode,
		resumeSession,
		rawTitle,
		getBotCache,
		getBotSessionMap,
		appPrompt,
		updateThread,
		setThreads,
		setTitle,
		renderThreadTabs,
		getStateMessages,
		onNewThread,
	} = deps;

	const sessionGroups = document.querySelector("#session-groups");
	const sessionEmpty = document.querySelector("#session-empty");
	const sessionSearch = document.querySelector("#session-search");
	const sessionTitle = document.querySelector("#session-title");

	let sessions = [];
	let sessionFilter = "";
	let sessionContentHits = new Set();
	let sessionSearchPending = false;
	let sessionSelectMode = false;
	const selectedSessions = new Set();
	let selectedVersion = 0;
	let bulkDeleteArmed = false;
	let sessionMenu = null;
	const sessionRowCache = new Map();
	let lastRenderSig = null;
	let pinnedSessions = (() => {
		try {
			const value = JSON.parse(prefs.get("pinned", "[]"));
			return Array.isArray(value) ? value : [];
		} catch {
			return [];
		}
	})();

	function sessionMatches(session) {
		return sessionMatchesFilter(session, sessionFilter, sessionContentHits);
	}

	function ensureModeForSession(session) {
		const chat = getPermissionModeValue() === "chat";
		if (session?.scope === "chat" && !chat) setMode("chat");
		else if (session?.scope === "work" && chat) setMode(prefs.get("codeMode", "acceptEdits"));
	}

	function closeSessionMenu() {
		sessionMenu?.remove();
		sessionMenu = null;
	}

	function openSessionMenu(anchor, items) {
		closeSessionMenu();
		const menu = document.createElement("div");
		menu.className = "session-menu";
		menu.setAttribute("role", "menu");
		for (const item of items) {
			const row = document.createElement("button");
			row.type = "button";
			row.className = `session-menu-item${item.danger ? " danger" : ""}`;
			row.setAttribute("role", "menuitem");
			row.textContent = item.label;
			row.addEventListener("click", (event) => {
				event.stopPropagation();
				closeSessionMenu();
				item.run();
			});
			menu.append(row);
		}
		document.body.append(menu);
		const rect = anchor.getBoundingClientRect();
		menu.style.top = `${Math.min(rect.bottom + 4, window.innerHeight - menu.offsetHeight - 8)}px`;
		menu.style.left = `${Math.min(rect.left, window.innerWidth - menu.offsetWidth - 8)}px`;
		sessionMenu = menu;
	}

	function setPinned(sessionId, pinned) {
		const has = pinnedSessions.includes(sessionId);
		if (pinned === has) return;
		pinnedSessions = pinned
			? [...pinnedSessions, sessionId]
			: pinnedSessions.filter((id) => id !== sessionId);
		prefs.set("pinned", JSON.stringify(pinnedSessions));
		renderSessions();
	}

	function togglePin(sessionId) {
		setPinned(sessionId, !pinnedSessions.includes(sessionId));
	}

	function makeGroupDropTarget(heading, key) {
		heading.classList.add("drop-target");
		heading.addEventListener("dragover", (event) => {
			event.preventDefault();
			event.dataTransfer.dropEffect = "move";
			heading.classList.add("drag-over");
		});
		heading.addEventListener("dragleave", () => heading.classList.remove("drag-over"));
		heading.addEventListener("drop", (event) => {
			event.preventDefault();
			heading.classList.remove("drag-over");
			const id = event.dataTransfer.getData("text/plain");
			if (id) setPinned(id, key === "pinned");
		});
	}

	async function toggleTranscript(button, session, expand) {
		const next = button.nextElementSibling;
		if (next && next.classList.contains("session-transcript")) {
			next.remove();
			expand.textContent = "▸";
			return;
		}
		const body = document.createElement("div");
		body.className = "session-transcript";
		body.textContent = "Loading…";
		button.after(body);
		expand.textContent = "▾";
		try {
			const entries = parseTranscript(await invoke("read_session", { path: session.path }));
			body.replaceChildren();
			if (entries.length === 0) body.textContent = "(empty session)";
			for (const entry of entries) {
				const row = document.createElement("div");
				row.className = `t-row ${entry.role}`;
				const who = document.createElement("span");
				who.className = "t-who";
				who.textContent = transcriptRoleLabel(entry.role);
				const text = document.createElement("span");
				text.className = "t-text";
				text.textContent = entry.text;
				row.append(who, text);
				body.append(row);
			}
		} catch (error) {
			body.textContent = error instanceof Error ? error.message : String(error);
		}
	}

	async function deleteSession(sessionId) {
		const session = sessions.find((item) => item.id === sessionId);
		try {
			await invoke("delete_session", { cwd: session?.scope === "chat" ? chatDir : workspaceCwd(), id: sessionId });
		} catch {
			// surface through the refreshed list (empty = gone)
		}
		void loadSessions();
	}

	async function setSessionArchived(sessionId, archived) {
		try {
			await invoke("set_session_archived", { cwd: workspaceCwd(), id: sessionId, archived });
			if (archived && pinnedSessions.includes(sessionId)) {
				pinnedSessions = pinnedSessions.filter((id) => id !== sessionId);
				prefs.set("pinned", JSON.stringify(pinnedSessions));
			}
		} catch {
			// The next load preserves the source-of-truth state from the CLI.
		}
		void loadSessions();
	}

	function setSessionSelectMode(on) {
		sessionSelectMode = on;
		selectedSessions.clear();
		selectedVersion++;
		bulkDeleteArmed = false;
		renderSessions();
	}

	function renderSessionBulk(visibleCount = null) {
		const toggle = document.querySelector("#session-select-toggle");
		const count = document.querySelector("#session-bulk-count");
		const actions = document.querySelector("#session-bulk-actions");
		const del = document.querySelector("#session-bulk-delete");
		const arch = document.querySelector("#session-bulk-archive");
		const all = document.querySelector("#session-select-all");
		const bar = document.querySelector("#session-bulk");
		if (!toggle) return;
		bar.hidden = sessions.length === 0;
		bar.classList.toggle("on", sessionSelectMode);
		toggle.textContent = sessionSelectMode ? i18n("Done") : i18n("Select");
		count.hidden = actions.hidden = !sessionSelectMode;
		const n = selectedSessions.size;
		count.textContent = n ? i18n("{n} selected", { n }) : i18n("Tap to select");
		del.disabled = arch.disabled = n === 0;
		if (n === 0) bulkDeleteArmed = false;
		del.textContent = bulkDeleteArmed ? i18n("Delete {n}?", { n }) : i18n("Delete");
		del.classList.toggle("armed", bulkDeleteArmed);
		let visible = visibleCount;
		if (visible === null) {
			visible = 0;
			for (const x of sessions) if (!x.archivedAt) visible++;
		}
		all.textContent = n > 0 && n >= visible ? i18n("None") : i18n("All");
	}

	function sessionButton(session, ctx) {
		const { activeId, signature, botSessions, botColors, pinnedSet, now } = ctx;
		const isActive = Boolean(activeId && session.id === activeId);
		const isPinned = pinnedSet.has(session.id);
		const isSelected = sessionSelectMode && selectedSessions.has(session.id);
		const botName = botSessions[session.id] ?? "";
		const botColor = botName ? (botColors.get(botName) ?? "") : "";
		const mtimeMs = session.mtimeMs ?? 0;
		const cached = sessionRowCache.get(session.id);
		const rel =
			cached && cached.mtimeMs === mtimeMs && (cached.minuteBucket === ctx.minuteBucket || ctx.now - mtimeMs >= 7 * 86_400_000) && cached.lang === ctx.lang
				? cached.rel
				: relativeTime(mtimeMs, now);

		if (
			cached &&
			cached.session === session &&
			cached.isActive === isActive &&
			cached.signature === signature &&
			cached.botName === botName &&
			cached.botColor === botColor &&
			cached.isPinned === isPinned &&
			cached.selectMode === sessionSelectMode &&
			cached.isSelected === isSelected &&
			cached.rel === rel
		) {
			return cached.button;
		}

		const button = document.createElement("button");
		button.type = "button";
		button.className = "thread session-thread";
		if (isActive) {
			button.classList.add("active");
			button.setAttribute("aria-current", "true");
		}
		const i = document.createElement("i");
		const name = document.createElement("span");
		name.className = "session-snippet";
		name.textContent = capitalizeFirst(readableTitle(session.firstUserLine) || "(untitled)");
		if (botName) {
			const dot = document.createElement("span");
			dot.className = "session-bot-dot";
			dot.title = botName;
			if (botColor) dot.style.setProperty("--bot-color", botColor);
			name.prepend(dot);
		}
		const meta = document.createElement("span");
		meta.className = "session-meta";
		meta.textContent = signature ? rel : `${rel} · ${session.id.slice(0, 8)}`;
		button.append(i, name, meta);
		button.title = session.firstUserLine || session.id;
		button.draggable = !sessionSelectMode;
		button.addEventListener("dragstart", (event) => {
			event.dataTransfer.setData("text/plain", session.id);
			event.dataTransfer.effectAllowed = "move";
			button.classList.add("dragging");
		});
		button.addEventListener("dragend", () => button.classList.remove("dragging"));
		button.addEventListener("click", () => {
			if (sessionSelectMode) {
				if (selectedSessions.has(session.id)) selectedSessions.delete(session.id);
				else selectedSessions.add(session.id);
				selectedVersion++;
				const nowSelected = selectedSessions.has(session.id);
				button.classList.toggle("selected", nowSelected);
				button.setAttribute("aria-checked", String(nowSelected));
				renderSessionBulk();
				return;
			}
			const open = getThreads().tabs.find((tab) => tab.sessionId === session.id || runnerById(tab.id)?.sessionId === session.id);
			if (open) {
				switchThread(open.id);
				ensureModeForSession(session);
				renderSessions();
				return;
			}
			if (session.cloud || session.cloudShadow) {
				void toggleTranscript(button, session, expand);
				return;
			}
			ensureModeForSession(session);
			void resumeSession(session.id, name.textContent, session.path);
		});
		if (sessionSelectMode) {
			button.classList.add("selecting");
			button.setAttribute("role", "checkbox");
			button.setAttribute("aria-checked", String(isSelected));
			button.classList.toggle("selected", isSelected);
			const check = document.createElement("span");
			check.className = "session-check";
			check.setAttribute("aria-hidden", "true");
			button.prepend(check);
		}

		const actions = document.createElement("span");
		actions.className = "session-actions";

		const pin = document.createElement("button");
		pin.type = "button";
		pin.className = "session-pin";
		appendSvgTemplate(pin, "pin");
		pin.classList.toggle("active", isPinned);
		pin.setAttribute("aria-label", isPinned ? "Unpin session" : "Pin session");
		pin.addEventListener("click", (event) => {
			event.stopPropagation();
			togglePin(session.id);
		});
		actions.append(pin);

		const expand = document.createElement("button");
		expand.type = "button";
		expand.className = "session-expand";
		expand.textContent = "▸";
		expand.setAttribute("aria-label", "Show transcript");
		expand.addEventListener("click", (event) => {
			event.stopPropagation();
			void toggleTranscript(button, session, expand);
		});
		actions.append(expand);

		const del = document.createElement("button");
		del.type = "button";
		del.className = "session-delete";
		del.setAttribute("aria-label", `Delete session ${session.id.slice(0, 8)}`);
		del.textContent = "×";
		del.addEventListener("click", (event) => {
			event.stopPropagation();
			void deleteSession(session.id);
		});
		actions.append(del);

		const archive = document.createElement("button");
		archive.type = "button";
		archive.className = "session-archive";
		const isArchived = Number.isFinite(session.archivedAt) && session.archivedAt > 0;
		archive.setAttribute("aria-label", `${isArchived ? "Restore" : "Archive"} session ${session.id.slice(0, 8)}`);
		archive.textContent = isArchived ? "↥" : "⌄";
		archive.addEventListener("click", (event) => {
			event.stopPropagation();
			void setSessionArchived(session.id, !isArchived);
		});
		actions.append(archive);
		button.append(actions);

		const more = document.createElement("button");
		more.type = "button";
		more.className = "session-more";
		more.setAttribute("aria-label", "Session actions");
		appendSvgTemplate(more, "more");
		more.addEventListener("click", (event) => {
			event.stopPropagation();
			openSessionMenu(more, [
				{ label: isPinned ? i18n("Unpin") : i18n("Pin"), run: () => pin.click() },
				{ label: i18n("Show transcript"), run: () => expand.click() },
				{ label: isArchived ? i18n("Restore") : i18n("Archive"), run: () => archive.click() },
				{ label: i18n("Delete"), danger: true, run: () => del.click() },
			]);
		});
		button.append(more);
		sessionRowCache.set(session.id, {
			button,
			session,
			mtimeMs,
			minuteBucket: ctx.minuteBucket,
			lang: ctx.lang,
			isActive,
			signature,
			botName,
			botColor,
			isPinned,
			selectMode: sessionSelectMode,
			isSelected,
			rel,
		});
		return button;
	}

	function liveThreadButton(tab) {
		const activeThreadId = getActiveThreadId();
		const runningThreads = getRunningThreads();
		const button = document.createElement("button");
		button.type = "button";
		button.className = `thread session-thread live-thread${tab.id === activeThreadId ? " active" : ""}`;
		const running = runningThreads.has(tab.id);
		const dot = document.createElement("i");
		dot.className = `live-thread-dot${running ? " running" : ""}`;
		dot.setAttribute("aria-hidden", "true");
		const name = document.createElement("span");
		name.className = "session-snippet";
		const title = tab.id === activeThreadId ? rawTitle() : tab.title;
		const firstUser = tab.state?.messages?.find((message) => message.role === "user")?.text ?? "";
		const label = title && title !== untitledLabel ? title : visibleUserText(firstUser);
		name.textContent = capitalizeFirst(readableTitle(label).slice(0, 60) || "New chat");
		const meta = document.createElement("span");
		meta.className = "session-meta";
		meta.textContent = running ? i18n("running") : i18n("just now");
		button.append(dot, name, meta);
		button.title = running ? "Running — click to open" : "Open this chat";
		button.addEventListener("click", () => {
			const sid = runnerById(tab.id)?.sessionId ?? tab.sessionId;
			const known = sid ? sessions.find((session) => session.id === sid) : null;
			if (known) ensureModeForSession(known);
			switchThread(tab.id);
			renderSessions();
		});
		return button;
	}

	function renderSessions() {
		const activeThreadId = getActiveThreadId();
		const threads = getThreads();
		const runningThreads = getRunningThreads();
		const signature = document.documentElement.classList.contains("ui-signature");
		const activeId = signature
			? runnerById(activeThreadId)?.sessionId ?? threads.tabs.find((tab) => tab.id === activeThreadId)?.sessionId ?? null
			: null;
		const now = Date.now();
		const minuteBucket = Math.floor(now / 60_000);
		const lang = document.documentElement.lang || "";
		const botSessions = getBotSessionMap() || {};
		const botCache = getBotCache() || [];
		const container = sessionGroups;

		// Fast path: if all visual inputs and container children are unchanged, skip full rebuild
		if (
			lastRenderSig &&
			lastRenderSig.sessions === sessions &&
			lastRenderSig.activeId === activeId &&
			lastRenderSig.signature === signature &&
			lastRenderSig.botSessions === botSessions &&
			lastRenderSig.botCache === botCache &&
			lastRenderSig.pinnedSessions === pinnedSessions &&
			lastRenderSig.sessionFilter === sessionFilter &&
			lastRenderSig.sessionContentHits === sessionContentHits &&
			lastRenderSig.sessionSearchPending === sessionSearchPending &&
			lastRenderSig.sessionSelectMode === sessionSelectMode &&
			lastRenderSig.selectedVersion === selectedVersion &&
			lastRenderSig.minuteBucket === minuteBucket &&
			lastRenderSig.lang === lang &&
			!signature &&
			container.childNodes.length > 0
		) {
			renderSessionBulk(lastRenderSig.totalUnarchived);
			return;
		}

		const botColors = new Map();
		for (const b of botCache) {
			if (b?.name && b.color) botColors.set(b.name, b.color);
		}
		const pinnedSet = new Set(pinnedSessions);
		const ctx = { activeId, signature, botSessions, botColors, pinnedSet, now, minuteBucket, lang };

		const activeList = [];
		const archivedMatched = [];
		const listed = new Set();
		let totalUnarchived = 0;
		for (const session of sessions) {
			listed.add(session.id);
			if (!session.archivedAt) totalUnarchived++;
			if (!sessionMatches(session)) continue;
			if (session.archivedAt) archivedMatched.push(session);
			else activeList.push(session);
		}

		const groups = (signature ? groupSignatureSessions : groupSessions)(activeList, {
			now,
			pinned: pinnedSessions,
			filter: "",
			activeId,
		});
		const frag = document.createDocumentFragment();
		let count = 0;
		const liveTabs = signature && !sessionFilter && !sessionSelectMode
			? threads.tabs.filter((tab) => {
					const sid = runnerById(tab.id)?.sessionId ?? tab.sessionId;
					if (sid && listed.has(sid)) return false;
					return runningThreads.has(tab.id) || (tab.state?.messages?.length ?? 0) > 0;
				})
			: [];
		let activeListEl = null;
		if (liveTabs.length) {
			const heading = document.createElement("p");
			heading.className = "session-group";
			heading.textContent = i18n("ACTIVE");
			frag.append(heading);
			const listEl = document.createElement("div");
			listEl.className = "session-group-list";
			for (const tab of liveTabs) listEl.append(liveThreadButton(tab));
			frag.append(listEl);
			activeListEl = listEl;
			count += liveTabs.length;
		}
		for (const [key, label] of signature ? [["active", "ACTIVE"], ...SESSION_GROUP_LABELS] : SESSION_GROUP_LABELS) {
			const list = groups[key];
			if (list.length === 0) continue;
			count += list.length;
			if (key === "active" && liveTabs.length && activeListEl) {
				for (const session of list) activeListEl.append(sessionButton(session, ctx));
				continue;
			}
			const heading = document.createElement("p");
			heading.className = "session-group";
			heading.textContent = i18n(label);
			if (key !== "active") makeGroupDropTarget(heading, key);
			frag.append(heading);
			const listEl = document.createElement("div");
			listEl.className = "session-group-list";
			for (const session of list) listEl.append(sessionButton(session, ctx));
			frag.append(listEl);
		}
		const archived = archivedMatched.length > 0
			? Object.values(
					groupSessions(archivedMatched, {
						now,
						pinned: [],
						filter: "",
					}),
				).flat()
			: [];
		if (archived.length > 0) {
			count += archived.length;
			const heading = document.createElement("p");
			heading.className = "session-group";
			heading.textContent = "ARCHIVED";
			frag.append(heading);
			const listEl = document.createElement("div");
			listEl.className = "session-group-list";
			for (const session of archived) listEl.append(sessionButton(session, ctx));
			frag.append(listEl);
		}
		container.replaceChildren(frag);
		sessionEmpty.hidden = count > 0;
		sessionEmpty.textContent = sessionFilter
			? (sessionSearchPending ? "Searching messages…" : "No conversations match")
			: "No previous sessions";
		for (const id of [...selectedSessions]) if (!listed.has(id)) selectedSessions.delete(id);
		for (const id of sessionRowCache.keys()) if (!listed.has(id)) sessionRowCache.delete(id);
		lastRenderSig = {
			sessions,
			activeId,
			signature,
			botSessions,
			botCache,
			pinnedSessions,
			sessionFilter,
			sessionContentHits,
			sessionSearchPending,
			sessionSelectMode,
			selectedVersion,
			minuteBucket,
			lang,
			totalUnarchived,
		};
		renderSessionBulk(totalUnarchived);
	}

	let sessionsLoadInFlight = null;
	let lastSessionsLoadedAt = 0;
	const FOCUS_REFRESH_COOLDOWN_MS = 10_000;

	async function loadSessions() {
		if (sessionsLoadInFlight) return sessionsLoadInFlight;
		sessionsLoadInFlight = (async () => {
			try {
				const listFor = async (cwd, scope) => {
					try {
						const list = await invoke("list_sessions", { cwd });
						return Array.isArray(list) ? list.map((session) => ({ ...session, scope })) : [];
					} catch {
						return [];
					}
				};
				const [work, chat] = await Promise.all([listFor(workspaceCwd(), "work"), listFor(chatDir, "chat")]);
				const seen = new Set();
				sessions = [...work, ...chat]
					.filter((session) => !seen.has(session.id) && seen.add(session.id))
					.sort((a, b) => (b.mtimeMs ?? 0) - (a.mtimeMs ?? 0));
				lastSessionsLoadedAt = Date.now();
				renderSessions();
			} finally {
				sessionsLoadInFlight = null;
			}
		})();
		return sessionsLoadInFlight;
	}

	// ---- Wiring -------------------------------------------------------------
	sessionTitle?.addEventListener("click", (event) => {
		if (!document.documentElement.classList.contains("minimal")) return;
		event.stopPropagation();
		openSessionMenu(sessionTitle, [
			{
				label: "Rename",
				run: async () => {
					const next = await appPrompt("Rename thread", sessionTitle.textContent.trim(), "Rename");
					const title = next?.trim();
					if (!title) return;
					setThreads(updateThread(getThreads(), getActiveThreadId(), { title }));
					setTitle(title);
					renderThreadTabs();
				},
			},
			{
				label: "Copy conversation",
				run: () => {
					const text = getStateMessages()
						.filter((m) => m.role === "user" || m.role === "assistant")
						.map((m) => `${m.role === "user" ? "You" : "Nakata"}: ${m.text}`)
						.join("\n\n");
					void navigator.clipboard?.writeText(text);
				},
			},
			{ label: "New thread", run: () => onNewThread() },
		]);
	});

	document.addEventListener("click", closeSessionMenu);
	document.addEventListener("keydown", (event) => {
		if (event.key === "Escape") closeSessionMenu();
	});
	window.addEventListener("focus", () => {
		if (Date.now() - lastSessionsLoadedAt < FOCUS_REFRESH_COOLDOWN_MS) return;
		void loadSessions();
	});
	sessionSearch?.addEventListener("input", () => {
		sessionFilter = sessionSearch.value.trim();
		renderSessions();
	});
	document.addEventListener("nakata-interface-change", renderSessions);

	// Bulk select -> archive / delete
	document.querySelector("#session-select-toggle")?.addEventListener("click", () =>
		setSessionSelectMode(!sessionSelectMode),
	);
	document.querySelector("#session-select-all")?.addEventListener("click", () => {
		const visible = sessions.filter((x) => !x.archivedAt).map((x) => x.id);
		if (selectedSessions.size >= visible.length) selectedSessions.clear();
		else for (const id of visible) selectedSessions.add(id);
		selectedVersion++;
		bulkDeleteArmed = false;
		renderSessions();
	});
	async function runBulkSessionOp(command) {
		const ids = [...selectedSessions];
		for (const id of ids) {
			try {
				await invoke(command, command === "set_session_archived"
					? { cwd: workspaceCwd(), id, archived: true }
					: { cwd: workspaceCwd(), id });
			} catch {}
		}
		pinnedSessions = pinnedSessions.filter((id) => !ids.includes(id));
		prefs.set("pinned", JSON.stringify(pinnedSessions));
		setSessionSelectMode(false);
		void loadSessions();
	}
	document.querySelector("#session-bulk-archive")?.addEventListener("click", () => void runBulkSessionOp("set_session_archived"));
	document.querySelector("#session-bulk-delete")?.addEventListener("click", () => {
		if (!bulkDeleteArmed) {
			bulkDeleteArmed = true;
			renderSessionBulk();
			return;
		}
		void runBulkSessionOp("delete_session");
	});
	document.addEventListener("keydown", (event) => {
		if (event.key === "Escape" && sessionSelectMode) {
			event.preventDefault();
			setSessionSelectMode(false);
		}
	});

	// Session search (titles instantly, message text via backend)
	{
		const box = document.querySelector("#session-find");
		const field = document.querySelector("#session-find-input");
		const status = document.querySelector("#session-find-status");
		const toggle = document.querySelector("#session-search-toggle");
		let timer = null;
		let seq = 0;
		const open = () => {
			box.hidden = false;
			toggle?.classList.add("on");
			field.focus();
			field.select();
		};
		const close = () => {
			box.hidden = true;
			toggle?.classList.remove("on");
			field.value = "";
			void apply("");
		};
		async function apply(raw) {
			const q = raw.trim();
			sessionFilter = q;
			sessionContentHits = new Set();
			clearTimeout(timer);
			sessionSearchPending = q.length >= 2;
			renderSessions();
			status.textContent = "";
			if (q.length < 2) return;
			const mine = ++seq;
			timer = setTimeout(async () => {
				status.textContent = "Searching…";
				try {
					const byPath = new Map(sessions.filter((x) => x.path).map((x) => [x.path, x.id]));
					const hits = await invoke("search_sessions", { paths: [...byPath.keys()], query: q });
					if (mine !== seq) return;
					sessionContentHits = new Set(hits.map((p) => byPath.get(p)).filter(Boolean));
					sessionSearchPending = false;
					renderSessions();
					const n = sessions.filter(sessionMatches).length;
					status.textContent = n ? `${n} found` : "";
				} catch {
					if (mine === seq) {
						status.textContent = "";
						sessionSearchPending = false;
						renderSessions();
					}
				}
			}, 220);
		}
		toggle?.addEventListener("click", () => (box.hidden ? open() : close()));
		field?.addEventListener("input", () => void apply(field.value));
		field?.addEventListener("keydown", (event) => {
			if (event.key === "Escape") {
				event.preventDefault();
				event.stopPropagation();
				close();
			}
		});
		document.addEventListener("keydown", (event) => {
			if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === "k") {
				event.preventDefault();
				document.querySelector('.nav-btn[data-view="sessions"]')?.click();
				open();
			}
		});
	}

	return {
		loadSessions,
		renderSessions,
		openSessionMenu,
		closeSessionMenu,
		ensureModeForSession,
		getSessions: () => sessions,
		setSessions: (next) => { sessions = next; },
	};
}
