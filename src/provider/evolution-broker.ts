import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import type { CompletionEvent, CompletionRequest, ProviderType } from "../types/core.ts";
import type { LLMProvider } from "./provider.ts";
import { collectCompletionText } from "./stream-collect.ts";

const PREFIX = "\x1eSVELKA_EVOLUTION_RPC ";
interface Response { type: "model_response"; id: string; ok: boolean; events?: CompletionEvent[]; error?: string }
const pending = new Map<string, { resolve: (value: Response) => void; reject: (error: Error) => void }>();
let installed = false;

function install(): void {
	if (installed) return;
	installed = true;
	const lines = createInterface({ input: process.stdin });
	lines.on("line", line => {
		if (!line.startsWith(PREFIX)) return;
		try {
			const msg = JSON.parse(Buffer.from(line.slice(PREFIX.length), "base64").toString("utf8")) as Response;
			const waiter = pending.get(msg.id);
			if (waiter) { pending.delete(msg.id); waiter.resolve(msg); }
		} catch { /* host protocol failure is surfaced by the outer process timeout */ }
	});
	lines.on("close", () => {
		for (const waiter of pending.values()) waiter.reject(new Error("evolution broker stdin closed"));
		pending.clear();
	});
}
function encode(value: unknown): string {
	return PREFIX + Buffer.from(JSON.stringify(value), "utf8").toString("base64") + "\n";
}
async function exchange(request: CompletionRequest): Promise<Response> {
	install();
	if (request.signal?.aborted) throw new Error("evolution broker request aborted");
	const id = randomUUID();
	const payload = {
		type: "model_request", id,
		request: {
			systemPrompt: request.systemPrompt,
			messages: request.messages,
			tools: request.tools,
			maxTokens: request.maxTokens,
			temperature: request.temperature,
			toolChoice: request.toolChoice,
			reasoningEffort: request.reasoningEffort,
		},
	};
	const response = new Promise<Response>((resolve, reject) => pending.set(id, { resolve, reject }));
	const abort = () => {
		const waiter = pending.get(id);
		if (waiter) { pending.delete(id); waiter.reject(new Error("evolution broker request aborted")); }
	};
	request.signal?.addEventListener("abort", abort, { once: true });
	try {
		process.stderr.write(encode(payload));
		return await response;
	} finally {
		request.signal?.removeEventListener("abort", abort);
		pending.delete(id);
	}
}

export class EvolutionBrokerProvider implements LLMProvider {
	readonly type: ProviderType;
	readonly model: string;
	constructor(type: ProviderType, model: string) { this.type = type; this.model = model; }
	async *complete(request: CompletionRequest): AsyncGenerator<CompletionEvent> {
		const response = await exchange(request);
		if (!response.ok) throw new Error(response.error ?? "evolution broker request failed");
		for (const event of response.events ?? []) yield event;
	}
	async completeSync(request: CompletionRequest): Promise<string> {
		return collectCompletionText(this.complete(request), {
			errorFallback: "evolution broker request failed",
		});
	}
	async healthCheck(): Promise<boolean> { return true; }
	async listModels(): Promise<string[]> { return [this.model]; }
}
