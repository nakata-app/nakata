import { existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isValidSessionId } from "../session/store.ts";
import { atomicWriteFile } from "../utils/atomic-write.ts";
import { resolveNakataStateDir } from "../utils/nakata-state-dir.ts";
import type { StopReason } from "./auto-resume.ts";

export type CheckpointStatus = "scheduled" | "completed" | "aborted" | "stopped";

export interface Checkpoint {
	sessionId: string;
	status: CheckpointStatus;
	createdAt: string;
	updatedAt: string;
	totalTurns: number;
	currentRunTurns: number;
	stopReason: StopReason;
	summary: string;
	pendingWork?: string;
	nextRunAt?: string;
	delaySeconds?: number;
	reason?: string;
}

function checkpointDir(cwd: string): string {
	return join(resolveNakataStateDir(cwd), "checkpoints");
}

function assertCheckpointSessionId(sessionId: string): void {
	if (!isValidSessionId(sessionId)) throw new Error("invalid checkpoint session id");
}

function assertCheckpointPathsSafe(cwd: string, path: string): void {
	for (const candidate of [resolveNakataStateDir(cwd), checkpointDir(cwd), path]) {
		if (existsSync(candidate) && lstatSync(candidate).isSymbolicLink()) {
			throw new Error(`checkpoint store refuses symlink: ${candidate}`);
		}
	}
}

export function checkpointPath(cwd: string, sessionId: string): string {
	assertCheckpointSessionId(sessionId);
	return join(checkpointDir(cwd), `${sessionId}.json`);
}

export function readCheckpoint(cwd: string, sessionId: string): Checkpoint | null {
	try {
		const path = checkpointPath(cwd, sessionId);
		assertCheckpointPathsSafe(cwd, path);
		const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? parsed as Checkpoint
			: null;
	} catch {
		return null;
	}
}

export function writeCheckpoint(cwd: string, checkpoint: Checkpoint): string {
	const path = checkpointPath(cwd, checkpoint.sessionId);
	const dir = checkpointDir(cwd);
	assertCheckpointPathsSafe(cwd, path);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	assertCheckpointPathsSafe(cwd, path);
	atomicWriteFile(path, `${JSON.stringify(checkpoint, null, 2)}\n`);
	return path;
}

export function markCheckpoint(
	cwd: string,
	sessionId: string,
	status: CheckpointStatus,
	patch: Partial<Omit<Checkpoint, "sessionId" | "status">> = {},
): string {
	const now = new Date().toISOString();
	const prior = readCheckpoint(cwd, sessionId);
	return writeCheckpoint(cwd, {
		createdAt: prior?.createdAt ?? now,
		updatedAt: now,
		totalTurns: prior?.totalTurns ?? 0,
		currentRunTurns: 0,
		stopReason: prior?.stopReason ?? { kind: "done" },
		summary: prior?.summary ?? "",
		...patch,
		sessionId,
		status,
	});
}
