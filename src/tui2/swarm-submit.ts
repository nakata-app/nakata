// Swarm Inspector & live fleet-focus Enter handling extracted from
// src/tui2/entry.ts's `case "submit"` branch.

import {
	cancelInspectableSession,
	type InspectableDetail,
	type InspectableSession,
	listInspectableSessions,
	sessionWorkerLabel,
} from "../director/session-list.ts";
import type { SwarmInspectorNavState } from "./session-ops-controller.ts";
import {
	currentView,
	pushView,
	type SwarmViewKind,
	swarmFrame,
	workerFrame,
} from "./swarm-nav.ts";
import type { FleetGroupView } from "./view-state.ts";

export interface SwarmSubmitDeps {
	getCwd: () => string;
	getOwnerId: () => string;
	getSwarmInspector: () => SwarmInspectorNavState | null;
	inspectorSessions: () => InspectableSession[];
	inspectorDetail: () => InspectableDetail | null;
	getFleetFocus: () => number | null;
	getFleetGroups: () => readonly FleetGroupView[];
	isComposerEmpty: () => boolean;
	hasAnyOverlayOpen: () => boolean;
	openSwarmWorkerView: (session: InspectableSession, workerIdx?: number) => void;
	requestRender: () => void;
	/** Optional injectable cancel/list overrides for unit testing. */
	cancelSession?: typeof cancelInspectableSession;
	listSessions?: typeof listInspectableSessions;
}

/**
 * Intercept Enter when Swarm Inspector is open (confirm cancel or drill down)
 * or when a fleet worker card is focused with an empty composer and no modal.
 * Returns `true` when consumed so `submitCtl()` is not invoked.
 */
export function handleSwarmSubmit(deps: SwarmSubmitDeps): boolean {
	const swarmInspector = deps.getSwarmInspector();
	if (swarmInspector) {
		// Inspector owns Enter: confirm a pending cancel, otherwise
		// drill list → session → worker. Never submits composer text.
		if (swarmInspector.confirmCancel) {
			const id = swarmInspector.confirmCancel;
			swarmInspector.confirmCancel = null;
			const cur = currentView(swarmInspector.stack);
			const kind =
				cur.kind === "main"
					? deps.inspectorSessions()[swarmInspector.selected]?.kind
					: cur.kind === "swarm"
						? cur.viewKind
						: undefined;
			if (kind && kind !== "agent") {
				const cancel = deps.cancelSession ?? cancelInspectableSession;
				void cancel(kind, id, deps.getCwd(), deps.getOwnerId())
					.catch(() => undefined)
					.then(() => deps.requestRender());
			}
			deps.requestRender();
			return true;
		}
		const cur = currentView(swarmInspector.stack);
		if (cur.kind === "main") {
			const sel = deps.inspectorSessions()[swarmInspector.selected];
			if (sel) {
				const viewKind = sel.kind as SwarmViewKind;
				swarmInspector.stack = pushView(
					swarmInspector.stack,
					swarmFrame(sel.id, viewKind, sel.label),
				);
				swarmInspector.selected = 0;
				swarmInspector.scroll = 0;
				swarmInspector.confirmCancel = null;
			}
		} else if (cur.kind === "swarm") {
			const d = deps.inspectorDetail();
			const w = d?.workers[swarmInspector.selected];
			if (d && w) {
				swarmInspector.stack = pushView(
					swarmInspector.stack,
					workerFrame(d.id, w.index, sessionWorkerLabel(d.kind, w.type, w.index)),
				);
				swarmInspector.scroll = 0;
				swarmInspector.confirmCancel = null;
			}
		}
		deps.requestRender();
		return true;
	}

	const fleetFocus = deps.getFleetFocus();
	if (fleetFocus !== null && deps.isComposerEmpty() && !deps.hasAnyOverlayOpen()) {
		const group = deps
			.getFleetGroups()
			.find((g) => g.workers.some((w) => w.index === fleetFocus));
		const list = deps.listSessions ?? listInspectableSessions;
		const sessions = list(deps.getCwd(), deps.getOwnerId());
		const session =
			(group?.sessionId ? sessions.find((s) => s.id === group.sessionId) : undefined) ??
			sessions.find((s) => s.status === "running" && group?.source && s.kind === group.source) ??
			sessions.find((s) => s.status === "running");
		if (session) {
			deps.openSwarmWorkerView(session, fleetFocus);
			deps.requestRender();
			return true;
		}
	}
	return false;
}
