// Build the full npm distribution, the wrapper+platform-binary npm shape:
// wrapper packages (nakata, nakata-cli) + one native-binary package per platform
// (nakata-<platform>), cross-compiled with `bun build --compile --target=...`.
// Output lands in dist/<pkg>/; each dir is `npm publish`-able as-is.
//
// Usage: bun run scripts/build-dist.ts            (all platforms)
//        bun run scripts/build-dist.ts darwin-arm64 linux-x64   (subset)

import { spawnSync } from "node:child_process";
import {
	cpSync,
	mkdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { SVELKA_VERSION } from "../src/version.ts";

interface Target {
	key: string; // platform key (matches install.cjs PLATFORMS)
	bunTarget: string; // bun --compile --target value
	os: string; // npm "os" field
	cpu: string; // npm "cpu" field
	exe: string; // binary filename inside the package
}

const TARGETS: Target[] = [
	{
		key: "darwin-arm64",
		bunTarget: "bun-darwin-arm64",
		os: "darwin",
		cpu: "arm64",
		exe: "nakata",
	},
	{
		key: "darwin-x64",
		bunTarget: "bun-darwin-x64",
		os: "darwin",
		cpu: "x64",
		exe: "nakata",
	},
	{
		key: "linux-x64",
		bunTarget: "bun-linux-x64",
		os: "linux",
		cpu: "x64",
		exe: "nakata",
	},
	{
		key: "linux-arm64",
		bunTarget: "bun-linux-arm64",
		os: "linux",
		cpu: "arm64",
		exe: "nakata",
	},
	{
		key: "win32-x64",
		bunTarget: "bun-windows-x64",
		os: "win32",
		cpu: "x64",
		exe: "nakata.exe",
	},
	// win32-arm64: npm refused to CREATE this package name ("triggered spam
	// detection", 2026-07-25), so it cannot be published yet. Still built so a
	// local Windows-ARM user can run the binary; excluded from the wrapper's
	// optionalDependencies until npm support opens the name.
	{
		key: "win32-arm64",
		bunTarget: "bun-windows-arm64",
		os: "win32",
		cpu: "arm64",
		exe: "nakata.exe",
	},
];

const ROOT = join(import.meta.dir, "..");
const DIST = join(ROOT, "dist");
const NPM = join(ROOT, "npm");

// Build fingerprint, baked into every platform binary the same way
// build-nakata.sh / build-desktop-sidecar.ts do it. Without these, bin/nakata.ts
// finds no NAKATA_BUILD_REV and the published binary reports itself as
// "dev/source · not a compiled build" on `nakata --version` — indistinguishable
// from running live from source. JSON.stringify keeps Windows paths/quotes safe.
const BUILD_TIME = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
const BUILD_COMMIT =
	spawnSync("git", ["rev-parse", "--short", "HEAD"], { cwd: ROOT, encoding: "utf8" })
		.stdout.trim() || "unknown";
const BUILD_DIRTY =
	spawnSync("git", ["status", "--porcelain"], { cwd: ROOT, encoding: "utf8" })
		.stdout.length > 0
		? "-dirty"
		: "";
const BUILD_REV = `${BUILD_COMMIT}${BUILD_DIRTY}`;

const want = process.argv.slice(2);
const targets = want.length
	? TARGETS.filter((t) => want.includes(t.key))
	: TARGETS;
if (targets.length === 0) {
	console.error(
		`No matching targets. Known: ${TARGETS.map((t) => t.key).join(", ")}`,
	);
	process.exit(1);
}

rmSync(DIST, { recursive: true, force: true });
mkdirSync(DIST, { recursive: true });

// ── 1. native-binary packages (one per platform) ────────────────────────────
for (const t of targets) {
	const pkg = `nakata-${t.key}`;
	const dir = join(DIST, pkg);
	mkdirSync(dir, { recursive: true });
	const out = join(dir, t.exe);
	console.error(`[build] ${pkg} (${t.bunTarget}) ...`);
	// bun's own cross-target download can fail to extract (seen 2026-10-23 for
	// bun-darwin-x64 on two tries while a manual download was intact). A runtime
	// fetched by hand can be supplied per target, e.g.
	// NAKATA_BUILD_EXEC_BUN_DARWIN_X64=/path/to/bun-darwin-x64/bun
	const localRuntime = process.env[`NAKATA_BUILD_EXEC_${t.bunTarget.replace(/-/g, "_").toUpperCase()}`];
	const r = spawnSync(
		"bun",
		[
			"build",
			"--compile",
			`--target=${t.bunTarget}`,
			...(localRuntime ? [`--compile-executable-path=${localRuntime}`] : []),
			"--define",
			`process.env.NAKATA_BUILD_REV=${JSON.stringify(BUILD_REV)}`,
			"--define",
			`process.env.NAKATA_BUILD_TIME=${JSON.stringify(BUILD_TIME)}`,
			"--outfile",
			out,
			"bin/nakata.ts",
		],
		{ cwd: ROOT, stdio: "inherit" },
	);
	if (r.status !== 0) {
		console.error(`[build] FAILED: ${t.bunTarget}`);
		process.exit(1);
	}
	const sizeMb = (statSync(out).size / 1024 / 1024).toFixed(0);
	writeFileSync(
		join(dir, "package.json"),
		`${JSON.stringify(
			{
				name: pkg,
				version: SVELKA_VERSION,
				os: [t.os],
				cpu: [t.cpu],
				bin: { nakata: t.exe, svelka: t.exe },
			},
			null,
			2,
		)}\n`,
	);
	cpSync(join(ROOT, "LICENSE"), join(dir, "LICENSE"));
	console.error(`[build] ${pkg} ok (${sizeMb} MB)`);
}

// ── 2. wrapper packages (nakata-cli and nakata) ──────────────────────────────
const wrappers = [
	{ name: "nakata-cli", dir: join(DIST, "nakata-cli") },
	{ name: "nakata", dir: join(DIST, "nakata") },
];

for (const wrapper of wrappers) {
	const wrap = wrapper.dir;
	mkdirSync(join(wrap, "bin"), { recursive: true });
	// Stamp SVELKA_VERSION into the wrapper: its own version AND every native-package
	// pin in optionalDependencies. Copying npm/package.json verbatim would ship a
	// wrapper hardcoded to an old version whose optionalDependencies point at binaries
	// that were never published under that version, breaking install after any bump.
	const wrapPkg = JSON.parse(readFileSync(join(NPM, "package.json"), "utf8"));
	wrapPkg.name = wrapper.name;
	wrapPkg.version = SVELKA_VERSION;
	if (wrapPkg.optionalDependencies) {
		for (const dep of Object.keys(wrapPkg.optionalDependencies)) {
			// Only re-pin nakata-* / svelka-* platform packages. wire-* has its OWN release
			// cadence (0.1.0, published from the wire repo); stamping SVELKA_VERSION
			// onto it pins a wire version that was never published and silently
			// drops wire from every `npm install nakata-cli`.
			if (dep.startsWith("nakata-") || dep.startsWith("svelka-")) {
				wrapPkg.optionalDependencies[dep] = SVELKA_VERSION;
			}
		}
	}
	writeFileSync(
		join(wrap, "package.json"),
		`${JSON.stringify(wrapPkg, null, 2)}\n`,
	);
	cpSync(join(NPM, "install.cjs"), join(wrap, "install.cjs"));
	cpSync(join(NPM, "cli-wrapper.cjs"), join(wrap, "cli-wrapper.cjs"));
	// npm includes README.md in the pack regardless of "files"; without it the
	// registry page for the wrapper (the package users actually install) is blank.
	cpSync(join(NPM, "README.md"), join(wrap, "README.md"));
	// The wrapper's package.json declares `files: [..., "LICENSE"]`; without the
	// file the pack silently ships no licence and npm shows the package as
	// unlicensed, which is exactly wrong for a closed-source product.
	cpSync(join(ROOT, "LICENSE"), join(wrap, "LICENSE"));
	// Placeholder bin: postinstall replaces it with the native binary; if scripts are
	// skipped, npm's cmd-shim still resolves and the user can run cli-wrapper.cjs.
	const stub = "#!/usr/bin/env node\nrequire('../cli-wrapper.cjs')\n";
	writeFileSync(join(wrap, "bin", "nakata.exe"), stub, { mode: 0o755 });
	writeFileSync(join(wrap, "bin", "svelka.exe"), stub, { mode: 0o755 });
}

console.error(`\nDist ready in ${DIST} (version ${SVELKA_VERSION}).`);
console.error(`Built: ${targets.map((t) => t.key).join(", ")}`);
console.error(
	`To publish: for d in dist/*/; do (cd "$d" && npm publish --access public); done`,
);
