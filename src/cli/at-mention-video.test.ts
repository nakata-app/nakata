import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expandAtMentions, extractDroppedImages } from "./at-mention.ts";

test("an @-mentioned video is described by path and format, not as an omitted binary", () => {
	const dir = mkdtempSync(join(tmpdir(), "nk-at-video-"));
	try {
		writeFileSync(join(dir, "clip.mp4"), Buffer.from([0, 0, 0, 24, 102, 116, 121, 112, 0, 1, 2, 3]));
		const out = expandAtMentions("bu videoda ne var? @clip.mp4", dir);
		expect(out.attached).toEqual(["clip.mp4"]);
		expect(out.text).toContain("Format: MP4");
		expect(out.text).toContain(`Path: ${join(dir, "clip.mp4")}`);
		expect(out.text).not.toContain("binary file, contents omitted");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("10WH oversized images are rejected before reading full file bytes", () => {
	const dir = mkdtempSync(join(tmpdir(), "nk-at-bigimg-"));
	try {
		const bigPath = join(dir, "huge.png");
		writeFileSync(bigPath, Buffer.alloc(6 * 1024 * 1024, 0x41));
		const expanded = expandAtMentions("check @huge.png", dir);
		expect(expanded.images).toHaveLength(0);
		expect(expanded.errors[0]).toContain("image too large");
		expect(expanded.errors[0]).toContain("6291456 bytes");

		const dropped = extractDroppedImages(bigPath, dir);
		expect(dropped.images).toHaveLength(0);
		expect(dropped.errors[0]).toContain("image too large");
		expect(dropped.errors[0]).toContain("6291456 bytes");

		// Small valid PNG still attaches cleanly.
		const tiny = Buffer.alloc(32, 0);
		tiny[0] = 0x89;
		tiny[1] = 0x50;
		tiny[2] = 0x4e;
		tiny[3] = 0x47;
		tiny.writeUInt32BE(16, 16);
		tiny.writeUInt32BE(12, 20);
		const tinyPath = join(dir, "ok.png");
		writeFileSync(tinyPath, tiny);
		const ok = expandAtMentions("check @ok.png", dir);
		expect(ok.images).toHaveLength(1);
		expect(ok.images[0]?.width).toBe(16);
		expect(ok.images[0]?.height).toBe(12);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
