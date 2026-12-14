import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AttachedImage, VideoRef } from "../cli/at-mention.ts";
import {
	createAttachmentController,
	seedInitialTranscript,
} from "./attachment-controller.ts";

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

// Minimal 1x1 valid PNG bytes
const TINY_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
	"base64",
);

describe("createAttachmentController", () => {
	test("memoizes thumbnails and bounds the cache at 64 entries", () => {
		let calls = 0;
		const ctl = createAttachmentController({
			getCwd: () => "/tmp",
			getInput: () => ({ text: "", cursor: 0 }),
			getAttachedImages: () => [],
			setAttachedImages: () => {},
			getAttachedVideos: () => [],
			setAttachedVideos: () => {},
			clearPasteChips: () => {},
			turnState: { apply: () => 0 },
			generateThumbnail: (p) => {
				calls += 1;
				return `thumb:${p}`;
			},
		});

		expect(ctl.thumbnailFor("/img/0.png")).toBe("thumb:/img/0.png");
		expect(ctl.thumbnailFor("/img/0.png")).toBe("thumb:/img/0.png");
		expect(calls).toBe(1);

		// Insert 64 more distinct paths to evict /img/0.png
		for (let i = 1; i <= 64; i += 1) {
			ctl.thumbnailFor(`/img/${i}.png`);
		}
		expect(calls).toBe(65);
		// /img/0.png was evicted so requesting it recomputes
		ctl.thumbnailFor("/img/0.png");
		expect(calls).toBe(66);
	});

	test("attaches dropped images, strips raw bytes in metadata, and reconciles removed chips", () => {
		const dir = mkdtempSync(join(tmpdir(), "nakata-attach-ctl-"));
		tempDirs.push(dir);
		const imgPath = join(dir, "sample.png");
		writeFileSync(imgPath, TINY_PNG);

		const input = { text: imgPath, cursor: imgPath.length };
		let attachedImages: AttachedImage[] = [];
		let attachedVideos: VideoRef[] = [];
		let clearedPasteChips = 0;
		const applied: unknown[] = [];

		const ctl = createAttachmentController({
			getCwd: () => dir,
			getInput: () => input,
			getAttachedImages: () => attachedImages,
			setAttachedImages: (imgs) => {
				attachedImages = imgs;
			},
			getAttachedVideos: () => attachedVideos,
			setAttachedVideos: (vids) => {
				attachedVideos = vids;
			},
			clearPasteChips: () => {
				clearedPasteChips += 1;
			},
			turnState: {
				apply: (ev) => applied.push(ev),
			},
			generateThumbnail: () => "b64thumb",
		});

		// Non-media text passes through untouched
		expect(ctl.attachDroppedPaths("plain text without files")).toBe("plain text without files");

		// Dropped PNG attaches and rewrites composer text
		ctl.attachComposerPaths();
		expect(attachedImages).toHaveLength(1);
		expect(input.text).toContain("[Image #1]");
		expect(clearedPasteChips).toBe(1);

		const meta = ctl.attachmentMetadata();
		expect(meta).toHaveLength(1);
		expect(meta[0]).toMatchObject({
			kind: "image",
			thumbnailBase64: "b64thumb",
		});
		expect("data" in meta[0]!).toBe(false);

		// Clearing chip from composer reconciles attachedImages back to empty
		input.text = "";
		input.cursor = 0;
		ctl.reconcileAttachments();
		expect(attachedImages).toHaveLength(0);
	});
});

describe("seedInitialTranscript", () => {
	test("emits welcome banner when initialMessages is empty", () => {
		const applied: unknown[] = [];
		seedInitialTranscript({ apply: (ev) => applied.push(ev) }, [], "Welcome to Nakata");
		expect(applied).toEqual([
			{ type: "system", content: "Welcome to Nakata", isError: false },
		]);
	});

	test("replays user, assistant, activity, and system display messages in order", () => {
		const applied: unknown[] = [];
		seedInitialTranscript(
			{ apply: (ev) => applied.push(ev) },
			[
				{ kind: "user", text: "hi" },
				{ kind: "assistant", text: "hello" },
				{ kind: "activity", text: "Reading" },
				{ kind: "system", text: "notice" },
			],
			"unused banner",
		);
		expect(applied.map((e) => (e as { type: string }).type)).toEqual([
			"user",
			"text",
			"finish",
			"activity",
			"system",
		]);
	});
});
