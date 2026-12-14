import { expect, test } from "bun:test";
import { ACP_AUTH_METHODS } from "./server.ts";

// The ACP registry CI drops agents whose initialize response has no
// "agent" or "terminal" auth method.
test("ACP declares a terminal auth method for the registry", () => {
	const terminal = ACP_AUTH_METHODS.find((m) => m.type === "terminal");
	expect(terminal).toBeDefined();
	expect(terminal?.args).toEqual([]);
});
