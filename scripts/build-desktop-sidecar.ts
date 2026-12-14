#!/usr/bin/env bun
// Build the desktop sidecar: compile the CLI and copy the result into
// apps/desktop/src-tauri/binaries/ under the Tauri externalBin naming scheme
// (nakata-<target-triple>, .exe on Windows). Tauri's `bundle.externalBin`
// picks the file matching the current target and embeds it next to the app
// binary, so the packaged desktop always ships the CLI it was built with.
//
// On macOS the canonical build (build-nakata.sh) is used: it runs the full
// test battery and signs ad-hoc. It never touches the live $HOME/bin/nakata.bin
// (peer-safe builds), so it is told where to write via NAKATA_BIN_OUT and the
// sidecar is copied from exactly that artifact. Copying $HOME/bin/nakata.bin
// instead used to bundle whatever stale live CLI the machine had (and failed
// outright on a clean CI runner where it does not exist).
// On Windows/Linux that script is macOS-only (codesign/xattr), so the CLI is
// compiled directly with the same defines and no signing.
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const isMac = process.platform === "darwin";
const isWin = process.platform === "win32";
// On Windows bun appends .exe to the outfile name.
const source = isMac
	? join(mkdtempSync(join(tmpdir(), "nakata-sidecar-")), "nakata.bin")
	: join(homedir(), "bin", "nakata.bin") + (isWin ? ".exe" : "");

function targetTriple(): string {
	const arch = process.arch;
	const platform = process.platform;
	if (platform === "darwin" && arch === "arm64") return "aarch64-apple-darwin";
	if (platform === "darwin" && arch === "x64") return "x86_64-apple-darwin";
	if (platform === "win32" && arch === "x64") return "x86_64-pc-windows-msvc.exe";
	if (platform === "linux" && arch === "x64") return "x86_64-unknown-linux-gnu";
	throw new Error(`Unsupported sidecar target: ${platform}/${arch}`);
}

function run(cmd: string, args: string[], env: Record<string, string> = {}): void {
	const result = spawnSync(cmd, args, {
		cwd: root,
		stdio: "inherit",
		env: { ...process.env, ...env },
	});
	if (result.status !== 0) {
		process.exit(result.status ?? 1);
	}
}

if (isMac) {
	// build-nakata.sh bakes NAKATA_SOURCE_ROOT from cwd and runs the full
	// regression battery before compiling; it must run from the repo root.
	run("bun", ["run", "build"], { NAKATA_BIN_OUT: source });
} else {
	// Direct compile, mirroring build-nakata.sh's defines (no codesign/xattr).
	const buildTime = new Date().toISOString().replace(/\.\d+Z$/, "Z");
	const commit = spawnSync("git", ["rev-parse", "--short", "HEAD"], { cwd: root })
		.stdout.toString()
		.trim();
	const dirty = spawnSync("git", ["status", "--porcelain"], { cwd: root })
		.stdout.length > 0;
	const rev = `${commit || "unknown"}${dirty ? "-dirty" : ""}`;
	// Windows paths (e.g. D:\a\svelka\svelka) and quotes break naive single-
	// quoted defines, so JSON-escape every value.
	const define = (key: string, value: string) => [
		"--define",
		`process.env.${key}=${JSON.stringify(value)}`,
	];
	run("bun", [
		"build",
		"--compile",
		"--minify",
		...define("NAKATA_BUILD_TIME", buildTime),
		...define("NAKATA_BUILD_REV", rev),
		...define("NAKATA_SOURCE_ROOT", root),
		"--outfile",
		source,
		"bin/nakata.ts",
	]);
	if (!isWin) chmodSync(source, 0o755);
}

if (!existsSync(source)) {
	console.error(`sidecar: source binary missing: ${source}`);
	process.exit(1);
}

const triple = targetTriple();
const outDir = join(root, "apps", "desktop", "src-tauri", "binaries");
mkdirSync(outDir, { recursive: true });
const out = join(outDir, `nakata-${triple}`);
copyFileSync(source, out);
chmodSync(out, 0o755);
console.log(`sidecar: ${source} -> ${out}`);
run("bun", ["run", join(root, "scripts", "fetch-rg-sidecar.ts")]);
