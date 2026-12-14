import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { darwinRulesForInjection } from "./darwin-rules.ts";

const tempHomes: string[] = [];
afterEach(() => { for (const home of tempHomes.splice(0)) rmSync(home, { recursive: true, force: true }); });
function fixture(alias = false) {
	const home = mkdtempSync(join(tmpdir(), "nakata-darwin-hardening-"));
	tempHomes.push(home);
	const state = join(home, alias ? ".nakata" : ".svelka");
	mkdirSync(join(state, "darwin"), { recursive: true });
	if (alias) symlinkSync(".nakata", join(home, ".svelka"));
	return { home, state, file: join(state, "darwin", "rules.json") };
}
function store(file: string, rules: unknown[]) { writeFileSync(file, JSON.stringify({ rules })); }

test("accepts only canonical sibling .svelka -> .nakata while injecting approved rules", () => {
	const f = fixture(true);
	store(f.file, [{ text: "Live Darwin rule", state: "approved" }]);
	expect(darwinRulesForInjection(f.home)).toEqual(["Live Darwin rule"]);
});

test("skips malformed entries, redacts secrets, trims, and deduplicates in stable order", () => {
	const f = fixture();
	const secret = "sk-" + "X".repeat(30);
	store(f.file, [
		null, 17, "string", [], {}, { state: "approved" },
		{ text: "   First rule   ", state: "approved" },
		{ text: "First rule", pinned: true },
		{ text: "Never expose " + secret, state: "approved" },
		{ text: "Pinned only", pinned: true },
		{ text: "Unapproved", state: "candidate" },
		{ text: "Archived", state: "archived" },
		{ text: "  ", state: "approved" },
	]);
	expect(darwinRulesForInjection(f.home)).toEqual([
		"First rule", "Never expose [redacted: secret]", "Pinned only",
	]);
});

test("rejects outside, dangling, and nested directory symlinks", () => {
	for (const mode of ["outside", "dangling", "darwin"] as const) {
		const f = fixture();
		if (mode === "darwin") {
			const other = join(f.home, "other");
			mkdirSync(other);
			rmSync(join(f.state, "darwin"), { recursive: true });
			symlinkSync(other, join(f.state, "darwin"));
			writeFileSync(join(other, "rules.json"), '{"rules":[{"text":"unsafe","state":"approved"}]}');
		} else {
			rmSync(f.state, { recursive: true });
			symlinkSync(mode === "outside" ? tmpdir() : join(f.home, "missing"), f.state);
		}
		expect(darwinRulesForInjection(f.home)).toEqual([]);
	}
});

test("rejects final-file symlinks and dangling final symlinks without reading their targets", () => {
	for (const dangling of [false, true]) {
		const f = fixture();
		const target = join(f.home, "target.json");
		writeFileSync(target, '{"rules":[{"state":"approved","text":"SHOULD NOT INJECT"}]}');
		symlinkSync(dangling ? join(f.home, "nonexistent") : target, f.file);
		expect(darwinRulesForInjection(f.home)).toEqual([]);
		expect(readFileSync(target, "utf8")).toContain("SHOULD NOT INJECT");
	}
});

test("rejects files exceeding the 256 KiB cap, including oversized valid JSON", () => {
	const f = fixture();
	store(f.file, [{ state: "approved", text: "x".repeat(256 * 1024) }]);
	expect(darwinRulesForInjection(f.home)).toEqual([]);
});

test("does not hang on FIFO or accept non-regular file types", () => {
	const f = fixture();
	execFileSync("/usr/bin/mkfifo", [f.file]);
	expect(darwinRulesForInjection(f.home)).toEqual([]);
});

test("corrupt JSON and invalid top-level structures fail closed", () => {
	const f = fixture();
	for (const raw of ["{broken", "null", "[]", '{"rules":{}}']) {
		writeFileSync(f.file, raw);
		expect(darwinRulesForInjection(f.home)).toEqual([]);
	}
});