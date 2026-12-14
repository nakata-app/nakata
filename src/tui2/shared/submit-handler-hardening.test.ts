import { expect, test } from "bun:test";
import type { SessionPanelView } from "../view.ts";
import { createSubmitHandler, type SubmitDeps } from "./submit-handler.ts";

function harness(overrides: Partial<SubmitDeps> = {}) {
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
		setTranscriptScroll: () => {},
		getInputText: () => "",
		getReverseSearch: () => null,
		getBtwOverlay: () => null,
		getAnswerOverlay: () => null,
		getModelPicker: () => null,
		getEffortPicker: () => null,
		getSkillPicker: () => null,
		getThemePicker: () => null,
		getSessionPicker: () => null,
		getSessionPanel: () => panel,
		getCwd: () => "/tmp/project",
		deleteSession: () => { throw new Error("filesystem unavailable"); },
		listSessions: () => panel.sessions,
		requestRender: () => { renders += 1; },
		...overrides,
	} as unknown as SubmitDeps;
	return { panel, handler: createSubmitHandler(deps), renders: () => renders };
}

test("session delete I/O failure stays inside the submit controller", () => {
	const h = harness();
	expect(() => h.handler()).not.toThrow();
	expect(h.panel.confirmDelete).toBeNull();
	expect(h.panel.sessions.map((session) => session.id)).toEqual(["session-1"]);
	expect(h.renders()).toBe(1);
});

test("session refresh failure after delete also cannot escape the keypress path", () => {
	const h = harness({
		deleteSession: () => {},
		listSessions: () => { throw new Error("directory vanished"); },
	});
	expect(() => h.handler()).not.toThrow();
	expect(h.panel.confirmDelete).toBeNull();
	expect(h.renders()).toBe(1);
});
