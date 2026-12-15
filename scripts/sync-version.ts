#!/usr/bin/env bun
// Keep every version manifest in lockstep with the single source of truth,
// src/version.ts (SVELKA_VERSION). version.ts's own comment says the manifests
// "are kept in sync at release time", but that was a manual step and it drifted
// (package.json sat at 0.1.0 while npm shipped 0.1.12). This makes it mechanical.
//
//   bun run scripts/sync-version.ts            report drift, exit 1 if any (CI)
//   bun run scripts/sync-version.ts --write     rewrite manifests to match
//
// Targets:
//   package.json          .version
//   npm/package.json      .version + every .optionalDependencies["nakata-*"] / ["svelka-*"]
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const write = process.argv.includes("--write");

const versionTs = readFileSync(join(ROOT, "src/version.ts"), "utf8");
const m = versionTs.match(/SVELKA_VERSION\s*=\s*"([^"]+)"/);
if (!m) {
	console.error("sync-version: could not read SVELKA_VERSION from src/version.ts");
	process.exit(2);
}
const truth = m[1]!;

type Drift = { file: string; field: string; was: string };
const drift: Drift[] = [];

// package.json: just .version
{
	const path = join(ROOT, "package.json");
	const pkg = JSON.parse(readFileSync(path, "utf8"));
	if (pkg.version !== truth) {
		drift.push({ file: "package.json", field: "version", was: pkg.version });
		if (write) {
			pkg.version = truth;
			writeFileSync(path, `${JSON.stringify(pkg, null, "\t")}\n`);
		}
	}
}

// npm/package.json: .version + optionalDependencies nakata-*/svelka-* native binaries
{
	const path = join(ROOT, "npm/package.json");
	const pkg = JSON.parse(readFileSync(path, "utf8"));
	let changed = false;
	if (pkg.version !== truth) {
		drift.push({ file: "npm/package.json", field: "version", was: pkg.version });
		pkg.version = truth;
		changed = true;
	}
	const deps = pkg.optionalDependencies ?? {};
	for (const name of Object.keys(deps)) {
		if (!name.startsWith("nakata-") && !name.startsWith("svelka-")) continue;
		if (deps[name] !== truth) {
			drift.push({ file: "npm/package.json", field: `optionalDependencies.${name}`, was: deps[name] });
			deps[name] = truth;
			changed = true;
		}
	}
	if (write && changed) {
		writeFileSync(path, `${JSON.stringify(pkg, null, "  ")}\n`);
	}
}

if (drift.length === 0) {
	console.error(`sync-version: all manifests match src/version.ts (${truth}).`);
	process.exit(0);
}

for (const d of drift) {
	console.error(`  ${write ? "fixed" : "DRIFT"}  ${d.file} ${d.field}: ${d.was} -> ${truth}`);
}
if (write) {
	console.error(`sync-version: rewrote ${drift.length} field(s) to ${truth}.`);
	process.exit(0);
}
console.error(`sync-version: ${drift.length} manifest field(s) out of sync with ${truth}. Run with --write to fix.`);
process.exit(1);
