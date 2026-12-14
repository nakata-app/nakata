// Type-safe JSON-RPC 2.0 client for the long-lived Go `nakata-execution-guard serve` process.
// Runs ONE persistent child process over stdin/stdout NDJSON (never per-tool-call spawning)
// and enforces strict fail-closed semantics if the process disconnects, crashes, or emits invalid JSON-RPC.

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import type {
	ExecutionGuardPolicy,
	GuardActionType,
	GuardCompletionDecision,
	GuardTaskState,
	GuardVerificationSpec,
} from "./execution-guard.ts";

export interface PlatformIsolationReport {
	os: string;
	arch: string;
	mechanism: string;
	os_isolation_supported: boolean;
	active: boolean;
	guarantee_note: string;
}

export interface GuardInitParams {
	workspace_root: string;
	guard_dir: string;
	goal: string;
	task_id?: string;
	policy?: ExecutionGuardPolicy;
}

export interface GuardInitResult {
	ok: boolean;
	task_id: string;
	guard_dir: string;
	state: GuardTaskState;
	snapshot_hash: string;
	platform: PlatformIsolationReport;
}

export interface GuardCheckToolResult {
	allowed: boolean;
	reason: string;
}

export interface GuardToolExecutionPayload {
	tool_call_id: string;
	tool_name: string;
	action_type: GuardActionType;
	input_json: Record<string, unknown>;
	output_text: string;
	duration_ms: number;
	exit_code?: number;
	is_error: boolean;
	artifact_references?: string[];
}

export interface GuardEvidenceRecord {
	evidence_id: string;
	task_id: string;
	tool_call_id: string;
	action_type: GuardActionType;
	execution_timestamp: string;
	execution_duration_ms: number;
	execution_status: string;
	exit_code?: number;
	input_hash: string;
	output_hash: string;
	workspace_snapshot_hash: string;
	verification_result: string;
	verification_source: string;
	error_details?: string | null;
	artifact_references: string[];
	runtime_issued: boolean;
	record_hmac: string;
}

export interface GuardVerificationRecord {
	check_id: string;
	kind: string;
	required: boolean;
	status: string;
	label: string;
	source: string;
	task_id: string;
	workspace_snapshot_hash: string;
	timestamp: string;
	duration_ms: number;
	detail: string;
	cached: boolean;
	affected_paths: string[];
	invalidated_reason?: string | null;
}

export interface GuardAuditVerifyResult {
	valid: boolean;
	entries?: number;
	error?: string;
}

export class GuardClientError extends Error {
	readonly code?: number;
	constructor(message: string, code?: number) {
		super(message);
		this.name = "GuardClientError";
		this.code = code;
	}
}

interface PendingRequest {
	resolve: (value: unknown) => void;
	reject: (reason: Error) => void;
	timer: ReturnType<typeof setTimeout>;
}

interface RawRPCResponse {
	jsonrpc?: unknown;
	id?: unknown;
	result?: unknown;
	error?: { code?: number; message?: string };
}

export class GuardClient {
	readonly binaryPath: string;
	private child: ChildProcessWithoutNullStreams;
	private nextId = 1;
	private stdoutBuf = "";
	private stderrTail = "";
	private closedReason: string | null = null;
	private readonly pending = new Map<number, PendingRequest>();

	private constructor(binaryPath: string, child: ChildProcessWithoutNullStreams) {
		this.binaryPath = binaryPath;
		this.child = child;
		this.attachListeners();
	}

	static start(binaryPath: string): GuardClient {
		const child = spawn(binaryPath, ["serve"], {
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
		});
		if (!child.pid) {
			throw new GuardClientError(`Failed to spawn Execution Guard server at ${binaryPath}`);
		}
		return new GuardClient(binaryPath, child);
	}

	get pid(): number | undefined {
		return this.child.pid;
	}

	get isAlive(): boolean {
		return this.closedReason === null && this.child.exitCode === null && !this.child.killed;
	}

	private failAllPending(reason: string): void {
		if (this.closedReason === null) {
			this.closedReason = reason;
		}
		for (const [id, entry] of this.pending.entries()) {
			clearTimeout(entry.timer);
			this.pending.delete(id);
			entry.reject(new GuardClientError(reason));
		}
	}

	private attachListeners(): void {
		this.child.stdout.setEncoding("utf8");
		this.child.stderr.setEncoding("utf8");

		this.child.stderr.on("data", (chunk: string) => {
			this.stderrTail = (this.stderrTail + chunk).slice(-2048);
		});

		this.child.stdout.on("data", (chunk: string) => {
			this.stdoutBuf += chunk;
			while (true) {
				const nl = this.stdoutBuf.indexOf("\n");
				if (nl === -1) break;
				const line = this.stdoutBuf.slice(0, nl).trim();
				this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
				if (!line) continue;
				this.handleResponseLine(line);
			}
		});

		this.child.stdin.on("error", (err) => {
			this.failAllPending(`Execution Guard stdin error (fail-closed): ${err.message}`);
		});

		this.child.on("error", (err) => {
			this.failAllPending(`Execution Guard process error (fail-closed): ${err.message}`);
		});

		this.child.on("exit", (code, signal) => {
			const extra = this.stderrTail.trim() ? ` (${this.stderrTail.trim()})` : "";
			this.failAllPending(
				`Execution Guard process exited unexpectedly (code=${code}, signal=${signal})${extra}`,
			);
		});
	}

	private handleResponseLine(line: string): void {
		let msg: RawRPCResponse;
		try {
			msg = JSON.parse(line) as RawRPCResponse;
		} catch {
			// Invalid/corrupted output from Guard violates trust boundary -> fail closed immediately.
			this.failAllPending(`Invalid JSON from Execution Guard stdout (fail-closed): ${line.slice(0, 120)}`);
			this.forceKill();
			return;
		}
		if (msg.jsonrpc !== "2.0" || typeof msg.id !== "number") {
			this.failAllPending("Protocol violation: non-JSON-RPC 2.0 frame received from Execution Guard");
			this.forceKill();
			return;
		}
		const entry = this.pending.get(msg.id);
		if (!entry) return;
		clearTimeout(entry.timer);
		this.pending.delete(msg.id);

		if (msg.error) {
			entry.reject(
				new GuardClientError(
					msg.error.message ?? "Execution Guard RPC error",
					typeof msg.error.code === "number" ? msg.error.code : -32000,
				),
			);
			return;
		}
		entry.resolve(msg.result);
	}

	call<TResult>(method: string, params: unknown, timeoutMs = 30_000): Promise<TResult> {
		if (!this.isAlive) {
			return Promise.reject(
				new GuardClientError(this.closedReason ?? "Execution Guard connection is closed (fail-closed)"),
			);
		}
		const id = this.nextId++;
		const frame = `${JSON.stringify({ jsonrpc: "2.0", id, method, params: params ?? {} })}\n`;
		return new Promise<TResult>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new GuardClientError(`Execution Guard RPC timeout (${method}, ${timeoutMs}ms)`));
			}, timeoutMs);

			this.pending.set(id, {
				resolve: (v) => resolve(v as TResult),
				reject,
				timer,
			});

			try {
				this.child.stdin.write(frame, "utf8", (err) => {
					if (err) {
						const entry = this.pending.get(id);
						if (entry) {
							clearTimeout(entry.timer);
							this.pending.delete(id);
							entry.reject(new GuardClientError(`Execution Guard stdin write failed: ${err.message}`));
						}
					}
				});
			} catch (err) {
				clearTimeout(timer);
				this.pending.delete(id);
				reject(
					new GuardClientError(
						`Execution Guard write exception: ${err instanceof Error ? err.message : String(err)}`,
					),
				);
			}
		});
	}

	init(params: GuardInitParams): Promise<GuardInitResult> {
		return this.call<GuardInitResult>("guard/init", params, 20_000);
	}

	checkTool(guardDir: string, toolName: string, input: Record<string, unknown>): Promise<GuardCheckToolResult> {
		return this.call<GuardCheckToolResult>(
			"guard/checkTool",
			{ guard_dir: guardDir, tool_name: toolName, input },
			10_000,
		);
	}

	execTool(params: {
		guard_dir: string;
		tool_call_id: string;
		program: string;
		args: string[];
		action_type: GuardActionType;
		timeout_ms?: number;
	}): Promise<GuardEvidenceRecord> {
		return this.call<GuardEvidenceRecord>(
			"guard/execTool",
			params,
			Math.max(15_000, (params.timeout_ms ?? 60_000) + 5_000),
		);
	}

	recordTool(guardDir: string, execution: GuardToolExecutionPayload): Promise<GuardEvidenceRecord> {
		return this.call<GuardEvidenceRecord>(
			"guard/recordTool",
			{ guard_dir: guardDir, execution },
			20_000,
		);
	}

	rejectEvidenceClaim(guardDir: string, claim: unknown): Promise<{ rejected: boolean }> {
		return this.call<{ rejected: boolean }>(
			"guard/rejectEvidenceClaim",
			{ guard_dir: guardDir, claim },
			10_000,
		);
	}

	verify(guardDir: string, specs: GuardVerificationSpec[]): Promise<GuardVerificationRecord[]> {
		return this.call<GuardVerificationRecord[]>(
			"guard/verify",
			{ guard_dir: guardDir, specs },
			120_000,
		);
	}

	complete(guardDir: string, modelText: string): Promise<GuardCompletionDecision> {
		return this.call<GuardCompletionDecision>(
			"guard/complete",
			{ guard_dir: guardDir, model_text: modelText },
			125_000,
		);
	}

	status(guardDir: string): Promise<Record<string, unknown>> {
		return this.call<Record<string, unknown>>("guard/status", { guard_dir: guardDir }, 10_000);
	}

	verifyAudit(guardDir: string): Promise<GuardAuditVerifyResult> {
		return this.call<GuardAuditVerifyResult>("guard/verifyAudit", { guard_dir: guardDir }, 10_000);
	}

	sanitizeOutput(text: string): Promise<{ sanitized: string }> {
		return this.call<{ sanitized: string }>("guard/sanitizeOutput", { text }, 5_000);
	}

	platformInfo(): Promise<PlatformIsolationReport> {
		return this.call<PlatformIsolationReport>("guard/platformInfo", {}, 5_000);
	}

	async shutdown(): Promise<void> {
		if (!this.isAlive) {
			this.forceKill();
			return;
		}
		try {
			await this.call<{ ok: boolean }>("guard/shutdown", {}, 1_500);
		} catch {
			/* force kill below */
		}
		this.forceKill();
	}

	forceKill(): void {
		this.failAllPending("Execution Guard client disposed");
		try {
			this.child.stdin.destroy();
			this.child.stdout.destroy();
			this.child.stderr.destroy();
			if (this.child.exitCode === null && !this.child.killed) {
				this.child.kill("SIGKILL");
			}
		} catch {
			/* best effort */
		}
	}
}
