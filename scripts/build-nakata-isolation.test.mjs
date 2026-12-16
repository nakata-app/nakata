import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readlinkSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test as nodeTest } from "node:test";

// Each case compiles a real binary (5-12s on a loaded machine). bun test
// collects this node:test file too and applies its 5s default, so give every
// case an explicit budget; both runners honor the option (measured).
const test = (name, fn) => nodeTest(name, { timeout: 180_000 }, fn);

const repo = resolve(new URL("..", import.meta.url).pathname);

function fixture() {
	const root = mkdtempSync(join(tmpdir(), "svelka-build-isolation-"));
	const home = join(root, "home");
	const fakeBin = join(root, "fake-bin");
	mkdirSync(home, { recursive: true });
	mkdirSync(fakeBin, { recursive: true });

	const bun = join(fakeBin, "bun");
	writeFileSync(
		bun,
		`#!/bin/sh
if [ "$1" = "build" ]; then
  shift
  out=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --outfile) out="$2"; shift 2 ;;
      --outfile=*) out="\${1#--outfile=}"; shift ;;
      *) shift ;;
    esac
  done
  [ -n "$out" ] || exit 77
  mkdir -p "$(dirname "$out")"
  printf '#!/bin/sh\\nexit 0\\n' > "$out"
  chmod +x "$out"
  exit 0
fi
if [ "$1" = "run" ] && [ "$2" = "test" ]; then exit "\${FAKE_TEST_STATUS:-0}"; fi
exit 0
`,
	);
	chmodSync(bun, 0o755);
	const git = join(fakeBin, "git");
	writeFileSync(git, `#!/bin/sh
case "$1" in
  status) [ "$FAKE_STATUS_ERROR" != "1" ] || exit 92; printf '%s' "$FAKE_DIRTY" ;;
  rev-parse)
    if [ "$2" = "--show-toplevel" ]; then pwd
    else printf '%s\\n' "\${FAKE_HEAD:-1111111111111111111111111111111111111111}"; fi ;;
  *) exit 91 ;;
esac
`);
	chmodSync(git, 0o755);
	for (const name of ["codesign", "xattr"]) {
		const p = join(fakeBin, name);
		writeFileSync(p, "#!/bin/sh\nexit 0\n");
		chmodSync(p, 0o755);
	}
	return {
		root,
		home,
		fakeBin,
		close: () => rmSync(root, { recursive: true, force: true }),
	};
}

function envFor(f) {
	const baseEnv = { ...process.env };
	for (const key of Object.keys(baseEnv)) {
		if (key.startsWith("NAKATA_") || key.startsWith("SVELKA_")) {
			delete baseEnv[key];
		}
	}
	return {
		...baseEnv,
		HOME: f.home,
		PATH: `${f.fakeBin}:${process.env.PATH ?? ""}`,
		SVELKA_BUILD_SKIP_TESTS: "1",
		SVELKA_BUILD_SKIP_WIRE: "1",
		NAKATA_BUILD_SKIP_GUARD: "1",
		SVELKA_PUBLISH_LIVE: "0",
		SVELKA_BUILD_WIRE: "0",
		SVELKA_BIN_OUT: "",
		FAKE_TEST_STATUS: "0",
		FAKE_DIRTY: "",
		FAKE_STATUS_ERROR: "0",
		FAKE_HEAD: "1111111111111111111111111111111111111111",
		SVELKA_ARTIFACT_ROOT: join(f.home, ".nakata", "bin", "builds"),
	};
}

function run(script, args, f, extraEnv = {}) {
	return spawnSync("bash", [script, ...args], {
		cwd: repo,
		env: { ...envFor(f), ...extraEnv },
		encoding: "utf8",
	});
}

function findNamed(root, name) {
	if (!existsSync(root)) return [];
	const out = [];
	for (const entry of readdirSync(root, { withFileTypes: true })) {
		const p = join(root, entry.name);
		if (entry.isDirectory()) out.push(...findNamed(p, name));
		else if (entry.name === name) out.push(p);
	}
	return out;
}

test("normal builds are peer-local and never replace the live binary", () => {
	const f = fixture();
	try {
		const first = run("scripts/build-nakata.sh", ["--skip-tests"], f);
		assert.equal(first.status, 0, first.stderr || first.stdout);
		const second = run("scripts/build-nakata.sh", ["--skip-tests"], f);
		assert.equal(second.status, 0, second.stderr || second.stdout);

		const live = join(f.home, "bin", "nakata.bin");
		assert.equal(existsSync(live), false, "normal build must not publish live");
		const artifacts = findNamed(
			join(f.home, ".nakata", "bin", "builds"),
			"nakata.bin",
		);
		assert.equal(artifacts.length, 2, "two builds must produce two isolated artifacts");
		assert.notEqual(artifacts[0], artifacts[1]);
	} finally {
		f.close();
	}
});

test("deploy:live atomically points the canonical path at an immutable release", () => {
	const f = fixture();
	try {
		const input = join(f.root, "input-svelka.bin");
		assert.equal(run("scripts/build-nakata.sh", [], f, { SVELKA_BUILD_SKIP_TESTS: "0", SVELKA_BIN_OUT: input }).status, 0);
		const result = run(
			"scripts/deploy-nakata-live.sh",
			["--artifact", input],
			f,
			{
				SVELKA_DEPLOY_ALLOW_NONREMOTE: "1",
				SVELKA_DEPLOY_SKIP_WIRE: "1",
				SVELKA_BUILD_SKIP_TESTS: "0",
			},
		);
		assert.equal(result.status, 0, result.stderr || result.stdout);

		const canonical = join(f.home, "bin", "nakata.bin");
		assert.equal(lstatSync(canonical).isSymbolicLink(), true);
		const target = readlinkSync(canonical);
		assert.match(target, /\.nakata\/releases\/.+\/nakata\.bin$/);
		assert.equal(existsSync(target), true);

		const localEntry = join(f.home, ".local", "bin", "nakata");
		assert.equal(lstatSync(localEntry).isSymbolicLink(), true);
		assert.equal(readlinkSync(localEntry), canonical);
	} finally {
		f.close();
	}
});

test("deploy:live builds safely with no artifact and no build args", () => {
	const f = fixture();
	try {
		const result = run(
			"scripts/deploy-nakata-live.sh",
			[],
			f,
			{
				SVELKA_DEPLOY_ALLOW_NONREMOTE: "1",
				SVELKA_DEPLOY_SKIP_WIRE: "1",
				SVELKA_BUILD_SKIP_TESTS: "0",
			},
		);
		assert.equal(result.status, 0, result.stderr || result.stdout);

		const canonical = join(f.home, "bin", "nakata.bin");
		assert.equal(lstatSync(canonical).isSymbolicLink(), true);
		const target = readlinkSync(canonical);
		assert.equal(existsSync(target), true);
	} finally {
		f.close();
	}
});

test("deploy:live ignores an inherited NAKATA_PUBLISH_LIVE=1 instead of deadlocking on its own lock", () => {
	// build-nakata.sh re-invokes deploy with --artifact when it sees
	// NAKATA_PUBLISH_LIVE=1; inside a deploy that nested call used to hit the
	// lock the outer deploy holds (exit 44 after a fully green battery).
	const f = fixture();
	try {
		const result = run(
			"scripts/deploy-nakata-live.sh",
			[],
			f,
			{
				SVELKA_DEPLOY_ALLOW_NONREMOTE: "1",
				SVELKA_DEPLOY_SKIP_WIRE: "1",
				SVELKA_BUILD_SKIP_TESTS: "0",
				NAKATA_PUBLISH_LIVE: "1",
			},
		);
		assert.equal(result.status, 0, result.stderr || result.stdout);
		assert.equal(lstatSync(join(f.home, "bin", "nakata.bin")).isSymbolicLink(), true);
	} finally {
		f.close();
	}
});

test("deploy:live refuses a concurrent live deploy lock", () => {
	const f = fixture();
	try {
		const input = join(f.root, "input-svelka.bin");
		writeFileSync(input, "#!/bin/sh\nexit 0\n");
		chmodSync(input, 0o755);
		const lock = join(f.home, ".nakata", "locks", "live-deploy.lock");
		mkdirSync(lock, { recursive: true });
		writeFileSync(join(lock, "pid"), `${process.pid}\n`);

		const result = run(
			"scripts/deploy-nakata-live.sh",
			["--artifact", input],
			f,
			{
				SVELKA_DEPLOY_ALLOW_NONREMOTE: "1",
				SVELKA_DEPLOY_SKIP_WIRE: "1",
				SVELKA_BUILD_SKIP_TESTS: "0",
			},
		);
		assert.equal(result.status, 44, result.stderr || result.stdout);
		assert.equal(existsSync(join(f.home, "bin", "nakata.bin")), false);
	} finally {
		f.close();
	}
});

test("CI macOS build pins and uploads the same peer-safe artifact path", () => {
	const ci = readFileSync(join(repo, ".github", "workflows", "ci-macos.yml"), "utf8");
	const artifactPath = "$"+"{{ runner.temp }}/nakata.bin";
	assert.equal(ci.includes("NAKATA_BIN_OUT: " + artifactPath), true);
	assert.equal(ci.includes("path: " + artifactPath), true);
	assert.equal(ci.includes("/Users/runner/bin/nakata.bin"), false);
});

test("deploy refuses an incomplete lock instead of stealing it", () => {
	const f = fixture();
	try {
		const lock = join(f.home, ".nakata", "locks", "live-deploy.lock");
		mkdirSync(lock, { recursive: true });
		const result = run("scripts/deploy-nakata-live.sh", [], f, {
			SVELKA_BUILD_SKIP_TESTS: "0", SVELKA_DEPLOY_ALLOW_NONREMOTE: "1",
		});
		assert.equal(result.status, 44, result.stderr || result.stdout);
		assert.equal(existsSync(lock), true);
		assert.equal(existsSync(join(f.home, "bin", "nakata.bin")), false);
	} finally { f.close(); }
});

test("deploy rechecks remote head after preparing the artifact", () => {
	const f = fixture();
	try {
		const input = join(f.root, "candidate.bin");
		assert.equal(run("scripts/build-nakata.sh", [], f, {
			SVELKA_BIN_OUT: input, SVELKA_BUILD_SKIP_TESTS: "0",
		}).status, 0);
		writeFileSync(join(f.fakeBin, "git"), `#!/bin/sh
case "$1" in
 fetch) if [ -f "$HOME/fetched" ]; then touch "$HOME/remote-moved"; fi; touch "$HOME/fetched" ;;
 status) exit 0 ;;
 rev-parse)
  if [ "$2" = "--show-toplevel" ]; then pwd
  elif [ "$2" = "origin/main" ] && [ -f "$HOME/remote-moved" ]; then echo 2222222222222222222222222222222222222222
  else echo 1111111111111111111111111111111111111111; fi ;;
 *) exit 91 ;;
esac
`);
		const result = run("scripts/deploy-nakata-live.sh", ["--artifact", input], f, {
			SVELKA_BUILD_SKIP_TESTS: "0", SVELKA_DEPLOY_ALLOW_NONREMOTE: "0",
			SVELKA_DEPLOY_SKIP_WIRE: "1",
		});
		assert.equal(result.status, 42, result.stderr || result.stdout);
		assert.equal(existsSync(join(f.home, "bin", "nakata.bin")), false);
	} finally { f.close(); }
});

for (const scenario of ["head", "dirty"]) {
test(`deploy refuses final-fetch ${scenario} source changes`, () => {
	const f = fixture();
	try {
		const input = join(f.root, "candidate.bin");
		assert.equal(run("scripts/build-nakata.sh", [], f, {
			SVELKA_BIN_OUT: input, SVELKA_BUILD_SKIP_TESTS: "0",
		}).status, 0);
		writeFileSync(join(f.fakeBin, "git"), `#!/bin/sh
case "$1" in
 fetch) if [ -f "$HOME/fetched" ]; then touch "$HOME/final-fetch-changed"; else touch "$HOME/fetched"; fi ;;
 status) if [ -f "$HOME/final-fetch-changed" ] && [ "${scenario}" = "dirty" ]; then printf ' M source.ts'; fi ;;
 rev-parse)
  if [ "$2" = "--show-toplevel" ]; then pwd
  elif [ -f "$HOME/final-fetch-changed" ] && [ "${scenario}" = "head" ]; then echo 2222222222222222222222222222222222222222
  else echo 1111111111111111111111111111111111111111; fi ;;
 *) exit 91 ;;
esac
`);
		const live = join(f.home, "bin", "nakata.bin");
		mkdirSync(join(f.home, "bin"), { recursive: true });
		writeFileSync(live, "existing verified release");
		const result = run("scripts/deploy-nakata-live.sh", ["--artifact", input], f, {
			SVELKA_BUILD_SKIP_TESTS: "0", SVELKA_DEPLOY_ALLOW_NONREMOTE: "0",
			SVELKA_DEPLOY_SKIP_WIRE: "1",
		});
		assert.equal(result.status, 47, result.stderr || result.stdout);
		assert.equal(readFileSync(live, "utf8"), "existing verified release");
	} finally { f.close(); }
});
}

test("failed regression tests stop build before producing an artifact", () => {
 const f = fixture();
 try {
  const out = join(f.root, "candidate.bin");
  const result = run("scripts/build-nakata.sh", [], f, { SVELKA_BUILD_SKIP_TESTS: "0", FAKE_TEST_STATUS: "1", SVELKA_BIN_OUT: out });
  assert.notEqual(result.status, 0);
  assert.equal(existsSync(out), false);
 } finally { f.close(); }
});

test("unreadable source status cannot produce tested provenance", () => {
 const f = fixture();
 try {
  const input = join(f.root, "candidate.bin");
  const result = run("scripts/build-nakata.sh", [], f, { SVELKA_BIN_OUT: input, SVELKA_BUILD_SKIP_TESTS: "0", FAKE_STATUS_ERROR: "1" });
  assert.notEqual(result.status, 0);
  assert.equal(existsSync(input), false);
 } finally { f.close(); }
});

test("failed rebuild at a reused output invalidates the previous passing provenance", () => {
 const f = fixture();
 try {
  const input = join(f.root, "candidate.bin");
  const buildEnv = { SVELKA_BIN_OUT: input, SVELKA_BUILD_SKIP_TESTS: "0" };
  assert.equal(run("scripts/build-nakata.sh", [], f, buildEnv).status, 0);
  assert.equal(existsSync(input + ".provenance.json"), true);
  assert.notEqual(run("scripts/build-nakata.sh", [], f, { ...buildEnv, FAKE_TEST_STATUS: "1" }).status, 0);
  const result = run("scripts/deploy-nakata-live.sh", ["--artifact", input], f, {
   SVELKA_BUILD_SKIP_TESTS: "0", SVELKA_DEPLOY_ALLOW_NONREMOTE: "1", SVELKA_DEPLOY_SKIP_WIRE: "1",
  });
  assert.notEqual(result.status, 0);
  assert.equal(existsSync(join(f.home, "bin", "nakata.bin")), false);
 } finally { f.close(); }
});

for (const scenario of ["missing", "skipped", "tampered", "wrong-commit", "dirty-source", "failed-tests"]) {
 test(`live publication rejects ${scenario} provenance without switching live`, () => {
  const f = fixture();
  try {
   const input = join(f.root, "candidate.bin");
   const live = join(f.home, "bin", "nakata.bin");
   mkdirSync(join(f.home, "bin"), { recursive: true });
   writeFileSync(live, "existing verified release");
   if (scenario === "missing") writeFileSync(input, "unattested");
   else {
    const built = run("scripts/build-nakata.sh", [], f, {
     SVELKA_BIN_OUT: input, SVELKA_BUILD_SKIP_TESTS: scenario === "skipped" ? "1" : "0",
     ...(scenario === "dirty-source" ? { FAKE_DIRTY: " M source.ts" } : {}),
    });
    assert.equal(built.status, 0, built.stderr);
   }
   if (scenario === "tampered") writeFileSync(input, "modified after testing");
   const result = run("scripts/deploy-nakata-live.sh", scenario === "failed-tests" ? [] : ["--artifact", input], f, {
    SVELKA_DEPLOY_ALLOW_NONREMOTE: "1", SVELKA_DEPLOY_SKIP_WIRE: "1", SVELKA_BUILD_SKIP_TESTS: "0",
    ...(scenario === "wrong-commit" ? { FAKE_HEAD: "2222222222222222222222222222222222222222" } : {}),
    ...(scenario === "failed-tests" ? { FAKE_TEST_STATUS: "1" } : {}),
   });
   assert.notEqual(result.status, 0, result.stdout);
   assert.equal(readFileSync(live, "utf8"), "existing verified release");
  } finally { f.close(); }
 });
}

test("live publication refuses test skip flags and environment", () => {
 const f = fixture();
 try {
  for (const args of [[], ["--skip-tests"], ["--no-tests"]]) {
   const result = run("scripts/deploy-nakata-live.sh", args, f, {
    SVELKA_DEPLOY_ALLOW_NONREMOTE: "1", SVELKA_DEPLOY_SKIP_WIRE: "1",
   });
   assert.notEqual(result.status, 0);
   assert.equal(existsSync(join(f.home, "bin", "nakata.bin")), false);
  }
 } finally { f.close(); }
});
