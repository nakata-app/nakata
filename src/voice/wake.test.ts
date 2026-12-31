import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startWakeListener } from "./wake.ts";

test("startWakeListener keeps a UTF-8 stderr message split across chunks intact", async () => {
	const dir = mkdtempSync(join(tmpdir(), "voice-wake-bin-"));
	const fake = join(dir, "python3");
	// Fake python helper: write 'ağb' split mid-char on stderr, then exit 1 so the
	// listener reports it via onSystem.
	writeFileSync(
		fake,
		[
			"#!/bin/sh",
			`node -e 'const b=Buffer.from("ağb","utf8");process.stderr.write(b.subarray(0,2));setTimeout(()=>{process.stderr.write(b.subarray(2));process.exit(1)},40)'`,
		].join("\n"),
	);
	chmodSync(fake, 0o755);
	const prevPath = process.env.PATH;
	process.env.PATH = `${dir}:${prevPath ?? ""}`;
	try {
		const messages: string[] = [];
		const handle = startWakeListener(
			{},
			{
				onSubmit: () => {},
				onSystem: (m) => messages.push(m),
				isBusy: () => false,
			},
		);
		// Wait for the error report from the failing child.
		const deadline = Date.now() + 5_000;
		while (
			!messages.some((m) => m.includes("Wake listener error")) &&
			Date.now() < deadline
		) {
			await new Promise((r) => setTimeout(r, 25));
		}
		handle.stop();
		const reported = messages.join("\n");
		expect(reported).toContain("ağb");
		expect(reported).not.toContain("\uFFFD");
	} finally {
		process.env.PATH = prevPath;
	}
}, 15_000);
