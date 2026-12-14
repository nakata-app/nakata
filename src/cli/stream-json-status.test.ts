import { expect, test } from "bun:test";
import { streamJsonEventLine } from "./stream-json.ts";

test("a provider retry notice becomes a status line; other activity stays off stdout", () => {
	expect(streamJsonEventLine({ type: "activity", activity: { id: "retry-wait-1", phase: "recovering", message: "Waiting 3s before retrying the connection. The same task will resume." } } as never)).toEqual({
		type: "status",
		content: "Waiting 3s before retrying the connection. The same task will resume.",
	});
	expect(streamJsonEventLine({ type: "activity", activity: { phase: "reading", message: "Reading files" } } as never)).toBeNull();
});
