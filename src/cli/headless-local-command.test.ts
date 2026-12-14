import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandRegistry } from "../commands/registry.ts";
import { createSession } from "../session/store.ts";
import { tryRunHeadlessLocalCommand } from "./headless-local-command.ts";

const dirs: string[] = [];
function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "headless-local-cmd-"));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("tryRunHeadlessLocalCommand", () => {
	test("handles local built-in commands in text and json output formats", async () => {
		const cwd = tempDir();
		const home = tempDir();
		const registry = new CommandRegistry();
		registry.register({
			type: "local",
			name: "cost",
			description: "Show cost",
			async execute() {
				return { content: "cost: $0.00" };
			},
		});
		const handle = createSession(cwd, home);
		const written: string[] = [];
		const out = await tryRunHeadlessLocalCommand({
			prompt: "/cost",
			hasStreamInput: false,
			commandRegistry: registry,
			ctx: { cwd, env: {}, readFileState: new Map() },
			started: { handle, prior: [], note: "", priorCapped: false },
			ac: new AbortController(),
			modelOverride: "deepseek-v4-pro",
			permFlags: { allow: [], deny: [] },
			botPolicy: null,
			developmentChild: true,
			lean: true,
			outputFormat: "json",
			writeStdoutAndDrain: async (text) => {
				written.push(text);
			},
			writeStderr: () => {},
			registerCloseHook: () => {},
		});
		expect(out).toEqual({ handled: true, exitCode: 0 });
		const payload = JSON.parse(written.join("")) as {
			type: string;
			subtype: string;
			result: string;
			session_id: string;
		};
		expect(payload.type).toBe("result");
		expect(payload.subtype).toBe("success");
		expect(payload.result).toBe("cost: $0.00");
		expect(payload.session_id).toBe(handle.id);
	});

	test("returns handled=false for plain prompts and stream-json sessions", async () => {
		const cwd = tempDir();
		const home = tempDir();
		const registry = new CommandRegistry();
		registry.register({
			type: "local",
			name: "cost",
			description: "Show cost",
			async execute() {
				return { content: "cost: $0.00" };
			},
		});
		const handle = createSession(cwd, home);
		const plain = await tryRunHeadlessLocalCommand({
			prompt: "explain this file",
			hasStreamInput: false,
			commandRegistry: registry,
			ctx: { cwd, env: {}, readFileState: new Map() },
			started: { handle, prior: [], note: "", priorCapped: false },
			ac: new AbortController(),
			modelOverride: null,
			permFlags: { allow: [], deny: [] },
			botPolicy: null,
			developmentChild: true,
			lean: true,
			outputFormat: "text",
			writeStdoutAndDrain: async () => {},
			registerCloseHook: () => {},
		});
		expect(plain).toEqual({ handled: false });
	});
});
