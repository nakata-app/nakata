import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path";
import { buildProjectLearningBatch, markProjectLearningBatch } from "./project-learning.ts";
describe("project learning", () => {
 test("bounds input, filters obvious secrets, and skips processed range", () => { const home = mkdtempSync(join(tmpdir(), "taste-")); const commits = [{ sha: "abc", subject: "prefer small patch", files: ["a.ts"], diff: "+const safe = true\n+api_key = SECRET\n+small change" }]; const batch = buildProjectLearningBatch("p", commits, { home, maxDiffChars: 1000 }); expect(batch).not.toBeNull(); expect(batch!.text).toContain("small change"); expect(batch!.text).not.toContain("api_key"); markProjectLearningBatch("p", batch!, home); expect(buildProjectLearningBatch("p", commits, { home })).toBeNull(); });
});
