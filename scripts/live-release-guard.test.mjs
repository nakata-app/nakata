import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

const script = resolve(new URL("./live-release-guard.sh", import.meta.url).pathname);
const hermetic = { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };

/** repo: A ← B ← D on main, C forked from A (does not contain B); live = B unless overridden. */
function fixture({ live = "B", currentJson = true } = {}) {
	const root = mkdtempSync(join(tmpdir(), "nakata-live-guard-"));
	const repo = join(root, "repo");
	mkdirSync(repo);
	const git = (...args) => {
		const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], {
			cwd: repo,
			encoding: "utf8",
			env: { ...process.env, ...hermetic },
		});
		assert.equal(r.status, 0, r.stderr);
		return r.stdout.trim();
	};
	git("init", "-q", "-b", "main");
	const commit = (msg) => {
		git("commit", "-q", "--allow-empty", "-m", msg);
		return git("rev-parse", "--short", "HEAD");
	};
	const revs = { A: commit("A") };
	revs.B = commit("B");
	revs.D = commit("D");
	git("checkout", "-q", "-b", "side", revs.A);
	revs.C = commit("C");
	if (currentJson) {
		mkdirSync(join(root, ".nakata", "releases"), { recursive: true });
		writeFileSync(join(root, ".nakata", "releases", "current.json"), JSON.stringify({ rev: revs[live] ?? live }));
	}
	return { root, repo, revs, git, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function run(f, head, env = {}) {
	f.git("checkout", "-q", "--detach", f.revs[head]);
	return runHere(f, env);
}

/** Runs the guard on whatever HEAD the fixture holds, without checking anything out. */
function runHere(f, env = {}) {
	return spawnSync("bash", [script], {
		cwd: f.repo,
		encoding: "utf8",
		env: { ...process.env, ...hermetic, HOME: f.root, NAKATA_DEPLOY_ALLOW_DOWNGRADE: "", ...env },
	});
}

test("allows the live release itself and anything built on top of it", () => {
	const f = fixture();
	try {
		assert.equal(run(f, "B").status, 0);
		assert.equal(run(f, "D").status, 0);
	} finally {
		f.cleanup();
	}
});

test("refuses an older commit that would roll live back", () => {
	const f = fixture();
	try {
		const r = run(f, "A");
		assert.equal(r.status, 48);
		assert.match(r.stderr, /would roll live back/);
	} finally {
		f.cleanup();
	}
});

test("refuses a branch that forked before the live release", () => {
	const f = fixture();
	try {
		const r = run(f, "C");
		assert.equal(r.status, 48);
		assert.match(r.stderr, /does not contain live release/);
	} finally {
		f.cleanup();
	}
});

test("refuses when the live release is not in this repository", () => {
	const f = fixture({ live: "deadbeef" });
	try {
		const r = run(f, "D");
		assert.equal(r.status, 48);
		assert.match(r.stderr, /not in this repository/);
	} finally {
		f.cleanup();
	}
});

test("NAKATA_DEPLOY_ALLOW_NONREMOTE does not relax the check", () => {
	const f = fixture();
	try {
		assert.equal(run(f, "C", { NAKATA_DEPLOY_ALLOW_NONREMOTE: "1" }).status, 48);
	} finally {
		f.cleanup();
	}
});

test("a deliberate rollback is allowed with NAKATA_DEPLOY_ALLOW_DOWNGRADE=1", () => {
	const f = fixture();
	try {
		assert.equal(run(f, "A", { NAKATA_DEPLOY_ALLOW_DOWNGRADE: "1" }).status, 0);
	} finally {
		f.cleanup();
	}
});

test("first deploy (no current.json) is allowed", () => {
	const f = fixture({ currentJson: false });
	try {
		assert.equal(run(f, "A").status, 0);
	} finally {
		f.cleanup();
	}
});

test("refuses a commit that no branch or tag holds", () => {
	const f = fixture();
	try {
		f.git("checkout", "-q", "--detach", f.revs.D);
		f.git("commit", "-q", "--allow-empty", "-m", "only in this worktree");
		const r = runHere(f);
		assert.equal(r.status, 49);
		assert.match(r.stderr, /no branch or tag contains/);
	} finally {
		f.cleanup();
	}
});

test("a commit reached through a named branch passes the ref check", () => {
	const f = fixture();
	try {
		f.git("checkout", "-q", "-b", "release/x", f.revs.D);
		const r = runHere(f);
		assert.equal(r.status, 0, r.stderr);
	} finally {
		f.cleanup();
	}
});

test("NAKATA_DEPLOY_ALLOW_DETACHED=1 allows a deliberate one-off from a throwaway tree", () => {
	const f = fixture();
	try {
		f.git("checkout", "-q", "--detach", f.revs.D);
		f.git("commit", "-q", "--allow-empty", "-m", "hotfix");
		assert.equal(runHere(f, { NAKATA_DEPLOY_ALLOW_DETACHED: "1" }).status, 0);
	} finally {
		f.cleanup();
	}
});

test("the detached escape hatch still cannot roll live back", () => {
	const f = fixture();
	try {
		f.git("checkout", "-q", "--detach", f.revs.A);
		f.git("commit", "-q", "--allow-empty", "-m", "hotfix on an old base");
		const r = runHere(f, { NAKATA_DEPLOY_ALLOW_DETACHED: "1" });
		assert.equal(r.status, 48);
		assert.match(r.stderr, /would roll live back/);
	} finally {
		f.cleanup();
	}
});
