import { describe, expect, it } from "bun:test";
import { windowDisplayMessages } from "./App.tsx";
import type { DisplayMessage } from "./types.ts";

describe("windowDisplayMessages visible flow", () => {
	it("keeps tool and thinking cards in chronological transcript order", () => {
		const messages: DisplayMessage[] = [
			{ kind: "assistant", text: "before", live: false },
			{
				kind: "tool",
				id: "read-1",
				name: "Read",
				status: "ok",
				preview: "src/a.ts",
			},
			{ kind: "thinking", text: "checking evidence" },
			{ kind: "assistant", text: "after", live: false },
		];

		const view = windowDisplayMessages(messages, 100, false);

		expect(view.committedMessages.map((message) => message.kind)).toEqual([
			"assistant",
			"tool",
			"thinking",
			"assistant",
		]);
	});
});
