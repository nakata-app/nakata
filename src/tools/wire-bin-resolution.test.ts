import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveWireBin, supportsDurableWireContract } from "./wire-bin.ts";

const WIRE_STUB =
	'#!/bin/sh\ncase "$1:$2" in\n  listen:--help) echo "--json" ;;\n  post:--help) echo "post" ;;\n  *) exit 0 ;;\nesac\n';

function installWireStub(path: string): void {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, WIRE_STUB);
	chmodSync(path, 0o700);
}

test("resolveWireBin prefers Nakata install path and preserves legacy fallbacks", () => {
	const home = mkdtempSync(join(tmpdir(), "nakata-wire-path-"));
	const candidates = [
		join(home, ".nakata", "wire", "wire"),
		join(home, ".svelka", "wire", "wire"),
		join(home, "bin", "wire"),
		join(home, "Projects", "wire", "target", "release", "wire"),
	] as const;
	try {
		for (const candidate of candidates) installWireStub(candidate);

		expect(resolveWireBin({ home })).toBe(candidates[0]);

		rmSync(candidates[0]);
		expect(resolveWireBin({ home })).toBe(candidates[1]);

		rmSync(candidates[1]);
		expect(resolveWireBin({ home })).toBe(candidates[2]);

		rmSync(candidates[2]);
		expect(resolveWireBin({ home })).toBe(candidates[3]);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("resolveWireBin skips a present binary that cannot serve the durable contract", () => {
	const home = mkdtempSync(join(tmpdir(), "nakata-wire-contract-"));
	const nakata = join(home, ".nakata", "wire", "wire");
	const legacy = join(home, ".svelka", "wire", "wire");
	try {
		installWireStub(nakata);
		installWireStub(legacy);

		// Same shell that reports --json and post for the accepted candidate.
		expect(resolveWireBin({ home })).toBe(nakata);

		// listen --json but no post: the durable outbox would strand sends here.
		writeFileSync(nakata, '#!/bin/sh\n[ "$1" = "listen" ] && echo "--json"\nexit 1\n');
		chmodSync(nakata, 0o700);
		expect(resolveWireBin({ home })).toBe(legacy);

		// No --json at all: listener readiness cannot be probed.
		writeFileSync(legacy, "#!/bin/sh\nexit 0\n");
		chmodSync(legacy, 0o700);
		expect(resolveWireBin({ home })).toBe(join(home, "Projects", "wire", "target", "release", "wire"));
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("an unproven probe never downgrades a present candidate", () => {
	const home = mkdtempSync(join(tmpdir(), "nakata-wire-transient-"));
	const preferred = join(home, ".nakata", "wire", "wire");
	const legacy = join(home, ".svelka", "wire", "wire");
	try {
		// Hangs past the probe budget: unproven, so it stays the preferred binary
		// instead of silently degrading to the legacy fallback.
		mkdirSync(join(home, ".nakata", "wire"), { recursive: true });
		writeFileSync(preferred, "#!/bin/sh\nsleep 5\n");
		chmodSync(preferred, 0o700);
		installWireStub(legacy);

		expect(supportsDurableWireContract(preferred, { timeoutMs: 40 })).toBe(true);
		expect(resolveWireBin({ home, supports: (path) => supportsDurableWireContract(path, { timeoutMs: 40 }) })).toBe(
			preferred,
		);

		// A file the OS refuses to execute is a definitive negative, not an unknown.
		writeFileSync(preferred, WIRE_STUB);
		chmodSync(preferred, 0o600);
		expect(supportsDurableWireContract(preferred)).toBe(false);
		expect(resolveWireBin({ home })).toBe(legacy);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("Wire module pins resolveWireBin and honours SVELKA_WIRE_BIN", () => {
	const home = mkdtempSync(join(tmpdir(), "nakata-wire-module-"));
	const nakata = join(home, ".nakata", "wire", "wire");
	const legacy = join(home, ".svelka", "wire", "wire");
	const bin = join(home, "bin", "wire");
	try {
		for (const candidate of [nakata, legacy, bin]) installWireStub(candidate);

		// One process, three fallback steps: WIRE_BIN is bound at import time, so
		// it must be read first, before the candidates are removed.
		const probe = [
			"import { WIRE_BIN } from './wire.ts';",
			"import { resolveWireBin } from './wire-bin.ts';",
			"import { rmSync } from 'node:fs';",
			"const { home, nakata, legacy, bin } = JSON.parse(process.argv[1]);",
			"const seen = [WIRE_BIN];",
			"rmSync(nakata); seen.push(resolveWireBin());",
			"rmSync(legacy); seen.push(resolveWireBin());",
			"process.stdout.write(JSON.stringify({ seen, expected: [nakata, legacy, bin] }));",
		].join("\n");
		const raw = execFileSync(
			process.execPath,
			["-e", probe, JSON.stringify({ home, nakata, legacy, bin })],
			{
				cwd: import.meta.dir,
				encoding: "utf8",
				// Drop the override entirely instead of passing an empty value so the
				// fallback chain is exercised exactly as it is in production.
				env: { ...process.env, HOME: home, SVELKA_WIRE_BIN: undefined },
				timeout: 30_000,
			},
		);
		const { seen, expected } = JSON.parse(raw) as { seen: string[]; expected: string[] };
		expect(seen).toEqual(expected);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}

	expect(resolveWireBin({ envPath: "/custom/wire", home })).toBe("/custom/wire");
});
