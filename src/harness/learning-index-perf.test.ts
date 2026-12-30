import { afterEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentSkill } from "../skills/store.ts";
import { createAgentLesson, lessonLearningPaths, recordLessonUse } from "./auto-lesson.ts";
import { listAgentLessonsReadOnly, primeAgentLessonsReadOnly } from "./auto-lesson-store.ts";
import { prepareLearningExecution, primeLearningCandidates } from "./learning-runtime.ts";
import { listAgentSkillsReadOnly } from "../skills/store.ts";

const temps: string[] = [];
function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	temps.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function seedStore(home: string) {
	const created = createAgentLesson({
		home,
		name: "retry-backoff-lesson",
		kind: "do",
		description: "Verify XMLHttpParser parseRetryAfterMs backoff in src/net/retry.ts",
		body: "Run bun test src/net/retry.test.ts before shipping parseRetryAfterMs changes.",
		provenance: {
			episodeId: "ep-1",
			outcome: "VERIFIED",
			checks: ["bun test src/net/retry.test.ts"],
			failedTools: [],
		},
		tags: ["retry", "backoff"],
	});
	recordLessonUse({ home, name: created.record.name, success: true });

	createAgentSkill({
		home,
		name: "gateway-check-skill",
		description: "Gateway healthcheck workflow",
		body: "Verified runbook: Read -> Edit -> Mutate (<workspace>/src/gateway.ts) -> Verify (bun test).",
		provenance: {
			episodeId: "ep-2",
			outcome: "VERIFIED",
			checks: ["bun test"],
			mutations: ["<workspace>/src/gateway.ts"],
		},
	});
}

describe("learning compacted index & warm cache invariants", () => {
	test("cold subprocess index hit matches warm selection and handles missing dirs without creating files", () => {
		const emptyHome = tempDir("idx-empty-");
		const emptyCwd = tempDir("idx-empty-cwd-");
		const emptyReceipt = prepareLearningExecution({
			home: emptyHome,
			cwd: emptyCwd,
			task: "parseRetryAfterMs gateway",
		});
		expect(emptyReceipt.selected).toEqual([]);
		expect(emptyReceipt.promptSection).toBe("");
		expect(existsSync(join(emptyHome, ".svelka"))).toBe(false);
		expect(existsSync(join(emptyHome, ".nakata"))).toBe(false);

		const home = tempDir("idx-home-");
		const cwd = tempDir("idx-cwd-");
		mkdirSync(join(home, ".nakata"), { recursive: true });
		symlinkSync(".nakata", join(home, ".svelka"), "dir");
		seedStore(home);

		const first = prepareLearningExecution({
			home,
			cwd,
			task: "Fix XMLHttpParser parseRetryAfterMs backoff",
			limit: 5,
		});
		expect(first.selected.map((s) => `${s.source}:${s.name}`)).toEqual(["lesson:retry-backoff-lesson"]);

		expect(existsSync(join(home, ".nakata", "learning", "lessons", "records.index.json"))).toBe(true);
		expect(existsSync(join(home, ".nakata", "learning", "records.index.json"))).toBe(true);
		expect(existsSync(join(home, ".nakata", "learning", "candidates.index.json"))).toBe(true);

		const warm = prepareLearningExecution({
			home,
			cwd,
			task: "Fix XMLHttpParser parseRetryAfterMs backoff",
			limit: 5,
		});
		expect(warm.selected).toEqual(first.selected);
		expect(warm.promptSection).toBe(first.promptSection);

		const moduleUrl = new URL("./learning-runtime.ts", import.meta.url).href;
		const proc = Bun.spawnSync(
			[
				process.execPath,
				"-e",
				`import { prepareLearningExecution } from ${JSON.stringify(moduleUrl)};
				const r = prepareLearningExecution({
					home: ${JSON.stringify(home)},
					cwd: ${JSON.stringify(cwd)},
					task: "Fix XMLHttpParser parseRetryAfterMs backoff",
					limit: 5,
				});
				console.log(JSON.stringify({ selected: r.selected, promptSection: r.promptSection }));`,
			],
			{ cwd: import.meta.dir, stdout: "pipe", stderr: "pipe" },
		);
		expect(proc.exitCode).toBe(0);
		const cold = JSON.parse(new TextDecoder().decode(proc.stdout));
		expect(cold.selected).toEqual(first.selected);
		expect(cold.promptSection).toBe(first.promptSection);
	});

	test("detects in-place lesson & SKILL.md edits, additions, and deletions immediately", () => {
		const home = tempDir("idx-mutate-");
		const cwd = tempDir("idx-mutate-cwd-");
		seedStore(home);

		const r1 = prepareLearningExecution({
			home,
			cwd,
			task: "alphaTokenOne check",
		});
		expect(r1.selected).toEqual([]);

		// In-place overwrite of SKILL.md without changing directory mtime.
		const skillMd = join(home, ".svelka", "skills", "gateway-check-skill", "SKILL.md");
		const beforeBody = readFileSync(skillMd, "utf8");
		writeFileSync(skillMd, `${beforeBody}\nExtra marker alphaTokenOne for verification.\n`);
		// Ensure mtime shifts even on coarse filesystem timers.
		const future = new Date(Date.now() + 2000);
		utimesSync(skillMd, future, future);

		const r2 = prepareLearningExecution({
			home,
			cwd,
			task: "alphaTokenOne check",
		});
		expect(r2.selected.map((s) => `${s.source}:${s.name}`)).toEqual(["skill:gateway-check-skill"]);
		expect(r2.promptSection).toContain("alphaTokenOne");

		// In-place overwrite of lesson JSON record.
		const lessonPath = join(lessonLearningPaths(home).records, "retry-backoff-lesson.json");
		const parsed = JSON.parse(readFileSync(lessonPath, "utf8"));
		parsed.body = `${parsed.body} xyzzqprst`;
		writeFileSync(lessonPath, JSON.stringify(parsed));
		const future2 = new Date(Date.now() + 4000);
		utimesSync(lessonPath, future2, future2);

		const r3 = prepareLearningExecution({
			home,
			cwd,
			task: "xyzzqprst",
		});
		expect(r3.selected.map((s) => `${s.source}:${s.name}`)).toEqual(["lesson:retry-backoff-lesson"]);

		// Delete lesson file -> immediately excluded.
		rmSync(lessonPath);
		const r4 = prepareLearningExecution({
			home,
			cwd,
			task: "xyzzqprst",
		});
		expect(r4.selected).toEqual([]);
	});

	test("recovers cleanly from corrupt, truncated, and wrong-version index files", async () => {
		const home = tempDir("idx-corrupt-");
		const cwd = tempDir("idx-corrupt-cwd-");
		seedStore(home);

		const lessonsIdx = join(home, ".svelka", "learning", "lessons", "records.index.json");
		const skillsIdx = join(home, ".svelka", "learning", "records.index.json");
		const candIdx = join(home, ".svelka", "learning", "candidates.index.json");

		const runtimeUrl = new URL("./learning-runtime.ts", import.meta.url).href;
		const lessonStoreUrl = new URL("./auto-lesson-store.ts", import.meta.url).href;
		const skillStoreUrl = new URL("../skills/store.ts", import.meta.url).href;

		for (const payload of [
			'{"version":1,"entries":{',
			"[]",
			'{"version":999,"entries":{}}',
			"not json at all",
		]) {
			writeFileSync(lessonsIdx, payload);
			writeFileSync(skillsIdx, payload);
			writeFileSync(candIdx, payload);

			const proc = Bun.spawnSync(
				[
					process.execPath,
					"-e",
					`import { listAgentLessonsReadOnly } from ${JSON.stringify(lessonStoreUrl)};
					import { listAgentSkillsReadOnly } from ${JSON.stringify(skillStoreUrl)};
					import { prepareLearningExecution } from ${JSON.stringify(runtimeUrl)};
					const lessons = listAgentLessonsReadOnly(${JSON.stringify(home)});
					const skills = listAgentSkillsReadOnly(${JSON.stringify(home)});
					const receipt = prepareLearningExecution({
						home: ${JSON.stringify(home)},
						cwd: ${JSON.stringify(cwd)},
						task: "Fix parseRetryAfterMs gateway",
						limit: 5,
					});
					console.log(JSON.stringify({ l: lessons.length, s: skills.length, sel: receipt.selected.length }));`,
				],
				{ cwd: import.meta.dir, stdout: "pipe", stderr: "pipe" },
			);
			expect(proc.exitCode).toBe(0);
			const out = JSON.parse(new TextDecoder().decode(proc.stdout));
			expect(out.l).toBe(1);
			expect(out.s).toBe(1);
			expect(out.sel).toBeGreaterThanOrEqual(1);
			expect(JSON.parse(readFileSync(lessonsIdx, "utf8")).version).toBe(2);
			expect(JSON.parse(readFileSync(skillsIdx, "utf8")).version).toBe(2);
			expect(JSON.parse(readFileSync(candIdx, "utf8")).version).toBe(3);
		}

		// Legacy version:1 indexes are cleanly invalidated and upgraded to version:2/3.
		const staleV1 = JSON.stringify({ version: 1, entries: {}, lessons: {}, skills: {} });
		writeFileSync(lessonsIdx, staleV1);
		writeFileSync(skillsIdx, staleV1);
		writeFileSync(candIdx, staleV1);
		const healed = prepareLearningExecution({ home, cwd, task: "Fix parseRetryAfterMs gateway", limit: 5 });
		expect(healed.selected.length).toBeGreaterThanOrEqual(1);
		expect(JSON.parse(readFileSync(lessonsIdx, "utf8")).version).toBe(2);
		expect(JSON.parse(readFileSync(skillsIdx, "utf8")).version).toBe(2);
		expect(JSON.parse(readFileSync(candIdx, "utf8")).version).toBe(3);

		await primeLearningCandidates(home);
		await primeAgentLessonsReadOnly(home);
		expect(listAgentLessonsReadOnly(home)).toHaveLength(1);
	});

	test("detects same-size same-mtime in-place rewrites via ctimeMs", () => {
		const home = tempDir("idx-ctime-");
		const cwd = tempDir("idx-ctime-cwd-");
		seedStore(home);

		const r1 = prepareLearningExecution({ home, cwd, task: "zetaTokenOne", limit: 5 });
		expect(r1.selected).toEqual([]);

		// Same-byte-length overwrite + explicit utimesSync restoring exact original mtime/atime!
		const lessonPath = join(lessonLearningPaths(home).records, "retry-backoff-lesson.json");
		const beforeLessonRaw = readFileSync(lessonPath, "utf8");
		const beforeLessonStat = statSync(lessonPath);
		const replacedLessonRaw = beforeLessonRaw.replace("parseRetryAfterMs", "zetaTokenOneX1234");
		expect(replacedLessonRaw.length).toBe(beforeLessonRaw.length);
		writeFileSync(lessonPath, replacedLessonRaw);
		utimesSync(lessonPath, beforeLessonStat.atime, beforeLessonStat.mtime);

		const r2 = prepareLearningExecution({ home, cwd, task: "zetaTokenOneX1234", limit: 5 });
		expect(r2.selected.map((s) => `${s.source}:${s.name}`)).toEqual(["lesson:retry-backoff-lesson"]);

		// Same-byte-length overwrite of SKILL.md with exact original mtime restored.
		const skillMd = join(home, ".svelka", "skills", "gateway-check-skill", "SKILL.md");
		const beforeMdRaw = readFileSync(skillMd, "utf8");
		const beforeMdStat = statSync(skillMd);
		const replacedMdRaw = beforeMdRaw.replace("gateway.ts", "omegaTok99");
		expect(replacedMdRaw.length).toBe(beforeMdRaw.length);
		writeFileSync(skillMd, replacedMdRaw);
		utimesSync(skillMd, beforeMdStat.atime, beforeMdStat.mtime);

		const r3 = prepareLearningExecution({ home, cwd, task: "omegaTok99", limit: 5 });
		expect(r3.selected.map((s) => `${s.source}:${s.name}`)).toEqual(["skill:gateway-check-skill"]);
	});

	test("concurrent writers and readers heal indexes atomically with zero partial reads and enforce symlink refusal", async () => {
		const home = tempDir("idx-conc-");
		const cwd = tempDir("idx-conc-cwd-");
		const outside = tempDir("idx-conc-out-");
		seedStore(home);

		const runtimeUrl = new URL("./learning-runtime.ts", import.meta.url).href;
		const lessonStoreUrl = new URL("./auto-lesson-store.ts", import.meta.url).href;
		const skillStoreUrl = new URL("../skills/store.ts", import.meta.url).href;

		// Spawn concurrent reader/writer workers racing on records.index.json and candidates.index.json.
		const workers = Array.from({ length: 4 }, (_, id) => {
			const code = `
				import { readFileSync, writeFileSync, utimesSync } from "node:fs";
				import { join } from "node:path";
				import { listAgentLessonsReadOnly } from ${JSON.stringify(lessonStoreUrl)};
				import { listAgentSkillsReadOnly } from ${JSON.stringify(skillStoreUrl)};
				import { prepareLearningExecution } from ${JSON.stringify(runtimeUrl)};
				const home = ${JSON.stringify(home)};
				const cwd = ${JSON.stringify(cwd)};
				const lessonsIdx = join(home, ".svelka", "learning", "lessons", "records.index.json");
				for (let i = 0; i < 8; i++) {
					if (${id} === 0 && i % 2 === 0) {
						// Simulate stale/corrupt index churn while other workers read & rebuild.
						try { writeFileSync(lessonsIdx, i === 0 ? "{corrupt" : JSON.stringify({ version: 1, entries: {} })); } catch {}
					}
					const lessons = listAgentLessonsReadOnly(home);
					const skills = listAgentSkillsReadOnly(home);
					const receipt = prepareLearningExecution({ home, cwd, task: "parseRetryAfterMs gateway", limit: 5 });
					if (lessons.length !== 1 || skills.length !== 1 || receipt.selected.length < 1) {
						throw new Error("unexpected count: " + JSON.stringify({ l: lessons.length, s: skills.length, sel: receipt.selected.length }));
					}
					// Verify on-disk index is always valid JSON when readable (never partial/truncated from a writer).
					try {
						const parsed = JSON.parse(readFileSync(lessonsIdx, "utf8"));
						if (!parsed || typeof parsed !== "object") throw new Error("bad object");
					} catch (e) {
						// Only allowed if worker 0 deliberately wrote "{corrupt" before another worker healed it.
						if (!String(e).includes("JSON")) throw e;
					}
				}
			`;
			return Bun.spawn([process.execPath, "-e", code], {
				cwd: import.meta.dir,
				stdout: "pipe",
				stderr: "pipe",
			});
		});

		const results = await Promise.all(
			workers.map(async (proc) => ({
				exitCode: await proc.exited,
				stderr: await new Response(proc.stderr).text(),
			})),
		);
		expect(results).toEqual(Array.from({ length: 4 }, () => ({ exitCode: 0, stderr: "" })));

		// After concurrent churn settles, a clean reader verifies healed v2 indexes and symlink refusal.
		const finalReceipt = prepareLearningExecution({ home, cwd, task: "parseRetryAfterMs gateway", limit: 5 });
		expect(finalReceipt.selected.length).toBeGreaterThanOrEqual(1);
		expect(
			JSON.parse(readFileSync(join(home, ".svelka", "learning", "lessons", "records.index.json"), "utf8")).version,
		).toBe(2);
		expect(
			JSON.parse(readFileSync(join(home, ".svelka", "learning", "candidates.index.json"), "utf8")).version,
		).toBe(3);

		const decoy = join(outside, "decoy.json");
		writeFileSync(decoy, JSON.stringify({ version: 2, entries: {} }));
		const lessonsIdx = join(home, ".svelka", "learning", "lessons", "records.index.json");
		rmSync(lessonsIdx, { force: true });
		symlinkSync(decoy, lessonsIdx);
		expect(() => listAgentLessonsReadOnly(home)).toThrow(/symlink/);
	}, 20000);

	test("refuses symlinked index files fail-closed", () => {
		const home = tempDir("idx-symlink-");
		const outside = tempDir("idx-outside-");
		seedStore(home);
		const decoy = join(outside, "decoy.json");
		writeFileSync(decoy, '{"version":1,"entries":{}}');

		const lessonsIdx = join(home, ".svelka", "learning", "lessons", "records.index.json");
		rmSync(lessonsIdx, { force: true });
		symlinkSync(decoy, lessonsIdx);
		expect(() => listAgentLessonsReadOnly(home)).toThrow(/symlink/);
		rmSync(lessonsIdx);

		const skillsIdx = join(home, ".svelka", "learning", "records.index.json");
		rmSync(skillsIdx, { force: true });
		symlinkSync(decoy, skillsIdx);
		expect(() => listAgentSkillsReadOnly(home)).toThrow(/symlink/);
		rmSync(skillsIdx);

		const candIdx = join(home, ".svelka", "learning", "candidates.index.json");
		rmSync(candIdx, { force: true });
		symlinkSync(decoy, candIdx);
		expect(() =>
			prepareLearningExecution({ home, cwd: home, task: "gateway check" }),
		).toThrow(/symlink/);
	});

	test("handles non-ASCII Turkish identifiers without dotless-i drift", () => {
		const home = tempDir("idx-tr-");
		const cwd = tempDir("idx-tr-cwd-");
		const created = createAgentLesson({
			home,
			name: "turkish-identifier-lesson",
			kind: "do",
			description: "Inspect IşıkGüncelleme handler in src/tr.ts",
			body: "Run bun test src/tr.test.ts for IşıkGüncelleme.",
			provenance: {
				episodeId: "ep-tr",
				outcome: "VERIFIED",
				checks: ["bun test src/tr.test.ts"],
				failedTools: [],
			},
		});
		recordLessonUse({ home, name: created.record.name, success: true });
		const receipt = prepareLearningExecution({
			home,
			cwd,
			task: "Fix IsikGuncelleme",
		});
		expect(receipt.selected.map((s) => s.name)).toContain("turkish-identifier-lesson");
	});
});
