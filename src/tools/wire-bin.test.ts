import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveWireBin } from "./wire-bin.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "nakata-wire-bin-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

describe("resolveWireBin contract stat cache", () => {
	test("caches durable contract result per (mtimeMs, size, ino) and invalidates when binary changes", () => {
		const home = makeTempDir();
		const wireDir = join(home, ".nakata", "wire");
		const wirePath = join(wireDir, "wire");
		const cachePath = join(home, ".nakata", "cache", "wire-contract.json");
		const countFile = join(home, "probe-count.txt");
		mkdirSync(wireDir, { recursive: true });

		writeFileSync(
			wirePath,
			`#!/bin/sh
printf x >> "${countFile}"
if [ "$1" = "listen" ]; then echo "--json"; exit 0; fi
if [ "$1" = "post" ]; then exit 0; fi
exit 0
`,
			{ mode: 0o755 },
		);

		const first = resolveWireBin({ home, envPath: "", cachePath });
		expect(first).toBe(wirePath);
		expect(readFileSync(countFile, "utf8")).toBe("xx");

		// Second call with unchanged binary stat hits cache (zero new subprocess invocations).
		const second = resolveWireBin({ home, envPath: "", cachePath });
		expect(second).toBe(wirePath);
		expect(readFileSync(countFile, "utf8")).toBe("xx");

		// Replace binary with one lacking `post` (different size/mtime) -> invalidated & rejected.
		const fallbackPath = join(home, "bin", "wire");
		mkdirSync(join(home, "bin"), { recursive: true });
		writeFileSync(
			fallbackPath,
			`#!/bin/sh
if [ "$1" = "listen" ]; then echo "--json"; exit 0; fi
exit 0
`,
			{ mode: 0o755 },
		);
		chmodSync(wirePath, 0o755);
		writeFileSync(
			wirePath,
			`#!/bin/sh
printf x >> "${countFile}"
if [ "$1" = "listen" ]; then echo "--json"; exit 0; fi
if [ "$1" = "post" ]; then exit 2; fi
exit 0
`,
			{ mode: 0o755 },
		);

		const third = resolveWireBin({ home, envPath: "", cachePath });
		expect(third).toBe(fallbackPath);
		expect(readFileSync(countFile, "utf8")).toBe("xxxx");
	});
});
