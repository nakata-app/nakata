import { describe, expect, test } from "bun:test";
import { isWireAcknowledgement, type WireMessage } from "./wire-listener.ts";

function msg(text: string, status?: WireMessage["status"]): WireMessage {
	return {
		id: "m1",
		from: "peer",
		kind: "reply",
		text,
		status,
	} as WireMessage;
}

describe("isWireAcknowledgement", () => {
	test("status=acknowledged is always an ack regardless of text", () => {
		expect(isWireAcknowledgement(msg("here is the real answer", "acknowledged"))).toBe(true);
	});

	test("recognizes the legacy English whole-payload ack", () => {
		expect(isWireAcknowledgement(msg("Received. I'm checking this now."))).toBe(true);
	});

	test("recognizes the Turkish whole-payload ack peers send by default", () => {
		expect(isWireAcknowledgement(msg("Mesajın alındı ve inbox'a işlendi."))).toBe(true);
	});

	test("is case- and whitespace-insensitive on legacy ack text", () => {
		expect(isWireAcknowledgement(msg("  MESAJIN ALINDI VE INBOX'A İŞLENDİ.  "))).toBe(true);
	});

	test("does not swallow a real answer that merely mentions an ack phrase", () => {
		expect(
			isWireAcknowledgement(
				msg("Mesajın alındı ve inbox'a işlendi diyen peer 337s sonra timeout verdi."),
			),
		).toBe(false);
	});

	test("a normal content reply is not an ack", () => {
		expect(isWireAcknowledgement(msg("143"))).toBe(false);
	});
});
