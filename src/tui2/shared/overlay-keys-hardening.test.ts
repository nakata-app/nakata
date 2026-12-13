import { expect, test } from "bun:test";
import type { SessionPanelView } from "../view.ts";
import { createOverlayKeyHandler, type OverlayKeyDeps } from "./overlay-keys.ts";

function harness(overrides: Partial<OverlayKeyDeps> = {}) {
	const panel: SessionPanelView = {
		sessions: [{ id: "session-1", mtimeMs: 1, firstUserLine: "hello" }],
		index: 0,
		filter: "",
		filtering: false,
		confirmDelete: "session-1",
		detail: null,
		detailLoading: null,
	};
	let renders = 0;
	const deps = {
		getReverseSearch: () => null,
		getBtwOverlay: () => null,
		getAnswerOverlay: () => null,
		getImageWizard: () => null,
		getWhatsAppSetup: () => null,
		getThemePicker: () => null,
		getModelPicker: () => null,
		getEffortPicker: () => null,
		getHelpPanel: () => null,
		getSessionPanel: () => panel,
		getInsightsPanel: () => null,
		getWirePicker: () => null,
		getWireInbox: () => null,
		getDiffViewer: () => null,
		getPermission: () => null,
		getQuestion: () => null,
		getCwd: () => "/tmp/project",
		deleteSession: () => { throw new Error("filesystem unavailable"); },
		listSessions: () => panel.sessions,
		requestRender: () => { renders += 1; },
		...overrides,
	} as unknown as OverlayKeyDeps;
	return { panel, handler: createOverlayKeyHandler(deps), renders: () => renders };
}

test("overlay y-confirm delete failure cannot escape the input loop", () => {
	const h = harness();
	expect(() => h.handler({ type: "overlay-key", key: "y" })).not.toThrow();
	expect(h.panel.confirmDelete).toBeNull();
	expect(h.panel.sessions.map((session) => session.id)).toEqual(["session-1"]);
	expect(h.renders()).toBe(1);
});

test("overlay refresh failure after deletion is also contained", () => {
	const h = harness({
		deleteSession: () => {},
		listSessions: () => { throw new Error("directory vanished"); },
	});
	expect(() => h.handler({ type: "overlay-key", key: "Y" })).not.toThrow();
	expect(h.panel.confirmDelete).toBeNull();
	expect(h.renders()).toBe(1);
});

for (const key of ["a", "2"] as const) {
	test(`overlay ${key} allow-always persistence failure falls back to one-shot allow`, () => {
		const decisions: string[] = [];
		const h = harness({
			getSessionPanel: () => null,
			getPermission: () => ({
				toolName: "Bash",
				detail: "echo ok",
				resolve: (decision) => {
					decisions.push(decision);
					if (decision === "allow-always") throw new Error("settings are read-only");
				},
			}),
		});
		expect(() => h.handler({ type: "overlay-key", key })).not.toThrow();
		expect(decisions).toEqual(["allow-always", "allow"]);
	});
}

test("insights panel tab switch resets scroll and j/k/pgdn/pgup navigate cleanly", () => {
	const ip = {
		tab: "usage" as const,
		range: "all" as const,
		statsView: "overview" as const,
		focus: "tabs" as const,
		copyNote: "",
		scroll: 4,
	} as any;
	const h = harness({
		getSessionPanel: () => null,
		getInsightsPanel: () => ip,
		insightsPanelMax: () => 12,
	});
	h.handler({ type: "overlay-key", key: "\x1b[C" });
	expect(ip.tab).toBe("stats");
	expect(ip.scroll).toBe(0);
	h.handler({ type: "overlay-key", key: "j" });
	expect(ip.focus).toBe("content");
	h.handler({ type: "overlay-key", key: "\x1b[6~" });
	expect(ip.scroll).toBe(8);
	h.handler({ type: "overlay-key", key: "j" });
	expect(ip.scroll).toBe(9);
	h.handler({ type: "overlay-key", key: "k" });
	expect(ip.scroll).toBe(8);
	h.handler({ type: "overlay-key", key: "\x1b[5~" });
	expect(ip.scroll).toBe(0);
	h.handler({ type: "overlay-key", key: "k" });
	expect(ip.focus).toBe("tabs");
});
