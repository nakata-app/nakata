import { expect, test } from "bun:test";
import { parsePeerComposerCommand } from "./peer-command.ts";

test("peer composer command supports select, local, explicit send, and shorthand send", () => {
	expect(parsePeerComposerCommand("/peer")).toEqual({ kind: "list" });
	expect(parsePeerComposerCommand("/peer list")).toEqual({ kind: "list" });
	expect(parsePeerComposerCommand("/peer A")).toEqual({
		kind: "select",
		target: "A",
	});
	expect(parsePeerComposerCommand("/peer local")).toEqual({ kind: "local" });
	expect(parsePeerComposerCommand("/peer send B selam dünya")).toEqual({
		kind: "send",
		target: "B",
		message: "selam dünya",
		select: false,
	});
	expect(parsePeerComposerCommand("/peer A selam")).toEqual({
		kind: "send",
		target: "A",
		message: "selam",
		select: true,
	});
	expect(parsePeerComposerCommand("normal prompt")).toBeNull();
});
