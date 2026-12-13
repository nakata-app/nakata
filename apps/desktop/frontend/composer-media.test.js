import { describe, expect, test } from "bun:test";
import { pickAudioMime, pickDroppedImageUrl, speakableText } from "./composer-media.js";

describe("composer-media helpers", () => {
	test("pickDroppedImageUrl extracts uri-list, img src, data URL, or image URL", () => {
		expect(pickDroppedImageUrl("# comment\nhttps://example.com/a.png\n", "", "")).toBe("https://example.com/a.png");
		expect(pickDroppedImageUrl("", '<img src="https://cdn.example.com/pic.jpg">', "")).toBe("https://cdn.example.com/pic.jpg");
		expect(pickDroppedImageUrl("", "", "data:image/png;base64,AAA")).toBe("data:image/png;base64,AAA");
		expect(pickDroppedImageUrl("", "", "https://example.com/photo.webp?w=800")).toBe("https://example.com/photo.webp?w=800");
		expect(pickDroppedImageUrl("", "", "just plain text")).toBeNull();
	});

	test("speakableText strips code fences, inline code, links, and markdown punctuation", () => {
		const md = "# Heading\nSee [docs](https://example.com) and `npm test`.\n```js\nconsole.log(1);\n```\n**Done!**";
		const out = speakableText(md);
		expect(out).toBe("Heading See docs and npm test. Done!");
	});

	test("pickAudioMime selects first supported MIME type", () => {
		const fake = { isTypeSupported: (m) => m === "audio/mp4" };
		expect(pickAudioMime(fake)).toBe("audio/mp4");
		expect(pickAudioMime({ isTypeSupported: () => false })).toBe("");
		expect(pickAudioMime(null)).toBe("");
	});
});
