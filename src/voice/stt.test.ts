import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadVoiceConfig } from "./config.ts";
import { transcribe } from "./stt.ts";

test("transcribe local keeps a UTF-8 transcript split across stdout chunks intact", async () => {
	const dir = mkdtempSync(join(tmpdir(), "voice-stt-bin-"));
	const fake = join(dir, "python3");
	// Fake python helper: write 'ağb' split mid-char on stdout, then exit 0.
	writeFileSync(
		fake,
		[
			"#!/bin/sh",
			`node -e 'const b=Buffer.from("ağb","utf8");process.stdout.write(b.subarray(0,2));setTimeout(()=>{process.stdout.write(b.subarray(2));process.exit(0)},40)'`,
		].join("\n"),
	);
	chmodSync(fake, 0o755);
	const prevPath = process.env.PATH;
	process.env.PATH = `${dir}:${prevPath ?? ""}`;
	try {
		const result = await transcribe("ignored.wav", {
			...loadVoiceConfig(),
			local: true,
		});
		expect(result).toBe("ağb");
		expect(result).not.toContain("\uFFFD");
	} finally {
		process.env.PATH = prevPath;
	}
});
