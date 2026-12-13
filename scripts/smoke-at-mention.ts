// Smoke test for @-file mention expansion (src/cli/at-mention.ts). Hermetic:
// builds a temp dir with real files and exercises the matcher + reader edge
// cases (email-skip, missing, trailing punctuation, dedupe, directory, binary,
// caps). No network, no engine.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expandAtMentions, extractDroppedImages } from "../src/cli/at-mention.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
	if (cond) {
		pass++;
		console.error(`  ok   ${name}`);
	} else {
		fail++;
		console.error(`  FAIL ${name}`);
	}
}

function main(): void {
	const dir = mkdtempSync(join(tmpdir(), "svelka-at-"));
	try {
		writeFileSync(join(dir, "foo.txt"), "FOO_CONTENT_123", "utf8");
		writeFileSync(join(dir, "a.txt"), "AAA", "utf8");
		writeFileSync(join(dir, "b.txt"), "BBB", "utf8");
		writeFileSync(join(dir, "notes.txt"), "NOTES", "utf8");
		mkdirSync(join(dir, "subdir"));
		// A binary file: contains a NUL byte.
		writeFileSync(join(dir, "bin.dat"), Buffer.from([0x41, 0x00, 0x42]));

		// 1. basic attach
		{
			const r = expandAtMentions("look at @foo.txt please", dir);
			check("basic: file attached", r.attached.includes("foo.txt"));
			check("basic: content injected", r.text.includes("FOO_CONTENT_123"));
			check("basic: section header present", r.text.includes("# Referenced files"));
			check("basic: original text preserved", r.text.startsWith("look at @foo.txt please"));
		}

		// 2. email-like "@" (preceded by a non-space char) must NOT match
		{
			const r = expandAtMentions("mail me at bob@notes.txt now", dir);
			check("email: not attached (mid-word @)", r.attached.length === 0);
			check("email: text unchanged", r.text === "mail me at bob@notes.txt now");
		}

		// 3. missing file → nothing attached, text unchanged
		{
			const r = expandAtMentions("see @does-not-exist.txt", dir);
			check("missing: nothing attached", r.attached.length === 0);
			check("missing: text unchanged", r.text === "see @does-not-exist.txt");
		}

		// 4. trailing sentence punctuation trimmed
		{
			const r = expandAtMentions("open @foo.txt.", dir);
			check("trailing-dot: file resolved", r.attached.includes("foo.txt"));
		}

		// 5. dedupe: same file twice → attached once
		{
			const r = expandAtMentions("@foo.txt and again @foo.txt", dir);
			check("dedupe: attached once", r.attached.filter((p) => p === "foo.txt").length === 1);
		}

		// 6. directory → skipped (not a file)
		{
			const r = expandAtMentions("check @subdir here", dir);
			check("directory: skipped", r.attached.length === 0);
		}

		// 7. binary → attached as omitted-note, not raw bytes
		{
			const r = expandAtMentions("read @bin.dat", dir);
			check("binary: attached", r.attached.includes("bin.dat"));
			check("binary: contents omitted", r.text.includes("binary file, contents omitted"));
		}

		// 8. no mentions → unchanged, empty attached
		{
			const r = expandAtMentions("just a plain prompt, no refs", dir);
			check("plain: unchanged", r.text === "just a plain prompt, no refs");
			check("plain: empty attached", r.attached.length === 0);
		}

		// 9. multiple distinct files
		{
			const r = expandAtMentions("compare @a.txt with @b.txt", dir);
			check("multi: both attached", r.attached.includes("a.txt") && r.attached.includes("b.txt"));
			check("multi: both contents", r.text.includes("AAA") && r.text.includes("BBB"));
		}

		// 10. mention at start of string
		{
			const r = expandAtMentions("@a.txt is the file", dir);
			check("start-of-string: attached", r.attached.includes("a.txt"));
		}

		// 11. file larger than the per-file cap, with 3-byte chars straddling the
		// 64KB boundary → truncated at a char boundary, no U+FFFD replacement char.
		{
			writeFileSync(join(dir, "big.txt"), Buffer.from("€".repeat(22000), "utf8"));
			const r = expandAtMentions("see @big.txt", dir);
			check("bigfile: attached", r.attached.includes("big.txt"));
			check("bigfile: truncation marker present", r.text.includes("truncated to first"));
			check("bigfile: no U+FFFD at the cut", !r.text.includes("�"));
		}

		// 12. TOTAL_CAP is a BYTE budget: 4-byte emoji files whose char count is under
		// the cap but byte count exceeds it must NOT all attach (the old char-count
		// accounting leaked up to 4x).
		{
			const emoji = "😀".repeat(17000); // ~68KB bytes, ~17k chars; trimmed to 64KB/file
			for (let i = 0; i < 5; i++) {
				writeFileSync(join(dir, `big${i}.txt`), Buffer.from(emoji, "utf8"));
			}
			const r = expandAtMentions(
				"@big0.txt @big1.txt @big2.txt @big3.txt @big4.txt",
				dir,
			);
			check("byte-cap: not all 5 large multibyte files attach (cap in bytes)", r.attached.length < 5);
		}

		// 13. a file whose content contains a ``` fence must be quoted with a LONGER
		// fence so it cannot close the block early and inject prompt text.
		{
			writeFileSync(join(dir, "fence.txt"), "before\n```\nINJECTED LINE\n```\nafter", "utf8");
			const r = expandAtMentions("review @fence.txt", dir);
			check("fence: file attached", r.attached.includes("fence.txt"));
			check("fence: body content still present", r.text.includes("INJECTED LINE"));
			check("fence: quoted with a fence longer than the body's backtick run", r.text.includes("````"));
		}

		// --- extractDroppedImages: drag-drop a file onto the terminal (no @) ---

		// 14. bare absolute image path -> one image, base64'd, stripped from text.
		{
			const img = join(dir, "shot.png");
			writeFileSync(img, Buffer.from("PNGDATA"));
			const r = extractDroppedImages(`look ${img} here`, dir);
			check("dropped: bare path -> one image", r.images.length === 1);
			check("dropped: correct mime (png)", r.images[0]?.mediaType === "image/png");
			check("dropped: base64 data present", (r.images[0]?.data.length ?? 0) > 0);
			check("dropped: path stripped from text", !r.text.includes(img));
			check("dropped: surrounding words kept", r.text.includes("look") && r.text.includes("here"));
		}

		// 15. single-quoted path WITH A SPACE (Terminal.app drag-drop format).
		{
			const img = join(dir, "My Photo.jpg");
			writeFileSync(img, Buffer.from("JPG"));
			const r = extractDroppedImages(`'${img}'`, dir);
			check("dropped: quoted-with-space detected", r.images.length === 1);
			check("dropped: jpg -> image/jpeg", r.images[0]?.mediaType === "image/jpeg");
			check("dropped: quoted path stripped", !r.text.includes("My Photo"));
		}

		// 16. file:// URL form (some terminals emit this).
		{
			const img = join(dir, "pic.webp");
			writeFileSync(img, Buffer.from("WEBP"));
			const r = extractDroppedImages(`file://${img}`, dir);
			check("dropped: file:// detected as webp", r.images.length === 1 && r.images[0]?.mediaType === "image/webp");
		}

		// 17. iTerm2 backslash-escaped space in a bare path.
		{
			const img = join(dir, "two words.gif");
			writeFileSync(img, Buffer.from("GIF"));
			const escaped = img.replace(/ /g, "\\ ");
			const r = extractDroppedImages(`see ${escaped}`, dir);
			check("dropped: backslash-escaped space detected", r.images.length === 1 && r.images[0]?.mediaType === "image/gif");
		}

		// 18. EDGE: an absolute-looking image path that does NOT exist is left
		// untouched (no false positive on a path typed inside a sentence).
		{
			const r = extractDroppedImages("/Users/nobody/ghost.png is gone", dir);
			check("dropped: nonexistent path ignored", r.images.length === 0);
			check("dropped: text unchanged for ghost path", r.text === "/Users/nobody/ghost.png is gone");
		}

		// 19. EDGE: non-image extension is ignored even if the file exists.
		{
			const doc = join(dir, "notes2.txt");
			writeFileSync(doc, "x");
			const r = extractDroppedImages(`${doc}`, dir);
			check("dropped: non-image extension ignored", r.images.length === 0);
		}

		// 20. EDGE: a directory with an image-looking name is skipped (not a file).
		{
			const d = join(dir, "fake.png");
			mkdirSync(d);
			const r = extractDroppedImages(`${d}`, dir);
			check("dropped: directory skipped", r.images.length === 0);
		}

		// 21. EDGE: image over the 5MB cap -> reported, not attached.
		{
			const big = join(dir, "huge.png");
			writeFileSync(big, Buffer.alloc(5 * 1024 * 1024 + 1));
			const r = extractDroppedImages(`${big}`, dir);
			check("dropped: oversize not attached", r.images.length === 0);
			check("dropped: oversize reported in errors", r.errors.some((e) => e.includes("too large")));
		}

		// 22. dedupe: same dropped path twice -> one image.
		{
			const img = join(dir, "dup.png");
			writeFileSync(img, Buffer.from("D"));
			const r = extractDroppedImages(`${img} and ${img}`, dir);
			check("dropped: dedupe to one", r.images.length === 1);
		}

		// 23. multiple distinct dropped images -> all attached.
		{
			const a = join(dir, "m1.png");
			const b = join(dir, "m2.jpeg");
			writeFileSync(a, Buffer.from("A"));
			writeFileSync(b, Buffer.from("B"));
			const r = extractDroppedImages(`${a} ${b}`, dir);
			check("dropped: multiple attached", r.images.length === 2);
		}

		// 24. no path at all -> empty, text preserved.
		{
			const r = extractDroppedImages("just a plain prompt", dir);
			check("dropped: plain prompt no images", r.images.length === 0);
			check("dropped: plain text preserved", r.text === "just a plain prompt");
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}

	console.error(`\nsmoke-at-mention: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

await main();
