/**
 * Workspace explorer, repo/project discovery, filename search, CodeMirror
 * editor tabs/buffers, and read-only Markdown/HTML/SVG/source preview pane.
 */

import { baseName, createExplorerState, setChildren, sortEntries, toggleDir } from "./explorer.js";
import { createEditorState, reduceEditorEvent } from "./editor-state.js";
import { isOpenableUrl, renderMarkdown } from "./markdown.js";

/** Determine preview rendering mode for a file path. */
export function previewKindForPath(path, { renderDocument = true, isSignature = false } = {}) {
	if (!renderDocument) return "source";
	if (isSignature && /\.md$/i.test(path)) return "markdown";
	if (/\.svg$/i.test(path)) return "svg";
	if (/\.html?$/i.test(path)) return "html";
	return "source";
}

/** Extract short project folder display name from a workspace path. */
export function formatProjectTag(path) {
	const current = String(path || "").trim();
	if (!current || current === "~") return "";
	return current.replace(/\/+$/, "").split("/").pop() || "";
}

/**
 * Setup workspace explorer, project discovery, file search, CodeMirror editor,
 * and file preview pane.
 */
export function setupExplorerEditor(deps) {
	const {
		invoke,
		prefs,
		appConfirm,
		workspace,
		settingsWorkspace,
		showRailTab,
		openUrl,
		agentCwdFor,
		getActiveThreadId,
		getThreads,
		isActiveRunnerRunning,
		newThread,
		renderStatusBar,
		loadSessions,
	} = deps;

	const fileTree = document.querySelector("#file-tree");
	const fileSearch = document.querySelector("#file-search");
	const explorerError = document.querySelector("#explorer-error");
	const refreshTree = document.querySelector("#refresh-tree");
	const explorerPath = document.querySelector("#explorer-path");
	const editorPane = document.querySelector("#editor-pane");
	const editorTabs = document.querySelector("#editor-tabs");
	const editorHost = document.querySelector("#editor-host");
	const contentGrid = document.querySelector("#content-grid");
	const previewPath = document.querySelector("#preview-path");
	const previewBody = document.querySelector("#preview-body");
	const previewDocument = document.querySelector("#preview-document");
	const previewModes = document.querySelector("#preview-modes");
	const previewRendered = document.querySelector("#preview-rendered");
	const previewSource = document.querySelector("#preview-source");
	const projectsEl = document.querySelector("#projects");
	const projectsList = document.querySelector("#projects-list");
	const projectsEmpty = document.querySelector("#projects-empty");
	const projectsLabel = document.querySelector("#projects-toggle > span");

	let explorer = createExplorerState(workspace.value.trim() || "~");
	let editor = createEditorState();
	let editorHandle = null;
	let editorMod = null;
	let editorModPromise = null;
	const openContents = new Map();
	const bufferContents = new Map();
	let projectsLoaded = false;
	let fileSearchTimer = null;
	let previewRequest = 0;
	let previewFile = null;

	function workspaceCwd() {
		return workspace.value.trim() || "~";
	}

	function markActiveProject() {
		const current = workspace.value.trim();
		const base = formatProjectTag(current);
		if (projectsLabel) projectsLabel.textContent = base || "Projects";
		const tag = document.querySelector("#m-project-current");
		if (tag) {
			tag.textContent = base;
			tag.title = base ? current : "";
		}
		if (!projectsList) return;
		for (const item of projectsList.querySelectorAll(".project-item")) {
			item.classList.toggle("active", item.title === current);
		}
	}

	function setWorkspace(path) {
		workspace.value = path;
		settingsWorkspace.value = path;
		prefs.set("workspace", path);
		renderStatusBar();
		void loadRoot();
		void loadSessions();
	}

	async function loadProjects() {
		if (!projectsList) return;
		let projects;
		try {
			projects = await invoke("discover_projects", { start: null });
		} catch {
			projects = [];
		}
		projectsList.replaceChildren();
		projectsEmpty.hidden = projects.length !== 0;
		for (const project of projects) {
			const item = document.createElement("button");
			item.type = "button";
			item.className = "project-item";
			item.title = project.path;
			const name = document.createElement("span");
			name.className = "project-name";
			name.textContent = project.name;
			const path = document.createElement("span");
			path.className = "project-path";
			path.textContent = project.path.replace(/^\/~/, "~");
			item.append(name, path);
			item.addEventListener("click", () => {
				setWorkspace(project.path);
				projectsEl.open = false;
				const tab = getThreads().tabs.find((t) => t.id === getActiveThreadId());
				if (tab?.cwd && tab.cwd !== project.path && !isActiveRunnerRunning()) newThread();
			});
			projectsList.append(item);
		}
		markActiveProject();
	}

	function showExplorerError(message) {
		explorerError.hidden = !message;
		explorerError.textContent = message ?? "";
	}

	function entryButton(entry, path) {
		const button = document.createElement("button");
		button.type = "button";
		button.className = `tree-row${entry.isDir ? " tree-dir" : ""}${path.split("/").pop().startsWith(".") ? " dotfile" : ""}`;
		const twist = document.createElement("span");
		twist.className = "twist";
		twist.textContent = entry.isDir ? (explorer.expanded.has(path) ? "▾" : "▸") : "";
		const icon = document.createElement("span");
		icon.className = "icon";
		icon.textContent = entry.isDir ? "▣" : "·";
		const name = document.createElement("span");
		name.className = "name";
		name.textContent = entry.name;
		button.append(twist, icon, name);
		return button;
	}

	function renderEntry(entry, parentPath, container) {
		const path = parentPath ? `${parentPath}/${entry.name}` : entry.name;
		const row = entryButton(entry, path);
		if (entry.isDir) row.addEventListener("click", () => void toggleDirectory(path));
		else row.addEventListener("click", () => void openFile(path, entry.name));
		container.append(row);
		if (entry.isDir && explorer.expanded.has(path)) {
			const children = document.createElement("div");
			children.className = "tree-children";
			const entries = explorer.children.get(path);
			if (!entries) {
				const loading = document.createElement("div");
				loading.className = "tree-loading";
				loading.textContent = "Loading…";
				children.append(loading);
			} else {
				for (const child of sortEntries(entries)) {
					renderEntry(child, path, children);
				}
			}
			container.append(children);
		}
	}

	function renderTree() {
		fileTree.replaceChildren();
		showExplorerError(null);
		const rootEntries = explorer.children.get("") ?? [];
		if (explorer.error) {
			const div = document.createElement("div");
			div.className = "tree-empty";
			div.textContent = explorer.error;
			fileTree.append(div);
			return;
		}
		if (rootEntries.length === 0) {
			const div = document.createElement("div");
			div.className = "tree-empty";
			div.textContent = "No files in workspace";
			fileTree.append(div);
			return;
		}
		for (const entry of rootEntries) renderEntry(entry, "", fileTree);
	}

	async function loadRoot() {
		if (fileSearch && fileSearch.value) fileSearch.value = "";
		if (fileSearchTimer) {
			clearTimeout(fileSearchTimer);
			fileSearchTimer = null;
		}
		explorer = createExplorerState(workspaceCwd());
		showExplorerError(null);
		explorerPath.textContent = workspaceCwd().toUpperCase();
		try {
			const entries = await invoke("list_dir", { cwd: workspaceCwd(), path: "" });
			explorer = setChildren(explorer, "", sortEntries(entries));
		} catch (error) {
			explorer.error = error instanceof Error ? error.message : String(error);
		}
		renderTree();
	}

	async function toggleDirectory(path) {
		const expanded = explorer.expanded.has(path);
		const hasChildren = explorer.children.has(path);
		if (expanded && hasChildren) {
			explorer = toggleDir(explorer, path);
			renderTree();
			return;
		}
		try {
			const entries = await invoke("list_dir", { cwd: workspaceCwd(), path });
			explorer = toggleDir(explorer, path, sortEntries(entries));
		} catch (error) {
			showExplorerError(error instanceof Error ? error.message : String(error));
		}
		renderTree();
	}

	function clearFileSearch() {
		fileSearchTimer = null;
		if (fileSearch) fileSearch.value = "";
		renderTree();
	}

	function renderSearchResults(hits) {
		fileTree.replaceChildren();
		showExplorerError(null);
		if (hits.length === 0) {
			const div = document.createElement("div");
			div.className = "tree-empty";
			div.textContent = "No files match the search";
			fileTree.append(div);
			return;
		}
		for (const hit of hits) {
			const row = entryButton({ name: hit.name, isDir: hit.isDir }, hit.path);
			row.classList.add("search-hit");
			const rel = document.createElement("span");
			rel.className = "search-rel";
			rel.textContent = hit.relPath;
			row.append(rel);
			row.addEventListener("click", () => {
				if (hit.isDir) void openSearchDir(hit.path);
				else void openFile(hit.path, hit.name);
			});
			fileTree.append(row);
		}
	}

	async function openSearchDir(path) {
		try {
			const entries = await invoke("list_dir", { cwd: workspaceCwd(), path });
			explorer = {
				...explorer,
				expanded: new Set([...explorer.expanded, path]),
				children: new Map([...explorer.children, [path, sortEntries(entries)]]),
			};
		} catch (error) {
			showExplorerError(error instanceof Error ? error.message : String(error));
		}
		clearFileSearch();
	}

	async function runFileSearch() {
		const query = fileSearch.value.trim();
		if (!query) {
			renderTree();
			return;
		}
		try {
			const hits = await invoke("search_files", { cwd: workspaceCwd(), query });
			if (fileSearch.value.trim() !== query) return;
			renderSearchResults(hits);
		} catch (error) {
			showExplorerError(error instanceof Error ? error.message : String(error));
		}
	}

	function onFileSearchInput() {
		if (fileSearchTimer) clearTimeout(fileSearchTimer);
		fileSearchTimer = setTimeout(() => void runFileSearch(), 150);
	}

	// ---- Editor & Preview -------------------------------------------------
	function setPreviewMode(mode) {
		const source = mode === "source";
		previewBody.hidden = !source;
		previewDocument.hidden = source;
		previewRendered.setAttribute("aria-pressed", String(!source));
		previewSource.setAttribute("aria-pressed", String(source));
	}

	function showFilePreview(path, content, renderDocument = true) {
		previewFile = { path, content, renderDocument };
		previewPath.textContent = path;
		previewBody.textContent = content;
		const kind = previewKindForPath(path, {
			renderDocument,
			isSignature: document.documentElement.classList.contains("ui-signature"),
		});
		previewModes.hidden = kind === "source";
		previewDocument.replaceChildren();
		if (kind === "markdown") {
			previewDocument.append(renderMarkdown(content));
			setPreviewMode("rendered");
		} else if (kind === "svg") {
			const image = document.createElement("img");
			image.className = "artifact-sandbox-image";
			image.alt = path;
			image.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(content);
			previewDocument.append(image);
			setPreviewMode("rendered");
		} else if (kind === "html") {
			const frame = document.createElement("iframe");
			frame.className = "artifact-sandbox-frame";
			frame.setAttribute("sandbox", "allow-scripts");
			frame.setAttribute("referrerpolicy", "no-referrer");
			frame.setAttribute("title", path);
			frame.srcdoc = content;
			previewDocument.append(frame);
			setPreviewMode("rendered");
		} else {
			previewBody.hidden = false;
			previewDocument.hidden = true;
		}
	}

	function renderPreview() {
		previewRequest++;
		const active = editor.activePath;
		if (!active) {
			showFilePreview("—", "Open a file to preview it read-only while you keep chatting.");
			return;
		}
		showFilePreview(active, openContents.get(active) ?? "");
	}

	function renderTabs() {
		editorTabs.replaceChildren();
		for (const tab of editor.tabs) {
			const button = document.createElement("button");
			button.type = "button";
			button.className = `editor-tab${tab.path === editor.activePath ? " active" : ""}`;
			button.setAttribute("role", "tab");
			button.setAttribute("aria-selected", String(tab.path === editor.activePath));
			const name = document.createElement("span");
			name.className = "tab-name";
			name.textContent = tab.name;
			button.append(name);
			if (editor.dirty.has(tab.path)) {
				const dot = document.createElement("span");
				dot.className = "tab-dirty";
				dot.textContent = "●";
				button.append(dot);
			}
			const close = document.createElement("button");
			close.type = "button";
			close.className = "tab-close";
			close.setAttribute("aria-label", `Close ${tab.name}`);
			close.textContent = "×";
			close.addEventListener("click", (event) => {
				event.stopPropagation();
				void closeTab(tab.path);
			});
			button.append(close);
			button.addEventListener("click", () => activateTab(tab.path));
			editorTabs.append(button);
		}
		const open = editor.tabs.length > 0;
		editorPane.hidden = !open;
		contentGrid.classList.toggle("with-editor", open);
		renderPreview();
	}

	function applyEditor() {
		if (!editorHandle || !editorMod) return;
		const tab = editor.tabs.find((t) => t.path === editor.activePath);
		if (!tab) return;
		const saved = openContents.get(tab.path) ?? "";
		editorMod.setEditorDocument(editorHandle, bufferContents.get(tab.path) ?? saved, saved);
		void editorMod.setEditorLanguage(editorHandle, tab.path);
	}

	async function previewAgentFile(path) {
		const request = ++previewRequest;
		const threadId = getActiveThreadId();
		try {
			const content = await invoke("read_file", { cwd: agentCwdFor(threadId), path });
			if (request !== previewRequest || threadId !== getActiveThreadId()) return;
			showFilePreview(path, content);
			if (document.documentElement.classList.contains("minimal") || document.documentElement.classList.contains("ui-signature")) {
				showRailTab("preview");
			}
		} catch (error) {
			if (request !== previewRequest || threadId !== getActiveThreadId()) return;
			if (document.documentElement.classList.contains("ui-signature")) {
				showFilePreview(path, `Could not preview: ${error instanceof Error ? error.message : String(error)}`, false);
				showRailTab("preview");
			}
		}
	}

	async function openFile(path, name) {
		const markdownRequest = document.documentElement.classList.contains("ui-signature") && /\.md$/i.test(path) ? ++previewRequest : null;
		const editorReady = markdownRequest === null && !editorHandle ? ensureEditor() : null;
		try {
			const content = await invoke("read_file", { cwd: workspaceCwd(), path });
			if (markdownRequest !== null && markdownRequest !== previewRequest) return;
			if (markdownRequest !== null && document.documentElement.classList.contains("ui-signature")) {
				showFilePreview(path, content);
				showRailTab("preview");
				return;
			}
			if (editorReady) await editorReady;
			else if (!editorHandle) await ensureEditor();
			openContents.set(path, content);
			editor = reduceEditorEvent(editor, { type: "open", path, name });
			renderTabs();
			applyEditor();
		} catch (error) {
			showExplorerError(error instanceof Error ? error.message : String(error));
		}
	}

	function handleEditorEdit(content) {
		const path = editor.activePath;
		if (!path) return;
		const wasDirty = editor.dirty.has(path);
		if (content === (openContents.get(path) ?? "")) {
			bufferContents.delete(path);
			if (wasDirty) {
				editor = reduceEditorEvent(editor, { type: "saved", path });
				renderTabs();
			}
			return;
		}
		bufferContents.set(path, content);
		if (!wasDirty) {
			editor = reduceEditorEvent(editor, { type: "dirty", path });
			renderTabs();
		}
	}

	function activateTab(path) {
		editor = reduceEditorEvent(editor, { type: "activate", path });
		renderTabs();
		applyEditor();
	}

	async function closeTab(path) {
		if (editor.dirty.has(path)) {
			const proceed = await appConfirm(
				`Discard unsaved changes in ${baseName(path)}?`,
				{ okLabel: "Discard", danger: true },
			);
			if (!proceed) return;
		}
		editor = reduceEditorEvent(editor, { type: "close", path });
		openContents.delete(path);
		bufferContents.delete(path);
		renderTabs();
		applyEditor();
	}

	async function saveActive() {
		if (!editor.activePath || !editorHandle || !editorMod) return;
		const path = editor.activePath;
		const content = editorMod.editorContent(editorHandle);
		try {
			await invoke("write_file", { cwd: workspaceCwd(), path, content });
			openContents.set(path, content);
			bufferContents.delete(path);
			editor = reduceEditorEvent(editor, { type: "saved", path });
			renderTabs();
			applyEditor();
		} catch (error) {
			showExplorerError(error instanceof Error ? error.message : String(error));
		}
	}

	function syncPersistedFile(path, content) {
		if (content !== null && openContents.has(path)) {
			openContents.set(path, content);
			if (bufferContents.get(path) === content) {
				bufferContents.delete(path);
				editor = reduceEditorEvent(editor, { type: "saved", path });
			}
			renderTabs();
			applyEditor();
		}
	}

	async function ensureEditor() {
		if (editorHandle) return editorHandle;
		editorModPromise ??= import("./editor.js");
		const mod = await editorModPromise;
		editorMod = mod;
		if (!editorHandle) {
			editorHandle = mod.createEditor(editorHost, { onUserChange: handleEditorEdit });
		}
		return editorHandle;
	}

	function initEditor() {
		void ensureEditor();
	}

	// ---- Wiring -----------------------------------------------------------
	projectsEl?.addEventListener("toggle", () => {
		if (!projectsEl.open || projectsLoaded) return;
		projectsLoaded = true;
		void loadProjects();
	});
	previewRendered?.addEventListener("click", () => setPreviewMode("rendered"));
	previewSource?.addEventListener("click", () => setPreviewMode("source"));
	document.addEventListener("nakata-interface-change", () => {
		if (previewFile) showFilePreview(previewFile.path, previewFile.content, previewFile.renderDocument);
	});
	previewDocument?.addEventListener("click", (event) => {
		const link = event.target instanceof Element ? event.target.closest(".md-link") : null;
		if (!link) return;
		event.preventDefault();
		const href = link.dataset.href ?? "";
		if (isOpenableUrl(href)) void openUrl(href);
	});
	refreshTree?.addEventListener("click", () => {
		clearFileSearch();
		void loadRoot();
	});
	fileSearch?.addEventListener("input", onFileSearchInput);
	fileSearch?.addEventListener("keydown", (event) => {
		if (event.key === "Escape") {
			event.preventDefault();
			clearFileSearch();
		}
	});
	workspace?.addEventListener("change", () => setWorkspace(workspace.value.trim() || "~"));
	settingsWorkspace?.addEventListener("change", () => setWorkspace(settingsWorkspace.value.trim() || "~"));

	return {
		workspaceCwd,
		markActiveProject,
		setWorkspace,
		loadRoot,
		renderTabs,
		showFilePreview,
		previewAgentFile,
		openFile,
		saveActive,
		syncPersistedFile,
		initEditor,
	};
}
