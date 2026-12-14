import { afterEach, describe, expect, test } from "bun:test";
import {
	clearPendingWireReplyTargets,
	isLoopbackRelay,
	isWireMessageAccepted,
	isWireSenderAllowed,
	setPendingWireReplyTo,
	takeWireReplyTargets,
} from "./wire-listener-singleton.ts";

afterEach(() => clearPendingWireReplyTargets());

describe("Wire listener admission", () => {
	test("fails closed unless the sender is explicitly allowlisted", () => {
		expect(isWireSenderAllowed("peer-a", undefined)).toBe(false);
		expect(isWireSenderAllowed("peer-a", " , ")).toBe(false);
		expect(isWireSenderAllowed("peer-a", "peer-b, peer-c")).toBe(false);
		expect(isWireSenderAllowed("peer-a", "peer-b, peer-a")).toBe(true);
	});

	test("loopback relays are detected, remote ones are not", () => {
		expect(isLoopbackRelay(undefined)).toBe(true);
		expect(isLoopbackRelay("ws://127.0.0.1:9741")).toBe(true);
		expect(isLoopbackRelay("ws://localhost:9741")).toBe(true);
		expect(isLoopbackRelay("http://127.0.0.1:9741")).toBe(true);
		expect(isLoopbackRelay("wss://relay.example.com")).toBe(false);
	});

	test("no list: loopback peers are accepted, remote relay stays deny-all", () => {
		expect(isWireMessageAccepted("any-peer", "ws://127.0.0.1:9741", undefined)).toBe(
			true,
		);
		expect(isWireMessageAccepted("any-peer", undefined, undefined)).toBe(true);
		expect(isWireMessageAccepted("any-peer", "wss://mesh.example.com", undefined)).toBe(
			false,
		);
	});

	test("an explicit list always wins over the loopback trust default", () => {
		expect(isWireMessageAccepted("peer-a", "ws://127.0.0.1:9741", "peer-a")).toBe(
			true,
		);
		expect(isWireMessageAccepted("peer-x", "ws://127.0.0.1:9741", "peer-a")).toBe(
			false,
		);
		expect(isWireMessageAccepted("peer-x", "wss://remote", " ")).toBe(false);
	});
});

describe("Wire reply targets", () => {
	test("preserves each distinct concurrent request in arrival order", () => {
		setPendingWireReplyTo({ to: "peer-a", correlationId: "R1" });
		setPendingWireReplyTo({ to: "peer-b", correlationId: "R2" });
		setPendingWireReplyTo({ to: "peer-a", correlationId: "R1" });
		expect(takeWireReplyTargets()).toEqual([
			{ to: "peer-a", correlationId: "R1" },
			{ to: "peer-b", correlationId: "R2" },
		]);
	});

	test("clears a failed turn's targets so they cannot leak into a later turn", () => {
		setPendingWireReplyTo({ to: "peer-a", correlationId: "R1" });
		clearPendingWireReplyTargets();
		expect(takeWireReplyTargets()).toEqual([]);
	});
});
