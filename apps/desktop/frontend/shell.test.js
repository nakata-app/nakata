import { expect, test } from "bun:test";

const html = await Bun.file(new URL("./index.html", import.meta.url)).text();

test("renders a graphical agent IDE with the original visual identity", () => {
	expect(html).toContain('id="conversation"');
	expect(html).toContain('id="prompt-input"');
	expect(html).toContain('id="permission-mode"');
	expect(html).toContain('id="new-thread"');
	expect(html).not.toContain('id="terminal"');
	expect(html).not.toContain("Run with Nakata");
});

test("provides workspace navigation with dynamic session groups", () => {
	expect(html).toContain('id="workspace-nav"');
	expect(html).toContain('id="session-search"');
	expect(html).toContain('id="session-groups"');
	expect(html).toContain('id="session-empty"');
});

test("provides a live activity ledger distinct from assistant prose", () => {
	expect(html).toContain('id="activity-ledger"');
	expect(html).toContain('id="ledger-items"');
});

test("shows connection and account state in the sidebar footer", () => {
	expect(html).toContain('id="connection-label"');
	expect(html).toContain('id="account-label"');
	expect(html).toContain('id="status-dot"');
});

test("keeps a stop control reachable while a run is active", () => {
	expect(html).toContain('id="send-button"');
	expect(html).toContain('id="stop-button"');
});

test("provides a file explorer with refresh and a tree host", () => {
	expect(html).toContain('id="explorer"');
	expect(html).toContain('id="refresh-tree"');
	expect(html).toContain('id="file-tree"');
});

test("provides an editor pane with tabs and a CodeMirror host", () => {
	expect(html).toContain('id="editor-pane"');
	expect(html).toContain('id="editor-tabs"');
	expect(html).toContain('id="editor-host"');
});

test("replaces the oversized marketing headline with a compact empty state", () => {
	expect(html).not.toContain("Change the code.");
	expect(html).toContain('id="empty-state"');
});

test("provides Nakata workspace navigation: nav rail, left views, right rail", () => {
	expect(html).toContain('class="nav-rail"');
	expect(html).toContain('data-view="sessions"');
	expect(html).toContain('data-view="artifacts"');
	expect(html).toContain('data-view="settings"');
	expect(html).toContain('id="artifacts-view"');
	expect(html).toContain('id="settings-view"');
	expect(html).toContain('id="artifact-list"');
	expect(html).toContain('id="right-rail"');
	expect(html).toContain('data-rail-tab="files"');
	expect(html).toContain('data-rail-tab="preview"');
	expect(html).toContain('id="preview-pane"');
	expect(html).toContain('id="preview-body"');
});

test("has a Nakata status bar with model, workspace, context and mode", () => {
	expect(html).toContain('id="status-bar"');
	expect(html).toContain('id="sb-model"');
	expect(html).toContain('id="sb-workspace"');
	expect(html).toContain('id="sb-context"');
	expect(html).toContain('id="sb-mode"');
	expect(html).toContain('id="sb-conn"');
});

test("has a command palette and a composer model picker", () => {
	expect(html).toContain('id="palette-backdrop"');
	expect(html).toContain('id="palette-input"');
	expect(html).toContain('id="palette-results"');
	expect(html).toContain('id="model-picker"');
	expect(html).toContain('id="settings-model"');
});
