import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

const script = resolve(new URL("./nakata-prune-releases.sh", import.meta.url).pathname);

/** releases r0 (oldest) .. r{n-1} (newest), staging s0..s{m-1}; live = releases[liveIndex]. */
function fixture({ releases = 10, staging = 6, liveIndex = 0 } = {}) {
	const root = mkdtempSync(join(tmpdir(), "nakata-prune-"));
	const nakata = join(root, ".nakata");
	const names = { rel: [], stg: [] };
	for (let i = 0; i < releases; i++) {
		const name = `abc${i}def-20261001T0${String(i).padStart(2, "0")}000Z-${1000 + i}`;
		const dir = join(nakata, "releases", name);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "nakata.bin"), "bin");
		utimesSync(dir, new Date(2026, 9, 1, 0, i), new Date(2026, 9, 1, 0, i));
		names.rel.push(name);
	}
	for (let i = 0; i < staging; i++) {
		const name = `20260930T0${String(i).padStart(2, "0")}000Z-${2000 + i}`;
		const dir = join(nakata, "deploy-staging", name);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "nakata.bin"), "bin");
		utimesSync(dir, new Date(2026, 8, 30, 0, i), new Date(2026, 8, 30, 0, i));
		names.stg.push(name);
	}
	const live = join(nakata, "releases", names.rel[liveIndex]);
	writeFileSync(join(nakata, "releases", "current.json"), JSON.stringify({ release_bin: join(live, "nakata.bin") }));
	const canonical = join(root, "bin", "nakata.bin");
	mkdirSync(join(root, "bin"), { recursive: true });
	symlinkSync(join(live, "nakata.bin"), canonical);
	return { root, nakata, canonical, names, live, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function run(f, env = {}) {
	return spawnSync("bash", [script], {
		encoding: "utf8",
		env: { ...process.env, NAKATA_HOME: f.nakata, NAKATA_CANONICAL_BIN: f.canonical, ...env },
	});
}

test("keeps the newest 6 releases and 2 staging dirs, removes the rest", () => {
	const f = fixture({ releases: 10, staging: 6, liveIndex: 9 });
	try {
		const r = run(f);
		assert.equal(r.status, 0, r.stderr);
		const rel = f.names.rel.map((n) => existsSync(join(f.nakata, "releases", n)));
		assert.deepEqual(rel, [false, false, false, false, true, true, true, true, true, true]);
		const stg = f.names.stg.map((n) => existsSync(join(f.nakata, "deploy-staging", n)));
		assert.deepEqual(stg, [false, false, false, false, true, true]);
		assert.ok(existsSync(join(f.nakata, "releases", "current.json")), "current.json untouched");
	} finally {
		f.cleanup();
	}
});

test("never removes the live release even when it is old", () => {
	const f = fixture({ releases: 10, staging: 0, liveIndex: 0 });
	try {
		const r = run(f);
		assert.equal(r.status, 0, r.stderr);
		assert.ok(existsSync(f.live), "live release survived");
		assert.equal(existsSync(join(f.nakata, "releases", f.names.rel[1])), false);
		assert.ok(existsSync(join(f.nakata, "releases", f.names.rel[9])));
	} finally {
		f.cleanup();
	}
});

test("a dry run deletes nothing and says what it would do", () => {
	const f = fixture({ releases: 9, staging: 5, liveIndex: 8 });
	try {
		const r = run(f, { NAKATA_PRUNE_DRY_RUN: "1" });
		assert.equal(r.status, 0, r.stderr);
		assert.match(r.stdout, /would remove/);
		assert.ok(f.names.rel.every((n) => existsSync(join(f.nakata, "releases", n))));
		assert.ok(f.names.stg.every((n) => existsSync(join(f.nakata, "deploy-staging", n))));
	} finally {
		f.cleanup();
	}
});

test("only touches directories named like deploy output", () => {
	const f = fixture({ releases: 9, staging: 4, liveIndex: 8 });
	try {
		const stray = join(f.nakata, "releases", "my-notes");
		const strayStaging = join(f.nakata, "deploy-staging", "keep-me");
		mkdirSync(stray, { recursive: true });
		mkdirSync(strayStaging, { recursive: true });
		utimesSync(stray, new Date(2020, 0, 1), new Date(2020, 0, 1));
		utimesSync(strayStaging, new Date(2020, 0, 1), new Date(2020, 0, 1));
		const r = run(f);
		assert.equal(r.status, 0, r.stderr);
		assert.ok(existsSync(stray) && existsSync(strayStaging), "foreign dirs survive");
	} finally {
		f.cleanup();
	}
});

test("keep count below 2 is raised to 2 and bad values are rejected", () => {
	const f = fixture({ releases: 5, staging: 0, liveIndex: 4 });
	try {
		const r = run(f, { NAKATA_KEEP_RELEASES: "0" });
		assert.equal(r.status, 0, r.stderr);
		assert.equal(f.names.rel.filter((n) => existsSync(join(f.nakata, "releases", n))).length, 2);
		const bad = run(f, { NAKATA_KEEP_RELEASES: "abc" });
		assert.equal(bad.status, 2);
	} finally {
		f.cleanup();
	}
});

test("missing directories are not an error", () => {
	const root = mkdtempSync(join(tmpdir(), "nakata-prune-empty-"));
	try {
		const r = spawnSync("bash", [script], { encoding: "utf8", env: { ...process.env, NAKATA_HOME: join(root, "none"), NAKATA_CANONICAL_BIN: join(root, "nope") } });
		assert.equal(r.status, 0, r.stderr);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
