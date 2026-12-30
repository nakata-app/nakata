import { AsyncLocalStorage } from "node:async_hooks";

// Keep host-owned wait policy out of model arguments, hooks and replay history.
// Parallel tool calls have independent cancellation scopes.
export interface BackgroundSnapshot {
	id: string;
	cursor: string;
	observedAt: number;
}

export const backgroundWait = new AsyncLocalStorage<{
	signal?: AbortSignal;
	steering?: AbortSignal;
	previous?: BackgroundSnapshot;
	remember?: (snapshot: BackgroundSnapshot) => void;
}>();
