import { describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import {
	ensureNakataHomeStorage,
	legacySvelkaStateHome,
	nakataStateHome,
} from "./nakata-storage.ts";

function tempHome(): string {
	return mkdtempSync(join(tmpdir(), "nakata-storage-"));
}

describe("Nakata storage migration", () => {
	test("migrates legacy state atomically and leaves a compatibility alias", () => {
		const home = tempHome();
		try {
			const legacy = legacySvelkaStateHome(home);
			mkdirSync(legacy, { recursive: true });
			writeFileSync(join(legacy, "auth.json"), "token");
			const result = ensureNakataHomeStorage(home);
			expect(result.status).toBe("migrated");
			expect(readFileSync(join(nakataStateHome(home), "auth.json"), "utf8")).toBe("token");
			expect(lstatSync(legacy).isSymbolicLink()).toBe(true);
			expect(realpathSync(legacy)).toBe(realpathSync(nakataStateHome(home)));
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("fresh installs create ~/.nakata and a legacy alias", () => {
		const home = tempHome();
		try {
			const result = ensureNakataHomeStorage(home);
			expect(result.status).toBe("created");
			expect(existsSync(nakataStateHome(home))).toBe(true);
			expect(realpathSync(legacySvelkaStateHome(home))).toBe(realpathSync(nakataStateHome(home)));
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("does not silently merge divergent state trees", () => {
		const home = tempHome();
		try {
			mkdirSync(nakataStateHome(home));
			mkdirSync(legacySvelkaStateHome(home));
			writeFileSync(join(nakataStateHome(home), "new"), "1");
			writeFileSync(join(legacySvelkaStateHome(home), "old"), "1");
			const result = ensureNakataHomeStorage(home);
			expect(result.status).toBe("conflict");
			expect(lstatSync(legacySvelkaStateHome(home)).isSymbolicLink()).toBe(false);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
});
