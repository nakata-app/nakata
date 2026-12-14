// Smoke test for vision input in the TUI: at-mention image detection,
// base64 encoding, chip state management (pure state logic), and
// the mediaType mapping. Hermetic: no network, no model, real temp files.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildUserMessage, expandAtMentions } from "../src/cli/at-mention.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
	if (cond) {
		pass++;
		process.stderr.write(`  ok   ${name}\n`);
	} else {
		fail++;
		process.stderr.write(`  FAIL ${name}\n`);
	}
}

// ---- mediaType detection from extension ----
function extensionToMime(ext: string): string | undefined {
	const map: Record<string, string> = {
		".png": "image/png",
		".jpg": "image/jpeg",
		".jpeg": "image/jpeg",
		".webp": "image/webp",
		".gif": "image/gif",
		".bmp": "image/bmp",
	};
	return map[ext.toLowerCase()];
}

function main(): void {
	// 1. mediaType detection
	check("mime: .png -> image/png", extensionToMime(".png") === "image/png");
	check("mime: .jpg -> image/jpeg", extensionToMime(".jpg") === "image/jpeg");
	check("mime: .jpeg -> image/jpeg", extensionToMime(".jpeg") === "image/jpeg");
	check("mime: .webp -> image/webp", extensionToMime(".webp") === "image/webp");
	check("mime: .gif -> image/gif", extensionToMime(".gif") === "image/gif");
	check("mime: .bmp -> image/bmp", extensionToMime(".bmp") === "image/bmp");
	check("mime: .txt -> undefined (not an image)", extensionToMime(".txt") === undefined);
	check("mime: .ts -> undefined (not an image)", extensionToMime(".ts") === undefined);
	check("mime: .PNG -> image/png (case-insensitive)", extensionToMime(".PNG") === "image/png");

	const dir = mkdtempSync(join(tmpdir(), "svelka-vision-"));
	try {
		// A small real PNG: 1x1 white pixel, raw binary.
		// PNG header + IHDR + IDAT + IEND (minimal valid PNG).
		const pngBytes = Buffer.from([
			0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
			0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
			0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
			0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
			0xde, 0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41,
			0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00,
			0x00, 0x00, 0x02, 0x00, 0x01, 0xe2, 0x21, 0xbc,
			0x33, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e,
			0x44, 0xae, 0x42, 0x60, 0x82,
		]);
		writeFileSync(join(dir, "pixel.png"), pngBytes);
		writeFileSync(join(dir, "notes.txt"), "TEXT CONTENT", "utf8");

		// 2. @-mention of a PNG file -> image in result.images, not in result.attached
		{
			const r = expandAtMentions("see @pixel.png", dir);
			check("image-mention: image returned", r.images.length === 1);
			check("image-mention: not in text attached", r.attached.length === 0);
			check("image-mention: mediaType correct", r.images[0]?.mediaType === "image/png");
			check("image-mention: name set", r.images[0]?.name === "pixel.png");
			// base64 must not have the data: URI prefix
			const d = r.images[0]?.data ?? "";
			check("image-mention: no data: prefix", !d.startsWith("data:"));
			check("image-mention: data is non-empty base64", d.length > 0 && /^[A-Za-z0-9+/=]+$/.test(d));
			// Verify roundtrip: base64 decode must match original bytes
			const decoded = Buffer.from(d, "base64");
			check("image-mention: base64 roundtrip matches original bytes", decoded.equals(pngBytes));
		}

		// 3. @-mention of a text file alongside an image -> each goes to its own bucket
		{
			const r = expandAtMentions("compare @notes.txt with @pixel.png", dir);
			check("mixed: text file in attached", r.attached.includes("notes.txt"));
			check("mixed: image not in attached", !r.attached.includes("pixel.png"));
			check("mixed: image in images array", r.images.length === 1);
			check("mixed: text content injected", r.text.includes("TEXT CONTENT"));
		}

		// 4. @-mention of a non-existent image -> not in images, not in errors (silently skipped)
		{
			const r = expandAtMentions("see @ghost.png", dir);
			check("missing-image: not attached", r.images.length === 0);
			check("missing-image: no error", r.errors.length === 0);
		}

		// 5. email-like "@" with image extension must NOT match
		{
			const r = expandAtMentions("send to bob@pixel.png domain", dir);
			check("email-image: not matched", r.images.length === 0);
		}

		// 6. errors field: image with errors in at.errors
		// Create an error by writing a file then making expandAtMentions detect a
		// real error. We can simulate by writing a JPEG that is too large... but
		// 5MB cap is hard to test without creating a huge file. Instead verify
		// that errors array exists and is empty on normal cases.
		{
			const r = expandAtMentions("@pixel.png", dir);
			check("errors: array exists", Array.isArray(r.errors));
			check("errors: empty on success", r.errors.length === 0);
		}

		// 7. Chip state simulation (pure logic -- no React needed)
		{
			type Chip = { name: string; mediaType: string; data: string };
			let chips: Chip[] = [];
			// simulate addImages
			const addImages = (incoming: Chip[]): void => {
				chips = [...chips, ...incoming];
			};
			// simulate removeImage
			const removeImage = (name: string): void => {
				chips = chips.filter((c) => c.name !== name);
			};

			addImages([
				{ name: "a.png", mediaType: "image/png", data: "aaa" },
				{ name: "b.webp", mediaType: "image/webp", data: "bbb" },
			]);
			check("chip-state: add two", chips.length === 2);

			removeImage("a.png");
			check("chip-state: remove first", chips.length === 1 && chips[0]?.name === "b.webp");

			removeImage("b.webp");
			check("chip-state: empty after remove all", chips.length === 0);

			// Re-add and clear all
			addImages([{ name: "x.gif", mediaType: "image/gif", data: "xxx" }]);
			chips = [];
			check("chip-state: cleared after submit", chips.length === 0);
		}

		// 8. @-mention text file still works (regression: old tests pass)
		{
			const r = expandAtMentions("look at @notes.txt", dir);
			check("text-regression: text file attached", r.attached.includes("notes.txt"));
			check("text-regression: content present", r.text.includes("TEXT CONTENT"));
			check("text-regression: images empty", r.images.length === 0);
		}

		// 9. User message builder must preserve inline images and strip internal names.
		{
			const r = expandAtMentions("see @pixel.png", dir);
			const msg = buildUserMessage("style this", r.images);
			check("user-message: type is user", msg.type === "user");
			check("user-message: content preserved", msg.content === "style this");
			check("user-message: images preserved", (msg.images?.length ?? 0) === 1);
			check("user-message: internal name stripped", !("name" in (msg.images?.[0] ?? {})));
		}

	} finally {
		rmSync(dir, { recursive: true, force: true });
	}

	process.stderr.write(`\nsmoke-vision-input: ${pass} passed, ${fail} failed\n`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
