import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createCooldownGate,
	createHourlyLimiter,
	outboxContent,
} from "./whatsapp-personal-runtime.ts";
import { buildStylePrimer, shouldProcess } from "./whatsapp-personal-style.ts";
import type { WAMessage } from "./whatsapp-personal-types.ts";

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

test("createHourlyLimiter caps per key within the current hour", () => {
	const allow = createHourlyLimiter(2);
	expect(allow("a@s.whatsapp.net")).toBe(true);
	expect(allow("a@s.whatsapp.net")).toBe(true);
	expect(allow("a@s.whatsapp.net")).toBe(false);
	expect(allow("b@s.whatsapp.net")).toBe(true);
});

test("createCooldownGate blocks repeats inside cooldown window", () => {
	const realNow = Date.now;
	let now = 1_000_000;
	Date.now = () => now;
	try {
		const due = createCooldownGate(1000);
		expect(due("a@s.whatsapp.net")).toBe(true);
		expect(due("a@s.whatsapp.net")).toBe(false);
		expect(due("b@s.whatsapp.net")).toBe(true);
		now += 1000;
		expect(due("a@s.whatsapp.net")).toBe(true);
	} finally {
		Date.now = realNow;
	}
});

test("outboxContent maps text and file extensions cleanly", () => {
	expect(outboxContent({ jid: "a@s.whatsapp.net", text: "selam" })).toEqual({
		text: "selam",
	});
	expect(() => outboxContent({ jid: "a@s.whatsapp.net" })).toThrow();

	const dir = mkdtempSync(join(tmpdir(), "wa-outbox-"));
	tempDirs.push(dir);
	const imgPath = join(dir, "pic.png");
	const vidPath = join(dir, "clip.mp4");
	const docPath = join(dir, "notes.pdf");
	writeFileSync(imgPath, "pngbytes");
	writeFileSync(vidPath, "mp4bytes");
	writeFileSync(docPath, "pdfbytes");

	const img = outboxContent({ jid: "a@s.whatsapp.net", path: imgPath, caption: "hi" });
	expect(img.caption).toBe("hi");
	expect(img.image).toBeInstanceOf(Buffer);

	const vid = outboxContent({ jid: "a@s.whatsapp.net", path: vidPath });
	expect(vid.mimetype).toBe("video/mp4");
	expect(vid.video).toBeInstanceOf(Buffer);

	const doc = outboxContent({ jid: "a@s.whatsapp.net", path: docPath });
	expect(doc.fileName).toBe("notes.pdf");
	expect(doc.document).toBeInstanceOf(Buffer);
});

test("shouldProcess enforces allowlist, non-fromMe, and text presence", () => {
	const allow = new Set(["friend@s.whatsapp.net"]);
	const makeMsg = (overrides: Partial<WAMessage["key"]>, text: string | null): WAMessage => ({
		key: {
			id: "m1",
			remoteJid: "friend@s.whatsapp.net",
			fromMe: false,
			...overrides,
		},
		message: text === null ? null : { conversation: text },
	});

	expect(shouldProcess(makeMsg({ fromMe: true }, "hi"), allow)).toEqual({
		ok: false,
	});
	expect(
		shouldProcess(makeMsg({ remoteJid: "stranger@s.whatsapp.net" }, "hi"), allow),
	).toEqual({
		ok: false,
	});
	expect(shouldProcess(makeMsg({}, null), allow)).toEqual({
		ok: false,
	});
	expect(shouldProcess(makeMsg({}, "naber"), allow)).toEqual({
		ok: true,
		jid: "friend@s.whatsapp.net",
		id: "m1",
		text: "naber",
	});
});

test("buildStylePrimer includes samples, incoming message, and optional humor note", () => {
	const withHumor = buildStylePrimer(
		["eyvallah", "olur tabii"],
		"yarin bulusalim mi",
		true,
	);
	expect(withHumor).toContain("- eyvallah");
	expect(withHumor).toContain("- olur tabii");
	expect(withHumor).toContain("yarin bulusalim mi");
	expect(withHumor).toContain("espri yapmana izin var");

	const withoutHumor = buildStylePrimer(["tamamdir"], "saat kacta", false);
	expect(withoutHumor).toContain("- tamamdir");
	expect(withoutHumor).not.toContain("espri yapmana izin var");
});
