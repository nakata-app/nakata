import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendMessage, createSession } from "../session/store.ts";
import { resolveSessionStart } from "./headless-session.ts";

class ExitSignal extends Error {
	constructor(readonly code: number) {
		super(`exit:${code}`);
	}
}

const dirs: string[] = [];
function tempHome(): string {
	const dir = mkdtempSync(join(tmpdir(), "headless-session-test-"));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("resolveSessionStart", () => {
	test("creates a fresh session by default with empty prior", () => {
		const home = tempHome();
		const started = resolveSessionStart("/workspace/demo", {
			args: [],
			env: {},
			home,
		});
		expect(started.handle.id).toBeTruthy();
		expect(started.prior).toEqual([]);
		expect(started.note).toBe("");
		expect(started.priorCapped).toBe(false);
	});

	test("--continue resumes the latest session and loads prior messages", () => {
		const home = tempHome();
		const cwd = "/workspace/continue-demo";
		const existing = createSession(cwd, home);
		appendMessage(existing, { type: "user", content: "hello before" });
		const started = resolveSessionStart(cwd, {
			args: ["--continue"],
			env: {},
			home,
		});
		expect(started.handle.id).toBe(existing.id);
		expect(started.prior).toHaveLength(1);
		expect(started.note).toContain(`continued ${existing.id}`);
	});

	test("--resume <seq> resolves numeric sequence numbers and rejects invalid ids", () => {
		const home = tempHome();
		const cwd = "/workspace/resume-seq-demo";
		const s1 = createSession(cwd, home);
		appendMessage(s1, { type: "user", content: "first" });
		const started = resolveSessionStart(cwd, {
			args: ["--resume", "1"],
			env: {},
			home,
		});
		expect(started.handle.id).toBe(s1.id);
		expect(started.prior).toHaveLength(1);

		const errors: string[] = [];
		expect(() =>
			resolveSessionStart(cwd, {
				args: ["--resume", "../bad-id"],
				env: {},
				home,
				writeStderr: (t) => errors.push(t),
				exit: (code) => {
					throw new ExitSignal(code);
				},
			}),
		).toThrow("exit:2");
		expect(errors.join("")).toContain("invalid --resume session id");
	});

	test("--resume without an id errors instead of silently continuing the most recent session", () => {
		const home = tempHome();
		const cwd = "/workspace/resume-no-id-demo";
		const s1 = createSession(cwd, home);
		appendMessage(s1, { type: "user", content: "first" });
		const errors: string[] = [];
		expect(() =>
			resolveSessionStart(cwd, {
				args: ["--resume"],
				env: {},
				home,
				writeStderr: (t) => errors.push(t),
				exit: (code) => {
					throw new ExitSignal(code);
				},
			}),
		).toThrow("exit:2");
		expect(errors.join("")).toContain("--resume requires a session id");
	});
});
