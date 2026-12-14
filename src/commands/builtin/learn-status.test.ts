import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createAgentSkill,
	recordSkillInjection,
	recordSkillUse,
} from "../../skills/store.ts";
import { renderLearnStatus } from "./learn-status.ts";

describe("learn-status evidence semantics", () => {
	test("reports exposure separately from assessed outcome", () => {
		const home = mkdtempSync(join(tmpdir(), "learn-status-"));
		try {
			createAgentSkill({
				home,
				name: "auth-evidence",
				description: "Auth evidence",
				body: "Check src/auth.ts",
				provenance: {
					episodeId: "episode",
					outcome: "VERIFIED",
					checks: ["auth regression"],
				},
			});
			recordSkillInjection({ home, name: "auth-evidence", executionId: "execution" });

			const exposed = renderLearnStatus(home);
			expect(exposed).toContain("1 exposed · 0 assessed");
			expect(exposed).not.toContain("100% success");
			expect(exposed).toContain("Historical counters may predate execution-scoped tracking");

			recordSkillUse({
				home,
				name: "auth-evidence",
				success: false,
				executionId: "execution",
			});
			const assessed = renderLearnStatus(home);
			expect(assessed).toContain("1 exposed · 1 assessed: 0 ok, 1 fail (0%)");
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
});
