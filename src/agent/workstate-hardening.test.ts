import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setNakataEnv } from "../compat/nakata-env.ts";
import {
	emptyWorkState,
	loadSessionWorkState,
	loadWorkState,
	reliableActionFromTerminalEvidence,
	saveSessionWorkState,
	saveWorkState,
	setWorkStateSessionSource,
	workStatePath,
} from "./workstate.ts";

const homes: string[] = [];
// Isolate via the canonical env name: `nakataEnv` prefers NAKATA_* over the
// legacy SVELKA_* fallback, so a NAKATA_RUNTIME_HOME already present in the
// developer environment would otherwise leak these tests into the real state
// directory. Both prefixes are restored.
const previousNakataHome = process.env.NAKATA_RUNTIME_HOME;
const previousSvelkaHome = process.env.SVELKA_RUNTIME_HOME;

function restoreRuntimeHome(): void {
	if (previousNakataHome === undefined) delete process.env.NAKATA_RUNTIME_HOME;
	else process.env.NAKATA_RUNTIME_HOME = previousNakataHome;
	if (previousSvelkaHome === undefined) delete process.env.SVELKA_RUNTIME_HOME;
	else process.env.SVELKA_RUNTIME_HOME = previousSvelkaHome;
}

afterEach(() => {
	setWorkStateSessionSource(undefined);
	restoreRuntimeHome();
	for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function tempHome(): string {
	const home = mkdtempSync(join(tmpdir(), "svelka-workstate-"));
	homes.push(home);
	setNakataEnv("RUNTIME_HOME", home);
	return home;
}

describe("workstate persistence hardening", () => {
	it("uses runtimeHome and atomically round-trips a normal state", () => {
		const home = tempHome();
		const cwd = "/fixture/project";
		const saved = saveWorkState(cwd, { ...emptyWorkState(), objective: "ship" });
		expect(saved.objective).toBe("ship");
		expect(workStatePath(cwd).startsWith(home)).toBe(true);
		expect(loadWorkState(cwd).objective).toBe("ship");
	});

	it("refuses a symlinked workstate target instead of overwriting its destination", () => {
		const home = tempHome();
		const cwd = "/fixture/project";
		const path = workStatePath(cwd);
		mkdirSync(dirname(path), { recursive: true });
		const victim = join(home, "victim.json");
		writeFileSync(victim, "sentinel");
		symlinkSync(victim, path);
		expect(() => saveWorkState(cwd, { objective: "overwrite" })).toThrow("symlinked state file");
		expect(readFileSync(victim, "utf8")).toBe("sentinel");
		expect(loadWorkState(cwd)).toEqual(emptyWorkState());
	});

	it("pins a per-session snapshot keyed on the active session", () => {
		tempHome();
		const cwd = "/fixture/project";
		setWorkStateSessionSource(() => "c0a0c6d2-4d2a-4a5f-9a7b-1a2b3c4d5e6f");
		try {
			const saved = saveWorkState(cwd, { objective: "per-session goal" });
			expect(saved.objective).toBe("per-session goal");
			const snap = loadSessionWorkState(cwd, "c0a0c6d2-4d2a-4a5f-9a7b-1a2b3c4d5e6f");
			expect(snap.objective).toBe("per-session goal");
			expect(loadSessionWorkState(cwd, "00000000-0000-0000-0000-000000000000")).toEqual(emptyWorkState());
		} finally {
			setWorkStateSessionSource(undefined);
		}
	});

	it("loads a snapshot only for a valid session id", () => {
		tempHome();
		const cwd = "/fixture/project";
		saveSessionWorkState(cwd, "c0a0c6d2-4d2a-4a5f-9a7b-1a2b3c4d5e6f", { nextMove: "verify" });
		expect(loadSessionWorkState(cwd, "c0a0c6d2-4d2a-4a5f-9a7b-1a2b3c4d5e6f").nextMove).toBe("verify");
		expect(loadSessionWorkState(cwd, "../evil")).toEqual(emptyWorkState());
	});

	it("rejects oversized persisted input without parsing it", () => {
		tempHome();
		const cwd = "/fixture/project";
		const path = workStatePath(cwd);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, `{"objective":"${"x".repeat(1024 * 1024)}"}`);
		expect(loadWorkState(cwd)).toEqual(emptyWorkState());
	});
});

it("rejects a stale revision instead of overwriting newer work state", () => {
	const home = tempHome();
	const cwd = "/fixture/project";
	const first = saveWorkState(cwd, { objective: "first" });
	const stale = { ...first, objective: "stale overwrite" };
	const second = saveWorkState(cwd, { ...first, objective: "second" });
	expect(second.revision).toBe((first.revision ?? 0) + 1);
	expect(() => saveWorkState(cwd, stale)).toThrow("stale workstate revision");
	expect(loadWorkState(cwd).objective).toBe("second");
	expect(loadWorkState(cwd).revision).toBe(second.revision);
	void home;
});


it("rejects revisionless overwrites once state exists", () => {
	const home = tempHome();
	const cwd = "/fixture/project";
	const first = saveWorkState(cwd, { objective: "first" });
	expect(first.revision).toBe(1);
	expect(() => saveWorkState(cwd, { objective: "blind overwrite" })).toThrow("workstate revision required");
	expect(loadWorkState(cwd).objective).toBe("first");
	void home;
});


describe("reliableActionFromTerminalEvidence", () => {
	it("records only reliable terminal outcomes backed by completion evidence", () => {
		expect(reliableActionFromTerminalEvidence({
			outcome: "VERIFIED",
			stopReason: "stop",
			evidence: {
				toolCallCount: 2,
				mutations: [{}, {}],
				tests: [{ status: "passed" }, { status: "failed" }],
			},
		})).toBe("VERIFIED; stop=stop; tools=2; mutations=2; checks=1 passed/1 failed");
		expect(reliableActionFromTerminalEvidence({
			outcome: "FAILED",
			evidence: { toolCallCount: 1, mutations: [], tests: [] },
		})).toBe("FAILED; tools=1; mutations=0; checks=0 passed/0 failed");
		expect(reliableActionFromTerminalEvidence({
			outcome: "INCONCLUSIVE",
			evidence: { toolCallCount: 1 },
		})).toBeNull();
		expect(reliableActionFromTerminalEvidence({
			outcome: "VERIFIED",
		})).toBeNull();
	});
});

const SESSION = "c0a0c6d2-4d2a-4a5f-9a7b-1a2b3c4d5e6f";
const CWD = "/fixture/project";

function snapshotPath(cwd: string): string {
	return join(dirname(workStatePath(cwd)), `${SESSION}.workstate.json`);
}

describe("GEN-012 canonical alias and fail-closed filesystem guards", () => {
	it("supports the real .svelka -> .nakata sibling alias for project and session state", () => {
		const home = tempHome();
		mkdirSync(join(home, ".nakata"));
		symlinkSync(".nakata", join(home, ".svelka"), "dir");
		const projectPath = workStatePath(CWD);
		expect(projectPath.startsWith(join(home, ".nakata", "projects"))).toBe(true);
		expect(lstatSync(join(home, ".svelka")).isSymbolicLink()).toBe(true);

		const saved = saveWorkState(CWD, { objective: "alias project" });
		expect(saved.revision).toBe(1);
		expect(loadWorkState(CWD).objective).toBe("alias project");
		saveSessionWorkState(CWD, SESSION, { objective: "alias snapshot" });
		expect(loadSessionWorkState(CWD, SESSION).objective).toBe("alias snapshot");
		expect(existsSync(projectPath)).toBe(true);
		expect(snapshotPath(CWD).startsWith(join(home, ".nakata", "projects"))).toBe(true);
		expect(existsSync(snapshotPath(CWD))).toBe(true);
	});

	for (const kind of ["live", "dangling"] as const) {
		it(`rejects ${kind} non-sibling .svelka link before creating project directories`, () => {
			const home = tempHome();
			const outside = join(home, "outside");
			if (kind === "live") mkdirSync(outside);
			symlinkSync(outside, join(home, ".svelka"), "dir");
			expect(() => saveWorkState(CWD, { objective: "escape" })).toThrow("symlinked project directory");
			expect(() => saveSessionWorkState(CWD, SESSION, { objective: "escape" })).toThrow("symlinked project directory");
			expect(loadWorkState(CWD)).toEqual(emptyWorkState());
			expect(loadSessionWorkState(CWD, SESSION)).toEqual(emptyWorkState());
			expect(existsSync(join(outside, "projects"))).toBe(false);
			if (kind === "dangling") expect(existsSync(outside)).toBe(false);
		});

		it(`rejects ${kind} projects symlink without writing through it`, () => {
			const home = tempHome();
			const outside = join(home, "outside");
			if (kind === "live") mkdirSync(outside);
			mkdirSync(join(home, ".svelka"));
			symlinkSync(outside, join(home, ".svelka", "projects"), "dir");
			expect(() => saveWorkState(CWD, { objective: "escape" })).toThrow("symlinked project directory");
			expect(() => saveSessionWorkState(CWD, SESSION, { objective: "escape" })).toThrow("symlinked project directory");
			expect(loadWorkState(CWD)).toEqual(emptyWorkState());
			expect(loadSessionWorkState(CWD, SESSION)).toEqual(emptyWorkState());
			expect(existsSync(join(outside, "workstate.json"))).toBe(false);
			expect(existsSync(join(outside, "projects"))).toBe(false);
			if (kind === "dangling") expect(existsSync(outside)).toBe(false);
		});

		it(`rejects ${kind} encoded project symlink before mkdirSync`, () => {
			const home = tempHome();
			const outside = join(home, "outside");
			if (kind === "live") mkdirSync(outside);
			const project = dirname(workStatePath(CWD));
			mkdirSync(dirname(project), { recursive: true });
			symlinkSync(outside, project, "dir");
			expect(() => saveWorkState(CWD, { objective: "escape" })).toThrow("symlinked project directory");
			expect(() => saveSessionWorkState(CWD, SESSION, { objective: "escape" })).toThrow("symlinked project directory");
			expect(loadWorkState(CWD)).toEqual(emptyWorkState());
			expect(loadSessionWorkState(CWD, SESSION)).toEqual(emptyWorkState());
			expect(existsSync(join(outside, "workstate.json"))).toBe(false);
			if (kind === "dangling") expect(existsSync(outside)).toBe(false);
		});

		it(`rejects ${kind} workstate.json link before checking a stale revision`, () => {
			const home = tempHome();
			const path = workStatePath(CWD);
			const victim = join(home, "victim.json");
			mkdirSync(dirname(path), { recursive: true });
			if (kind === "live") writeFileSync(victim, "sentinel");
			symlinkSync(victim, path);
			expect(() => saveWorkState(CWD, { revision: 1, objective: "escape" })).toThrow("symlinked state file");
			expect(loadWorkState(CWD)).toEqual(emptyWorkState());
			if (kind === "live") expect(readFileSync(victim, "utf8")).toBe("sentinel");
			else expect(existsSync(victim)).toBe(false);
		});

		it(`rejects ${kind} session snapshot link on reads and direct writes`, () => {
			const home = tempHome();
			const path = snapshotPath(CWD);
			const victim = join(home, "victim-snapshot.json");
			mkdirSync(dirname(path), { recursive: true });
			if (kind === "live") writeFileSync(victim, "sentinel");
			symlinkSync(victim, path);
			expect(loadSessionWorkState(CWD, SESSION)).toEqual(emptyWorkState());
			expect(() => saveSessionWorkState(CWD, SESSION, { objective: "escape" })).toThrow("symlinked state file");
			if (kind === "live") expect(readFileSync(victim, "utf8")).toBe("sentinel");
			else expect(existsSync(victim)).toBe(false);
		});
	}

	it("writes an active-session snapshot under the existing project lock without deadlock", () => {
		tempHome();
		setWorkStateSessionSource(() => SESSION);
		const saved = saveWorkState(CWD, { objective: "active session" });
		expect(saved.sessionId).toBe(SESSION);
		expect(loadWorkState(CWD).revision).toBe(1);
		expect(loadSessionWorkState(CWD, SESSION).objective).toBe("active session");
		expect(existsSync(snapshotPath(CWD))).toBe(true);
	});

	it("refuses symlinked active-session snapshot without touching its destination", () => {
		const home = tempHome();
		const target = snapshotPath(CWD);
		const victim = join(home, "snapshot-victim.json");
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(victim, "sentinel");
		symlinkSync(victim, target);
		setWorkStateSessionSource(() => SESSION);
		expect(saveWorkState(CWD, { objective: "project survives unsafe optional snapshot" }).revision).toBe(1);
		expect(readFileSync(victim, "utf8")).toBe("sentinel");
		expect(loadSessionWorkState(CWD, SESSION)).toEqual(emptyWorkState());
	});

	for (const [label, raw] of [
		["string", '"hello"'],
		["array", "[]"],
		["number", "123"],
		["null", "null"],
		["corrupt JSON", "{oops"],
		["oversized JSON", JSON.stringify({ objective: "x".repeat(1024 * 1024) })],
	] as const) {
		it(`treats ${label} persisted project state as invalid and never overwrites it`, () => {
			tempHome();
			const path = workStatePath(CWD);
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, raw);
			expect(loadWorkState(CWD)).toEqual(emptyWorkState());
			expect(() => saveWorkState(CWD, { revision: 0, objective: "replacement" })).toThrow(
				"workstate refuses invalid persisted state",
			);
			expect(readFileSync(path, "utf8")).toBe(raw);
		});

		it(`returns empty state for ${label} invalid session snapshot`, () => {
			tempHome();
			const path = snapshotPath(CWD);
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, raw);
			expect(loadSessionWorkState(CWD, SESSION)).toEqual(emptyWorkState());
		});
	}
});
