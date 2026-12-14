import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeCwd, listRecentProjects } from "../session/jsonl-store.ts";
import type { SessionBrowserDeps } from "./session-browser.ts";
import { buildSessionPickerView, clearSessionBrowserCaches, hydrateSessionPreviews } from "./session-browser.ts";
import type { SessionPickerView } from "./view-state.ts";

const SESSION_COUNT = 620;

let root = "";
let projectCwd = "";
let projectBucket = "";
const savedHome = process.env.NAKATA_RUNTIME_HOME;

function writeTranscript(id: string, text: string, withUser: boolean): void {
	const lines = [
		JSON.stringify({ type: "system", subtype: "init", session_id: id }),
		...(withUser ? [JSON.stringify({ type: "user", message: { role: "user", content: text } })] : []),
		JSON.stringify({ type: "assistant", message: { role: "assistant", content: "ok" } }),
	];
	writeFileSync(join(projectBucket, `${id}.jsonl`), `${lines.join("\n")}\n`);
}

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "nakata-picker-uncapped-")));
	projectCwd = root;
	projectBucket = join(root, ".svelka", "projects", encodeCwd(projectCwd));
	mkdirSync(projectBucket, { recursive: true });
	for (let i = 0; i < SESSION_COUNT; i++) {
		const id = `${String(i).padStart(8, "0")}-1111-4111-8111-${String(i).padStart(12, "0")}`;
		writeTranscript(id, `session ${i} prompt`, true);
	}
	process.env.NAKATA_RUNTIME_HOME = root;
	delete process.env.SVELKA_RUNTIME_HOME;
	clearSessionBrowserCaches();
});

afterEach(() => {
	if (savedHome === undefined) delete process.env.NAKATA_RUNTIME_HOME;
	else process.env.NAKATA_RUNTIME_HOME = savedHome;
	rmSync(root, { recursive: true, force: true });
});

function stubDeps(): SessionBrowserDeps {
	return {
		getCwd: () => projectCwd,
		requestRender: () => {},
		isCurrentPicker: (sp: SessionPickerView) => sp === current,
		isCurrentPanel: () => true,
	};
}

let current: SessionPickerView | undefined;

describe("resume picker listing", () => {
	test("lists every session in the project instead of a fixed cap", () => {
		current = undefined;
		const deps = stubDeps();
		const picker = buildSessionPickerView(deps);
		current = picker;
		expect(picker.sessions.length).toBe(SESSION_COUNT);
	});

	test("streams previews in without blocking the initial list", async () => {
		const deps = stubDeps();
		const picker = buildSessionPickerView(deps);
		current = picker;
		expect(picker.sessions.every((row) => row.firstUserLine === undefined)).toBe(true);

		let repaints = 0;
		hydrateSessionPreviews(
			projectCwd,
			picker.sessions,
			() => deps.isCurrentPicker(picker),
			() => {
				repaints++;
			},
		);

		await new Promise<void>((resolve) => {
			const poll = (): void => {
				if (picker.sessions.some((row) => row.firstUserLine === undefined)) {
					setTimeout(poll, 5);
					return;
				}
				resolve();
			};
			setTimeout(poll, 5);
		});

		expect(picker.sessions.every((row) => row.firstUserLine !== undefined)).toBe(true);
		expect(repaints).toBeGreaterThan(1);
	});

	test("stops hydrating once the picker is gone", async () => {
		const items: Array<{ id: string; cwd: string; firstUserLine?: string }> = [
			{ id: "00000000-1111-4111-8111-000000000000", cwd: projectCwd },
		];
		let updates = 0;
		hydrateSessionPreviews(
			projectCwd,
			items,
			() => false,
			() => {
				updates++;
			},
		);
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(items[0]?.firstUserLine).toBeUndefined();
		expect(updates).toBe(0);
	});

	test("excludes currentCwd in listRecentProjects and hydrates secondary tabs off the open path", async () => {
		const otherCwd = join(root, "other-workspace");
		const otherBucket = join(root, ".svelka", "projects", encodeCwd(otherCwd));
		mkdirSync(otherCwd, { recursive: true });
		mkdirSync(otherBucket, { recursive: true });
		const otherId = "11111111-2222-4333-8444-555555555555";
		writeFileSync(
			join(otherBucket, `${otherId}.jsonl`),
			`${JSON.stringify({ type: "user", message: { role: "user", content: "other workspace prompt" } })}\n`,
		);

		const recentFiltered = listRecentProjects(root, 20, { excludeCwd: projectCwd });
		expect(recentFiltered.some((p) => p.cwd === projectCwd)).toBe(false);

		let renders = 0;
		const deps: SessionBrowserDeps = {
			getCwd: () => projectCwd,
			requestRender: () => {
				renders++;
			},
			isCurrentPicker: (sp: SessionPickerView) => sp === current,
			isCurrentPanel: () => true,
		};
		const picker = buildSessionPickerView(deps);
		current = picker;
		expect(picker.allSessions).toEqual([]);
		expect(picker.externalSessions).toEqual([]);

		await new Promise((resolve) => setTimeout(resolve, 120));
		expect(renders).toBeGreaterThan(0);
	});
});
