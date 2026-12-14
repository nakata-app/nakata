export interface WorkerExit {
	code: number | null;
	signal: string | null;
}

export interface WorkerLaunch {
	sessionId: string;
	argv: string[];
	attempt: number;
}

export interface WorkerHandle {
	pid: number;
	exited: Promise<WorkerExit>;
	kill(signal?: NodeJS.Signals): void;
}

export type SupervisorEvent =
	| {
			type: "worker_start";
			at: number;
			sessionId: string;
			attempt: number;
			pid: number;
	  }
	| {
			type: "worker_exit";
			at: number;
			sessionId: string;
			attempt: number;
			pid: number;
			code: number | null;
			signal: string | null;
	  };

export async function superviseInteractiveWorker(options: {
	sessionId: string;
	argv: readonly string[];
	maxRestarts: number;
	spawnWorker: (launch: WorkerLaunch) => WorkerHandle;
	now?: () => number;
	record?: (event: SupervisorEvent) => void;
	signal?: AbortSignal;
}): Promise<WorkerExit & { attempts: number }> {
	const now = options.now ?? Date.now;
	for (let attempt = 0; attempt <= options.maxRestarts; attempt += 1) {
		if (options.signal?.aborted) {
			const signal = options.signal.reason === "SIGINT" ? "SIGINT" : "SIGTERM";
			return { code: signal === "SIGINT" ? 130 : 143, signal, attempts: attempt };
		}
		const worker = options.spawnWorker({
			sessionId: options.sessionId,
			argv: [...options.argv],
			attempt,
		});
		options.record?.({
			type: "worker_start",
			at: now(),
			sessionId: options.sessionId,
			attempt,
			pid: worker.pid,
		});
		let aborted = false;
		const onAbort = () => {
			aborted = true;
			worker.kill(options.signal?.reason === "SIGINT" ? "SIGINT" : "SIGTERM");
		};
		options.signal?.addEventListener("abort", onAbort, { once: true });
		const exit = await worker.exited;
		options.signal?.removeEventListener("abort", onAbort);
		options.record?.({
			type: "worker_exit",
			at: now(),
			sessionId: options.sessionId,
			attempt,
			pid: worker.pid,
			code: exit.code,
			signal: exit.signal,
		});
		if (
			aborted ||
			(exit.code === 0 && exit.signal === null) ||
			attempt === options.maxRestarts
		) {
			return { ...exit, attempts: attempt + 1 };
		}
	}

	throw new Error("unreachable supervisor state");
}
