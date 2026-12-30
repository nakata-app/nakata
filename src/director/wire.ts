// One place that wires the director dispatchers (Zeus, background Zeus, Nest,
// Fleet, Workflow) onto a ToolContext. Headless, the TUI and the peer-MCP
// runtime used to carry three copies of this block; keeping it here stops them
// drifting apart.
import type { McpIsolationHooks } from "../mcp/security-proxy.ts";
import { resolveWorkerProvider, zeusWorkerModel } from "../provider/index.ts";
import type { ToolContext } from "../tools/types.ts";
import { makeDispatchFleet } from "./fleet.ts";
import { makeDispatchNest } from "./nest.ts";
import { makeDispatchWorkflow } from "./runtime.ts";
import {
	dispatchZeusInBackground,
	joinZeusBackground,
	makeDispatchZeus,
	type ZeusProgressEvent,
} from "./zeus.ts";

type ZeusDeps = Parameters<typeof makeDispatchZeus>[0];

export interface DirectorWiring {
	ctx: ToolContext;
	provider: ZeusDeps["provider"];
	model: string;
	maxTokens: number;
	registry: ZeusDeps["baseRegistry"];
	permission: ZeusDeps["permission"];
	hooks: ZeusDeps["hooks"];
	signal: ZeusDeps["signal"];
	delegationIsolation?: McpIsolationHooks;
	/** Live progress for Zeus, background Zeus, Nest and Fleet, tagged with its source. */
	onProgress?: (event: ZeusProgressEvent) => void;
}

export function wireDirectors(w: DirectorWiring): void {
	const { ctx, model } = w;
	const base = {
		provider: w.provider,
		maxTokens: w.maxTokens,
		baseRegistry: w.registry,
		baseCtx: ctx,
		permission: w.permission,
		hooks: w.hooks,
		signal: w.signal,
		...(w.delegationIsolation ? { delegationIsolation: w.delegationIsolation } : {}),
	};
	// Only add the key when a listener exists, so callers without one pass the
	// same dependency objects as before.
	const progress = (source: "zeus" | "nest" | "fleet" | "workflow") =>
		w.onProgress
			? { onProgress: (ev: ZeusProgressEvent) => w.onProgress!({ ...ev, source }) }
			: {};

	const workerModel = zeusWorkerModel(model);
	const workerProvider = resolveWorkerProvider(w.provider, model, workerModel);
	const workerBase = { ...base, provider: workerProvider };
	ctx.dispatchZeus = makeDispatchZeus({ ...workerBase, model, workerModel, ...progress("zeus") });
	// Background Zeus (DISPATCH EARLY, JOIN LATE): same workers, returns a
	// session handle immediately so the main agent keeps working.
	const zeusDeps = { ...workerBase, model, workerModel, ...progress("zeus") };
	ctx.dispatchZeusBackground = (tasks, options) => dispatchZeusInBackground(zeusDeps, tasks, options);
	ctx.joinZeus = (sessionId) => joinZeusBackground(sessionId);
	ctx.dispatchNest = makeDispatchNest({ ...workerBase, model: workerModel, depth: 0, ...progress("nest") });
	ctx.dispatchFleet = makeDispatchFleet({ ...workerBase, workerModel, ...progress("fleet") });
	ctx.dispatchWorkflow = makeDispatchWorkflow({ ...base, model, ...progress("workflow") });
}
