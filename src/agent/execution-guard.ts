// TypeScript runtime bridge for the out-of-process Go `nakata-execution-guard` binary
// over a single long-lived stdin/stdout JSON-RPC 2.0 child process (`GuardClient`).
//
// Enforces "The model proposes. The runtime executes. The verifier validates. The guard decides."
// No mock/model-supplied status strings, evidence IDs, TS fallbacks, or skipped checks can satisfy completion.

import { existsSync, mkdirSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import type {
	CompletionEvidence,
	CompletionGate,
	CompletionGateContext,
	CompletionGateDecision,
} from "../evolution/types.ts";
import { GuardClient, GuardClientError, type PlatformIsolationReport } from "./guard-client.ts";
import { isTestPath } from "./test-tamper.ts";

export type GuardTaskState =
	| "PENDING"
	| "RUNNING"
	| "VERIFYING"
	| "VERIFIED"
	| "PARTIALLY_VERIFIED"
	| "UNVERIFIED"
	| "FAILED"
	| "BLOCKED"
	| "COMPLETED"
	| "CANCELLED";

export type GuardActionType =
	| "file_read"
	| "file_write"
	| "file_edit"
	| "command_exec"
	| "test_run"
	| "build_run"
	| "search"
	| "http_request"
	| "verification"
	| "other";

export type GuardVerificationSpec =
	| { kind: "file_existence"; id: string; path: string; required?: boolean }
	| { kind: "file_content"; id: string; path: string; contains?: string[]; regex?: string; required?: boolean }
	| { kind: "file_hash"; id: string; path: string; expected_sha256: string; required?: boolean }
	| {
			kind: "command_execution";
			id: string;
			program: string;
			args?: string[];
			expected_exit_code?: number;
			stdout_contains?: string[];
			timeout_ms?: number;
			required?: boolean;
	  }
	| {
			kind: "test_execution";
			id: string;
			program: string;
			args?: string[];
			min_tests_executed?: number;
			expected_test_names?: string[];
			timeout_ms?: number;
			required?: boolean;
	  }
	| {
			kind: "build";
			id: string;
			program: string;
			args?: string[];
			expected_artifacts?: string[];
			timeout_ms?: number;
			required?: boolean;
	  }
	| { kind: "git_diff"; id: string; expected_paths?: string[]; require_non_empty?: boolean; required?: boolean }
	| {
			kind: "artifact";
			id: string;
			path: string;
			min_bytes?: number;
			require_executable?: boolean;
			expected_sha256?: string;
			required?: boolean;
	  }
	| {
			kind: "http_response";
			id: string;
			url: string;
			method?: string;
			expected_status?: number;
			body_contains?: string[];
			timeout_ms?: number;
			required?: boolean;
	  };

export interface ExecutionGuardPolicy {
	policy_hash?: string;
	max_tool_calls?: number;
	max_retries?: number;
	max_duration_secs?: number;
	require_tests_for_code_mutations?: boolean;
	allow_test_file_edits?: boolean;
	allow_network_in_sandbox?: boolean;
	require_sandbox?: boolean;
	required_verifications?: GuardVerificationSpec[];
	protected_paths?: string[];
}

export interface ExecutionGuardOptions {
	binaryPath?: string;
	guardHome?: string;
	policy?: ExecutionGuardPolicy;
	/** Explicitly force CompletionGate evaluation even on zero-tool text responses. */
	enforce?: boolean;
}

export interface GuardCompletionDecision {
	task_id: string;
	approved: boolean;
	retryable: boolean;
	resulting_state: GuardTaskState;
	workspace_snapshot_hash: string;
	items: Array<{ badge: string; label: string; detail?: string | null }>;
	rejection_reasons: string[];
	verification_boundaries: string[];
	rendered_output: string;
}

const SPOOFED_CLAIM_RE =
	/(?:^\s*\[(?:VERIFIED|COMPLETED|PASS|PASSED|FAILED|BLOCKED|UNVERIFIED)\]|^\s*TASK STATUS\s*:\s*[A-Z_]+)/im;
const ANSI_ESC_RE = /\x1B(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\)|[@-Z\\-_])/g;

/** Resolve the compiled Go `nakata-execution-guard` binary from trusted host paths only. */
export function resolveExecutionGuardBinary(explicit?: string): string | null {
	if (explicit !== undefined) {
		return explicit && existsSync(explicit) ? explicit : null;
	}
	const candidates = [
		process.env.NAKATA_EXECUTION_GUARD_BIN,
		join(dirname(process.execPath), "nakata-execution-guard"),
		join(homedir(), "bin", "nakata-execution-guard"),
	];
	for (const candidate of candidates) {
		if (candidate && existsSync(candidate)) return candidate;
	}
	const sysTmp = tmpdir();
	for (const dir of (process.env.PATH ?? "").split(delimiter)) {
		if (
			!dir ||
			!isAbsolute(dir) ||
			dir.startsWith("/tmp") ||
			dir.startsWith("/private/tmp") ||
			dir.startsWith("/var/tmp") ||
			(sysTmp && dir.startsWith(sysTmp))
		) {
			continue;
		}
		const pathBin = join(dir, "nakata-execution-guard");
		if (existsSync(pathBin)) return pathBin;
	}
	return null;
}

export function getExecutionGuardProtectedPaths(guardDir?: string): string[] {
	const bin = resolveExecutionGuardBinary();
	const out = [guardDir ?? join(tmpdir(), "nakata-execution-guard")];
	if (bin) out.push(bin);
	return out;
}

/** Neutralize ANSI/VT escape attacks and spoofed official status headers in model prose. */
export function sanitizeUntrustedModelOutput(raw: string): string {
	const strippedAnsi = raw.replace(ANSI_ESC_RE, "");
	let clean = "";
	for (const ch of strippedAnsi) {
		const code = ch.charCodeAt(0);
		if (code >= 32 || ch === "\n" || ch === "\t") clean += ch;
	}
	return clean.replace(
		/^(\s*)(?:\[(VERIFIED|COMPLETED|FAILED|BLOCKED|UNVERIFIED)\]|TASK STATUS\s*:\s*([A-Z_]+))/gim,
		(_m, indent: string, badge?: string, status?: string) =>
			`${indent}[MODEL_CLAIM:${badge ?? status ?? "UNKNOWN"}]`,
	);
}

const TEST_SEGMENT_RE =
	/^(?:[A-Z_][A-Z0-9_]*=\S*\s+)*(?:(?:npx|bunx)\s+(?:--no-install\s+)?)?(?:cargo\s+test|bun\s+test|deno\s+test|go\s+test|pytest|python3?\s+-m\s+(?:pytest|unittest)|vitest|jest|mocha|ava|rspec|dotnet\s+test|mvn\s+(?:[^\n]*\s)?test|(?:\.\/)?gradlew?\s+(?:[^\n]*\s)?test|make\s+test|(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test(?::[\w:-]+)?|node\s+(?:--[a-z0-9-]+(?:=\S+)?\s+)*--test)\b/i;

const BUILD_SEGMENT_RE =
	/^(?:[A-Z_][A-Z0-9_]*=\S*\s+)*(?:(?:npx|bunx)\s+(?:--no-install\s+)?)?(?:cargo\s+(?:build|check)|go\s+(?:build|vet)|tsc|node\s+(?:--[a-z0-9-]+(?:=\S+)?\s+)*--check|python3?\s+-m\s+(?:py_compile|compileall)|biome\s+check|eslint|ruff\s+check|mypy|vite\s+build|esbuild|next\s+build|(?:npm|pnpm|yarn|bun)\s+run\s+(?:build|typecheck|lint|check)(?::[\w:-]+)?)\b/i;

const INLINE_JS_EXEC_RE = /^(?:[A-Z_][A-Z0-9_]*=\S*\s+)*(?:node|bun)\s+(?:(?:-e|--eval)\b|-\s*<<)/i;
const INLINE_PY_EXEC_RE = /^(?:[A-Z_][A-Z0-9_]*=\S*\s+)*python3?\s+(?:-c\b|-\s*<<)/i;
const REAL_JS_ASSERT_RE =
	/require\s*\(\s*['"](?:node:)?assert(?:\/strict)?['"]\s*\)|from\s+['"](?:node:)?assert(?:\/strict)?['"]|\bassert\.(?:strictEqual|deepStrictEqual|deepEqual|equal|notStrictEqual|notEqual|ok|throws|rejects|doesNotThrow|match)\s*\(/;
const REAL_PY_ASSERT_RE = /\bassert\s+(?!\s*$)(?:[^\n#]*(?:==|!=|<=|>=|\bis\b|\bin\b|\bnot\b|\())|\bunittest\.|\bassertEqual\b|\bassertRaises\b/;

/** Split shell command into individual command segments (outside quotes) for safe action classification. */
function shellCommandSegments(cmd: string): string[] {
	const out: string[] = [];
	for (const line of cmd.split(/\r?\n/)) {
		for (const part of line.split(/&&|\|\||;/)) {
			const trimmed = part.trim();
			if (trimmed) out.push(trimmed);
		}
	}
	return out;
}

function isInlineAssertionCommand(cmd: string, segments: string[]): boolean {
	for (let i = 0; i < segments.length; i++) {
		const seg = segments[i]!;
		const isJs = INLINE_JS_EXEC_RE.test(seg);
		const isPy = INLINE_PY_EXEC_RE.test(seg);
		if (!isJs && !isPy) continue;
		const idx = cmd.indexOf(seg);
		const body =
			seg.includes("<<") || /['"]\s*$/.test(seg) || (seg.match(/["']/g)?.length ?? 0) % 2 === 1
				? cmd.slice(idx >= 0 ? idx : 0, (idx >= 0 ? idx : 0) + 4000)
				: seg;
		if (isJs && REAL_JS_ASSERT_RE.test(body)) return true;
		if (isPy && REAL_PY_ASSERT_RE.test(body)) return true;
	}
	return false;
}

export function classifyGuardActionType(toolName: string, input: Record<string, unknown>): GuardActionType {
	switch (toolName) {
		case "Read":
		case "NotebookRead":
		case "ListMcpResources":
		case "ReadMcpResource":
			return "file_read";
		case "Write":
			return "file_write";
		case "Edit":
		case "MultiEdit":
		case "NotebookEdit":
			return "file_edit";
		case "Grep":
		case "Glob":
		case "LS":
		case "ToolSearch":
			return "search";
		case "WebFetch":
		case "WebSearch":
			return "http_request";
		case "Bash":
		case "Shell":
		case "repl": {
			const cmd = typeof input.command === "string" ? input.command : "";
			const segments = shellCommandSegments(cmd);
			if (segments.some((seg) => TEST_SEGMENT_RE.test(seg))) {
				return "test_run";
			}
			if (segments.some((seg) => BUILD_SEGMENT_RE.test(seg))) {
				return "build_run";
			}
			if (isInlineAssertionCommand(cmd, segments)) {
				return "build_run";
			}
			return "command_exec";
		}
		default:
			return "other";
	}
}

function parseExitCode(content: string, isError: boolean): number {
	const m = /\[exit[:=\s]+(-?\d+)\]/i.exec(content) ?? /\bexit code[:=\s]+(-?\d+)\b/i.exec(content);
	if (m?.[1]) {
		const n = Number.parseInt(m[1], 10);
		if (Number.isFinite(n)) return n;
	}
	return isError ? 1 : 0;
}

export class ExecutionGuardSession {
	readonly binaryPath: string;
	readonly workspaceRoot: string;
	readonly guardDir: string;
	readonly taskId: string;
	readonly policy: ExecutionGuardPolicy;
	readonly enforceAlways: boolean;
	readonly platform: PlatformIsolationReport;
	readonly client: GuardClient;
	private toolCount = 0;
	private mutatingOrBuildCount = 0;
	private readonly touchedPaths = new Set<string>();
	private readonly recordedTests: Array<{
		name: string;
		status: "passed" | "failed";
		durationMs: number;
		required: boolean;
	}> = [];
	private guardFailureReason: string | null = null;
	private cleaned = false;

	private constructor(params: {
		binaryPath: string;
		workspaceRoot: string;
		guardDir: string;
		taskId: string;
		policy: ExecutionGuardPolicy;
		enforceAlways: boolean;
		platform: PlatformIsolationReport;
		client: GuardClient;
	}) {
		this.binaryPath = params.binaryPath;
		this.workspaceRoot = params.workspaceRoot;
		this.guardDir = params.guardDir;
		this.taskId = params.taskId;
		this.policy = params.policy;
		this.enforceAlways = params.enforceAlways;
		this.platform = params.platform;
		this.client = params.client;
	}

	static async start(params: {
		binaryPath: string;
		workspaceRoot: string;
		guardHome?: string;
		goal: string;
		policy?: ExecutionGuardPolicy;
		enforce?: boolean;
		taskId?: string;
	}): Promise<ExecutionGuardSession> {
		const id = params.taskId ?? `guard-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
		const homeRoot = params.guardHome ?? join(tmpdir(), "nakata-execution-guard");
		const guardDir = join(homeRoot, id);
		mkdirSync(homeRoot, { recursive: true, mode: 0o700 });

		const policy: ExecutionGuardPolicy = {
			policy_hash: "",
			max_tool_calls: 200,
			max_retries: 2,
			max_duration_secs: 900,
			require_tests_for_code_mutations: true,
			allow_test_file_edits: false,
			allow_network_in_sandbox: false,
			require_sandbox: false,
			required_verifications: [],
			protected_paths: [params.binaryPath],
			...params.policy,
		};
		const protectedSet = new Set([...(policy.protected_paths ?? []), params.binaryPath]);
		policy.protected_paths = [...protectedSet];

		const client = GuardClient.start(params.binaryPath);
		try {
			const init = await client.init({
				workspace_root: params.workspaceRoot,
				guard_dir: guardDir,
				goal: params.goal || "verify task",
				task_id: id,
				policy,
			});
			if (!init.ok) {
				throw new GuardClientError("Execution Guard RPC init returned ok=false");
			}
			return new ExecutionGuardSession({
				binaryPath: params.binaryPath,
				workspaceRoot: params.workspaceRoot,
				guardDir: init.guard_dir || guardDir,
				taskId: init.task_id || id,
				policy,
				enforceAlways: Boolean(params.enforce),
				platform: init.platform,
				client,
			});
		} catch (error) {
			client.forceKill();
			throw error;
		}
	}

	get rpcPid(): number | undefined {
		return this.client.pid;
	}

	get isConnected(): boolean {
		return this.client.isAlive;
	}

	get hasProtocolFailure(): boolean {
		return this.guardFailureReason !== null;
	}

	get protectedSandboxDenies(): string[] {
		return [this.guardDir, ...(this.policy.protected_paths ?? [])];
	}

	get hasToolsExecuted(): boolean {
		return this.toolCount > 0;
	}

	get hasMutatingOrBuildWork(): boolean {
		return this.mutatingOrBuildCount > 0;
	}

	get hasExplicitVerifiers(): boolean {
		return (this.policy.required_verifications?.length ?? 0) > 0;
	}

	/** Pre-flight safety boundary enforced before hooks or bypassPermissions over JSON-RPC 2.0. */
	async checkToolAllowed(toolName: string, input: Record<string, unknown>): Promise<{ allowed: boolean; reason?: string }> {
		if (!this.client.isAlive || this.guardFailureReason) {
			return {
				allowed: false,
				reason: this.guardFailureReason ?? "Execution Guard process unavailable (fail-closed).",
			};
		}
		if (
			input &&
			("evidence_id" in input || "record_hmac" in input || "verification_result" in input)
		) {
			try {
				await this.client.rejectEvidenceClaim(this.guardDir, input);
			} catch (error) {
				this.guardFailureReason = error instanceof Error ? error.message : String(error);
			}
			return {
				allowed: false,
				reason: "Model-submitted evidence objects are untrusted and rejected by Execution Guard.",
			};
		}

		try {
			return await this.client.checkTool(this.guardDir, toolName, input ?? {});
		} catch (error) {
			const reason = `Execution Guard preflight error (fail-closed): ${error instanceof Error ? error.message : String(error)}`;
			this.guardFailureReason = reason;
			return { allowed: false, reason };
		}
	}

	/** Record actual tool execution in Go Evidence Engine over JSON-RPC 2.0 (fail-closed on transport error). */
	async recordToolExecution(params: {
		toolCallId: string;
		toolName: string;
		input: Record<string, unknown>;
		outputText: string;
		durationMs: number;
		isError: boolean;
	}): Promise<void> {
		this.toolCount += 1;
		const actionType = classifyGuardActionType(params.toolName, params.input);
		if (
			actionType === "file_write" ||
			actionType === "file_edit" ||
			actionType === "test_run" ||
			actionType === "build_run" ||
			actionType === "command_exec"
		) {
			this.mutatingOrBuildCount += 1;
		}
		const targetPath =
			(typeof params.input.file_path === "string" && params.input.file_path) ||
			(typeof params.input.path === "string" && params.input.path) ||
			(typeof params.input.notebook_path === "string" && params.input.notebook_path) ||
			undefined;
		if (targetPath && (actionType === "file_write" || actionType === "file_edit")) {
			this.touchedPaths.add(targetPath);
		}
		const exitCode = parseExitCode(params.outputText, params.isError);
		if (actionType === "test_run" || actionType === "build_run") {
			this.recordedTests.push({
				name: params.toolName,
				status: params.isError || exitCode !== 0 ? "failed" : "passed",
				durationMs: Math.max(0, Math.round(params.durationMs)),
				required: true,
			});
		}
		try {
			await this.client.recordTool(this.guardDir, {
				tool_call_id: params.toolCallId,
				tool_name: params.toolName,
				action_type: actionType,
				input_json: params.input ?? {},
				output_text: params.outputText,
				duration_ms: Math.max(0, Math.round(params.durationMs)),
				exit_code: exitCode,
				is_error: params.isError,
				artifact_references: targetPath ? [targetPath] : [],
			});
		} catch (error) {
			this.guardFailureReason = `Execution Guard recordTool failure (fail-closed): ${
				error instanceof Error ? error.message : String(error)
			}`;
			throw error;
		}
	}

	async evaluateCompletion(modelClaimText?: string): Promise<GuardCompletionDecision> {
		if (this.guardFailureReason || !this.client.isAlive) {
			const msg =
				this.guardFailureReason ?? "Execution Guard connection closed before completion check (fail-closed)";
			return {
				task_id: this.taskId,
				approved: false,
				retryable: false,
				resulting_state: "FAILED",
				workspace_snapshot_hash: "",
				items: [{ badge: "BLOCKED", label: "Execution Guard runtime verification", detail: msg }],
				rejection_reasons: [msg],
				verification_boundaries: [msg],
				rendered_output: `[FAILED] Execution Guard disconnected (fail-closed)\n\nTASK STATUS: UNVERIFIED`,
			};
		}
		try {
			return await this.client.complete(this.guardDir, modelClaimText ?? "");
		} catch (error) {
			const msg = `Execution Guard runtime failure (fail-closed): ${error instanceof Error ? error.message : String(error)}`;
			this.guardFailureReason = msg;
			return {
				task_id: this.taskId,
				approved: false,
				retryable: false,
				resulting_state: "FAILED",
				workspace_snapshot_hash: "",
				items: [{ badge: "BLOCKED", label: "Execution Guard runtime verification", detail: msg }],
				rejection_reasons: [msg],
				verification_boundaries: [msg],
				rendered_output: `[FAILED] Execution Guard verification error (fail-closed)\n\nTASK STATUS: UNVERIFIED`,
			};
		}
	}

	async verifyAuditChain(): Promise<{ valid: boolean; entries?: number; error?: string }> {
		try {
			return await this.client.verifyAudit(this.guardDir);
		} catch (error) {
			return { valid: false, error: error instanceof Error ? error.message : String(error) };
		}
	}

	/** Build CompletionEvidence object synchronized strictly with Go guard truth (never self-authored). */
	toCompletionEvidence(decision: GuardCompletionDecision): CompletionEvidence {
		const mutations = [...this.touchedPaths].map((path) => ({
			kind: "modified" as const,
			path,
		}));
		const hasTestMutation = [...this.touchedPaths].some((p) => isTestPath(p));
		return {
			evidenceComplete: decision.approved,
			expectedMutation: false,
			userInputRequired: false,
			sawMutatingTool: this.mutatingOrBuildCount > 0,
			claimedCompletionWithoutWork: !decision.approved && this.toolCount === 0,
			toolCallCount: this.toolCount,
			attemptedToolCallCount: this.toolCount,
			mutations,
			tests:
				this.recordedTests.length > 0
					? this.recordedTests
					: [
							{
								name: "execution-guard",
								status: decision.approved ? "passed" : "failed",
								durationMs: 0,
								required: this.hasExplicitVerifiers,
							},
						],
			...(hasTestMutation ? { testChangeJustification: "" } : {}),
		};
	}

	async dispose(): Promise<void> {
		if (this.cleaned) return;
		this.cleaned = true;
		await this.client.shutdown();
		if (!process.env.NAKATA_EXECUTION_GUARD_KEEP_STATE) {
			try {
				rmSync(this.guardDir, { recursive: true, force: true });
			} catch {
				/* best effort */
			}
		}
	}
}

export function createExecutionGuardCompletionGate(
	guard: ExecutionGuardSession,
	maxCorrectiveRetries?: number,
): CompletionGate {
	const retries = maxCorrectiveRetries ?? guard.policy.max_retries ?? 2;
	return {
		maxCorrectiveRetries: retries,
		async evaluate(context: CompletionGateContext): Promise<CompletionGateDecision> {
			let lastAssistantText = "";
			for (let i = context.messages.length - 1; i >= 0; i--) {
				const msg = context.messages[i];
				if (msg?.type === "assistant" && typeof msg.content === "string") {
					lastAssistantText = msg.content;
					break;
				}
			}

			const spoofedClaim = SPOOFED_CLAIM_RE.test(lastAssistantText);
			const shouldEnforce =
				guard.enforceAlways ||
				guard.hasExplicitVerifiers ||
				guard.hasMutatingOrBuildWork ||
				spoofedClaim ||
				!guard.isConnected ||
				guard.hasProtocolFailure;

			if (!shouldEnforce) {
				const evidence: CompletionEvidence = {
					evidenceComplete: true,
					expectedMutation: false,
					userInputRequired: false,
					sawMutatingTool: false,
					toolCallCount: guard.hasToolsExecuted ? 1 : 0,
					attemptedToolCallCount: guard.hasToolsExecuted ? 1 : 0,
					mutations: [],
					tests: [{ name: "conversational-or-readonly", status: "not_applicable", durationMs: 0, required: false }],
				};
				return {
					action: "complete",
					outcome: "VERIFIED",
					evidence: "",
					completionEvidence: evidence,
				};
			}

			const decision = await guard.evaluateCompletion(lastAssistantText);
			const completionEvidence = guard.toCompletionEvidence(decision);
			if (decision.approved) {
				return {
					action: "complete",
					outcome: "VERIFIED",
					evidence: decision.rendered_output,
					completionEvidence,
				};
			}

			if (decision.retryable && context.attempt < retries) {
				return {
					action: "retry",
					evidence: [
						"Execution Guard blocked completion (No Evidence = No Completion).",
						...decision.rejection_reasons.map((r) => `- ${r}`),
						"Run a recognized passing check now before finishing (e.g., bun test, node --test, npm test, pytest, go test, cargo test, tsc, node --check, python3 -m py_compile, or an inline node -e/python3 -c assertion script using assert).",
					].join("\n"),
				};
			}

			const outcome =
				decision.resulting_state === "BLOCKED"
					? "BLOCKED"
					: decision.resulting_state === "UNVERIFIED" || decision.resulting_state === "PARTIALLY_VERIFIED"
						? "INCONCLUSIVE"
						: "FAILED";
			return {
				action: "complete",
				outcome,
				evidence: decision.rendered_output,
				completionEvidence,
			};
		},
	};
}
