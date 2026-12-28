import { afterEach, describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Hermetic: the script resolves its root from its own location, so a copy in a
// temp tree only ever reads and writes that tree's manifests.
const SCRIPT = join(import.meta.dir, "sync-version.ts");
const TRUTH = "1.2.3";
const STALE = "1.2.2";

const roots: string[] = [];

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type Manifests = {
	rootVersion: string;
	npmVersion: string;
	optionalDependencies: Record<string, string>;
	tauriVersion?: string;
	cargoVersion?: string;
};

function makeRoot(manifests: Manifests): string {
	const root = mkdtempSync(join(tmpdir(), "nakata-sync-version-"));
	roots.push(root);
	mkdirSync(join(root, "scripts"));
	mkdirSync(join(root, "src"));
	mkdirSync(join(root, "npm"));
	mkdirSync(join(root, "apps", "desktop", "src-tauri"), { recursive: true });
	copyFileSync(SCRIPT, join(root, "scripts", "sync-version.ts"));
	writeFileSync(join(root, "src", "version.ts"), `export const SVELKA_VERSION = "${TRUTH}";\n`);
	writeFileSync(
		join(root, "package.json"),
		`${JSON.stringify({ name: "nakata", version: manifests.rootVersion }, null, "\t")}\n`,
	);
	writeFileSync(
		join(root, "npm", "package.json"),
		`${JSON.stringify(
			{
				name: "nakata-cli",
				version: manifests.npmVersion,
				optionalDependencies: manifests.optionalDependencies,
			},
			null,
			"  ",
		)}\n`,
	);
	writeFileSync(
		join(root, "apps", "desktop", "src-tauri", "tauri.conf.json"),
		`${JSON.stringify({ productName: "Nakata", version: manifests.tauriVersion ?? TRUTH }, null, 2)}\n`,
	);
	writeFileSync(
		join(root, "apps", "desktop", "src-tauri", "Cargo.toml"),
		`[package]\nname = "nakata-desktop"\nversion = "${manifests.cargoVersion ?? TRUTH}"\n\n[dependencies]\nserde = { version = "1" }\n`,
	);
	return root;
}

function run(root: string, mode: "--check" | "--write") {
	const result = Bun.spawnSync([process.execPath, "run", join(root, "scripts", "sync-version.ts"), mode], {
		cwd: root,
		stdout: "pipe",
		stderr: "pipe",
	});
	return { exitCode: result.exitCode, stderr: result.stderr.toString() };
}

function readJson(path: string) {
	return JSON.parse(readFileSync(path, "utf8"));
}

const inSync: Manifests = {
	rootVersion: TRUTH,
	npmVersion: TRUTH,
	optionalDependencies: {
		"nakata-darwin-arm64": TRUTH,
		"svelka-darwin-arm64": TRUTH,
		"wire-darwin-arm64": "0.1.1",
	},
};

describe("scripts/sync-version.ts", () => {
	test("--check passes when every manifest matches src/version.ts", () => {
		const root = makeRoot(inSync);
		const result = run(root, "--check");
		expect(result.exitCode).toBe(0);
		expect(result.stderr).toContain(`all manifests match src/version.ts (${TRUTH})`);
	});

	const driftCases: [string, Manifests, string][] = [
		["package.json version", { ...inSync, rootVersion: STALE }, "package.json version"],
		["npm/package.json version", { ...inSync, npmVersion: STALE }, "npm/package.json version"],
		[
			"nakata-* optional dependency",
			{ ...inSync, optionalDependencies: { ...inSync.optionalDependencies, "nakata-darwin-arm64": STALE } },
			"npm/package.json optionalDependencies.nakata-darwin-arm64",
		],
		[
			"svelka-* optional dependency",
			{ ...inSync, optionalDependencies: { ...inSync.optionalDependencies, "svelka-darwin-arm64": STALE } },
			"npm/package.json optionalDependencies.svelka-darwin-arm64",
		],
		[
			"tauri.conf.json version",
			{ ...inSync, tauriVersion: STALE },
			"apps/desktop/src-tauri/tauri.conf.json version",
		],
		[
			"Cargo.toml package.version",
			{ ...inSync, cargoVersion: STALE },
			"apps/desktop/src-tauri/Cargo.toml package.version",
		],
	];

	for (const [label, manifests, field] of driftCases) {
		test(`--check fails on ${label} drift without touching files`, () => {
			const root = makeRoot(manifests);
			const before = [
				readFileSync(join(root, "package.json"), "utf8"),
				readFileSync(join(root, "npm", "package.json"), "utf8"),
			];
			const result = run(root, "--check");
			expect(result.exitCode).toBe(1);
			expect(result.stderr).toContain(`DRIFT  ${field}: ${STALE} -> ${TRUTH}`);
			expect(result.stderr).toContain("1 manifest field(s) out of sync");
			expect([
				readFileSync(join(root, "package.json"), "utf8"),
				readFileSync(join(root, "npm", "package.json"), "utf8"),
			]).toEqual(before);
		});
	}

	test("--write fixes every drifted field and leaves other dependencies alone", () => {
		const root = makeRoot({
			rootVersion: STALE,
			npmVersion: STALE,
			tauriVersion: STALE,
			cargoVersion: STALE,
			optionalDependencies: {
				"nakata-darwin-arm64": STALE,
				"svelka-darwin-arm64": STALE,
				"wire-darwin-arm64": "0.1.1",
			},
		});

		const write = run(root, "--write");
		expect(write.exitCode).toBe(0);
		expect(write.stderr).toContain(`rewrote 6 field(s) to ${TRUTH}`);

		expect(readJson(join(root, "package.json")).version).toBe(TRUTH);
		const npm = readJson(join(root, "npm", "package.json"));
		expect(npm.version).toBe(TRUTH);
		expect(npm.optionalDependencies).toEqual({
			"nakata-darwin-arm64": TRUTH,
			"svelka-darwin-arm64": TRUTH,
			"wire-darwin-arm64": "0.1.1",
		});
		expect(readJson(join(root, "apps", "desktop", "src-tauri", "tauri.conf.json")).version).toBe(TRUTH);
		const cargo = readFileSync(join(root, "apps", "desktop", "src-tauri", "Cargo.toml"), "utf8");
		expect(cargo).toContain(`version = "${TRUTH}"`);
		expect(cargo).toContain('serde = { version = "1" }');

		// Each manifest keeps its own indentation style.
		expect(readFileSync(join(root, "package.json"), "utf8")).toContain('\n\t"version"');
		expect(readFileSync(join(root, "npm", "package.json"), "utf8")).toContain('\n  "version"');

		const check = run(root, "--check");
		expect(check.exitCode).toBe(0);
	});
});
