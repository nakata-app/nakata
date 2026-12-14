import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expandAtMentions } from "./at-mention.ts";

test("an @-mentioned video is described by path and format, not as an omitted binary", () => {
	const dir = mkdtempSync(join(tmpdir(), "nk-at-video-"));
	writeFileSync(join(dir, "clip.mp4"), Buffer.from([0, 0, 0, 24, 102, 116, 121, 112, 0, 1, 2, 3]));
	const out = expandAtMentions("bu videoda ne var? @clip.mp4", dir);
	expect(out.attached).toEqual(["clip.mp4"]);
	expect(out.text).toContain("Format: MP4");
	expect(out.text).toContain(`Path: ${join(dir, "clip.mp4")}`);
	expect(out.text).not.toContain("binary file, contents omitted");
});
