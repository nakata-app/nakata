#!/usr/bin/env bun
// Smoke: the tool CONTRACT, i.e. everything a tool needs in order to be usable
// by the model at all. This suite exists because of a real bug found on
// 2026-07-25: AskUserQuestion's `preview` property had drifted one level deep
// in its JSON Schema (it sat inside `description` instead of beside it), so the
// model could never see the field. The TUI rendered previews correctly, the
// handler read them correctly, and nothing ever failed. The feature simply
// never happened.
//
// That whole class is invisible to normal defences:
//   • typecheck passes  — a misplaced key is still valid TypeScript
//   • tests pass        — nobody writes "can the model see this field?"
//   • runtime is clean  — the feature is unused, not broken
//
// So the checks below are structural, not behavioural. They assert that every
// declared field is describable, reachable, and actually wired.

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, "..", "src");
const TOOL_DIR = join(SRC, "tools");
const CMD_DIR = join(SRC, "commands", "builtin");

let passed = 0;
let failed = 0;

function check(name: string, cond: boolean, detail = ""): void {
	if (cond) {
		passed++;
		console.log(`  ok   ${name}`);
	} else {
		failed++;
		console.log(`  FAIL ${name}${detail ? ` ${detail}` : ""}`);
	}
}

type Json = Record<string, unknown>;

function isObj(v: unknown): v is Json {
	return !!v && typeof v === "object" && !Array.isArray(v);
}

function schemaOf(t: Json): Json | null {
	const s = t.inputSchema ?? t.parameters ?? t.input_schema;
	return isObj(s) && isObj(s.properties) ? s : null;
}

/** Every property node in a schema, as `path -> node`. */
function collectProps(node: unknown, path = "", out = new Map<string, Json>()): Map<string, Json> {
	if (!isObj(node)) return out;
	if (isObj(node.properties)) {
		for (const [key, val] of Object.entries(node.properties)) {
			if (!isObj(val)) continue;
			const p = path ? `${path}.${key}` : key;
			out.set(p, val);
			collectProps(val, p, out);
		}
	}
	if (node.items) collectProps(node.items, `${path}[]`, out);
	return out;
}

async function loadTools(): Promise<{ name: string; file: string; exportName: string; schema: Json; src: string }[]> {
	const found: { name: string; file: string; exportName: string; schema: Json; src: string }[] = [];
	for (const file of readdirSync(TOOL_DIR)) {
		if (!file.endsWith(".ts") || file.includes(".test.")) continue;
		const src = readFileSync(join(TOOL_DIR, file), "utf8");
		let mod: Json;
		try {
			mod = (await import(join(TOOL_DIR, file))) as Json;
		} catch {
			continue;
		}
		for (const [exportName, exported] of Object.entries(mod)) {
			if (!isObj(exported) || typeof exported.name !== "string") continue;
			const schema = schemaOf(exported);
			if (!schema) continue;
			// Slice this export's own body from the file source. Multi-tool
			// files must not compare one tool's handler reads against another
			// tool's schema: whole-file src would flag RedTeamCancel.target
			// just because RedTeamStart (same file) reads input.target.
			found.push({ name: exported.name, file, exportName, schema, src: sliceExport(src, exportName) });
		}
	}
	return found;
}

/**
 * The source slice of one `export const <name> = {...}` declaration: from the
 * `export` keyword of that declaration to just before the next top-level
 * `export` (or EOF). Falls back to the whole file when the exact
 * declaration cannot be located (e.g. re-exported bindings).
 */
function sliceExport(src: string, exportName: string): string {
	// Tolerate an optional type annotation: `export const x: Tool = ...`.
	const decl = `export const ${exportName}`;
	const start = src.indexOf(decl);
	if (start === -1) return src;
	const next = src.indexOf("\nexport ", start + decl.length);
	return next === -1 ? src.slice(start) : src.slice(start, next);
}

async function main(): Promise<void> {
	const tools = await loadTools();
	check("tool schemas were discovered", tools.length > 20, `(found ${tools.length})`);

	// ── 1. Every declared field carries a description ───────────────────────
	// Without one the model has the field but no idea when to use it, which is
	// indistinguishable from not having it.
	const undescribed: string[] = [];
	for (const t of tools) {
		for (const [path, node] of collectProps(t.schema)) {
			if (typeof node.description !== "string" || !node.description.trim()) {
				undescribed.push(`${t.name}.${path}`);
			}
		}
	}
	check(
		"every schema field has a description",
		undescribed.length === 0,
		undescribed.length ? `-> ${undescribed.slice(0, 5).join(", ")}` : "",
	);

	// ── 2. No property nested inside a non-object sibling ───────────────────
	// This is the exact 2026-07-25 bug: `preview` ended up inside `description`.
	// A leaf field (string/number/boolean) must never carry `properties`.
	const misnested: string[] = [];
	for (const t of tools) {
		for (const [path, node] of collectProps(t.schema)) {
			if (node.type && node.type !== "object" && isObj(node.properties)) {
				misnested.push(`${t.name}.${path} (type=${String(node.type)})`);
			}
		}
	}
	check(
		"no field is nested inside a non-object field",
		misnested.length === 0,
		misnested.length ? `-> ${misnested.join(", ")}` : "",
	);

	// ── 3. Fields the handler reads must be declared ────────────────────────
	// If the handler reads input.x but the schema omits x, the model can never
	// send it and that code path is dead.
	const undeclared: string[] = [];
	for (const t of tools) {
		const declared = new Set([...collectProps(t.schema).keys()].map((p) => p.split(".").pop()!));
		const reads = new Set<string>();
		for (const m of t.src.matchAll(/input\[["'`]([A-Za-z_]\w*)["'`]\]/g)) reads.add(m[1]!);
		for (const m of t.src.matchAll(/\binput\.([A-Za-z_]\w*)/g)) reads.add(m[1]!);
		for (const field of reads) {
			if (!declared.has(field)) undeclared.push(`${t.name}.${field}`);
		}
	}
	check(
		"handlers only read fields the schema declares",
		undeclared.length === 0,
		undeclared.length ? `-> ${undeclared.slice(0, 5).join(", ")}` : "",
	);

	// ── 4. Every tool is reachable from the registry ────────────────────────
	// A tool nobody registers is code that can never run.
	const registrySrc = readFileSync(join(SRC, "cli", "registry-setup.ts"), "utf8");
	const allToolSrc = readdirSync(TOOL_DIR)
		.filter((f) => f.endsWith(".ts"))
		.map((f) => ({ f, s: readFileSync(join(TOOL_DIR, f), "utf8") }));
	const unwired: string[] = [];
	for (const t of tools) {
		const others = allToolSrc.filter((x) => x.f !== t.file).map((x) => x.s).join("\n");
		if (!new RegExp(`\\b${t.exportName}\\b`).test(others + registrySrc)) {
			unwired.push(`${t.name} (${t.file})`);
		}
	}
	check("every tool is referenced by a registry", unwired.length === 0, unwired.length ? `-> ${unwired.join(", ")}` : "");

	// ── 5. Every builtin slash command is registered ────────────────────────
	const cmdIndex = readFileSync(join(SRC, "commands", "index.ts"), "utf8");
	const unregistered: string[] = [];
	let cmdCount = 0;
	for (const file of readdirSync(CMD_DIR)) {
		if (!file.endsWith(".ts") || file.includes(".test.")) continue;
		let mod: Json;
		try {
			mod = (await import(join(CMD_DIR, file))) as Json;
		} catch {
			continue;
		}
		for (const [exportName, exported] of Object.entries(mod)) {
			if (!isObj(exported) || typeof exported.name !== "string" || !exported.execute) continue;
			cmdCount++;
			if (!new RegExp(`\\b${exportName}\\b`).test(cmdIndex)) {
				unregistered.push(`/${String(exported.name)} (${file})`);
			}
		}
	}
	check("builtin commands were discovered", cmdCount > 20, `(found ${cmdCount})`);
	check(
		"every builtin command is registered",
		unregistered.length === 0,
		unregistered.length ? `-> ${unregistered.join(", ")}` : "",
	);

	// ── 6. Regression pin for the bug that motivated this suite ─────────────
	const ask = tools.find((t) => t.name === "AskUserQuestion");
	check("AskUserQuestion is present", !!ask);
	if (ask) {
		const props = collectProps(ask.schema);
		const optionProps = [...props.keys()].filter((p) => p.endsWith("options[].label"));
		check("AskUserQuestion exposes option labels", optionProps.length === 1, `-> ${optionProps.join(",")}`);
		const previewPaths = [...props.keys()].filter((p) => p.endsWith(".preview"));
		check("AskUserQuestion exposes preview", previewPaths.length === 1, `-> ${previewPaths.join(",")}`);
		// The bug: preview lived at "...options[].description.preview".
		check(
			"preview is a sibling of description, not its child",
			previewPaths.every((p) => !p.includes("description.")),
			`-> ${previewPaths.join(",")}`,
		);
	}

	console.log(`\nsmoke-tool-contract: ${passed} passed, ${failed} failed`);
	if (failed > 0) process.exit(1);
}

void main();
