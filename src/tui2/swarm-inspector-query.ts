import {
	type InspectableDetail,
	type InspectableSession,
	listInspectableSessions,
	sessionDetail,
} from "../director/session-list.ts";
import { currentView, type ViewFrame } from "./swarm-nav.ts";

/** The slice of the swarm-inspector state these read-only queries need. */
export interface InspectorState {
	stack: ViewFrame[];
}

export interface SwarmInspectorQueryDeps {
	getInspector: () => InspectorState | null;
	getCwd: () => string;
	ownerId: () => string;
}

/**
 * Swarm inspector helpers: live data is resolved per frame from the session
 * stores, so an open inspector always shows current state while execution
 * continues untouched underneath.
 */
export function inspectorSessions(deps: SwarmInspectorQueryDeps): InspectableSession[] {
	const inspector = deps.getInspector();
	return inspector ? listInspectableSessions(deps.getCwd(), deps.ownerId()) : [];
}

export function inspectorDetail(deps: SwarmInspectorQueryDeps): InspectableDetail | null {
	const inspector = deps.getInspector();
	if (!inspector) return null;
	const cur = currentView(inspector.stack);
	// Worker frames carry no kind of their own; resolve through the
	// parent session frame.
	const frame = cur.kind === "worker" ? inspector.stack[inspector.stack.length - 2] : cur;
	if (!frame || frame.kind !== "swarm" || !frame.sessionId || !frame.viewKind) return null;
	if (frame.viewKind === "agent") return null;
	return sessionDetail(frame.viewKind, frame.sessionId, deps.getCwd(), deps.ownerId()) ?? null;
}

/** Selectable row count at the current inspector level (list/session/worker). */
export function inspectorRowCount(deps: SwarmInspectorQueryDeps): number {
	const inspector = deps.getInspector();
	if (!inspector) return 0;
	const cur = currentView(inspector.stack);
	if (cur.kind === "main") return inspectorSessions(deps).length;
	const d = inspectorDetail(deps);
	if (cur.kind === "swarm") return d?.workers.length ?? 0;
	return 0;
}
