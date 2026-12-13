import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
	MAX_ATTACH_BYTES,
	MAX_ATTACHMENTS,
	attachmentKind,
	buildPrompt,
	formatSize,
	maxBytesFor,
	splitAttachmentRefs,
	truncateText,
} from "./attachments.js";

describe("formatSize", () => {
	test("handles zero and small byte counts", () => {
		expect(formatSize(0)).toBe("0 B");
		expect(formatSize(1)).toBe("1 B");
		expect(formatSize(430)).toBe("430 B");
	});
	test("formats KB with one decimal below 10 KB", () => {
		expect(formatSize(1024)).toBe("1.0 KB");
		expect(formatSize(5 * 1024)).toBe("5.0 KB");
		expect(formatSize(12 * 1024)).toBe("12 KB");
	});
	test("formats MB", () => {
		expect(formatSize(2 * 1024 * 1024)).toBe("2.0 MB");
	});
});

describe("truncateText", () => {
	test("returns short text unchanged", () => {
		expect(truncateText("hello")).toBe("hello");
	});
	test("caps long text with an ellipsis", () => {
		const out = truncateText("x".repeat(100), 10);
		expect(out.length).toBeLessThan(100);
		expect(out.endsWith("… (truncated)")).toBe(true);
	});
	test("handles non-string input", () => {
		expect(truncateText(null)).toBe("");
	});
});

describe("buildPrompt", () => {
	const file = {
		name: "foo.ts",
		path: "src/foo.ts",
		content: "export const x = 1;",
		bytes: 24,
	};

	test("returns the prompt unchanged with no files", () => {
		expect(buildPrompt("do a thing")).toBe("do a thing");
		expect(buildPrompt("do a thing", [])).toBe("do a thing");
	});

	test("appends an attached file block", () => {
		const out = buildPrompt("fix the bug", [file]);
		expect(out).toContain("fix the bug");
		expect(out).toContain("Attached file: src/foo.ts (24 B)");
		expect(out).toContain("export const x = 1;");
	});

	test("skips oversized files", () => {
		const big = {
			...file,
			bytes: MAX_ATTACH_BYTES + 1,
		};
		expect(buildPrompt("hi", [big])).toBe("hi");
	});

	test("joins multiple files with blank lines", () => {
		const b = { ...file, name: "b.ts", path: "b.ts", content: "let y;" };
		const out = buildPrompt("", [file, b]);
		expect(out).toContain("src/foo.ts");
		expect(out).toContain("b.ts");
		expect(out.split("\n\n---\n\n")).toHaveLength(1); // separator only when prompt exists
	});

	test("truncates long file content inside the prompt", () => {
		const long = { ...file, content: "z".repeat(30_000), bytes: 30_000 };
		const out = buildPrompt("p", [long]);
		expect(out).toContain("… (truncated)");
	});
});

test("images and binaries are attached by path, text inline", () => {
	expect(attachmentKind("shot.PNG", new Uint8Array([1, 2]))).toBe("image");
	expect(attachmentKind("doc.pdf", new Uint8Array([37, 80, 0, 1]))).toBe("file");
	expect(attachmentKind("notes.md", new TextEncoder().encode("# hi"))).toBe("text");
	expect(maxBytesFor("image")).toBe(5 * 1024 * 1024);
	const prompt = buildPrompt("what is this?", [
		{ name: "shot.png", kind: "image", savedPath: "~/.nakata/attachments/17-shot.png", bytes: 10 },
		{ name: "a.txt", path: "a.txt", content: "hello", bytes: 5 },
	]);
	expect(prompt).toContain("Attached image: shot.png @~/.nakata/attachments/17-shot.png");
	expect(prompt).toContain("hello");
	// The engine only resolves @mentions preceded by whitespace.
	expect(/(^|\s)@~\/\.nakata\/attachments\/17-shot\.png/.test(prompt)).toBe(true);
});

test("image-generation command receives real --img paths with numbered role metadata", () => {
	const prompt = buildPrompt("/image editorial portrait --model nakata", [
		{ name: "model.jpg", kind: "image", referenceRole: "MODEL", savedPath: "~/.nakata/attachments/1-model.jpg", bytes: 10 },
		{ name: "fabric.png", kind: "image", referenceRole: "PRODUCT", savedPath: "~/.nakata/attachments/2-fabric.png", bytes: 10 },
	]);
	expect(prompt).toContain("--img ~/.nakata/attachments/1-model.jpg");
	expect(prompt).toContain("--img ~/.nakata/attachments/2-fabric.png");
	expect(prompt).toContain("Reference image roles: Image 1 = MODEL (model.jpg); Image 2 = PRODUCT (fabric.png)");
	const shown = splitAttachmentRefs(prompt);
	expect(shown.text).toBe("/image editorial portrait --model nakata");
	expect(shown.refs).toEqual([
		{ kind: "image", role: "MODEL", name: "model.jpg", path: "~/.nakata/attachments/1-model.jpg" },
		{ kind: "image", role: "PRODUCT", name: "fabric.png", path: "~/.nakata/attachments/2-fabric.png" },
	]);
});

test("composer permits ten image references for Nano Banana 2.1", () => {
	expect(MAX_ATTACHMENTS).toBe(10);
});

test("image reference roles reach the model and survive history rendering", () => {
	const prompt = buildPrompt("Create a fashion campaign", [
		{ name: "model.jpg", kind: "image", referenceRole: "MODEL", savedPath: "~/.nakata/attachments/1-model.jpg", bytes: 10 },
		{ name: "pose.jpg", kind: "image", referenceRole: "POSE", savedPath: "~/.nakata/attachments/2-pose.jpg", bytes: 10 },
	]);
	expect(prompt).toContain("Attached image [MODEL]: model.jpg @~/.nakata/attachments/1-model.jpg");
	expect(prompt).toContain("Attached image [POSE]: pose.jpg @~/.nakata/attachments/2-pose.jpg");
	expect(splitAttachmentRefs(prompt).refs).toEqual([
		{ kind: "image", role: "MODEL", name: "model.jpg", path: "~/.nakata/attachments/1-model.jpg" },
		{ kind: "image", role: "POSE", name: "pose.jpg", path: "~/.nakata/attachments/2-pose.jpg" },
]);
});

test("sent attachment references split back out for display", () => {
	const prompt = buildPrompt("look", [
		{ name: "shot.png", kind: "image", savedPath: "~/.nakata/attachments/17-shot.png", bytes: 10 },
	]);
	expect(splitAttachmentRefs(prompt)).toEqual({
		text: "look",
		refs: [{ kind: "image", name: "shot.png", path: "~/.nakata/attachments/17-shot.png" }],
	});
	expect(splitAttachmentRefs("plain").refs).toEqual([]);
	const onlyImage = buildPrompt("", [{ name: "x.png", kind: "image", savedPath: "~/.nakata/attachments/1-x.png", bytes: 1 }]);
	expect(splitAttachmentRefs(onlyImage).text).toBe("");
});


test("packaged desktop CSP allows local blob previews and attributed Wikimedia travel photos", () => {
	const config = JSON.parse(readFileSync(new URL("../src-tauri/tauri.conf.json", import.meta.url), "utf8"));
	const images = config.app.security.csp
		.split(";")
		.map((directive) => directive.trim())
		.find((directive) => directive.startsWith("img-src "));
	const connect = config.app.security.csp
		.split(";")
		.map((directive) => directive.trim())
		.find((directive) => directive.startsWith("connect-src "));
	expect(config.identifier).toBe("com.nakata.desktop");
	expect(images).toContain("img-src 'self' data: blob:");
	expect(images).toContain("https://upload.wikimedia.org");
	expect(images).toContain("https://thumb.wikimedia.org");
	expect(connect).toContain("https://nakata.app");
});

test("video and audio attach as media paths with a how-to hint that the chat hides", async () => {
	const { attachmentKind, maxBytesFor, MAX_MEDIA_BYTES, buildPrompt, splitAttachmentRefs } = await import("./attachments.js");
	expect(attachmentKind("clip.MP4", new Uint8Array([0, 1]))).toBe("video");
	expect(attachmentKind("voice.m4a", new Uint8Array([0]))).toBe("audio");
	expect(maxBytesFor("video")).toBe(MAX_MEDIA_BYTES);
	const sent = buildPrompt("ne var bunda?", [{ name: "clip.mp4", kind: "video", savedPath: "~/.nakata/attachments/1-clip.mp4", bytes: 9 }]);
	expect(sent).toContain("Attached video: clip.mp4 @~/.nakata/attachments/1-clip.mp4");
	expect(sent).toContain("ffmpeg");
	const shown = splitAttachmentRefs(sent);
	expect(shown.text).toBe("ne var bunda?");
	expect(shown.refs).toEqual([{ kind: "video", name: "clip.mp4", path: "~/.nakata/attachments/1-clip.mp4" }]);
});
