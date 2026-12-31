import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { appendMessage, createSession } from "../session/store.ts";
import {
	adaptiveCursor,
	loadAdaptiveCursorSnapshot,
	setAdaptiveCursor,
	setAdaptiveCursors,
} from "./adaptive-cursor.ts";
import { CorrectionCompiler } from "./compiler.ts";
import { collectProjectHistory, collectSessionLearningInputs } from "./production-context-learning.ts";
import { buildProjectLearningBatch, type ProjectHistoryCommit } from "./project-learning.ts";
import { correctionStoreDir, readCorrectionState } from "./store.ts";

const HERMETIC_GIT_ENV = { ...process.env, GIT_CONFIG_PARAMETERS: "'core.hooksPath=/dev/null'" };
const roots: string[] = [];

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeTemp(prefix: string): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
	roots.push(dir);
	return dir;
}

describe("corrections store stat-validated cache hardening", () => {
	test("returns defensive clones so caller mutations cannot poison cached state", () => {
		const home = makeTemp("store-clone-");
		const compiler = new CorrectionCompiler({ home });
		compiler.observe({
			sessionId: "s1",
			source: "explicit_correction",
			ontology: "preference",
			scope: "personal",
			topic: "testing",
			statement: "Verify before reporting completion.",
			verified: true,
			outcome: "accepted",
		});

		const first = readCorrectionState({ home });
		expect(first.candidates).toHaveLength(1);
		const originalStatus = first.candidates[0]!.status;
		const originalEvidenceLen = first.candidates[0]!.evidenceIds.length;

		first.candidates[0]!.status = "rejected";
		first.candidates[0]!.evidenceIds.push("forged-id");
		first.candidateIndex.forged = 999;
		for (const entry of Object.values(first.evidenceIndex)) {
			entry.evidence.topic = "tampered";
		}

		const second = readCorrectionState({ home });
		expect(second.candidates).toHaveLength(1);
		expect(second.candidates[0]!.status).toBe(originalStatus);
		expect(second.candidates[0]!.evidenceIds).toHaveLength(originalEvidenceLen);
		expect(second.candidateIndex.forged).toBeUndefined();
		for (const entry of Object.values(second.evidenceIndex)) {
			expect(entry.evidence.topic).toBe("testing");
		}
	});

	test("invalidates on same-size overwrite even when mtime/atime are restored via utimesSync (ctimeNs check)", () => {
		const home = makeTemp("store-utimes-");
		const compiler = new CorrectionCompiler({ home });
		compiler.observe({
			sessionId: "s1",
			source: "explicit_correction",
			ontology: "preference",
			scope: "personal",
			topic: "clarity",
			statement: "Keep patches small and focused.",
			verified: true,
			outcome: "accepted",
		});

		const initial = readCorrectionState({ home });
		expect(initial.eventCount).toBe(1);

		// Same-byte-size tamper on evidence.jsonl with restored mtime/atime must still invalidate via ctimeNs
		const dir = correctionStoreDir(home);
		const logPath = join(dir, "evidence.jsonl");
		const before = statSync(logPath);
		const raw = readFileSync(logPath, "utf8");
		const tampered = raw.replace("Keep patches small and focused.", "Keep patches LARGE and focused.");
		expect(Buffer.byteLength(tampered)).toBe(Buffer.byteLength(raw));
		writeFileSync(logPath, tampered);
		utimesSync(logPath, before.atime, before.mtime);

		expect(() => readCorrectionState({ home })).toThrow(/checksum is invalid|hash/);
	});

	test("recovers from corrupt state.json via evidence log, rejects symlinks after warm cache, and reflects cross-process updates", () => {
		const home = makeTemp("store-coherence-");
		const compiler = new CorrectionCompiler({ home });
		compiler.observe({
			sessionId: "s1",
			source: "explicit_correction",
			ontology: "preference",
			scope: "personal",
			topic: "safety",
			statement: "Never bypass validation checks.",
			verified: true,
			outcome: "accepted",
		});

		// Warm cache
		const warm = readCorrectionState({ home });
		expect(warm.eventCount).toBe(1);

		// Cross-process update invalidates cache in parent process via stat mismatch
		const child = spawnSync(
			process.execPath,
			[
				"-e",
				`import { CorrectionCompiler } from ${JSON.stringify(join(import.meta.dir, "compiler.ts"))};
         const c = new CorrectionCompiler({ home: ${JSON.stringify(home)} });
         c.observe({ sessionId: "s2", source: "explicit_correction", ontology: "preference", scope: "personal", topic: "concise", statement: "Use concise error messages.", verified: true, outcome: "accepted" });`,
			],
			{ encoding: "utf8" },
		);
		expect(child.status).toBe(0);
		const afterChild = readCorrectionState({ home });
		expect(afterChild.eventCount).toBe(2);

		// Corrupt state.json is rebuilt from authoritative evidence.jsonl
		const dir = correctionStoreDir(home);
		writeFileSync(join(dir, "state.json"), "{broken");
		const rebuilt = readCorrectionState({ home });
		expect(rebuilt.eventCount).toBe(2);

		// Symlink planted after warm cache must still fail closed
		const outside = join(makeTemp("store-outside-"), "outside.json");
		writeFileSync(outside, "{}");
		unlinkSync(join(dir, "state.json"));
		symlinkSync(outside, join(dir, "state.json"));
		expect(() => readCorrectionState({ home })).toThrow(/refuses symlink/);
	});

	test("handles 400-event store bad condition with fast repeated reads and exact state parity", () => {
		const home = makeTemp("store-400-");
		const compiler = new CorrectionCompiler({ home });
		for (let i = 0; i < 400; i++) {
			compiler.observe({
				sessionId: `sess-${i}`,
				source: "explicit_correction",
				ontology: "preference",
				scope: "personal",
				topic: `topic-${i % 25}`,
				statement: `Always enforce invariant ${i % 25} cleanly.`,
				verified: true,
				outcome: "accepted",
			});
		}

		const baseline = readCorrectionState({ home });
		expect(baseline.eventCount).toBe(400);

		const t0 = performance.now();
		for (let i = 0; i < 50; i++) {
			const hit = readCorrectionState({ home });
			expect(hit.stateHash).toBe(baseline.stateHash);
		}
		const elapsed = performance.now() - t0;
		expect(elapsed).toBeLessThan(150);
	});
});

describe("adaptive-cursor stat-validated cache & snapshot hardening", () => {
	test("invalidates on same-size utimesSync update, recovers from corrupt JSON, rejects symlinks, and reflects cross-process writes", () => {
		const home = makeTemp("cursor-hardening-");
		setAdaptiveCursor("git_history", "proj-a", "cursor-1111", home);
		const snapBefore = loadAdaptiveCursorSnapshot(home);
		expect(snapBefore.cursor("git_history", "proj-a")).toBe("cursor-1111");
		expect(snapBefore.processed("git_history", "proj-a", "cursor-1111")).toBe(true);

		const cursorPath = join(home, ".svelka", "corrections", "adaptive-cursors.json");
		const statBefore = statSync(cursorPath);
		const raw = readFileSync(cursorPath, "utf8");
		const updated = raw.replace("cursor-1111", "cursor-2222");
		expect(Buffer.byteLength(updated)).toBe(Buffer.byteLength(raw));
		writeFileSync(cursorPath, updated);
		utimesSync(cursorPath, statBefore.atime, statBefore.mtime);

		// Existing snapshot remains immutable while fresh lookups see ctimeNs invalidation
		expect(snapBefore.cursor("git_history", "proj-a")).toBe("cursor-1111");
		expect(adaptiveCursor("git_history", "proj-a", home)).toBe("cursor-2222");
		expect(loadAdaptiveCursorSnapshot(home).cursor("git_history", "proj-a")).toBe("cursor-2222");

		// Corrupt JSON recovers safely, and subsequent valid write updates cache
		writeFileSync(cursorPath, "{corrupt-json");
		expect(loadAdaptiveCursorSnapshot(home).cursor("git_history", "proj-a")).toBeUndefined();
		setAdaptiveCursor("git_history", "proj-a", "cursor-3333", home);
		expect(adaptiveCursor("git_history", "proj-a", home)).toBe("cursor-3333");

		// Cross-process write invalidates cache
		const child = spawnSync(
			process.execPath,
			[
				"-e",
				`import { setAdaptiveCursor } from ${JSON.stringify(join(import.meta.dir, "adaptive-cursor.ts"))};
         setAdaptiveCursor("git_history", "proj-a", "cursor-4444", ${JSON.stringify(home)});`,
			],
			{ encoding: "utf8" },
		);
		expect(child.status).toBe(0);
		expect(adaptiveCursor("git_history", "proj-a", home)).toBe("cursor-4444");

		// Symlink planted after warm cache still fails closed
		const outside = join(makeTemp("cursor-outside-"), "outside.json");
		writeFileSync(outside, "{}");
		unlinkSync(cursorPath);
		symlinkSync(outside, cursorPath);
		expect(() => loadAdaptiveCursorSnapshot(home)).toThrow(/refuses symlink/);
	});

	test("preserves legacy homedir precedence and runtimeHome override when home is omitted", () => {
		const legacyHome = makeTemp("cursor-legacy-home-");
		const runtimeHomeDir = makeTemp("cursor-runtime-home-");
		setAdaptiveCursor("git_history", "legacy-only", "legacy-v1", legacyHome);
		setAdaptiveCursor("git_history", "shared-key", "legacy-shared", legacyHome);
		setAdaptiveCursor("git_history", "shared-key", "runtime-wins", runtimeHomeDir);

		const script = `
      import { adaptiveCursor, loadAdaptiveCursorSnapshot, setAdaptiveCursor } from ${JSON.stringify(join(import.meta.dir, "adaptive-cursor.ts"))};
      const snap1 = loadAdaptiveCursorSnapshot();
      const legacyOnly = snap1.cursor("git_history", "legacy-only");
      const sharedBefore = snap1.cursor("git_history", "shared-key");
      setAdaptiveCursor("git_history", "shared-key", "runtime-v2");
      const sharedAfter = adaptiveCursor("git_history", "shared-key");
      console.log(JSON.stringify({ legacyOnly, sharedBefore, sharedAfter }));
    `;
		const child = spawnSync(process.execPath, ["-e", script], {
			encoding: "utf8",
			env: {
				...process.env,
				HOME: legacyHome,
				SVELKA_RUNTIME_HOME: runtimeHomeDir,
				NAKATA_RUNTIME_HOME: runtimeHomeDir,
			},
		});
		expect(child.status).toBe(0);
		expect(JSON.parse(child.stdout.trim())).toEqual({
			legacyOnly: "legacy-v1",
			sharedBefore: "runtime-wins",
			sharedAfter: "runtime-v2",
		});
	});

	test("5k-cursor bad condition stays fast across loadAdaptiveCursorSnapshot, buildProjectLearningBatch, collectSessionLearningInputs, and collectProjectHistory", async () => {
		const home = makeTemp("cursor-5k-");
		const updates = Array.from({ length: 5_000 }, (_, i) => ({
			source: "git_history" as const,
			identity: `proj-5k\0git_history\0filler-${i}`,
			cursor: `val-${i}`,
		}));
		setAdaptiveCursors(updates, home);

		const commits: ProjectHistoryCommit[] = Array.from({ length: 120 }, (_, i) => ({
			sha: createHash("sha256").update(`commit-${i}`).digest("hex"),
			subject: `feat: commit ${i}`,
			files: ["src/a.ts"],
			diff: `+export const v${i} = ${i};`,
		}));
		setAdaptiveCursors(
			commits.map((c) => ({
				source: "git_history" as const,
				identity: `proj-5k\0git_history\0${c.sha}`,
				cursor: createHash("sha256").update(`project-learning-v2\0${c.sha}`).digest("hex"),
			})),
			home,
		);

		const tBatch = performance.now();
		expect(buildProjectLearningBatch("proj-5k", commits, { home })).toBeNull();
		const batchMs = performance.now() - tBatch;
		expect(batchMs).toBeLessThan(150);

		const newSha = createHash("sha256").update("unprocessed-commit").digest("hex");
		const withNew = buildProjectLearningBatch(
			"proj-5k",
			[{ sha: newSha, subject: "fix: add check", files: ["src/a.ts"], diff: "+export const fresh = true;" }, ...commits],
			{ home },
		);
		expect(withNew?.commitCount).toBe(1);

		const sessionCwd = makeTemp("cursor-5k-sessions-");
		for (let i = 0; i < 40; i++) {
			const s = createSession(sessionCwd, home);
			appendMessage(s, { type: "user", content: `Keep test ${i} focused.` });
		}
		const tSess = performance.now();
		const sessionInputs = collectSessionLearningInputs(sessionCwd, "current", "proj-5k", home);
		const sessMs = performance.now() - tSess;
		expect(sessionInputs.historical).toHaveLength(20);
		expect(sessMs).toBeLessThan(300);

		// Real git repo with 30 processed commits + 5k cursors via collectProjectHistory -> collectGitWindow
		const gitCwd = makeTemp("cursor-5k-git-");
		const git = (args: string[]) => {
			const res = spawnSync("git", args, { cwd: gitCwd, encoding: "utf8", env: HERMETIC_GIT_ENV });
			if (res.status !== 0) throw new Error(res.stderr);
			return res.stdout;
		};
		git(["init", "-q"]);
		git(["config", "user.name", "Test"]);
		git(["config", "user.email", "test@example.invalid"]);
		mkdirSync(join(gitCwd, "src"));
		for (let i = 0; i < 30; i++) {
			writeFileSync(join(gitCwd, "src", "a.ts"), `export const n = ${i};\n`);
			git(["add", "src/a.ts"]);
			git(["commit", "-qm", `git-commit-${i}`]);
		}
		const shas = git(["log", "--format=%H", "-n30"]).trim().split("\n");
		setAdaptiveCursors(
			shas.map((sha) => ({
				source: "git_history" as const,
				identity: `proj-5k-git\0git_history\0${sha}`,
				cursor: createHash("sha256").update(`project-learning-v2\0${sha}`).digest("hex"),
			})),
			home,
		);
		const collected = await collectProjectHistory(gitCwd, 12, { projectId: "proj-5k-git", home });
		expect(collected).toEqual([]);
	}, 20_000);
});
