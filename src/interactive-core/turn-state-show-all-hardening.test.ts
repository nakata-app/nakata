import { expect, test } from "bun:test";
import { createTurnState } from "./turn-state.ts";

test("full-transcript mode keeps retiring rows instead of disabling storage bounds", () => {
	const state = createTurnState({
		maxRows: 1,
		maxLiveTextBytes: 128,
		maxTranscriptBytes: 128,
	});
	state.setShowAll(true);

	for (let i = 0; i < 2_250; i++) {
		state.apply({ type: "system", content: `row-${i}`, isError: false });
	}

	const full = state.snapshot();
	// maxRows=1 => RETIRED_CAP=max(2000, 8). showAll may expose the retained
	// archive plus the one hot row, but it must not retain the entire run.
	expect(full.rows.length).toBeLessThanOrEqual(2_001);
	expect(full.rows.at(-1)?.content).toBe("row-2249");
	expect(full.hiddenRows).toBeGreaterThan(0);

	state.setShowAll(false);
	const bounded = state.snapshot();
	expect(bounded.rows).toHaveLength(1);
	expect(bounded.rows[0]?.content).toBe("row-2249");
});
