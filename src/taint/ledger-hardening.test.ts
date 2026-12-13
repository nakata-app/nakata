import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SECRET_MARK } from "../agent/secret-guard.ts";
import { appendTaint, readLedger, readState } from "./ledger.ts";
import type { TaintVerdict } from "./types.ts";

const roots: string[] = [];
const verdict: TaintVerdict = { risk: "high", score: 5, signals: [], decodersApplied: [] };
const empty = { lastSeq: 0, total: 0, byRisk: { none: 0, low: 0, medium: 0, high: 0 } };
function makeHome(): string {
	const root = mkdtempSync(join(tmpdir(), "gen020-ledger-"));
	roots.push(root);
	return root;
}
function withHome<T>(callback: (home: string) => T): T {
	const old = process.env.SVELKA_HOME;
	const root = makeHome();
	process.env.SVELKA_HOME = root;
	try { return callback(root); }
	finally {
		if (old === undefined) delete process.env.SVELKA_HOME;
		else process.env.SVELKA_HOME = old;
	}
}
function dir(home: string, name = ".svelka"): string { return join(home, name, "taint-ledger"); }
function append(sample = "flagged") {
	return appendTaint({ sessionId: "session", toolName: "WebFetch", source: "untrusted", verdict, sample });
}
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
test("exact sibling alias writes into canonical private directory", () => withHome((home) => {
	mkdirSync(join(home, ".nakata"));
	symlinkSync(".nakata", join(home, ".svelka"));
	expect(append().seq).toBe(1);
	expect(readState()).toEqual({ lastSeq: 1, total: 1, byRisk: { none: 0, low: 0, medium: 0, high: 1 } });
	expect(readLedger()).toHaveLength(1);
	const canonical = dir(home, ".nakata");
	expect(existsSync(join(canonical, "ledger.jsonl"))).toBe(true);
	expect(statSync(canonical).mode & 0o777).toBe(0o700);
	expect(statSync(join(canonical, "ledger.jsonl")).mode & 0o777).toBe(0o600);
	expect(statSync(join(canonical, "state.json")).mode & 0o777).toBe(0o600);
}));
test("foreign and dangling .svelka aliases refuse writes or reads", () => {
	for (const dangling of [false, true]) withHome((home) => {
		const target = join(home, "external");
		if (!dangling) mkdirSync(target);
		symlinkSync("external", join(home, ".svelka"));
		expect(() => append()).toThrow();
		expect(readLedger()).toEqual([]);
		expect(readState()).toEqual(empty);
		expect(existsSync(join(target, "taint-ledger"))).toBe(false);
	});
});
test("symlinked ledger directory refuses append and leaves target alone", () => withHome((home) => {
	const external = join(home, "external");
	mkdirSync(external);
	mkdirSync(join(home, ".svelka"));
	symlinkSync(external, dir(home));
	writeFileSync(join(external, "sentinel"), "safe");
	expect(() => append()).toThrow();
	expect(readLedger()).toEqual([]);
	expect(readState()).toEqual(empty);
	expect(readFileSync(join(external, "sentinel"), "utf8")).toBe("safe");
}));
test("symlinked ledger/state leaves and lock path fail closed", () => {
	for (const leaf of ["ledger.jsonl", "state.json", ".state.lock"]) withHome((home) => {
		mkdirSync(dir(home), { recursive: true });
		const outside = join(home, "outside");
		writeFileSync(outside, "safe");
		symlinkSync(outside, join(dir(home), leaf));
		expect(() => append()).toThrow();
		expect(readFileSync(outside, "utf8")).toBe("safe");
		if (leaf === "ledger.jsonl") expect(readLedger()).toEqual([]);
		if (leaf === "state.json") expect(readState()).toEqual(empty);
	});
});
test("secret redaction occurs before truncation on sample, session and tool name", () => withHome((home) => {
	const token = "sk-" + "A".repeat(30);
	const bearer = "Bearer " + "Z".repeat(32);
	const record = appendTaint({
		sessionId: "session " + token, toolName: bearer, source: "untrusted", verdict,
		sample: "x".repeat(75) + " " + token + " " + bearer + " trailing".repeat(20),
	});
	const raw = readFileSync(join(dir(home), "ledger.jsonl"), "utf8");
	expect(raw).not.toContain(token);
	expect(raw).not.toContain(bearer);
	expect(record.sample).toContain(SECRET_MARK);
	expect(record.sample.length).toBeLessThanOrEqual(160);
	expect(record.sessionId).toContain(SECRET_MARK);
	expect(record.toolName).toContain(SECRET_MARK);
}));
test("readLedger limit semantics and tolerant JSONL rows", () => withHome((home) => {
	mkdirSync(dir(home), { recursive: true });
	writeFileSync(join(dir(home), "ledger.jsonl"), [
		JSON.stringify({ seq: 1 }), "null", "[]", "{corrupt",
		JSON.stringify({ seq: 2 }), JSON.stringify({ seq: 3 }), "{\"seq\":",
	].join("\n"));
	expect(readLedger().map((row) => row.seq)).toEqual([1, 2, 3]);
	expect(readLedger(0)).toEqual([]);
	expect(readLedger(-1)).toEqual([]);
	expect(readLedger(Number.NaN)).toEqual([]);
	expect(readLedger(Number.POSITIVE_INFINITY)).toEqual([]);
	expect(readLedger(1.9).map((row) => row.seq)).toEqual([3]);
	expect(readLedger(2).map((row) => row.seq)).toEqual([2, 3]);
}));
test("readState rejects malformed, negative, fractional and non-object counts", () => withHome((home) => {
	mkdirSync(dir(home), { recursive: true });
	const p = join(dir(home), "state.json");
	for (const bad of [
		null,
		{ lastSeq: -1, total: 0, byRisk: empty.byRisk },
		{ lastSeq: 1.5, total: 0, byRisk: empty.byRisk },
		{ lastSeq: 1, total: -1, byRisk: empty.byRisk },
		{ lastSeq: 1, total: 1, byRisk: { ...empty.byRisk, high: -9 } },
		{ lastSeq: 1, total: 1, byRisk: { ...empty.byRisk, low: 1.3 } },
		{ lastSeq: 1, total: 1, byRisk: { high: 1 } },
	]) {
		writeFileSync(p, JSON.stringify(bad));
		expect(readState()).toEqual(empty);
	}
}));
test("FIFO and oversized ledger/state reads fail closed without hanging", () => withHome((home) => {
	mkdirSync(dir(home), { recursive: true });
	for (const [leaf, max] of [["ledger.jsonl", 8 * 1024 * 1024], ["state.json", 64 * 1024]] as const) {
		const p = join(dir(home), leaf);
		expect(Bun.spawnSync(["mkfifo", p]).exitCode).toBe(0);
		if (leaf === "ledger.jsonl") expect(readLedger()).toEqual([]);
		else expect(readState()).toEqual(empty);
		rmSync(p);
		writeFileSync(p, "x".repeat(max + 1));
		if (leaf === "ledger.jsonl") expect(readLedger()).toEqual([]);
		else expect(readState()).toEqual(empty);
	}
}));
test("append fixes ledger mode and increments counters monotonically", () => withHome((home) => {
	mkdirSync(dir(home), { recursive: true });
	const path = join(dir(home), "ledger.jsonl");
	writeFileSync(path, "", { mode: 0o644 });
	chmodSync(path, 0o644);
	expect(append().seq).toBe(1);
	expect(append().seq).toBe(2);
	expect(readLedger().map((row) => row.seq)).toEqual([1, 2]);
	expect(readState()).toEqual({ lastSeq: 2, total: 2, byRisk: { none: 0, low: 0, medium: 0, high: 2 } });
	expect(lstatSync(path).mode & 0o777).toBe(0o600);
}));
test("concurrent child processes serialize sequence numbers with a directory lock", async () => {
	const home = makeHome();
	const old = process.env.SVELKA_HOME;
	process.env.SVELKA_HOME = home;
	try {
		const target = JSON.stringify(join(import.meta.dir, "ledger.ts"));
		const script = "import {appendTaint} from " + target +
			";for(let i=0;i<12;i++)appendTaint({sessionId:'worker',toolName:'tool',source:'untrusted',verdict:{risk:'high',score:1,signals:[],decodersApplied:[]},sample:'flagged'});";
		const children = Array.from({ length: 4 }, () => Bun.spawn([process.execPath, "-e", script], {
			env: { ...process.env, SVELKA_HOME: home },
			stdout: "pipe", stderr: "pipe",
		}));
		const results = await Promise.all(children.map(async (child) => ({
			code: await child.exited, stderr: await new Response(child.stderr).text(),
		})));
		expect(results).toEqual(Array.from({ length: 4 }, () => ({ code: 0, stderr: "" })));
		const rows = readLedger();
		expect(rows).toHaveLength(48);
		expect(rows.map((row) => row.seq).sort((a, b) => a - b))
			.toEqual(Array.from({ length: 48 }, (_, i) => i + 1));
		expect(readState().lastSeq).toBe(48);
	} finally {
		if (old === undefined) delete process.env.SVELKA_HOME;
		else process.env.SVELKA_HOME = old;
	}
});
