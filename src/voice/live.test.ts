import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startLiveDictation } from "./live.ts";

test("startLiveDictation keeps a UTF-8 transcript split across stdout chunks intact", async () => {
	const dir = mkdtempSync(join(tmpdir(), "voice-live-bin-"));
	const fake = join(dir, "python3");
	// Fake python helper: signal ready on stderr, then write 'ağb' split mid-char on stdout.
	writeFileSync(
		fake,
		[
			"#!/bin/sh",
			`node -e 'const b=Buffer.from("ağb","utf8");process.stdout.write(b.subarray(0,2));setTimeout(()=>{process.stdout.write(b.subarray(2));process.exit(0)},40)'`,
			"echo svelka-live-ready >&2",
			"wait",
		].join("\n"),
	);
	chmodSync(fake, 0o755);
	const prevPath = process.env.PATH;
	process.env.PATH = `${dir}:${prevPath ?? ""}`;
	try {
		const result = await startLiveDictation({ inputDevice: "default" });
		expect(result).toBe("ağb");
		expect(result).not.toContain("\uFFFD");
	} finally {
		process.env.PATH = prevPath;
	}
});
