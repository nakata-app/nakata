import { describe, expect, test } from "bun:test";
import type { InspectableDetail, InspectableSession } from "../director/session-list.ts";
import type { SwarmInspectorNavState } from "./session-ops-controller.ts";
import { mainView, swarmFrame } from "./swarm-nav.ts";
import { handleSwarmSubmit } from "./swarm-submit.ts";

describe("handleSwarmSubmit", () => {
	test("drills main -> swarm -> worker and confirms pending cancel inside swarmInspector", async () => {
		const inspector: SwarmInspectorNavState = {
			stack: [mainView()],
			selected: 0,
			scroll: 5,
			confirmCancel: null,
			savedScroll: 0,
		};
		const sessions: InspectableSession[] = [
			{ id: "sw-1", kind: "fleet", label: "Fleet", status: "running" } as InspectableSession,
		];
		const detail: InspectableDetail = {
			id: "sw-1",
			kind: "fleet",
			label: "Fleet",
			status: "running",
			workers: [{ index: 0, type: "explore" }],
		} as InspectableDetail;
		const cancelled: string[] = [];
		let renders = 0;

		const deps = {
			getCwd: () => "/tmp",
			getOwnerId: () => "owner-1",
			getSwarmInspector: () => inspector,
			inspectorSessions: () => sessions,
			inspectorDetail: () => detail,
			getFleetFocus: () => null,
			getFleetGroups: () => [],
			isComposerEmpty: () => true,
			hasAnyOverlayOpen: () => false,
			openSwarmWorkerView: () => {},
			requestRender: () => {
				renders += 1;
			},
			cancelSession: (async (_kind: string, id: string) => {
				cancelled.push(id);
				return true;
			}) as never,
		};

		// Drill main -> swarm -> worker
		expect(handleSwarmSubmit(deps)).toBe(true);
		expect(inspector.stack).toHaveLength(2);
		expect(handleSwarmSubmit(deps)).toBe(true);
		expect(inspector.stack).toHaveLength(3);

		// Confirm pending cancel on swarm view invokes cancelSession
		inspector.stack = [mainView(), swarmFrame("sw-1", "fleet", "Fleet")];
		inspector.confirmCancel = "sw-1";
		expect(handleSwarmSubmit(deps)).toBe(true);
		expect(inspector.confirmCancel).toBeNull();
		await Bun.sleep(5);
		expect(cancelled).toEqual(["sw-1"]);
		expect(renders).toBeGreaterThanOrEqual(4);
	});

	test("opens focused fleet worker only when composer is empty and no overlay is open", () => {
		const opened: Array<{ id: string; idx?: number }> = [];
		const runningSession = {
			id: "sw-9",
			kind: "fleet",
			label: "Fleet",
			status: "running",
		} as InspectableSession;

		const baseDeps = {
			getCwd: () => "/tmp",
			getOwnerId: () => "owner-1",
			getSwarmInspector: () => null,
			inspectorSessions: () => [],
			inspectorDetail: () => null,
			getFleetFocus: () => 2,
			getFleetGroups: () => [
				{ sessionId: "sw-9", source: "fleet", workers: [{ index: 2 }] } as never,
			],
			isComposerEmpty: () => false,
			hasAnyOverlayOpen: () => false,
			openSwarmWorkerView: (s: InspectableSession, idx?: number) => {
				opened.push({ id: s.id, idx });
			},
			requestRender: () => {},
			listSessions: (() => [runningSession]) as never,
		};

		// Non-empty composer -> falls through
		expect(handleSwarmSubmit(baseDeps)).toBe(false);
		expect(opened).toHaveLength(0);

		// Open overlay -> falls through
		expect(
			handleSwarmSubmit({ ...baseDeps, isComposerEmpty: () => true, hasAnyOverlayOpen: () => true }),
		).toBe(false);

		// Empty composer + no overlay -> opens focused worker view
		expect(handleSwarmSubmit({ ...baseDeps, isComposerEmpty: () => true })).toBe(true);
		expect(opened).toEqual([{ id: "sw-9", idx: 2 }]);
	});
});
