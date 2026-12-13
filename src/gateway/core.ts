import type {
	GatewayMessage,
	GatewayResponse,
	GatewayRunner,
} from "./types.ts";
import { GatewayStore, opaqueKey } from "./store.ts";
import { boundedText, hasControl } from "./security.ts";

export class GatewayCore {
	private readonly shutdown = new AbortController();
	private readonly pollers = new Set<Promise<void>>();
	private readonly queues = new Map<string, Promise<GatewayResponse>>();

	constructor(
		private readonly store: GatewayStore,
		private readonly runner: GatewayRunner,
	) {}

	runPoller(
		run: (signal: AbortSignal) => Promise<void>,
		external?: AbortSignal,
	): Promise<void> {
		if (this.shutdown.signal.aborted)
			return Promise.reject(new Error("gateway stopped"));
		const signal = external
			? AbortSignal.any([external, this.shutdown.signal])
			: this.shutdown.signal;
		const task = Promise.resolve().then(() => {
			if (!signal.aborted) return run(signal);
		});
		this.pollers.add(task);
		const cleanup = () => {
			this.pollers.delete(task);
		};
		void task.then(cleanup, cleanup);
		return task;
	}

	async stop(): Promise<void> {
		this.shutdown.abort();
		await Promise.allSettled([...this.pollers, ...this.queues.values()]);
	}

	async handle(
		message: GatewayMessage,
		onProgress?: (line: string) => void,
		external?: AbortSignal,
	): Promise<GatewayResponse> {
		const signal = external
			? AbortSignal.any([external, this.shutdown.signal])
			: this.shutdown.signal;
		signal.throwIfAborted();
		if (
			![
				"api",
				"telegram",
				"slack",
				"discord",
				"whatsapp",
				"whatsapp-personal",
				"imessage",
			].includes(message.channel) ||
			![message.conversationId, message.requestId, message.profile].every(
				(v) =>
					typeof v === "string" &&
					v.length > 0 &&
					Buffer.byteLength(v) <= 500 &&
					!hasControl(v),
			) ||
			!boundedText(message.text) ||
			!message.text.trim()
		)
			throw new Error("invalid gateway message");
		const conversationKey = opaqueKey(
			"conversation",
			message.channel,
			message.profile,
			message.conversationId,
		);
		const requestKey = opaqueKey(
			"request",
			message.channel,
			message.profile,
			message.conversationId,
			message.requestId,
		);
		const cached = this.store.getResult(requestKey);
		if (cached) return { ...cached, cached: true };

		const previous = this.queues.get(conversationKey);
		const current = (
			previous ? previous.catch(() => undefined) : Promise.resolve()
		).then(async () => {
			signal.throwIfAborted();
			const afterWait = this.store.getResult(requestKey);
			if (afterWait) return { ...afterWait, cached: true };
			const sessionId = this.store.getSession(conversationKey, message.profile);
			let run;
			try {
				run = await this.runner.run(
					message.profile,
					message.text,
					sessionId,
					onProgress,
					signal,
				);
			} catch (err) {
				run = {
					ok: false,
					result: "",
					sessionId: sessionId ?? "",
					error: err instanceof Error ? err.message : String(err),
				};
			}
			const response: GatewayResponse = {
				...run,
				profile: message.profile,
				cached: false,
			};
			// Errors are committed too. A webhook retry must not blindly replay a turn
			// whose tool side effects may already have happened before the process died.
			this.store.commit(conversationKey, requestKey, response);
			return response;
		});
		this.queues.set(conversationKey, current);
		try {
			return await current;
		} finally {
			if (this.queues.get(conversationKey) === current)
				this.queues.delete(conversationKey);
		}
	}
}
