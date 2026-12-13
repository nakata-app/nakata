import { expect, test } from "bun:test";
import type { SessionPanelView } from "../view.ts";
import {
	createSubmitHandler,
	type SubmitDeps,
	type WhatsAppSetupState,
} from "./submit-handler.ts";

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
		getImageWizard: () => null,
		getWhatsAppSetup: () => null,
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

test("WhatsApp config write failure stays inside the submit controller", () => {
	const wa: WhatsAppSetupState = {
		step: "form",
		cc: "90",
		number: "5551234567",
		field: 0,
		quickSel: 0,
		qr: "",
		status: "",
		error: "",
	};
	let renders = 0;
	let pairingCalls = 0;
	const deps = {
		setTranscriptScroll: () => {},
		getInputText: () => "",
		getReverseSearch: () => null,
		getBtwOverlay: () => null,
		getAnswerOverlay: () => null,
		getImageWizard: () => null,
		getWhatsAppSetup: () => wa,
		getModelPicker: () => null,
		getEffortPicker: () => null,
		getSkillPicker: () => null,
		getThemePicker: () => null,
		getSessionPicker: () => null,
		getSessionPanel: () => null,
		toJid: () => "905551234567@s.whatsapp.net",
		writeWhatsAppPersonal: () => { throw new Error("gateway config is read-only"); },
		startWhatsAppPairing: async () => { pairingCalls += 1; },
		requestRender: () => { renders += 1; },
	} as unknown as SubmitDeps;
	const handler = createSubmitHandler(deps);

	expect(() => handler()).not.toThrow();
	expect(wa.step).toBe("form");
	expect(wa.error).toBe("gateway config is read-only");
	expect(pairingCalls).toBe(0);
	expect(renders).toBe(1);
});

test("WhatsApp pairing rejection is rendered instead of escaping fire-and-forget", async () => {
	const wa: WhatsAppSetupState = {
		step: "form",
		cc: "90",
		number: "5551234567",
		field: 0,
		quickSel: 0,
		qr: "",
		status: "",
		error: "",
	};
	let renders = 0;
	const deps = {
		setTranscriptScroll: () => {},
		getInputText: () => "",
		getReverseSearch: () => null,
		getBtwOverlay: () => null,
		getAnswerOverlay: () => null,
		getImageWizard: () => null,
		getWhatsAppSetup: () => wa,
		getModelPicker: () => null,
		getEffortPicker: () => null,
		getSkillPicker: () => null,
		getThemePicker: () => null,
		getSessionPicker: () => null,
		getSessionPanel: () => null,
		toJid: () => "905551234567@s.whatsapp.net",
		writeWhatsAppPersonal: () => {},
		startWhatsAppPairing: async () => { throw new Error("launchctl unload failed"); },
		requestRender: () => { renders += 1; },
	} as unknown as SubmitDeps;
	const handler = createSubmitHandler(deps);

	expect(() => handler()).not.toThrow();
	await Promise.resolve();
	expect(wa.step).toBe("error");
	expect(wa.error).toBe("launchctl unload failed");
	expect(renders).toBe(2);
});

test("allow-always persistence failure falls back to one-shot allow", () => {
	const decisions: string[] = [];
	const prompt = {
		resolve: (decision: string) => {
			decisions.push(decision);
			if (decision === "allow-always") throw new Error("settings are read-only");
		},
	};
	const h = harness({
		getSessionPanel: () => null,
		getPermission: () => prompt as never,
		getPermissionIndex: () => 1,
	});

	expect(() => h.handler()).not.toThrow();
	expect(decisions).toEqual(["allow-always", "allow"]);
});
