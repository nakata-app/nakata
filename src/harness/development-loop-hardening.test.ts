import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDevelopmentLoop, runDevelopmentProcess, type ProcessRequest, type ProcessResult, type ProcessRunner } from "./development-loop.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });
const ok = (result: string): ProcessResult => ({ exitCode: 0, stdout: JSON.stringify({ result, is_error: false }), stderr: "", aborted: false });
function git(cwd: string, ...args: string[]) {
	return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
}
function fixture() {
	const cwd = mkdtempSync(join(tmpdir(), "nakata-dev-hardening-repo-"));
	const home = mkdtempSync(join(tmpdir(), "nakata-dev-hardening-home-"));
	git(cwd, "init");
	git(cwd, "config", "user.name", "Fixture");
	git(cwd, "config", "user.email", "fixture@example.com");
	writeFileSync(join(cwd, ".gitignore"), ".svelka\nnode_modules/\n");
	writeFileSync(join(cwd, "value.txt"), "41\n");
	const fence = String.fromCharCode(96).repeat(3);
	writeFileSync(join(cwd, "SELF_IMPROVING.md"), "# Development\n\n" + fence + "json\n" + JSON.stringify({ checks: ["test -s value.txt"], maxRounds: 1, timeoutMs: 15000 }) + "\n" + fence + "\n");
	git(cwd, "add", ".");
	git(cwd, "commit", "-m", "fixture baseline");
	cleanups.push(() => {
		try {
			const trees = git(cwd, "worktree", "list", "--porcelain").split("\n")
				.filter(line => line.startsWith("worktree ")).map(line => line.slice(9));
			for (const tree of trees) if (realpathSync(tree) !== realpathSync(cwd)) git(cwd, "worktree", "remove", "--force", tree);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
			rmSync(home, { recursive: true, force: true });
		}
	});
	return { cwd, home };
}
function runnerWithLesson(lesson = "Verify stable patches.", onCall?: (request: ProcessRequest, phase: "check" | "worker" | "review") => void): ProcessRunner {
	return async request => {
		const phase = request.argv[0] === "/bin/sh" ? "check" : request.argv.includes("plan") ? "review" : "worker";
		onCall?.(request, phase);
		if (phase === "check") return runDevelopmentProcess(request);
		if (phase === "review") return ok(JSON.stringify({ verdict: "ACCEPT", reason: "Checked source", lesson }));
		writeFileSync(join(request.cwd, "value.txt"), "42\n");
		return ok("Updated source");
	};
}

test("canonical home alias writes private atomic reports under .nakata", async () => {
	const f = fixture();
	mkdirSync(join(f.home, ".nakata"));
	symlinkSync(".nakata", join(f.home, ".svelka"));
	const report = await runDevelopmentLoop({ ...f, goal: "Update value", model: "fixture", runner: runnerWithLesson() });
	expect(report.status).toBe("accepted");
	expect(report.reportPath).toContain("/.nakata/development/");
	expect(JSON.parse(readFileSync(report.reportPath, "utf8")).status).toBe("accepted");
	expect(lstatSync(report.reportPath).mode & 0o777).toBe(0o600);
	expect(readdirSync(join(f.home, ".nakata", "development", report.runId))).toContain("baseline.json");
});

test("refuses outside and dangling state aliases, and symlinked development directory", async () => {
	for (const mode of ["outside", "dangling", "development"] as const) {
		const f = fixture();
		if (mode === "development") {
			mkdirSync(join(f.home, ".svelka"));
			symlinkSync(tmpdir(), join(f.home, ".svelka", "development"));
		} else symlinkSync(mode === "outside" ? tmpdir() : join(f.home, "missing"), join(f.home, ".svelka"));
		await expect(runDevelopmentLoop({ ...f, goal: "Update", model: "fixture" })).rejects.toThrow(/symlink/);
	}
});

test("rejects symlinked repo-local evidence at state, learning, or file levels", async () => {
	for (const mode of ["state", "learning", "file"] as const) {
		const f = fixture();
		const state = join(f.cwd, ".svelka");
		if (mode === "state") symlinkSync(tmpdir(), state);
		else {
			mkdirSync(state);
			if (mode === "learning") symlinkSync(tmpdir(), join(state, "learning"));
			else {
				mkdirSync(join(state, "learning"));
				symlinkSync(join(f.home, "missing.md"), join(state, "learning", "development-lessons.md"));
			}
		}
		await expect(runDevelopmentLoop({ ...f, goal: "Update", model: "fixture" })).rejects.toThrow(/symlink/);
	}
});

test("rejects prior FIFO and oversized evidence without hanging", async () => {
	for (const mode of ["fifo", "oversized"] as const) {
		const f = fixture();
		const dir = join(f.cwd, ".svelka", "learning");
		mkdirSync(dir, { recursive: true });
		const file = join(dir, "development-lessons.md");
		if (mode === "fifo") execFileSync("/usr/bin/mkfifo", [file]);
		else writeFileSync(file, "x".repeat(256 * 1024 + 1));
		await expect(runDevelopmentLoop({ ...f, goal: "Update", model: "fixture" })).rejects.toThrow(/regular file/);
	}
});

test("header-only input does not duplicate header and new secrets are redacted", async () => {
	const f = fixture();
	const learning = join(f.cwd, ".svelka", "learning");
	mkdirSync(learning, { recursive: true });
	writeFileSync(join(learning, "development-lessons.md"), "# Verified development evidence\n\nHeader only.");
	const secret = "sk-" + "A".repeat(30);
	const report = await runDevelopmentLoop({ ...f, goal: "Update " + secret, model: "fixture", runner: runnerWithLesson("Never persist " + secret) });
	expect(report.status).toBe("accepted");
	const body = readFileSync(report.lessonPath!, "utf8");
	expect(body.split("# Verified development evidence").length - 1).toBe(1);
	expect(body).toContain("- Lesson: Never persist [redacted: secret]");
	expect(body).toContain("- Goal: Update [redacted: secret]");
	expect(body).not.toContain(secret);
});

test("redacts prior evidence before worker prompt injection", async () => {
	const f = fixture();
	const learning = join(f.cwd, ".svelka", "learning");
	mkdirSync(learning, { recursive: true });
	const secret = "sk-" + "B".repeat(30);
	writeFileSync(join(learning, "development-lessons.md"), "# Verified development evidence\n\n## old\n- Lesson: " + secret);
	let sawRedaction = false;
	const report = await runDevelopmentLoop({ ...f, goal: "Update value", model: "fixture",
		runner: runnerWithLesson("Carry forward checks.", (request, phase) => {
			if (phase === "worker") {
				const prompt = request.argv.at(-1)!;
				expect(prompt).not.toContain(secret);
				expect(prompt).toContain("[redacted: secret]");
				sawRedaction = true;
			}
		}),
	});
	expect(report.status).toBe("accepted");
	expect(sawRedaction).toBe(true);
	expect(readFileSync(report.lessonPath!, "utf8")).not.toContain(secret);
});

test("refuses a newly replaced lesson symlink without touching target", async () => {
	const f = fixture();
	const dir = join(f.cwd, ".svelka", "learning");
	mkdirSync(dir, { recursive: true });
	const sentinel = join(f.home, "sentinel.md");
	writeFileSync(sentinel, "PRIVATE UNCHANGED");
	let swapped = false;
	const report = await runDevelopmentLoop({ ...f, goal: "Update value", model: "fixture",
		runner: runnerWithLesson("Lesson", (_request, phase) => {
			if (phase === "review" && !swapped) {
				symlinkSync(sentinel, join(dir, "development-lessons.md"));
				swapped = true;
			}
		}),
	});
	expect(report.status).toBe("blocked");
	expect(report.reason).toContain("symlink");
	expect(readFileSync(sentinel, "utf8")).toBe("PRIVATE UNCHANGED");
});

test("refuses a symlinked report.json during finalization", async () => {
	const f = fixture();
	const sentinel = join(f.home, "important.txt");
	writeFileSync(sentinel, "NEVER OVERWRITE");
	let swapped = false;
	const report = await runDevelopmentLoop({ ...f, goal: "Update value", model: "fixture",
		runner: runnerWithLesson("", (_request, phase) => {
			if (phase !== "check" || swapped) return;
			const runs = readdirSync(join(f.home, ".svelka", "development"));
			if (runs.length) {
				symlinkSync(sentinel, join(f.home, ".svelka", "development", runs[0]!, "report.json"));
				swapped = true;
			}
		}),
	});
	expect(swapped).toBe(true);
	expect(existsSync(report.reportPath)).toBe(true);
	expect(lstatSync(report.reportPath).isSymbolicLink()).toBe(true);
	expect(readFileSync(sentinel, "utf8")).toBe("NEVER OVERWRITE");
});

for (const sabotage of ["compose-config", "check-mutates", "review-mutates", "review-reject", "valid"] as const) {
	test("Harness² COMPOSE protects verified candidate from " + sabotage, async () => {
		const f = fixture();
		let composedWorktree = "";
		let composeCalls = 0;
		const runner: ProcessRunner = async request => {
			const prompt = request.argv.at(-1) ?? "";
			if (request.argv[0] === "/bin/sh") {
				const result = await runDevelopmentProcess(request);
				if (sabotage === "check-mutates" && composedWorktree === request.cwd) {
					writeFileSync(join(request.cwd, "value.txt"), "44\n");
				}
				return result;
			}
			if (request.argv.includes("plan")) {
				if (prompt.includes("Independently review the composed Harness² candidate")) {
					if (sabotage === "review-mutates") writeFileSync(join(request.cwd, "value.txt"), "44\n");
					if (sabotage === "review-reject") return ok(JSON.stringify({ verdict: "REJECT", reason: "Unsafe composed patch", lesson: "" }));
				}
				return ok(JSON.stringify({ verdict: "ACCEPT", reason: "Source verified", lesson: "Preserve checks" }));
			}
			if (prompt.includes("Act as the Harness² COMPOSE stage")) {
				composeCalls++;
				composedWorktree = request.cwd;
				writeFileSync(join(request.cwd, "value.txt"), "43\n");
				if (sabotage === "compose-config") writeFileSync(join(request.cwd, "SELF_IMPROVING.md"), "tampered\n");
				return ok("Composed source");
			}
			writeFileSync(join(request.cwd, "value.txt"), "42\n");
			return ok("Worker completed");
		};
		const report = await runDevelopmentLoop({
			...f, goal: "Update value", model: "fixture", runner,
			harness2: { enabled: true },
			harness2Proposal: async () => ({ architecture: "fixture" }),
		});
		expect(composeCalls).toBe(1);
		expect(report.status).toBe("accepted");
		if (sabotage === "valid") {
			expect(report.winner).toBe(0);
			expect(report.candidates[0]?.status).toBe("accepted");
			expect(report.candidates[0]?.reason).toContain("composed candidate accepted");
		} else {
			expect(report.candidates[0]?.status).toBe("rejected");
			expect(report.winner).toBe(1);
			expect(report.candidates[0]?.reason).toContain("COMPOSE");
		}
	});
}
