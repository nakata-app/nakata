import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { developmentExecutable, nonRetryableProviderFailure, parseDevelopmentConfig, runDevelopmentLoop, runDevelopmentProcess, workerFailureCause, type ProcessRunner, type ProcessResult, type DevelopmentReport } from "./development-loop.ts";

const ok = (result: string): ProcessResult => ({ exitCode: 0, stdout: JSON.stringify({ result, is_error: false }), stderr: "", aborted: false });
const config = (extra = {}) => "# Development\n\n```json\n" + JSON.stringify({ checks: ["test -s value.txt"], timeoutMs: 10_000, maxRounds: 2, ...extra }) + "\n```\n";
function git(cwd: string, args: string[]): string {
	return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
}
function fixture(extra = {}) {
	const cwd = mkdtempSync(join(tmpdir(), "svelka-development-"));
	const home = mkdtempSync(join(tmpdir(), "svelka-development-home-"));
	git(cwd, ["init"]); git(cwd, ["config", "user.name", "Test"]); git(cwd, ["config", "user.email", "test@example.com"]);
	writeFileSync(join(cwd, ".gitignore"), ".svelka/\nnode_modules/\n");
	writeFileSync(join(cwd, "SELF_IMPROVING.md"), config(extra));
	writeFileSync(join(cwd, "value.txt"), "41\n");
	git(cwd, ["add", "."]); git(cwd, ["commit", "-m", "baseline"]);
	return { cwd, home, cleanup: () => {
		const paths = git(cwd, ["worktree", "list", "--porcelain"]).split("\n").filter(line => line.startsWith("worktree ")).map(line => line.slice(9));
		for (const path of paths) if (realpathSync(path) !== realpathSync(cwd)) { git(cwd, ["worktree", "remove", "--force", path]); }
		rmSync(cwd, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true });
	} };
}

describe("bounded development loop", () => {
	test("requires explicit checks and bounded configuration", () => {
		expect(parseDevelopmentConfig(config()).maxRounds).toBe(2);
		for (const invalid of [config({ checks: [] }), config({ maxRounds: 100 }), config({ timeoutMs: 0 }), "no config", config() + config()]) expect(() => parseDevelopmentConfig(invalid)).toThrow();
		expect(developmentExecutable("/usr/local/bin/svelka", "file:///$bunfs/root/src/harness/development-loop.ts")).toEqual(["/usr/local/bin/svelka"]);
		expect(developmentExecutable()[1]).toEndWith("bin/svelka.ts");
	});
	test("real checks, independent reviewers, durable evidence, and untouched main source", async () => {
		const f = fixture();
		const calls: string[] = [];
		let activeWorkers = 0, peakWorkers = 0;
		const runner: ProcessRunner = async request => {
			if (request.argv[0] === "/bin/sh") { calls.push("check"); return runDevelopmentProcess(request); }
			expect(request.env?.SVELKA_EVOLUTION).toBe("off");
			if (request.argv.includes("plan")) {
				calls.push("review"); expect(request.argv[request.argv.indexOf("--disallowedTools") + 1]).toContain("Bash");
				expect(readFileSync(join(request.cwd, "value.txt"), "utf8")).toBe("42\n");
				return ok(JSON.stringify({ verdict: "ACCEPT", reason: "value.txt is 42 and the baseline check still passes.", lesson: "Validate changed values with a separate reader." }));
			}
			calls.push("worker"); activeWorkers++; peakWorkers = Math.max(peakWorkers, activeWorkers);
			await Bun.sleep(20);
			writeFileSync(join(request.cwd, "value.txt"), "42\n"); activeWorkers--;
			return ok("Updated value.txt to 42.");
		};
		try {
			const report = await runDevelopmentLoop({ ...f, goal: "Change value to 42", model: "fixture", runner });
			expect(report.status).toBe("accepted"); expect(peakWorkers).toBe(2);
			expect(calls[0]).toBe("check"); expect(calls.filter(c => c === "review")).toHaveLength(2);
			expect(readFileSync(join(f.cwd, "value.txt"), "utf8")).toBe("41\n"); expect(git(f.cwd, ["status", "--porcelain"])).toBe("");
			const stored = JSON.parse(readFileSync(report.reportPath, "utf8")) as DevelopmentReport;
			expect(stored.candidates.every(c => c.patchHash && c.checks[0]?.exitCode === 0)).toBe(true);
			expect(readFileSync(report.lessonPath!, "utf8")).toContain("verified candidate, not applied");
			expect(readFileSync(report.lessonPath!, "utf8")).toContain(report.runId);
		} finally { f.cleanup(); }
	});
	test("opt-in apply promotes the verified patch to the main checkout; dirty or moved checkouts fail closed", async () => {
		const runner: ProcessRunner = async request => {
			if (request.argv[0] === "/bin/sh") return runDevelopmentProcess(request);
			if (request.argv.includes("plan")) return ok(JSON.stringify({ verdict: "ACCEPT", reason: "value.txt is 42 and the baseline check still passes.", lesson: "Validate changed values with a separate reader." }));
			writeFileSync(join(request.cwd, "value.txt"), "42\n");
			return ok("Updated value.txt to 42.");
		};
		const f = fixture();
		try {
			const report = await runDevelopmentLoop({ ...f, goal: "Change value to 42", model: "fixture", runner, apply: true });
			expect(report.status).toBe("accepted"); expect(report.appliedHead).toBeTruthy();
			expect(git(f.cwd, ["rev-parse", "HEAD"])).toBe(report.appliedHead as string);
			expect(readFileSync(join(f.cwd, "value.txt"), "utf8")).toBe("42\n");
			expect(git(f.cwd, ["status", "--porcelain"])).toBe("");
			expect(git(f.cwd, ["log", "-1", "--format=%B"])).toContain("Applied from accepted candidate");
			expect(readFileSync(join(f.home, ".svelka", "development", report.runId, "promotion.patch"), "utf8")).toContain("42");
			expect(report.reason).toContain(report.appliedHead as string);
		} finally { f.cleanup(); }

		const dirty = fixture();
		try {
			const dirtyReport = await runDevelopmentLoop({ ...dirty, goal: "Change value to 42", model: "fixture", runner, apply: true, onProgress: msg => {
				if (msg.includes("independent review")) writeFileSync(join(dirty.cwd, "value.txt"), "40\n");
			} });
			expect(dirtyReport.status).toBe("accepted"); expect(dirtyReport.appliedHead).toBeUndefined();
			expect(dirtyReport.reason).toContain("promotion failed: the main checkout is dirty");
			expect(readFileSync(join(dirty.home, ".svelka", "development", dirtyReport.runId, "promotion.patch"), "utf8")).toContain("42");
			expect(readFileSync(join(dirty.cwd, "value.txt"), "utf8")).toBe("40\n");
			expect(git(dirty.cwd, ["rev-list", "--count", "HEAD"])).toBe("1");
		} finally { dirty.cleanup(); }

		const moved = fixture();
		try {
			let committed = false;
			const movedReport = await runDevelopmentLoop({ ...moved, goal: "Change value to 42", model: "fixture", runner, apply: true, onProgress: msg => {
				if (!committed && msg.includes("independent review")) {
					committed = true;
					writeFileSync(join(moved.cwd, "value.txt"), "40\n");
					git(moved.cwd, ["commit", "-am", "concurrent commit"]);
				}
			} });
			expect(movedReport.status).toBe("accepted"); expect(movedReport.appliedHead).toBeUndefined();
			expect(movedReport.reason).toContain("promotion failed: the main checkout moved past the baseline");
			expect(readFileSync(join(moved.home, ".svelka", "development", movedReport.runId, "promotion.patch"), "utf8")).toContain("42");
			expect(readFileSync(join(moved.cwd, "value.txt"), "utf8")).toBe("40\n");
			expect(git(moved.cwd, ["rev-list", "--count", "HEAD"])).toBe("2");
		} finally { moved.cleanup(); }
	});
	test("fatal provider authentication and quota errors stop after one attempt per candidate", async () => {
		for (const [diagnostic, expected] of [
			["Anthropic API 403: Claude models need your own Anthropic API key linked to your account", "authentication failed"],
			["OAUTH_PROVIDER_ERROR: You've hit your usage limit. Upgrade to Pro.", "usage or quota limit"],
			["429 Günlük token limitiniz aşıldı (tüm API anahtarlarınızın toplamı).", "usage or quota limit"],
		] as const) {
			const f = fixture();
			let workerCalls = 0;
			const runner: ProcessRunner = request => {
				if (request.argv[0] === "/bin/sh") return runDevelopmentProcess(request);
				workerCalls++;
				return Promise.resolve({ exitCode: 1, stdout: JSON.stringify({ is_error: true, result: diagnostic }), stderr: diagnostic, aborted: false });
			};
			try {
				const report = await runDevelopmentLoop({ ...f, goal: "Fix value", model: "fixture", runner });
				expect(report.status).toBe("rejected");
				expect(workerCalls).toBe(2);
				expect(report.candidates.map(candidate => candidate.rounds)).toEqual([1, 1]);
				expect(report.candidates.every(candidate => candidate.reason.includes(expected))).toBe(true);
				expect(report.reason).toContain(expected);
				expect(report.lessonPath).toBeUndefined();
				expect(readFileSync(join(f.cwd, "value.txt"), "utf8")).toBe("41\n");
			} finally { f.cleanup(); }
		}
	});
	test("temporary worker errors retain bounded corrective retries and success output cannot be classified as fatal", async () => {
		expect(nonRetryableProviderFailure({ exitCode: 0, stdout: "Anthropic API 403", stderr: "", aborted: false })).toBeNull();
		expect(nonRetryableProviderFailure({ exitCode: 0, stdout: JSON.stringify({ is_error: true, result: "Anthropic API 403" }), stderr: "", aborted: false })).toContain("authentication failed");
		expect(nonRetryableProviderFailure({ exitCode: 0, stdout: JSON.stringify({ is_error: false, result: "Anthropic API 403 is an example" }), stderr: "", aborted: false })).toBeNull();
		expect(nonRetryableProviderFailure({ exitCode: 1, stdout: "Temporary transport error", stderr: "", aborted: false })).toBeNull();
		const f = fixture();
		let attempts = 0;
		const runner: ProcessRunner = request => {
			if (request.argv[0] === "/bin/sh") return runDevelopmentProcess(request);
			attempts++;
			return Promise.resolve({ exitCode: 1, stdout: "", stderr: "Temporary transport error", aborted: false });
		};
		try {
			const report = await runDevelopmentLoop({ ...f, goal: "Fix value", model: "fixture", runner });
			expect(attempts).toBe(4);
			expect(report.candidates.map(candidate => candidate.rounds)).toEqual([2, 2]);
		} finally { f.cleanup(); }
	});
	test("explicit retry cap stops failed peers after one round without changing frozen checks", async () => {
		const f = fixture({ maxRounds: 2 });
		let attempts = 0;
		const runner: ProcessRunner = request => {
			if (request.argv[0] === "/bin/sh") return runDevelopmentProcess(request);
			attempts++;
			return Promise.resolve({ exitCode: 1, stdout: "", stderr: "temporary worker failure", aborted: false });
		};
		try {
			const before = readFileSync(join(f.cwd, "SELF_IMPROVING.md"), "utf8");
			const report = await runDevelopmentLoop({ ...f, goal: "Fix value", model: "fixture", runner, maxRoundsOverride: 1 });
			expect(report.status).toBe("rejected");
			expect(report.candidates.map(c => c.rounds)).toEqual([1, 1]);
			expect(attempts).toBe(2);
			expect(readFileSync(join(f.cwd, "SELF_IMPROVING.md"), "utf8")).toBe(before);
			for (const bad of [0, -1, 3, 1.5, Number.NaN]) {
				await expect(runDevelopmentLoop({ ...f, goal: "Fix value", model: "fixture", runner, maxRoundsOverride: bad })).rejects.toThrow("maxRoundsOverride");
			}
		} finally { f.cleanup(); }
	});
	test("names the concrete cause when a worker returns no final answer", () => {
		expect(workerFailureCause({ exitCode: 1, stdout: JSON.stringify({ is_error: true, result: "max turns (20) exceeded" }), stderr: "", aborted: false })).toBe("max turns (20) exceeded");
		expect(workerFailureCause({ exitCode: 1, stdout: "", stderr: "[tool] Read(...)\n[error] stream closed early\n", aborted: false })).toBe("stream closed early");
		expect(workerFailureCause({ exitCode: 0, stdout: JSON.stringify({ is_error: false, result: "" }), stderr: "", aborted: false })).toBe("empty final answer");
		expect(workerFailureCause({ exitCode: 1, stdout: "", stderr: "", aborted: false })).toBe("exit code 1");
	});
	test("a turn-capped worker's partial edits are handed to the next round, which must still pass checks and review", async () => {
		const f = fixture();
		const prompts = new Map<string, string[]>();
		let reviews = 0;
		const runner: ProcessRunner = async request => {
			if (request.argv[0] === "/bin/sh") return runDevelopmentProcess(request);
			if (request.argv.includes("plan")) {
				reviews++;
				expect(readFileSync(join(request.cwd, "value.txt"), "utf8")).toBe("42\n");
				return ok(JSON.stringify({ verdict: "ACCEPT", reason: "value.txt is 42 and the check passes.", lesson: "" }));
			}
			const seen = prompts.get(request.cwd) ?? [];
			seen.push(request.argv.at(-1)!); prompts.set(request.cwd, seen);
			if (seen.length === 1) {
				// Real failure mode: edits land on disk, then the turn cap ends the run without an answer.
				writeFileSync(join(request.cwd, "value.txt"), "4\n");
				return { exitCode: 1, stdout: JSON.stringify({ type: "result", subtype: "error", is_error: true, result: "max turns (12) exceeded" }), stderr: "[error] max turns (12) exceeded\n", aborted: false };
			}
			writeFileSync(join(request.cwd, "value.txt"), "42\n");
			return ok("Finished value.txt from the previous round's edit.");
		};
		try {
			const report = await runDevelopmentLoop({ ...f, goal: "Change value to 42", model: "fixture", runner });
			expect(report.status).toBe("accepted");
			expect(reviews).toBe(2);
			expect(report.candidates.map(c => c.rounds)).toEqual([2, 2]);
			for (const [, seen] of prompts) {
				expect(seen).toHaveLength(2);
				expect(seen[0]).toContain("at most 12 model turns");
				expect(seen[1]).toContain("max turns (12) exceeded");
				expect(seen[1]).toContain("continue from them instead of re-exploring");
				expect(seen[1]).toContain("+4");
			}
			expect(readFileSync(join(f.cwd, "value.txt"), "utf8")).toBe("41\n");
		} finally { f.cleanup(); }
	});
	test("turn-capped workers with partial edits are never reviewed, checked, or promoted", async () => {
		const f = fixture();
		let reviews = 0, checks = 0;
		const runner: ProcessRunner = async request => {
			if (request.argv[0] === "/bin/sh") { checks++; return runDevelopmentProcess(request); }
			if (request.argv.includes("plan")) { reviews++; return ok(JSON.stringify({ verdict: "ACCEPT", reason: "should not run", lesson: "should not be learned" })); }
			writeFileSync(join(request.cwd, "value.txt"), "42\n");
			return { exitCode: 1, stdout: JSON.stringify({ is_error: true, result: "max turns (12) exceeded" }), stderr: "", aborted: false };
		};
		try {
			const report = await runDevelopmentLoop({ ...f, goal: "Change value to 42", model: "fixture", runner });
			expect(report.status).toBe("rejected");
			expect(reviews).toBe(0);
			expect(checks).toBe(1);
			expect(report.candidates.every(c => c.rounds === 2 && c.reason === "Worker failed, timed out, or returned no final answer: max turns (12) exceeded.")).toBe(true);
			expect(report.lessonPath).toBeUndefined();
			expect(existsSync(join(f.cwd, ".svelka", "learning", "development-lessons.md"))).toBe(false);
		} finally { f.cleanup(); }
	});
	test("failed baseline stops before any model execution", async () => {
		const f = fixture({ checks: ["exit 1"] });
		let modelCalls = 0;
		try {
			const report = await runDevelopmentLoop({ ...f, goal: "Fix value", model: "fixture", runner: request => { if (request.argv[0] !== "/bin/sh") modelCalls++; return runDevelopmentProcess(request); } });
			expect(report.status).toBe("blocked"); expect(modelCalls).toBe(0); expect(report.reason).toContain("Baseline verification failed");
		} finally { f.cleanup(); }
	});
	for (const failure of ["empty", "check", "config", "review", "review-write", "unchanged", "oversized", "commit"] as const) {
		test(`never promotes ${failure} candidates`, async () => {
			const f = fixture();
			let workerCalls = 0;
			const runner: ProcessRunner = async request => {
				if (request.argv[0] === "/bin/sh") return runDevelopmentProcess(request);
				if (request.argv.includes("plan")) {
					if (failure === "review-write") writeFileSync(join(request.cwd, "value.txt"), "reviewer mutation\n");
					return ok(failure === "review" ? "Looks good!" : JSON.stringify({ verdict: "ACCEPT", reason: "Reviewed", lesson: "Do not promote this fixture." }));
				}
				workerCalls++;
				if (failure !== "unchanged") writeFileSync(join(request.cwd, "value.txt"), failure === "check" ? "" : failure === "oversized" ? "x".repeat(50_000) : "42\n");
				if (failure === "config") writeFileSync(join(request.cwd, "SELF_IMPROVING.md"), config({ checks: ["true"] }));
				if (failure === "commit") { git(request.cwd, ["add", "value.txt"]); git(request.cwd, ["-c", "core.hooksPath=/dev/null", "commit", "-m", "worker violated no-commit rule"]); }
				return ok(failure === "empty" ? "" : "Done");
			};
			try {
				const report = await runDevelopmentLoop({ ...f, goal: "Change value", model: "fixture", runner });
				expect(report.status).toBe("rejected"); expect(workerCalls).toBeLessThanOrEqual(4);
				expect(report.lessonPath).toBeUndefined(); expect(existsSync(join(f.cwd, ".svelka", "learning", "development-lessons.md"))).toBe(false);
			} finally { f.cleanup(); }
		});
	}
	test("feeds independent rejection into one bounded corrective round", async () => {
		const f = fixture();
		const reviews = new Map<string, number>();
		const runner: ProcessRunner = async request => {
			if (request.argv[0] === "/bin/sh") return runDevelopmentProcess(request);
			if (request.argv.includes("plan")) {
				const n = (reviews.get(request.cwd) ?? 0) + 1; reviews.set(request.cwd, n);
				return ok(JSON.stringify({ verdict: n === 1 ? "REJECT" : "ACCEPT", reason: "Check exact value, not just presence", lesson: "Check exact values." }));
			}
			if (reviews.has(request.cwd)) expect(request.argv.at(-1)).toContain("Check exact value, not just presence");
			writeFileSync(join(request.cwd, "value.txt"), "42\n"); return ok("Updated value");
		};
		try {
			const report = await runDevelopmentLoop({ ...f, goal: "Change value", model: "fixture", runner });
			expect(report.status).toBe("accepted"); expect(report.candidates.every(c => c.rounds === 2)).toBe(true);
		} finally { f.cleanup(); }
	});
	test("a generated lesson alone does not block the next run and is included as evidence", async () => {
		const f = fixture();
		writeFileSync(join(f.cwd, ".gitignore"), "node_modules/\n"); git(f.cwd, ["add", ".gitignore"]); git(f.cwd, ["commit", "-m", "exercise unignored lesson"]);
		let requirePrior = false;
		const runner: ProcessRunner = async request => {
			if (request.argv[0] === "/bin/sh") return runDevelopmentProcess(request);
			if (request.argv.includes("plan")) return ok(JSON.stringify({ verdict: "ACCEPT", reason: "Checked exact value", lesson: "Verify exact values independently." }));
			if (requirePrior) expect(request.argv.at(-1)).toContain("Verify exact values independently.");
			writeFileSync(join(request.cwd, "value.txt"), "42\n"); return ok("Changed value.");
		};
		try {
			const first = await runDevelopmentLoop({ ...f, goal: "Change value", model: "fixture", runner });
			expect(first.status).toBe("accepted"); requirePrior = true;
			const second = await runDevelopmentLoop({ ...f, goal: "Change value", model: "fixture", runner });
			expect(second.status).toBe("accepted");
			const body = readFileSync(second.lessonPath!, "utf8");
			expect(body.indexOf(second.runId)).toBeLessThan(body.indexOf(first.runId));
		} finally { f.cleanup(); }
	});
	test("the total deadline cancels both pending workers and prevents promotion", async () => {
		const f = fixture({ timeoutMs: 1000 });
		const runner: ProcessRunner = request => {
			if (request.argv[0] === "/bin/sh") return runDevelopmentProcess(request);
			return new Promise(resolve => request.signal.addEventListener("abort", () => resolve({ exitCode: null, stdout: "", stderr: "aborted", aborted: true }), { once: true }));
		};
		try {
			const started = performance.now();
			const report = await runDevelopmentLoop({ ...f, goal: "Change value", model: "fixture", runner });
			expect(report.status).toBe("cancelled"); expect(report.lessonPath).toBeUndefined();
			expect(performance.now() - started).toBeLessThan(2000);
		} finally { f.cleanup(); }
	});
	test("cancels real process groups that ignore SIGTERM within a bounded interval", async () => {
		const start = performance.now();
		const result = await runDevelopmentProcess({ argv: ["/bin/sh", "-c", "trap '' TERM; while :; do sleep 1; done"], cwd: tmpdir(), signal: AbortSignal.timeout(100) });
		expect(result.aborted).toBe(true); expect(performance.now() - start).toBeLessThan(2500);
	});
	test("kills a redirected descendant even when its parent exits promptly on TERM", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "svelka-development-descendant-"));
		const pidPath = join(cwd, "pid.txt");
		const controller = new AbortController();
		let descendant = 0;
		const pending = runDevelopmentProcess({ argv: ["/bin/sh", "-c", `sh -c 'trap "" TERM; echo $$ > "${pidPath}"; while :; do sleep 1; done' >/dev/null 2>&1 & wait`], cwd, signal: controller.signal });
		try {
			for (let i = 0; i < 100 && !existsSync(pidPath); i++) await Bun.sleep(10);
			expect(existsSync(pidPath)).toBe(true);
			descendant = Number(readFileSync(pidPath, "utf8").trim());
			controller.abort(); expect((await pending).aborted).toBe(true);
			// Reaping is asynchronous: a fixed sleep flakes under the parallel lane,
			// so poll for the descendant to disappear within a generous bound.
			let alive = true;
			for (let i = 0; i < 100 && alive; i++) {
				await Bun.sleep(20);
				try {
					process.kill(descendant, 0);
				} catch {
					alive = false;
				}
			}
			expect(alive).toBe(false);
		} finally {
			controller.abort(); await pending;
			try { if (descendant) process.kill(descendant, "SIGKILL"); } catch { /* Already gone. */ }
			rmSync(cwd, { recursive: true, force: true });
		}
	});
});

describe("runDevelopmentProcess — UTF-8 stdout decoding", () => {
	test("keeps a multibyte char split across stdout chunks intact", async () => {
		const ac = new AbortController();
		const script =
			'const b=Buffer.from("ağb","utf8");process.stdout.write(b.subarray(0,2));setTimeout(()=>process.stdout.write(b.subarray(2)),40)';
		const res = await runDevelopmentProcess({ argv: [process.execPath, "-e", script], cwd: tmpdir(), signal: ac.signal });
		expect(res.exitCode).toBe(0);
		expect(res.stdout).toBe("ağb");
		expect(res.stdout).not.toContain("\uFFFD");
	});
});
