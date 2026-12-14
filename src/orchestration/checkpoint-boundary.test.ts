import { expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	markCheckpoint,
	readCheckpoint,
	writeCheckpoint,
	type Checkpoint,
} from "./checkpoint.ts";

const VALID_SESSION_ID = "123e4567-e89b-42d3-a456-426614174000";

function checkpoint(sessionId: string): Checkpoint {
	const now = "2026-09-16T00:00:00.000Z";
	return {
		sessionId,
		status: "scheduled",
		createdAt: now,
		updatedAt: now,
		totalTurns: 0,
		currentRunTurns: 0,
		stopReason: { kind: "done" },
		summary: "",
	};
}

test("checkpoint persistence rejects path-like session ids", () => {
	const root = mkdtempSync(join(tmpdir(), "checkpoint-boundary-"));
	const cwd = join(root, "project");
	const outside = join(root, "escape.json");
	try {
		mkdirSync(cwd, { recursive: true });
		const sentinel = `${JSON.stringify(checkpoint(VALID_SESSION_ID))}\n`;
		writeFileSync(outside, sentinel, "utf8");

		expect(readCheckpoint(cwd, "../../../escape")).toBeNull();
		expect(() => writeCheckpoint(cwd, checkpoint("../../../escape"))).toThrow(
			"invalid checkpoint session id",
		);
		expect(readFileSync(outside, "utf8")).toBe(sentinel);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("checkpoint persistence refuses a symlinked store directory", () => {
	const root = mkdtempSync(join(tmpdir(), "checkpoint-symlink-"));
	const cwd = join(root, "project");
	const outside = join(root, "outside");
	try {
		mkdirSync(join(cwd, ".svelka"), { recursive: true });
		mkdirSync(outside, { recursive: true });
		symlinkSync(outside, join(cwd, ".svelka", "checkpoints"), "dir");
		const outsideCheckpoint = join(outside, `${VALID_SESSION_ID}.json`);
		const sentinel = `${JSON.stringify(checkpoint(VALID_SESSION_ID))}\n`;
		writeFileSync(outsideCheckpoint, sentinel, "utf8");

		expect(readCheckpoint(cwd, VALID_SESSION_ID)).toBeNull();
		expect(() => writeCheckpoint(cwd, checkpoint(VALID_SESSION_ID))).toThrow(
			"checkpoint store refuses symlink",
		);
		expect(readFileSync(outsideCheckpoint, "utf8")).toBe(sentinel);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("markCheckpoint keeps its session identity and status authoritative", () => {
	const root = mkdtempSync(join(tmpdir(), "checkpoint-identity-"));
	const cwd = join(root, "project");
	try {
		mkdirSync(cwd, { recursive: true });
		const forgedPatch = {
			sessionId: "../../../escape",
			status: "completed",
			summary: "preserved patch field",
		} as unknown as Parameters<typeof markCheckpoint>[3];

		markCheckpoint(cwd, VALID_SESSION_ID, "stopped", forgedPatch);
		const stored = readCheckpoint(cwd, VALID_SESSION_ID);
		expect(stored?.sessionId).toBe(VALID_SESSION_ID);
		expect(stored?.status).toBe("stopped");
		expect(stored?.summary).toBe("preserved patch field");
		expect(() => readFileSync(join(root, "escape.json"), "utf8")).toThrow();
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
