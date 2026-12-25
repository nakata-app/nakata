// M2.2 — bounded evidence packet: deterministic, byte-bounded, secret-safe.

import { beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdvisorContext } from "./context.ts";
import { buildEvidencePacket, isSensitivePath } from "./evidence-packet.ts";
import { AdvisorStore } from "./store.ts";
import { VERDICT_CLOSE, VERDICT_OPEN } from "./verdict-schema.ts";

const ROOT = mkdtempSync(join(tmpdir(), "advisor-packet-"));
const CP = "cp-pkt-0001";
let ctx: AdvisorContext;

beforeAll(() => {
	spawnSync("git", ["init", "-q"], { cwd: ROOT });
	spawnSync("git", ["config", "user.email", "t@t"], { cwd: ROOT });
	spawnSync("git", ["config", "user.name", "t"], { cwd: ROOT });
	writeFileSync(join(ROOT, "svc.ts"), "export const rate = 1;\n");
	writeFileSync(join(ROOT, ".env"), "SECRET=old\n");
	spawnSync("git", ["add", "-A"], { cwd: ROOT });
	spawnSync("git", ["commit", "-qm", "base"], { cwd: ROOT });
	// worker changes: a real source change + a secret change (must be redacted)
	writeFileSync(join(ROOT, "svc.ts"), "export const rate = 2; // bumped\n");
	writeFileSync(join(ROOT, ".env"), "SECRET=NEWLEAKEDVALUE\n");

	const store = new AdvisorStore({ root: ROOT });
	store.createCheckpoint({
		id: CP,
		taskId: "t1",
		createdAt: "2026-08-16T00:00:00.000Z",
		goal: "bump rate to 2",
		reason: "final_audit",
		workerSummary: "changed rate; also touched .env",
		changedFiles: ["svc.ts", ".env"],
		tests: { passed: 3, failed: 0, summary: "all green" },
	});
	ctx = new AdvisorContext({ root: ROOT, store });
});

describe("isSensitivePath", () => {
	test("flags secrets/keys/git internals; allows normal source", () => {
		for (const p of [".env", "config/.env.local", "id_rsa", "server.pem", "secrets/db.txt", ".git/config", ".ssh/known_hosts"]) {
			expect(isSensitivePath(p)).toBe(true);
		}
		for (const p of ["src/svc.ts", "README.md", "package.json"]) {
			expect(isSensitivePath(p)).toBe(false);
		}
	});
});

describe("buildEvidencePacket", () => {
	test("untrusted framing + checkpoint fields + verdict protocol present", () => {
		const p = buildEvidencePacket(ctx, CP);
		expect(p.text).toContain("UNTRUSTED");
		expect(p.text).toContain("INDEPENDENT engineering advisor");
		expect(p.text).toContain(`checkpointId: ${CP}`);
		expect(p.text).toContain("goal: bump rate to 2");
		expect(p.text).toContain("workerClaim: changed rate");
		expect(p.text).toContain("tests: passed=3 failed=0");
		expect(p.text).toContain(VERDICT_OPEN);
		expect(p.text).toContain(VERDICT_CLOSE);
	});

	test("includes the REAL diff of the source file", () => {
		const p = buildEvidencePacket(ctx, CP);
		expect(p.text).toContain("export const rate = 2");
	});

	test("SECRET: never leaks .env content; redacts its diff; excludes its excerpt", () => {
		const p = buildEvidencePacket(ctx, CP);
		expect(p.text).not.toContain("NEWLEAKEDVALUE"); // secret value never present
		expect(p.text).toContain("redacted: sensitive path"); // diff body withheld
		expect(p.excludedSensitive).toContain(".env");
		expect(p.includedFiles).not.toContain(".env");
		expect(p.includedFiles).toContain("svc.ts");
	});

	test("DETERMINISTIC: same inputs → byte-identical packet", () => {
		const a = buildEvidencePacket(ctx, CP);
		const b = buildEvidencePacket(ctx, CP);
		expect(a.text).toBe(b.text);
		expect(a.bytes).toBe(b.bytes);
	});

	test("BOUNDED: total byte budget enforced with an explicit truncation marker", () => {
		const p = buildEvidencePacket(ctx, CP, { totalBytes: 400 });
		expect(p.bytes).toBeLessThanOrEqual(460); // budget + marker overhead
		expect(p.truncated).toBe(true);
		expect(p.text).toContain("truncated");
	});

	test("per-file + diff budgets truncate large content, never drop silently", () => {
		const p = buildEvidencePacket(ctx, CP, { diffBytes: 20, perFileBytes: 10 });
		expect(p.text).toContain("truncated");
	});

	test("unknown checkpoint → explicit not-found, no crash", () => {
		const p = buildEvidencePacket(ctx, "nope");
		expect(p.text).toContain("not found");
		expect(p.bytes).toBe(Buffer.byteLength(p.text, "utf8"));
	});
});
