// Auto-resume tail of a headless run: classify why the run stopped, write the
// checkpoint, and either schedule the next run or clear the scheduler. Split
// out of headless main(); returns the exit code main() should use.
import type { compactAndPersist as CompactAndPersistFn } from "../agent/query.ts";
import {
	DEFAULT_AUTO_RESUME_CONFIG,
	classifyHeadlessStop,
	shouldAutoResume,
	type StopReason,
} from "../orchestration/auto-resume.ts";
import {
	deleteAutoResume,
	scheduleAutoResume,
} from "../orchestration/auto-resume-scheduler.ts";
import {
	markCheckpoint,
	readCheckpoint,
	writeCheckpoint,
	type Checkpoint,
} from "../orchestration/checkpoint.ts";
import { readSessionWindow } from "../session/store.ts";
import type { SessionHandle } from "../session/types.ts";
import type { ConversationMessage } from "../types/core.ts";

export function resumeMaxMessages(): number {
	const configured = Number.parseInt(
		process.env.SVELKA_RESUME_MAX_MESSAGES ?? "1200",
		10,
	);
	return Number.isFinite(configured) && configured > 0 ? configured : 1200;
}

export interface AutoResumeTailInput {
	ctx: { cwd: string };
	ac: { signal: AbortSignal };
	session: SessionHandle;
	exitCode: number;
	streamResult: { stopReason?: string; error?: string } | null;
	runMaxTurns: number | undefined;
	maxTurnsOverride: number | undefined;
	maxMsOverride: number | undefined;
	currentRunTurns: number;
	provider: Parameters<typeof CompactAndPersistFn>[1];
	providerConfig: { model: string };
}

export async function finishAutoResume(input: AutoResumeTailInput): Promise<number> {
	const {
		ctx, ac, session, streamResult, runMaxTurns, maxTurnsOverride,
		maxMsOverride, currentRunTurns, provider, providerConfig,
	} = input;
	let exitCode = input.exitCode;
	const priorCheckpoint = readCheckpoint(ctx.cwd, session.id);
	const stop: StopReason = classifyHeadlessStop({
		exitCode,
		stopReason: streamResult?.stopReason,
		error: streamResult?.error,
		maxTurns: runMaxTurns,
		maxMs: maxMsOverride,
		interrupted: ac.signal.aborted,
		providerAttempt:
			priorCheckpoint?.stopReason.kind === "provider_error"
				? priorCheckpoint.stopReason.attempt + 1
				: 1,
	});
	const totalTurns =
		(priorCheckpoint?.totalTurns ?? 0) +
		currentRunTurns;
	const decision = shouldAutoResume(
		stop,
		DEFAULT_AUTO_RESUME_CONFIG,
		totalTurns,
	);
	const now = new Date();
	const baseCheckpoint: Checkpoint = {
		sessionId: session.id,
		status:
			decision.action === "resume"
				? "scheduled"
				: decision.action === "stop"
					? stop.kind === "user_interrupt" ? "stopped" : "completed"
					: "aborted",
		createdAt: priorCheckpoint?.createdAt ?? now.toISOString(),
		updatedAt: now.toISOString(),
		totalTurns,
		currentRunTurns,
		stopReason: stop,
		summary: `Auto-resume checkpoint for ${session.id}. Stop reason: ${stop.kind}.`,
	};
	if (decision.action === "resume") {
		try {
			const compactWindow = readSessionWindow(
				session.id,
				ctx.cwd,
				undefined,
				resumeMaxMessages(),
			);
			// A failed/rate-limited provider must not receive another model call
			// just to save progress. The session transcript is already persisted.
			if (!compactWindow.truncated && stop.kind !== "provider_error") {
				const { compactAndPersist } = await import("../agent/query.ts");
				await compactAndPersist(
					compactWindow.messages as ConversationMessage[],
					provider,
					providerConfig.model,
					session,
					{ signal: ac.signal, cwd: ctx.cwd },
				);
			}
		} catch {
			/* keep the existing persisted session; checkpoint still records the stop */
		}
		if (ac.signal.aborted) {
			deleteAutoResume(session.id);
			markCheckpoint(ctx.cwd, session.id, "stopped", {
				...baseCheckpoint, stopReason: { kind: "user_interrupt" },
			});
			process.exit(1);
		}
		const nextRunAt = new Date(
			now.getTime() + decision.delaySeconds * 1000,
		).toISOString();
		const checkpointPath = writeCheckpoint(ctx.cwd, {
			...baseCheckpoint,
			nextRunAt,
			delaySeconds: decision.delaySeconds,
		});
		const scheduled = scheduleAutoResume({
			sessionId: session.id,
			cwd: ctx.cwd,
			delaySeconds: decision.delaySeconds,
			maxTurns: maxTurnsOverride,
			maxMs: maxMsOverride,
		});
		if (scheduled.ok) {
			process.stderr.write(
				`[auto-resume] scheduled ${session.id} in ${decision.delaySeconds}s (${scheduled.path}); checkpoint ${checkpointPath}\n`,
			);
			exitCode = 0;
		} else {
			markCheckpoint(ctx.cwd, session.id, "aborted", {
				...baseCheckpoint,
				reason: scheduled.error,
			});
			process.stderr.write(
				`[auto-resume] schedule failed: ${scheduled.error}\n`,
			);
			exitCode = 1;
		}
	} else if (decision.action === "stop") {
		deleteAutoResume(session.id);
		markCheckpoint(ctx.cwd, session.id, baseCheckpoint.status, baseCheckpoint);
		process.stderr.write(
			`[auto-resume] ${baseCheckpoint.status}; scheduler cleared for ${session.id}\n`,
		);
	} else {
		deleteAutoResume(session.id);
		markCheckpoint(ctx.cwd, session.id, "aborted", {
			...baseCheckpoint,
			reason: decision.reason,
		});
		process.stderr.write(`[auto-resume] aborted: ${decision.reason}\n`);
		exitCode = 1;
	}
	return exitCode;
}
