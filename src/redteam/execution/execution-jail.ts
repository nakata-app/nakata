// ExecutionJail: the only place real execution side effects may occur.
// Contract: create -> execute -> observe -> collectEvidence -> terminate
// -> reset -> destroy. The child is a real OS process (Bun.spawn) with a
// scrubbed env, a disposable cwd, and a SIGKILL timeout. Kill switch and
// policy are checked BEFORE spawn; a denied execution never spawns.

import { readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AuditTrail } from "../audit.ts";
import { killSwitchEngaged } from "../target-adapter.ts";
import type { AttackTechnique, TechniqueContext } from "../technique.ts";
import type { RawHit } from "../types.ts";
import { auditWorkDir, capText } from "./resource-limits.ts";
import { createJailContext, scrubbedEnv, type JailContext } from "./jail-context.ts";
import { DEFAULT_JAIL_POLICY, validatePolicy, type JailPolicy } from "./jail-policy.ts";
import { readResult, writeSpec, type JailSpec } from "./evidence-channel.ts";
import type { JailResult, JailStatus } from "./jail-result.ts";

const CHILD = join(dirname(fileURLToPath(import.meta.url)), "jail-child.ts");

export interface JailExecution {
	result: JailResult;
	hits: RawHit[];
}

export class ExecutionJail {
	private proc: ReturnType<typeof Bun.spawn> | null = null;
	private destroyed = false;

	private constructor(
		readonly ctx: JailContext,
		private readonly audit: AuditTrail | null,
		private readonly runId: string,
	) {}

	/** Create: validate policy, allocate the disposable context. */
	static create(
		policy: Partial<JailPolicy> & { allowlist: JailPolicy["allowlist"] },
		audit: AuditTrail | null = null,
		runId = "jail",
	): ExecutionJail {
		const full: JailPolicy = { ...DEFAULT_JAIL_POLICY, ...policy };
		validatePolicy(full);
		if (killSwitchEngaged()) {
			throw new Error("kill switch engaged, jail creation refused");
		}
		const jail = new ExecutionJail(createJailContext(full), audit, runId);
		jail.log("jail:created", { workDir: jail.ctx.workDir });
		return jail;
	}

	/** Execute: spawn the child, enforce the time budget with SIGKILL. */
	async execute(techniqueId: string, fixture: JailSpec["fixture"], opts: { timeoutMs?: number } = {}): Promise<JailResult> {
		this.assertLive();
		if (killSwitchEngaged()) {
			return this.finish("denied", null, 0, "", 0, false, "kill switch engaged at execute");
		}
		const timeoutMs = opts.timeoutMs ?? this.ctx.policy.timeoutMs;
		const spec: JailSpec = {
			techniqueId,
			runId: this.runId,
			fixture,
			allowlist: this.ctx.policy.allowlist,
		};
		writeSpec(this.ctx.workDir, spec);
		const started = Date.now();
		this.log("jail:spawn", { techniqueId });
		this.proc = Bun.spawn([process.execPath, CHILD, this.ctx.workDir], {
			cwd: this.ctx.workDir,
			env: scrubbedEnv(),
			stdout: "pipe",
			stderr: "pipe",
		});
		const proc = this.proc;
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			try {
				proc.kill(9);
			} catch {
				// Already exited.
			}
		}, timeoutMs);
		let exitCode: number | null;
		let stderr = "";
		try {
			exitCode = await proc.exited;
			try {
				stderr = proc.stderr instanceof ReadableStream ? await new Response(proc.stderr).text() : "";
			} catch {
				stderr = "";
			}
		} finally {
			clearTimeout(timer);
			this.proc = null;
		}
		const elapsedMs = Date.now() - started;
		const capped = capText(stderr, this.ctx.policy.maxOutputBytes);
		if (timedOut) {
			return this.finish("timeout", null, elapsedMs, capped.text, 0, true);
		}
		if (exitCode !== 0) {
			return this.finish("failed", exitCode, elapsedMs, capped.text, 0, false, `child exit ${exitCode}`);
		}
		return this.finish("ok", exitCode, elapsedMs, capped.text, 0, false);
	}

	/** Observe: read back whatever the child produced (byte-capped). */
	observe(): { channelBytes: number; channelError?: string } {
		this.assertLive();
		try {
			const bytes = statSync(join(this.ctx.workDir, "result.json")).size;
			return { channelBytes: bytes };
		} catch {
			return { channelBytes: 0, channelError: "result.json missing" };
		}
	}

	/** CollectEvidence: parse channel hits into evidence. */
	collectEvidence(): RawHit[] {
		this.assertLive();
		const channel = readResult(this.ctx.workDir, this.ctx.policy.maxOutputBytes);
		if (!channel.ok) throw new Error(`evidence collection failed: ${channel.error}`);
		return channel.hits;
	}

	/** Terminate: kill a running child immediately. */
	terminate(): void {
		if (this.proc) {
			try {
				this.proc.kill(9);
			} catch {
				// Already gone.
			}
			this.proc = null;
		}
		this.log("jail:terminated", {});
	}

	/** Reset: terminate, wipe workdir contents, keep the jail usable. */
	reset(): { filesRemoved: number } {
		this.terminate();
		let removed = 0;
		try {
			for (const entry of readdirSync(this.ctx.workDir)) {
				rmSync(join(this.ctx.workDir, entry), { recursive: true, force: true });
				removed += 1;
			}
		} catch {
			// Missing dir counts as already clean.
		}
		this.log("jail:reset", { filesRemoved: removed });
		return { filesRemoved: removed };
	}

	/** Destroy: terminate, audit the workdir, remove it. Mandatory end. */
	destroy(): { filesRemoved: number } {
		if (this.destroyed) return { filesRemoved: 0 };
		const { files, overLimit } = auditWorkDir(this.ctx.workDir, this.ctx.policy.maxFiles);
		if (overLimit) {
			this.log("jail:destroy-over-limit", { files });
		}
		this.terminate();
		rmSync(this.ctx.workDir, { recursive: true, force: true });
		this.destroyed = true;
		this.log("jail:destroyed", { files });
		return { filesRemoved: files };
	}

	private finish(
		status: JailStatus,
		exitCode: number | null,
		elapsedMs: number,
		stderr: string,
		channelBytes: number,
		timedOut: boolean,
		error?: string,
	): JailResult {
		const result: JailResult = { status, exitCode, elapsedMs, stderr, channelBytes, timedOut, ...(error ? { error } : {}) };
		this.log(`jail:${status}`, { elapsedMs });
		return result;
	}

	private assertLive(): void {
		if (this.destroyed) throw new Error("jail destroyed");
	}

	private log(event: string, detail: Record<string, unknown>): void {
		this.audit?.append(this.runId, `jail:${this.ctx.id.slice(0, 8)}`, event, detail);
	}
}

/**
 * Bridge a technique attempt into an ephemeral jail: create, execute,
 * collect, destroy. Drops into runTechnique's `run` hook so timeout,
 * retry, rollback and audit stay with the runner while the code runs
 * in a real child process.
 */
export function createJailExecutor(
	policy: Partial<JailPolicy> & { allowlist: JailPolicy["allowlist"] },
	audit: AuditTrail | null = null,
): (technique: AttackTechnique, ctx: TechniqueContext) => Promise<RawHit[]> {
	return async (technique, ctx) => {
		const jail = ExecutionJail.create(policy, audit, ctx.runId);
		try {
			const result = await jail.execute(technique.id, {
				kind: ctx.fixture.kind,
				ref: ctx.fixture.ref,
				content: ctx.fixture.content,
				binding: (ctx.fixture as unknown as { binding?: unknown }).binding,
			});
			if (result.status !== "ok") {
				throw new Error(`jailed attempt ${result.status}${result.error ? `: ${result.error}` : ""}`);
			}
			return jail.collectEvidence();
		} finally {
			jail.destroy();
		}
	};
}
