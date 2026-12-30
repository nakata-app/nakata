import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	CompletionEvent,
	CompletionRequest,
	ConversationMessage,
	ProviderType,
	ToolCall,
	ToolDefinition,
} from "../types/core.ts";
import type { LLMProvider, ProviderTransportCapabilities } from "./provider.ts";
import { coerceToolInputBySchema } from "../tools/coerce-input.ts";
import { redactSecrets } from "../agent/secret-guard.ts";

type SvelkaEffort = CompletionRequest["reasoningEffort"];
type OAuthEffort = "low" | "medium" | "high" | "xhigh" | "max";
const STDERR_TAIL_CHARS = 8_192;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

export function toOAuthEffort(effort?: SvelkaEffort): OAuthEffort | undefined {
	if (!effort) return undefined;
	return effort === "ultracode" ? "max" : effort;
}

export function oauthExecArgs(
	model: string,
	outputPath: string,
	effort?: SvelkaEffort,
): string[] {
	const wireEffort = toOAuthEffort(effort);
	return [
		"codex",
		"exec",
		"--ephemeral",
		"--skip-git-repo-check",
		"--sandbox",
		"read-only",
		"--color",
		"never",
		...(wireEffort
			? ["-c", `model_reasoning_effort="${wireEffort}"`]
			: []),
		"--model",
		model,
		"--output-last-message",
		outputPath,
		"-",
	];
}

const CLAUDE_CODE_PREFIX = "claude-code/";

export function claudeCodeExecArgs(model: string, effort?: SvelkaEffort, systemPrompt?: string): string[] {
	const wireEffort = toOAuthEffort(effort);
	return [
		"claude",
		"-p",
		"--model",
		model.slice(CLAUDE_CODE_PREFIX.length),
		"--tools",
		"",
		"--no-session-persistence",
		"--output-format",
		"stream-json",
		"--verbose",
		"--include-partial-messages",
		"--setting-sources",
		"project",
		"--disable-slash-commands",
		"--strict-mcp-config",
		...(systemPrompt ? ["--system-prompt", systemPrompt] : []),
		...(wireEffort ? ["--effort", wireEffort] : []),
	];
}

const TOOL_ALIAS_PREFIX = "fn_";

function aliasTool(name: string): string {
	return `${TOOL_ALIAS_PREFIX}${name}`;
}

function decodeXml(value: string): string {
	return value.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
}

function extractInvokes(
	text: string,
	allowed: ReadonlySet<string>,
): { prose: string; calls: ToolCall[] } {
	const calls: ToolCall[] = [];
	const block = /<invoke\s+name="([^"]+)">([\s\S]*?)<\/invoke>/g;
	let firstAt = -1;
	let match: RegExpExecArray | null;
	while ((match = block.exec(text)) !== null) {
		if (!allowed.has(match[1]!)) continue;
		if (firstAt < 0) firstAt = match.index;
		const input: Record<string, unknown> = {};
		const parameter = /<parameter\s+name="([^"]+)">([\s\S]*?)<\/parameter>/g;
		let param: RegExpExecArray | null;
		while ((param = parameter.exec(match[2]!)) !== null) input[param[1]!] = decodeXml(param[2]!);
		calls.push({ id: `text-tool-${crypto.randomUUID()}`, name: match[1]!.slice(TOOL_ALIAS_PREFIX.length), input });
	}
	return { prose: (firstAt < 0 ? text : text.slice(0, firstAt)).trim(), calls };
}

function escapeXml(value: string): string {
	return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function invokeMarkup(name: string, input: Record<string, unknown>): string {
	const params = Object.entries(input)
		.map(([key, value]) => `<parameter name="${key}">${escapeXml(typeof value === "string" ? value : JSON.stringify(value))}</parameter>`)
		.join("");
	return `<invoke name="${name}">${params}</invoke>`;
}

function toolProtocolPrompt(tools: ToolDefinition[]): string {
	const lines = tools.map((tool) => {
		const schema = JSON.stringify(tool.parametersJsonSchema);
		return `- ${aliasTool(tool.name)}: ${tool.description.slice(0, 500)}\n  parameters: ${schema.slice(0, 1500)}`;
	});
	return [
		"You have no built-in tools of your own in this session. The ONLY way to act is the text format below, and the functions listed below are the only ones that exist.",
		"To call a function, reply with ONLY one or more blocks of exactly this form and no other text:",
		'<invoke name="fn_Name"><parameter name="param">value</parameter></invoke>',
		"Write & < > inside values as &amp; &lt; &gt;. Call only the functions listed below, with their listed parameters.",
		"When no tool is needed, reply with the final answer as plain text and no invoke block.",
		"Tools:",
		...lines,
	].join("\n");
}

function coerceToolInput(tool: ToolDefinition | undefined, input: Record<string, unknown>): Record<string, unknown> {
	return coerceToolInputBySchema(tool?.parametersJsonSchema, input);
}

function serializeMessageForTools(message: ConversationMessage): string {
	if (message.type === "assistant") {
		const calls = (message.toolCalls ?? []).map((call) => invokeMarkup(aliasTool(call.name), call.input));
		return [`assistant: ${message.content}`, ...calls].join("\n");
	}
	if (message.type === "tool_result") {
		const flag = message.isError ? " ERROR" : "";
		return `tool_result[${aliasTool(message.toolName)}]${flag}: ${message.content}`;
	}
	return serializeMessage(message);
}

function serializeMessage(message: ConversationMessage): string {
	switch (message.type) {
		case "assistant": {
			const parts = [`assistant: ${message.content}`];
			if (message.thinking) parts.push(`  (thinking) ${message.thinking}`);
			for (const toolCall of message.toolCalls ?? []) {
				parts.push(
					`  (tool_call) ${toolCall.name}(${JSON.stringify(toolCall.input)})`,
				);
			}
			return parts.join("\n");
		}
		case "tool_result": {
			const flag = message.isError ? " ERROR" : "";
			return `tool_result[${message.toolName}#${message.toolCallId}]${flag}: ${message.content}`;
		}
		case "user": {
			const images = message.images?.length
				? ` [+${message.images.length} image(s) attached, not sent to CLI stdin]`
				: "";
			return `user: ${message.content}${images}`;
		}
		default:
			return `${message.type}: ${message.content}`;
	}
}

/** Drain a child stream continuously so OS pipe backpressure can never block
 * process exit. Keep only a bounded tail for diagnostics. */
async function drainTail(
	stream: ReadableStream<Uint8Array>,
	maxChars = STDERR_TAIL_CHARS,
): Promise<string> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let tail = "";
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		tail += decoder.decode(value, { stream: true });
		if (tail.length > maxChars * 2) tail = tail.slice(-maxChars);
	}
	tail += decoder.decode();
	return tail.slice(-maxChars);
}

export class OAuthCliMissingError extends Error {
	readonly retryable = false;
	constructor(model: string, cli: "codex" | "claude") {
		const apiHint =
			cli === "claude"
				? "claude-sonnet-5-5 with ANTHROPIC_API_KEY"
				: "gpt-5.4 or gpt-5.6-luna with OPENAI_API_KEY";
		super(
			`OAuth model "${model}" requires the "${cli}" CLI to be installed and logged in on this machine, or switch to an API-key model (e.g. ${apiHint}) via /model or --model.`,
		);
		this.name = "OAuthCliMissingError";
	}
}

export class OAuthProvider implements LLMProvider {
	readonly type: ProviderType = "oauth";
	readonly model: string;
	/** codex exec accepts one text stream. Images are deliberately false even
	 * when the selected model itself is multimodal: Svelka materializes images
	 * through the explicit vision fallback before invoking this transport. */
	readonly capabilities: ProviderTransportCapabilities;
	private readonly configEffort?: SvelkaEffort;
	private readonly which: (cmd: string) => string | null;

	constructor(
		model = "gpt-5.5",
		configEffort?: SvelkaEffort,
		which: (cmd: string) => string | null = (cmd) => Bun.which(cmd),
	) {
		this.model = model;
		this.configEffort = configEffort;
		this.which = which;
		this.capabilities = {
			text: true,
			images: false,
			tools: model.startsWith(CLAUDE_CODE_PREFIX),
			streaming: false,
			usage: "estimated",
		};
	}

	async *complete(request: CompletionRequest): AsyncGenerator<CompletionEvent> {
		try {
			const text = await this.completeSync(request);
			const useTools = this.model.startsWith(CLAUDE_CODE_PREFIX) && request.tools.length > 0;
			const extracted = useTools
				? extractInvokes(text, new Set(request.tools.map((tool) => aliasTool(tool.name))))
				: null;
			const calls = extracted && extracted.calls.length > 0 ? extracted.calls : null;
			if (calls) {
				if (extracted!.prose) yield { type: "text", content: extracted!.prose };
				for (const call of calls) {
					const tool = request.tools.find((candidate) => candidate.name === call.name);
					yield { type: "tool_call", toolCall: { ...call, input: coerceToolInput(tool, call.input) } };
				}
				yield { type: "done", stopReason: "tool_use", usage: { input: 0, output: 0 } };
				return;
			}
			yield { type: "text", content: text };
			yield {
				type: "done",
				stopReason: "end_turn",
				// `codex exec` owns its own inner sampling/tool loop and returns only
				// after that task turn has ended, so this is a semantic terminal signal.
				endTurn: true,
				usage: { input: 0, output: 0 },
			};
		} catch (error) {
			const missingCli = error instanceof OAuthCliMissingError;
			yield {
				type: "error",
				error: error instanceof Error ? error.message : String(error),
				retryable: false,
				...(missingCli ? { retryExhausted: true } : {}),
			};
		}
	}

	async completeSync(request: CompletionRequest): Promise<string> {
		const retries = this.model.startsWith(CLAUDE_CODE_PREFIX) ? 2 : 0;
		for (let attempt = 0; ; attempt++) {
			try {
				return await this.runOnce(request);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				const missingCli = error instanceof OAuthCliMissingError;
				if (process.env.NAKATA_TUI_ACTIVE !== "1" && !missingCli) {
					process.stderr.write(`${JSON.stringify({ type: "OAUTH_PROVIDER_ERROR", model: this.model, attempt, willRetry: attempt < retries && !request.signal?.aborted, message: redactSecrets(message.slice(0, 600)).text })}\n`);
				}
				if (attempt >= retries || missingCli || request.signal?.aborted || message.startsWith("OAuth provider aborted")) throw error;
			}
		}
	}

	private async runClaudeCode(request: CompletionRequest, system: string, prompt: string): Promise<string> {
		if (!this.which("claude")) throw new OAuthCliMissingError(this.model, "claude");
		const dir = await mkdtemp(join(tmpdir(), "svelka-oauth-"));
		const idleMs = Number(process.env.SVELKA_OAUTH_IDLE_MS) > 0 ? Number(process.env.SVELKA_OAUTH_IDLE_MS) : 60_000;
		const totalMs = Number(process.env.SVELKA_OAUTH_TIMEOUT_MS) > 0
			? Number(process.env.SVELKA_OAUTH_TIMEOUT_MS)
			: this.model.includes("haiku") ? 600_000 : 900_000;
		const signal = request.signal;
		if (signal?.aborted) {
			await rm(dir, { recursive: true, force: true });
			throw new Error("OAuth provider aborted before start");
		}
		const proc = Bun.spawn(claudeCodeExecArgs(this.model, request.reasoningEffort ?? this.configEffort, system), {
			cwd: dir,
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
		const startedAt = Date.now();
		let lastActivity = startedAt;
		let stalled: string | null = null;
		const watchdog = setInterval(() => {
			const now = Date.now();
			if (now - lastActivity > idleMs) stalled = `no output for ${idleMs}ms`;
			else if (now - startedAt > totalMs) stalled = `exceeded ${totalMs}ms`;
			if (stalled) {
				try {
					proc.kill();
				} catch {
					/* already exited */
				}
			}
		}, 2_000);
		const onAbort = () => {
			try {
				proc.kill();
			} catch {
				/* already exited */
			}
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		try {
			const stderrPromise = drainTail(proc.stderr as ReadableStream<Uint8Array>);
			const stdin = proc.stdin as { write: (value: string) => void; end: () => void };
			stdin.write(prompt);
			stdin.end();
			const decoder = new TextDecoder();
			let buffered = "";
			let streamed = "";
			let finalText: string | null = null;
			let finalError: string | null = null;
			const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				lastActivity = Date.now();
				buffered += decoder.decode(value, { stream: true });
				let newline = buffered.indexOf("\n");
				while (newline >= 0) {
					const line = buffered.slice(0, newline);
					buffered = buffered.slice(newline + 1);
					newline = buffered.indexOf("\n");
					if (!line.trim()) continue;
					try {
						const event = JSON.parse(line) as {
							type?: string;
							result?: string;
							is_error?: boolean;
							event?: { type?: string; delta?: { type?: string; text?: string } };
						};
						if (event.type === "result") {
							if (event.is_error) finalError = String(event.result ?? "error");
							else finalText = String(event.result ?? "");
						} else if (event.type === "stream_event" && event.event?.type === "content_block_delta" && event.event.delta?.type === "text_delta") {
							streamed += event.event.delta.text ?? "";
						}
					} catch {
						/* non-JSON line */
					}
				}
			}
			const [code, stderr] = await Promise.all([proc.exited, stderrPromise]);
			if (signal?.aborted) throw new Error("OAuth provider aborted");
			if (stalled) throw new Error(`OAuth provider timed out (${stalled})`);
			if (finalError) throw new Error(`OAuth provider failed: ${redactSecrets(finalError.slice(0, 500)).text}`);
			if (code !== 0 && finalText === null) throw new Error(`OAuth provider failed (${code}): ${redactSecrets(stderr.slice(-500)).text}`);
			const text = (finalText ?? streamed).trim();
			if (!text) throw new Error("OAuth provider returned empty output");
			return text;
		} finally {
			clearInterval(watchdog);
			signal?.removeEventListener("abort", onAbort);
			await rm(dir, { recursive: true, force: true });
		}
	}

	private async runOnce(request: CompletionRequest): Promise<string> {
		if (request.signal?.aborted) throw new Error("OAuth provider aborted before start");
		const viaClaudeCode = this.model.startsWith(CLAUDE_CODE_PREFIX);
		const useTools = viaClaudeCode && request.tools.length > 0;
		const claudeSystem = [request.systemPrompt, ...(useTools ? [toolProtocolPrompt(request.tools)] : [])].join("\n\n");
		const prompt = viaClaudeCode
			? request.messages.map(useTools ? serializeMessageForTools : serializeMessage).join("\n\n")
			: [request.systemPrompt, ...request.messages.map(serializeMessage)].join("\n\n");
		if (viaClaudeCode) return this.runClaudeCode(request, claudeSystem, prompt);
		if (!this.which("codex")) throw new OAuthCliMissingError(this.model, "codex");
		const dir = await mkdtemp(join(tmpdir(), "svelka-oauth-"));
		const output = join(dir, "reply.txt");
		const signal = request.signal;
		if (signal?.aborted) {
			await rm(dir, { recursive: true, force: true });
			throw new Error("OAuth provider aborted before start");
		}
		let proc: ReturnType<typeof Bun.spawn> | undefined;
		const timeoutMs = Number(process.env.SVELKA_OAUTH_TIMEOUT_MS) > 0
			? Number(process.env.SVELKA_OAUTH_TIMEOUT_MS)
			: this.model.includes("haiku")
				? 90_000
				: 480_000;
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			try {
				proc?.kill();
			} catch {
				/* already exited */
			}
		}, timeoutMs);
		const onAbort = () => {
			try {
				proc?.kill();
			} catch {
				/* already exited */
			}
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		try {
			const args = viaClaudeCode
				? claudeCodeExecArgs(this.model, request.reasoningEffort ?? this.configEffort, claudeSystem)
				: oauthExecArgs(
						this.model,
						output,
						request.reasoningEffort ?? this.configEffort,
					);
			proc = Bun.spawn(args, {
				cwd: dir,
				stdin: "pipe",
				stdout: viaClaudeCode ? Bun.file(output) : "ignore",
				stderr: "pipe",
			});
			const stderrPromise = drainTail(
				proc.stderr as ReadableStream<Uint8Array>,
			);
			const stdin = proc.stdin as {
				write: (value: string) => void;
				end: () => void;
			};
			stdin.write(prompt);
			stdin.end();
			const [code, stderr] = await Promise.all([
				proc.exited,
				stderrPromise,
			]);
			if (signal?.aborted) throw new Error("OAuth provider aborted");
			if (timedOut) throw new Error(`OAuth provider timed out after ${timeoutMs}ms`);
			if (code !== 0) {
				throw new Error(
					`OAuth provider failed (${code}): ${redactSecrets(stderr.slice(-500)).text}`,
				);
			}
			const outputStats = await stat(output);
			if (!outputStats.isFile() || outputStats.size > MAX_OUTPUT_BYTES) {
				throw new Error("OAuth provider output is missing or too large");
			}
			const text = (await readFile(output, "utf8")).trim();
			if (!text) throw new Error("OAuth provider returned empty output");
			return text;
		} finally {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			await rm(dir, { recursive: true, force: true });
		}
	}

	async healthCheck(): Promise<boolean> {
		const cli = this.model.startsWith(CLAUDE_CODE_PREFIX) ? "claude" : "codex";
		return this.which(cli) !== null;
	}

	async listModels(): Promise<string[]> {
		return ["gpt-5.5", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna"];
	}
}
