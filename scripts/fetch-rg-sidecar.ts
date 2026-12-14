#!/usr/bin/env bun
// Fetch the pinned ripgrep release for the current target, verify its sha256
// against the hashes recorded here, and place it in
// apps/desktop/src-tauri/binaries/ as rg-<target-triple> so Tauri's
// bundle.externalBin ships it next to the app and CLI binaries.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const VERSION = "15.1.0";
const ASSETS: Record<string, { file: string; sha256: string; entry: string }> = {
	"aarch64-apple-darwin": {
		file: `ripgrep-${VERSION}-aarch64-apple-darwin.tar.gz`,
		sha256: "378e973289176ca0c6054054ee7f631a065874a352bf43f0fa60ef079b6ba715",
		entry: `ripgrep-${VERSION}-aarch64-apple-darwin/rg`,
	},
	"x86_64-apple-darwin": {
		file: `ripgrep-${VERSION}-x86_64-apple-darwin.tar.gz`,
		sha256: "64811cb24e77cac3057d6c40b63ac9becf9082eedd54ca411b475b755d334882",
		entry: `ripgrep-${VERSION}-x86_64-apple-darwin/rg`,
	},
	"x86_64-unknown-linux-gnu": {
		file: `ripgrep-${VERSION}-x86_64-unknown-linux-musl.tar.gz`,
		sha256: "1c9297be4a084eea7ecaedf93eb03d058d6faae29bbc57ecdaf5063921491599",
		entry: `ripgrep-${VERSION}-x86_64-unknown-linux-musl/rg`,
	},
	"x86_64-pc-windows-msvc": {
		file: `ripgrep-${VERSION}-x86_64-pc-windows-msvc.zip`,
		sha256: "124510b94b6baa3380d051fdf4650eaa80a302c876d611e9dba0b2e18d87493a",
		entry: `ripgrep-${VERSION}-x86_64-pc-windows-msvc/rg.exe`,
	},
};

function targetTriple(): string {
	const { platform, arch } = process;
	if (platform === "darwin" && arch === "arm64") return "aarch64-apple-darwin";
	if (platform === "darwin" && arch === "x64") return "x86_64-apple-darwin";
	if (platform === "win32" && arch === "x64") return "x86_64-pc-windows-msvc";
	if (platform === "linux" && arch === "x64") return "x86_64-unknown-linux-gnu";
	throw new Error(`Unsupported rg sidecar target: ${platform}/${arch}`);
}

const triple = targetTriple();
const asset = ASSETS[triple]!;
const isWin = process.platform === "win32";
const outDir = join(import.meta.dir, "..", "apps", "desktop", "src-tauri", "binaries");
const out = join(outDir, `rg-${triple}${isWin ? ".exe" : ""}`);

const work = mkdtempSync(join(tmpdir(), "nakata-rg-"));
const archive = join(work, asset.file);
const url = `https://github.com/BurntSushi/ripgrep/releases/download/${VERSION}/${asset.file}`;
const response = await fetch(url);
if (!response.ok) throw new Error(`rg sidecar: ${url} -> HTTP ${response.status}`);
await Bun.write(archive, await response.arrayBuffer());

const actual = createHash("sha256").update(readFileSync(archive)).digest("hex");
if (actual !== asset.sha256) {
	throw new Error(`rg sidecar: sha256 mismatch for ${asset.file}\n expected ${asset.sha256}\n actual   ${actual}`);
}

const extract = isWin
	? spawnSync("tar", ["-xf", archive, "-C", work, asset.entry], { stdio: "inherit" })
	: spawnSync("tar", ["-xzf", archive, "-C", work, asset.entry], { stdio: "inherit" });
if (extract.status !== 0) process.exit(extract.status ?? 1);

const extracted = join(work, asset.entry);
if (!existsSync(extracted)) throw new Error(`rg sidecar: ${asset.entry} missing after extract`);
mkdirSync(outDir, { recursive: true });
copyFileSync(extracted, out);
if (!isWin) chmodSync(out, 0o755);
console.log(`rg sidecar: ripgrep ${VERSION} (${triple}) -> ${out}`);
