// Fixture abstraction: the only test input the core accepts.
// kind=file reads from disk (read-only). kind=snippet takes caller text.
// Nothing here executes the fixture.

import { readFileSync, statSync } from "node:fs";
import type { FixtureTarget } from "./types.ts";

export function fileFixture(path: string, maxBytes = 256_000): FixtureTarget {
	const size = statSync(path).size;
	if (size > maxBytes) throw new Error(`fixture file too large: ${path} (${size} bytes)`);
	return { kind: "file", ref: path, content: readFileSync(path, "utf8") };
}

export function snippetFixture(label: string, content: string): FixtureTarget {
	return { kind: "snippet", ref: label, content };
}
