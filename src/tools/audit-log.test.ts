import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createAuditLog,
	verifyAuditLog,
	type AuditEntry,
} from "./audit-log.ts";

const dirs: string[] = [];
function freshDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "svelka-audit-"));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	// Nothing persistent to clean; tmpdirs are OS-managed.
});

describe("audit log hash chain", () => {
	test("every entry is signed and the chain verifies", () => {
		const cwd = freshDir();
		const log = createAuditLog(cwd, "sess1");
		log.record({ tool: "Read", input: "{}", result: "ok", error: false, ms: 1 });
		log.record({ tool: "Edit", input: "{\"p\":\"a.ts\"}", result: "written", error: false, ms: 3 });
		log.record({ tool: "Bash", input: "\"ls\"", result: "", error: true, ms: 12 });

		const raw = readFileSync(join(cwd, ".svelka", "audit", "sess1.jsonl"), "utf8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as AuditEntry);
		expect(raw.length).toBe(3);
		expect(raw[0]!.prevHash).toBe("0".repeat(64));
		expect(raw[1]!.prevHash).toBe(raw[0]!.hash);
		expect(raw[2]!.prevHash).toBe(raw[1]!.hash);

		const verdict = verifyAuditLog(cwd, "sess1");
		expect(verdict.ok).toBe(true);
		expect(verdict.total).toBe(3);
		expect(verdict.chained).toBe(3);
	});

	test("tampering with a field breaks the chain at that line", () => {
		const cwd = freshDir();
		const path = join(cwd, ".svelka", "audit", "sess2.jsonl");
		const log = createAuditLog(cwd, "sess2");
		log.record({ tool: "Read", input: "{}", result: "ok", error: false, ms: 1 });
		log.record({ tool: "Write", input: "{\"p\":\"x\"}", result: "ok", error: false, ms: 2 });

		// Mutate a signed field of line 1 (hidden edit of history).
		const lines = readFileSync(path, "utf8").trim().split("\n");
		const first = JSON.parse(lines[0]!) as AuditEntry;
		first.result = "TAMPERED";
		lines[0] = JSON.stringify(first);
		writeFileSync(path, lines.join("\n") + "\n", "utf8");

		const verdict = verifyAuditLog(cwd, "sess2");
		expect(verdict.ok).toBe(false);
		expect(verdict.brokenAt).toBe(1);
	});

	test("deleting a middle line breaks the link at the successor", () => {
		const cwd = freshDir();
		const path = join(cwd, ".svelka", "audit", "sess3.jsonl");
		const log = createAuditLog(cwd, "sess3");
		log.record({ tool: "A", input: "1", result: "", error: false, ms: 1 });
		log.record({ tool: "B", input: "2", result: "", error: false, ms: 1 });
		log.record({ tool: "C", input: "3", result: "", error: false, ms: 1 });

		const lines = readFileSync(path, "utf8").trim().split("\n");
		lines.splice(1, 1); // drop B
		writeFileSync(path, lines.join("\n") + "\n", "utf8");

		const verdict = verifyAuditLog(cwd, "sess3");
		expect(verdict.ok).toBe(false);
		expect(verdict.brokenAt).toBe(2); // C's prevHash no longer matches
	});

	test("legacy unsigned-only file reports ok with chained=0", () => {
		const cwd = freshDir();
		const path = join(cwd, ".svelka", "audit", "old.jsonl");
		mkdirSync(join(cwd, ".svelka", "audit"), { recursive: true });
		writeFileSync(
			path,
			JSON.stringify({ ts: "t", tool: "R", input: "", result: "", error: false, ms: 0 }) + "\n",
			"utf8",
		);
		const verdict = verifyAuditLog(cwd, "old");
		expect(verdict.ok).toBe(true);
		expect(verdict.chained).toBe(0);
		expect(verdict.total).toBe(1);
	});

	test("continuation resumes the chain from the stored tail hash", () => {
		const cwd = freshDir();
		const first = createAuditLog(cwd, "cont");
		first.record({ tool: "A", input: "", result: "", error: false, ms: 1 });
		// Simulate a later createAuditLog on the same file (session continuation).
		const second = createAuditLog(cwd, "cont");
		second.record({ tool: "B", input: "", result: "", error: false, ms: 1 });

		const verdict = verifyAuditLog(cwd, "cont");
		expect(verdict.ok).toBe(true);
		expect(verdict.chained).toBe(2);
	});
});

// (write helpers come from the node:fs import above)

describe("audit log write failures", () => {
	test("a failed append does not advance the chain", () => {
		const cwd = freshDir();
		const log = createAuditLog(cwd, "sess-fail");
		log.record({ tool: "Read", input: "{}", result: "ok", error: false, ms: 1 });
		const file = join(cwd, ".svelka", "audit", "sess-fail.jsonl");
		chmodSync(file, 0o444);
		try {
			// Best-effort: the failed write is swallowed, the run goes on.
			log.record({ tool: "Edit", input: "{}", result: "never written", error: false, ms: 2 });
		} finally {
			chmodSync(file, 0o644);
		}
		log.record({ tool: "Bash", input: "{}", result: "ok", error: false, ms: 3 });
		const result = verifyAuditLog(cwd, "sess-fail");
		expect(result.total).toBe(2);
		expect(result.ok).toBe(true);
	});
});
