#!/usr/bin/env bun
// Smoke test: the settings cascade merge (deepMerge / loadSettingsFile). The
// 5-layer settings merge was untested, a merge bug is security-relevant (a deny
// rule from one layer could be dropped, or duplicated). Deterministic / pure.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { LayerName, SettingsLayer } from "../src/config/settings.ts";
import { deepMerge, loadSettingsFile, mergeLayers, persistAutoMode, persistTuiMouseMode, persistUserAllowRule, resolvePlatformPaths } from "../src/config/settings.ts";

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

function main(): void {
	// ── deepMerge precedence ───────────────────────────────────────────────────
	check("higher-priority scalar overrides, other keys preserved", JSON.stringify(deepMerge({ a: 1, b: 2 }, { b: 3 })) === JSON.stringify({ a: 1, b: 3 }));
	check("a new key from the source is added", (deepMerge({ a: 1 }, { c: 3 }) as { c?: number }).c === 3);
	check("null/undefined in the source is ignored (keeps the lower layer)", (deepMerge({ a: 1 }, { a: null }) as { a?: number }).a === 1);
	check("nested objects deep-merge per key", JSON.stringify(deepMerge({ x: { a: 1 } }, { x: { b: 2 } })) === JSON.stringify({ x: { a: 1, b: 2 } }));

	// ── deepMerge arrays: concat + dedupe (the security-relevant rule) ─────────
	{
		const m = deepMerge({ deny: ["X", "Y"] }, { deny: ["Y", "Z"] }) as { deny: string[] };
		check("deny lists from layers concat", m.deny.includes("X") && m.deny.includes("Y") && m.deny.includes("Z"));
		check("deny list is deduped by value (Y appears once)", m.deny.length === 3 && m.deny.filter((d) => d === "Y").length === 1);
	}
	{
		// structurally-identical rule objects from two layers must dedupe too
		const m = deepMerge({ rules: [{ a: 1 }] }, { rules: [{ a: 1 }, { a: 2 }] }) as { rules: { a: number }[] };
		check("structurally-identical rule objects are deduped", m.rules.length === 2);
	}

	// ── loadSettingsFile ───────────────────────────────────────────────────────
	const dir = mkdtempSync(join(tmpdir(), "svelka-settings-"));
	try {
		check("missing file -> empty data, no error", (() => {
			const r = loadSettingsFile(join(dir, "nope.json"));
			return Object.keys(r.data).length === 0 && r.errors.length === 0;
		})());

		const valid = join(dir, "valid.json");
		writeFileSync(valid, JSON.stringify({ allow: ["Read"], model: "x" }));
		check("valid JSON object -> parsed data, no error", (() => {
			const r = loadSettingsFile(valid);
			return (r.data as { model?: string }).model === "x" && r.errors.length === 0;
		})());

		const bad = join(dir, "bad.json");
		writeFileSync(bad, "{ not valid json ");
		check("malformed JSON -> empty data + a non-fatal error", (() => {
			const r = loadSettingsFile(bad);
			return Object.keys(r.data).length === 0 && r.errors.length > 0;
		})());

		const arr = join(dir, "arr.json");
		writeFileSync(arr, "[1,2,3]");
		check("non-object root -> empty data + a non-fatal error", (() => {
			const r = loadSettingsFile(arr);
			return Object.keys(r.data).length === 0 && r.errors.length > 0;
		})());

		// tui.vim threading: the TUI seeds its initial vim editing state from this
		// nested flag (index.tsx buildTuiRuntime -> Root useState). Exercise the exact
		// extraction expression the runtime uses so a wrong nesting/cast is caught.
		const vimFile = join(dir, "vim.json");
		writeFileSync(vimFile, JSON.stringify({ tui: { vim: true } }));
		check("tui.vim loads and extracts to true", (() => {
			const r = loadSettingsFile(vimFile);
			return Boolean((r.data.tui as { vim?: boolean } | undefined)?.vim) === true;
		})());
		check("absent tui.vim extracts to false (default)", (() => {
			const r = loadSettingsFile(valid); // {allow,model}, no tui
			return Boolean((r.data.tui as { vim?: boolean } | undefined)?.vim) === false;
		})());
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}

	// ── persistUserAllowRule: writes an allow rule to the user settings file ─────
	{
		const home = mkdtempSync(join(tmpdir(), "svelka-allow-"));
		try {
			// Platform-aware: persistUserAllowRule writes to resolvePlatformPaths'
			// userSettingsPath (Mac ~/.svelka, Linux ~/.config/svelka), so read from
			// the same place rather than hardcoding the Mac layout (CI runs on Linux).
			const sp = resolvePlatformPaths("/tmp/proj", home).userSettingsPath;
			persistUserAllowRule("Bash(ls)", "/tmp/proj", home);
			const data = JSON.parse(readFileSync(sp, "utf-8")) as { permissions?: { allow?: string[] } };
			check("persistUserAllowRule writes the rule to the user settings file", (data.permissions?.allow ?? []).includes("Bash(ls)"));
			persistUserAllowRule("Bash(ls)", "/tmp/proj", home);
			const data2 = JSON.parse(readFileSync(sp, "utf-8")) as { permissions?: { allow?: string[] } };
			check("persistUserAllowRule is idempotent (no duplicate)", (data2.permissions?.allow ?? []).filter((r) => r === "Bash(ls)").length === 1);
			writeFileSync(sp, JSON.stringify({ model: "keep-me", permissions: { allow: ["Bash(ls)"] } }));
			persistUserAllowRule("Read", "/tmp/proj", home);
			const data3 = JSON.parse(readFileSync(sp, "utf-8")) as { model?: string; permissions?: { allow?: string[] } };
			check("persistUserAllowRule preserves other keys and appends a new rule", data3.model === "keep-me" && (data3.permissions?.allow ?? []).includes("Bash(ls)") && (data3.permissions?.allow ?? []).includes("Read"));
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	}

	// ── persistTuiMouseMode: writes the TUI mouse preference ───────────────────
	{
		const home = mkdtempSync(join(tmpdir(), "svelka-mouse-"));
		try {
			const sp = resolvePlatformPaths("/tmp/proj", home).userSettingsPath;
			mkdirSync(dirname(sp), { recursive: true });
			writeFileSync(sp, JSON.stringify({ model: "keep-me", tui: { vim: true } }));
			persistTuiMouseMode("full", "/tmp/proj", home);
			const data = JSON.parse(readFileSync(sp, "utf-8")) as { model?: string; tui?: { vim?: boolean; mouseMode?: string } };
			check("persistTuiMouseMode writes tui.mouseMode", data.tui?.mouseMode === "full");
			check("persistTuiMouseMode preserves sibling settings", data.model === "keep-me" && data.tui?.vim === true);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	}

	// ── mergeLayers: the layer-level precedence fold (low -> high) ────────────
	// deepMerge tests pairwise precedence; mergeLayers folds the whole ordered
	// array. The array ORDER is the security guarantee: policySettings (last/MDM)
	// must override pluginBase (first/defaults). A flipped fold would let a plugin
	// default silently override a managed policy. None of this was asserted.
	const L = (name: LayerName, data: Record<string, unknown>): SettingsLayer => ({ name, data, errors: [] });
	{
		const m = mergeLayers([L("pluginBase", { model: "plug", a: 1 }), L("policySettings", { model: "policy" })]);
		check("mergeLayers: a later (higher) layer overrides an earlier one, other keys kept", m.model === "policy" && m.a === 1);
	}
	{
		// An empty layer is skipped (the Object.keys(...).length === 0 continue) and
		// must not disturb the surrounding layers.
		const m = mergeLayers([L("pluginBase", { a: 1 }), L("userSettings", {}), L("policySettings", { b: 2 })]);
		check("mergeLayers skips an empty middle layer without dropping neighbours", JSON.stringify(m) === JSON.stringify({ a: 1, b: 2 }));
	}
	check("mergeLayers of all-empty layers -> {}", JSON.stringify(mergeLayers([L("pluginBase", {}), L("userSettings", {})])) === "{}");
	check("mergeLayers of no layers -> {}", JSON.stringify(mergeLayers([])) === "{}");
	{
		// Array dedupe (deny lists) holds across the layer fold, not just pairwise.
		const m = mergeLayers([L("userSettings", { permissions: { deny: ["X"] } }), L("projectSettings", { permissions: { deny: ["X", "Y"] } })]) as { permissions: { deny: string[] } };
		check("mergeLayers concats+dedupes deny lists across layers", JSON.stringify(m.permissions.deny) === JSON.stringify(["X", "Y"]));
	}
	{
		// Full 6-layer fold: each layer bumps `v`; policy (last) wins, plugin's
		// unique key survives all the way up.
		const m = mergeLayers([
			L("pluginBase", { v: 0, keepPlug: "p" }),
			L("userSettings", { v: 1 }),
			L("projectSettings", { v: 2 }),
			L("localSettings", { v: 3 }),
			L("flagSettings", { v: 4 }),
			L("policySettings", { v: 5 }),
		]);
		check("mergeLayers full 6-layer fold: highest layer wins, lowest unique key survives", m.v === 5 && m.keepPlug === "p");
	}

	// ── persistAutoMode: write/clear permissions.mode = "autoMode" ────────────
	// Injectable home -> temp dir (the real ~/.svelka is never touched). Pins the
	// on/off branches and the fail-closed rule shared with other settings writes:
	// corrupt existing data is never silently replaced by defaults.
	{
		const home = mkdtempSync(join(tmpdir(), "svelka-automode-"));
		try {
			const sp = resolvePlatformPaths(process.cwd(), home).userSettingsPath;
			persistAutoMode(true, home);
			const on = JSON.parse(readFileSync(sp, "utf-8")) as { permissions?: { mode?: string } };
			check("persistAutoMode(true) sets permissions.mode = autoMode", on.permissions?.mode === "autoMode");
			persistAutoMode(false, home);
			const off = JSON.parse(readFileSync(sp, "utf-8")) as { permissions?: { mode?: string } };
			check("persistAutoMode(false) deletes the mode key (falls back to a lower layer)", off.permissions !== undefined && off.permissions.mode === undefined);
			writeFileSync(sp, "{ not json ", "utf-8");
			persistAutoMode(true, home);
			check("persistAutoMode preserves a malformed settings file instead of clobbering it", readFileSync(sp, "utf-8") === "{ not json ");
			writeFileSync(sp, JSON.stringify({ model: "keep", permissions: { allow: ["R"] } }), "utf-8");
			persistAutoMode(true, home);
			const merged = JSON.parse(readFileSync(sp, "utf-8")) as { model?: string; permissions?: { allow?: string[]; mode?: string } };
			check("persistAutoMode preserves existing keys when adding the mode", merged.model === "keep" && (merged.permissions?.allow ?? []).includes("R") && merged.permissions?.mode === "autoMode");
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	}

	console.error(`\nsmoke-settings: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
