import { expect, test } from "bun:test";
import type { TranscriptRow } from "../interactive-core/turn-state.ts";
import { buildActivityStream } from "./activity-model.ts";

function row(partial: Partial<TranscriptRow> & Pick<TranscriptRow, "id" | "kind">): TranscriptRow {
	return {
		revision: 0,
		content: "",
		status: "complete",
		collapsed: false,
		...partial,
	};
}

test("backend activity phase transition closes the previous tool group", () => {
	const result = buildActivityStream([
		row({ id: "edit-1", kind: "tool", name: "Edit", preview: "src/a.ts", status: "live", diff: "-old\n+new" }),
		row({ id: "verify-narration", kind: "activity", content: "Running verification.", phase: "verifying" }),
		row({ id: "verify-1", kind: "tool", name: "Test", preview: "bun test", status: "live" }),
	]);

	expect(result.map((item) => item.id)).toEqual([
		"activity-edit-1",
		"verify-narration",
		"activity-verify-1",
	]);
	expect(result[0]?.activityPhase).toBe("edit");
	expect(result[0]?.status).toBe("complete");
	expect(result[1]?.phase).toBe("verifying");
	expect(result[2]?.activityPhase).toBe("verify");
	expect(result[2]?.status).toBe("live");
});
