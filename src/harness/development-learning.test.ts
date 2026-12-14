import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordVerifiedDevelopmentLesson } from "./development-loop.ts";
import { readCorrectionState } from "../corrections/store.ts";

function git(cwd: string, args: string[]): string {
	return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

test("verified development lessons need two independent runs before promotion", async () => {
	const root = mkdtempSync(join(tmpdir(), "svelka-development-learning-"));
	const home = mkdtempSync(join(tmpdir(), "svelka-development-home-"));
	try {
		git(root, ["init"]);
		git(root, ["config", "user.email", "test@example.com"]);
		git(root, ["config", "user.name", "Svelka Test"]);
		writeFileSync(join(root, "x.txt"), "x\n");
		git(root, ["add", "x.txt"]);
		git(root, ["commit", "-m", "initial"]);

		const lesson = "Prefer bounded read-only discovery before serialized writes.";
		const first = await recordVerifiedDevelopmentLesson({ root, home, runId: "run-a", lesson });
		expect(first?.candidate?.status).toBe("candidate");
		const second = await recordVerifiedDevelopmentLesson({ root, home, runId: "run-b", lesson });
		expect(second?.candidate?.status).toBe("promoted");

		const state = readCorrectionState({ home });
		expect(state.candidates).toHaveLength(1);
		expect(state.candidates[0]?.sessionIds).toEqual(expect.arrayContaining(["run-a", "run-b"]));
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(home, { recursive: true, force: true });
	}
});
