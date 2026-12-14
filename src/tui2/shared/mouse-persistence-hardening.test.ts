import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { persistTuiMouseMode } from "../../config/settings.ts";

test("mouse preference persistence failure cannot escape the TUI input path", () => {
	const home = mkdtempSync(join(tmpdir(), "svelka-mouse-persist-"));
	try {
		// Block the expected settings directory with a regular file so the
		// subsequent mkdir/write fails deterministically without relying on host
		// permission bits (CI may run with elevated privileges).
		writeFileSync(join(home, ".svelka"), "not a directory");
		expect(() => persistTuiMouseMode("full", "/tmp/project", home)).not.toThrow();
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});
