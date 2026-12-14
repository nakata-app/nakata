import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { requestBackground } from "../tools/background-requests.ts";
import type { AskQuestion } from "./stream-ask.ts";

const MAX_PENDING_MESSAGES = 32;
const MAX_PENDING_CHARS = 64_000;

/** One owner for stdin: user turns and AskUserQuestion replies cannot race. */
export function createStreamInput(opts: {
	input: NodeJS.ReadableStream;
	write: (line: string) => void;
	signal?: AbortSignal;
	newId?: () => string;
	/** Detach a live Bash/Monitor call to the background (injectable for tests). */
	background?: (callId: string) => boolean;
}) {
	const messages: string[] = [];
	const steeringMessages: string[] = [];
	const waiters: Array<(value: string | null) => void> = [];
	const answers = new Map<string, { resolve: (value: string[]) => void; reject: (error: Error) => void }>();
	const hostWaiters = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
	let closed = false;
	let running = false;
	let steeringController = new AbortController();
	const steering = {
		signal: () => steeringController.signal,
		acknowledge: () => {
			if (steeringController.signal.aborted) steeringController = new AbortController();
		},
	};
	const close = (reason: string) => {
		if (closed) return;
		closed = true;
		for (const waiter of waiters.splice(0)) waiter(null);
		for (const [id, answer] of answers) {
			answers.delete(id);
			answer.reject(new Error(reason));
		}
		for (const [id, waiter] of hostWaiters) {
			hostWaiters.delete(id);
			waiter.reject(new Error(reason));
		}
	};
	const lines = createInterface({ input: opts.input, crlfDelay: Infinity });
	lines.on("line", (raw) => {
		let item: unknown;
		try { item = JSON.parse(raw); }
		catch {
			opts.write(JSON.stringify({ type: "input_error", error: "input must be one JSON object per line" }));
			return;
		}
		if (!item || typeof item !== "object") return;
		const value = item as Record<string, unknown>;
		if (value.type === "host_reply" && typeof value.id === "string") {
			const waiter = hostWaiters.get(value.id);
			if (!waiter) return;
			hostWaiters.delete(value.id);
			if (value.ok === true) waiter.resolve(value.result);
			else waiter.reject(new Error(typeof value.error === "string" ? value.error : "host request failed"));
			return;
		}
		// The host asks a running command to keep going in the background
		// (same as the TUI's Ctrl+G): the turn stops waiting on it and the tool
		// result reports the background process id.
		if (value.type === "background_tool" && typeof value.id === "string") {
			const ok = (opts.background ?? requestBackground)(value.id);
			if (!ok) opts.write(JSON.stringify({ type: "input_error", error: `tool ${value.id} is not running or cannot run in the background` }));
			return;
		}
		if (value.type === "ask_answer" && typeof value.id === "string") {
			const answer = answers.get(value.id);
			if (!answer) return;
			answers.delete(value.id);
			if (value.dismissed === true) answer.reject(new Error("dismissed by the user"));
			else answer.resolve(Array.isArray(value.answers) ? value.answers.filter((a): a is string => typeof a === "string") : []);
			return;
		}
		if (value.type !== "user") return;
		// Accept the compact transport and Claude's stream-json user-message shape.
		const content = typeof value.content === "string"
			? value.content
			: value.message && typeof value.message === "object"
				? (value.message as Record<string, unknown>).content
				: undefined;
		if (Array.isArray(content) && content.some((part) => !part || typeof part !== "object" ||
			(part as Record<string, unknown>).type !== "text")) {
			opts.write(JSON.stringify({ type: "input_error", error: "only text content is supported; attach files by @path" }));
			return;
		}
		const message = typeof content === "string"
			? content
			: Array.isArray(content)
				? content.filter((part): part is { type: "text"; text: string } =>
					Boolean(part && typeof part === "object" && (part as Record<string, unknown>).type === "text" && typeof (part as Record<string, unknown>).text === "string"))
					.map((part) => part.text).join("\n")
				: "";
		if (!message.trim()) {
			opts.write(JSON.stringify({ type: "input_error", error: "user message must contain text" }));
			return;
		}
		// An idle reader takes the message now; it never sits in the queue, so
		// the queue caps do not apply (a first turn may carry large attachments).
		if (!running && waiters.length) {
			waiters.shift()?.(message);
			return;
		}
		const pending = [...messages, ...steeringMessages];
		if (message.length > MAX_PENDING_CHARS || pending.length >= MAX_PENDING_MESSAGES ||
			pending.reduce((total, item) => total + item.length, message.length) > MAX_PENDING_CHARS) {
			opts.write(JSON.stringify({ type: "input_error", error: "user message queue is full" }));
			return;
		}
		const steerNow = running && messages.length === 0;
		if (steerNow) steeringMessages.push(message);
		else messages.push(message);
		if (steerNow) steeringController.abort();
	});
	lines.on("close", () => close("input channel closed"));
	opts.signal?.addEventListener("abort", () => close("run aborted"), { once: true });
	return {
		steering,
		setRunning(value: boolean) { running = value; },
		drainPendingUserMessages: () => steeringMessages.splice(0),
		nextMessage: (): Promise<string | null> => {
			if (messages.length) return Promise.resolve(messages.shift()!);
			if (steeringMessages.length) return Promise.resolve(steeringMessages.shift()!);
			if (closed) return Promise.resolve(null);
			return new Promise((resolve) => waiters.push(resolve));
		},
		askUser: (question: AskQuestion): Promise<string[]> => {
			if (closed) return Promise.reject(new Error("input channel closed"));
			const id = (opts.newId ?? randomUUID)();
			const answer = new Promise<string[]>((resolve, reject) => answers.set(id, { resolve, reject }));
			opts.write(JSON.stringify({ type: "ask_user", id, question: question.question, header: question.header,
				options: question.options.map((option) => ({ label: option.label, description: option.description })),
				multiSelect: question.multiSelect === true }));
			return answer;
		},
		hostRequest: (kind: string, payload: Record<string, unknown>): Promise<unknown> => {
			if (closed) return Promise.reject(new Error("input channel closed"));
			const id = (opts.newId ?? randomUUID)();
			const reply = new Promise<unknown>((resolve, reject) => hostWaiters.set(id, { resolve, reject }));
			opts.write(JSON.stringify({ type: "host_request", id, kind, payload }));
			return reply;
		},
		close: () => { lines.close(); close("input channel closed"); },
	};
}
