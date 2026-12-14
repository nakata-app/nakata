import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	rmdirSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createAuditLog, readAuditLog, verifyAuditLog } from "./audit-log.ts";

const roots: string[] = [];
function fixture(): string {
	const root = mkdtempSync(join(tmpdir(), "nakata-gen010-"));
	roots.push(root);
	return root;
}
const record = (tool: string, result = "ok") => ({
	tool,
	input: "{}",
	result,
	error: false,
	ms: 1,
});

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("GEN-010 audit symlink and path security", () => {
	test("rejects a pre-existing dangling audit file symlink", () => {
		const root = fixture();
		const target = join(root, "missing-outside.jsonl");
		const dir = join(root, ".svelka", "audit");
		mkdirSync(dir, { recursive: true });
		symlinkSync(target, join(dir, "file.jsonl"));
		expect(() => createAuditLog(root, "file")).toThrow(/audit log refuses symlink/);
		expect(readAuditLog(root, "file")).toEqual([]);
		expect(verifyAuditLog(root, "file").ok).toBe(false);
		expect(existsSync(target)).toBe(false);
	});

	test("record refuses a dangling audit file symlink introduced later", () => {
		const root = fixture();
		const target = join(root, "never-created.jsonl");
		const log = createAuditLog(root, "late-file");
		symlinkSync(target, log.path);
		log.record(record("UNSAFE"));
		expect(existsSync(target)).toBe(false);
		expect(readAuditLog(root, "late-file")).toEqual([]);
		expect(verifyAuditLog(root, "late-file").ok).toBe(false);
	});

	test("rejects a pre-existing dangling audit directory symlink", () => {
		const root = fixture();
		const parent = join(root, ".svelka");
		const target = join(root, "never-created-audit-dir");
		mkdirSync(parent, { recursive: true });
		symlinkSync(target, join(parent, "audit"), "dir");
		expect(() => createAuditLog(root, "directory")).toThrow(/audit log refuses symlink/);
		expect(readAuditLog(root, "directory")).toEqual([]);
		expect(verifyAuditLog(root, "directory").ok).toBe(false);
		expect(existsSync(target)).toBe(false);
	});

	test("record refuses a dangling audit directory symlink introduced later", () => {
		const root = fixture();
		const target = join(root, "never-created-dir");
		const log = createAuditLog(root, "late-dir");
		rmdirSync(join(root, ".svelka", "audit"));
		symlinkSync(target, join(root, ".svelka", "audit"), "dir");
		log.record(record("UNSAFE"));
		expect(existsSync(target)).toBe(false);
		expect(readAuditLog(root, "late-dir")).toEqual([]);
		expect(verifyAuditLog(root, "late-dir").ok).toBe(false);
	});

	test("hashes dot-only session IDs without changing normal names", () => {
		const root = fixture();
		for (const id of [".", ".."]) {
			const log = createAuditLog(root, id);
			log.record(record(id));
			const hash = createHash("sha256").update(id).digest("hex");
			expect(basename(log.path)).toBe(`session-${hash}.jsonl`);
			expect(readAuditLog(root, id).map((e) => e.tool)).toEqual([id]);
			expect(verifyAuditLog(root, id).ok).toBe(true);
		}
		expect(basename(createAuditLog(root, "normal.id").path)).toBe("normal.id.jsonl");
	});
});

describe("GEN-010 bounded tail read and streaming chain verification", () => {
	test("resumes a multi-chunk UTF-8 signed line and ignores trailing blank lines", () => {
		const root = fixture();
		const long = "İstanbul çığ 🧪🚀 你好 🚴".repeat(5000);
		const log = createAuditLog(root, "utf8-large");
		log.record(record("first", long));
		log.record(record("second", long + "son"));
		appendFileSync(log.path, "\n  \n");
		const resumed = createAuditLog(root, "utf8-large");
		resumed.record(record("third", "devam ✅"));
		const entries = readAuditLog(root, "utf8-large", 2);
		expect(entries.map((e) => e.tool)).toEqual(["second", "third"]);
		expect(entries[0]?.result).toBe(long + "son");
		expect(entries[1]?.prevHash).toBe(entries[0]?.hash);
		expect(verifyAuditLog(root, "utf8-large")).toMatchObject({ ok: true, total: 3, chained: 3 });
	});

	test("collects exactly the last requested valid JSON objects across corrupt lines", () => {
		const root = fixture();
		const log = createAuditLog(root, "sparse");
		const lines = [
			JSON.stringify(record("A")), "broken {",
			JSON.stringify(record("B")), "", "not-json",
			JSON.stringify(record("C")), "null",
			JSON.stringify(record("D")), "   ", "{broken-final",
		];
		writeFileSync(log.path, lines.join("\n") + "\n");
		expect(readAuditLog(root, "sparse", 3).map((e) => e.tool)).toEqual(["B", "C", "D"]);
		expect(readAuditLog(root, "sparse", 20).map((e) => e.tool)).toEqual(["A", "B", "C", "D"]);
		for (const invalid of [0, -1, -100, NaN, Infinity, -Infinity]) {
			expect(readAuditLog(root, "sparse", invalid)).toEqual([]);
		}
		expect(readAuditLog(root, "sparse", 1.9).map((e) => e.tool)).toEqual(["D"]);
		expect(readAuditLog(root, "sparse", Number.MAX_VALUE).map((e) => e.tool))
			.toEqual(["A", "B", "C", "D"]);
	});

	test("verifies multi-chunk lines and reports physical 1-based brokenAt", () => {
		const root = fixture();
		const log = createAuditLog(root, "stream-break");
		log.record(record("first", "🧵Türkçe".repeat(15000)));
		appendFileSync(log.path, "\n");
		log.record(record("second", "ok"));
		expect(verifyAuditLog(root, "stream-break")).toMatchObject({ ok: true, total: 2, chained: 2 });
		appendFileSync(log.path, "not-json\n");
		expect(verifyAuditLog(root, "stream-break")).toMatchObject({
			ok: false, total: 3, chained: 2, brokenAt: 4,
		});
	});

	test("handles a multi-MB 8000-record log with bounded tail and streaming verification", () => {
		const root = fixture();
		const log = createAuditLog(root, "large-8000");
		const payload = "Veri 🧪 Türkçe içeriği ".repeat(28);
		const t0 = performance.now();
		for (let i = 0; i < 8000; i++) log.record(record(`tool-${i}`, payload));
		const t1 = performance.now();
		const resumed = createAuditLog(root, "large-8000");
		const t2 = performance.now();
		resumed.record(record("continued", "✅"));
		const last50 = readAuditLog(root, "large-8000", 50);
		const t3 = performance.now();
		const verdict = verifyAuditLog(root, "large-8000");
		const t4 = performance.now();
		expect(last50).toHaveLength(50);
		expect(last50[0]?.tool).toBe("tool-7951");
		expect(last50[49]?.tool).toBe("continued");
		expect(verdict).toEqual({ ok: true, total: 8001, chained: 8001 });
		console.info(
			`GEN-010 8000 records: write=${(t1 - t0).toFixed(1)}ms resume=${(t2 - t1).toFixed(1)}ms tail50=${(t3 - t2).toFixed(1)}ms verify=${(t4 - t3).toFixed(1)}ms size=${(readFileSync(log.path).byteLength / 1048576).toFixed(2)}MiB`,
		);
	});
});
