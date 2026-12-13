#!/usr/bin/env bun
// Smoke test: docs/USAGE.md's built-in slash-command inventory must match the
// actual command registry. This catches stale docs when a command is added,
// removed, or renamed. README is intentionally a grouped quick reference, so it
// only pins the usage/stats entries that were previously missing.

import { readFileSync } from "node:fs";
import { buildCommandRegistry } from "../src/commands/index.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
	if (cond) {
		pass++;
		console.error(`  ok   ${name}`);
	} else {
		fail++;
		console.error(`  FAIL ${name}`);
	}
}

function uniq(xs: string[]): string[] {
	return Array.from(new Set(xs));
}

const docs = readFileSync("docs/USAGE.md", "utf8");
const readme = readFileSync("README.md", "utf8");

const marker = "Built-in slash commands";
const start = docs.indexOf(marker);
const end = start >= 0 ? docs.indexOf("\n\n`/usage`", start) : -1;
const block = start >= 0 && end > start ? docs.slice(start, end) : "";
const inventory = block.slice(block.indexOf("TUI):") + "TUI):".length);
const documented = uniq(
	Array.from(inventory.matchAll(/`([a-z][a-z0-9-]*)`/g), (m) => m[1] ?? ""),
).sort();
const actual = buildCommandRegistry().all().map((c) => c.name).sort();

const missing = actual.filter((n) => !documented.includes(n));
const extra = documented.filter((n) => !actual.includes(n));

check("docs/USAGE.md has a built-in command inventory block", block.length > 0);
check("docs/USAGE.md includes every registered built-in command", missing.length === 0);
check("docs/USAGE.md has no removed/unknown command names", extra.length === 0);
// Prettier realigns README markdown tables, so never match on exact spacing:
// any whitespace padding around the command cell is fine.
const readmeDocuments = (name: string) =>
	new RegExp(`\\|\\s*\`/${name}\`\\s*\\|`).test(readme);
check("README documents /usage", readmeDocuments("usage"));
check("README documents /stats", readmeDocuments("stats"));

if (missing.length > 0) console.error(`missing in docs: ${missing.join(", ")}`);
if (extra.length > 0) console.error(`unknown in docs: ${extra.join(", ")}`);

console.error(`\nsmoke-docs-command-sync: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
