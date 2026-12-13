// Generic swarm navigation stack. NOT Zeus-only: the same stack drives
// Nakata → Zeus → worker, Nakata → Fleet → worker, Nakata → Nest → child →
// worker, Nakata → Swarm → worker. Viewing never controls execution: push/pop
// only changes which session the viewport renders, workers keep running.
// Parent view state (scroll offset, follow mode, selection) is preserved on
// entry and restored on exit; only follow mode returns to the live bottom.

export type SwarmViewKind = "zeus" | "fleet" | "nest" | "swarm" | "redteam" | "agent" | "workflow";

export interface ViewFrame {
	kind: "main" | "swarm" | "worker";
	sessionId?: string;
	workerIndex?: number;
	viewKind?: SwarmViewKind;
	label: string;
	/** Parent viewport state to restore on pop. */
	scrollOffset?: number;
	follow?: boolean;
	selected?: number;
}

export function breadcrumb(stack: ViewFrame[]): string {
	return stack.map((f) => f.label).join(" › ");
}

export function pushView(stack: ViewFrame[], frame: ViewFrame): ViewFrame[] {
	return [...stack, frame];
}

export function popView(stack: ViewFrame[]): { stack: ViewFrame[]; exited?: ViewFrame } {
	if (stack.length <= 1) return { stack };
	return { stack: stack.slice(0, -1), exited: stack[stack.length - 1] };
}

export function currentView(stack: ViewFrame[]): ViewFrame {
	return stack[stack.length - 1]!;
}

export function mainView(): ViewFrame {
	return { kind: "main", label: "Nakata" };
}

export function swarmFrame(
	sessionId: string,
	viewKind: SwarmViewKind,
	label: string,
	preserved?: { scrollOffset?: number; follow?: boolean; selected?: number },
): ViewFrame {
	return { kind: "swarm", sessionId, viewKind, label, ...preserved };
}

export function workerFrame(
	sessionId: string,
	workerIndex: number,
	label: string,
): ViewFrame {
	return { kind: "worker", sessionId, workerIndex, label };
}
