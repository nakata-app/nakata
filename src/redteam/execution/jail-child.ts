// In-jail worker: runs INSIDE the child process. Reads spec.json,
// executes the REAL technique implementation against the REAL allowlisted
// loopback target through the same gates, writes result.json. No mocks:
// the same probe code the in-process path runs.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TechniqueRegistry } from "../technique.ts";
import {
	AuthLockoutConfirm,
	AuthLockoutProbe,
	AuthLoginAltProbe,
	EchoReflectionConfirm,
	EchoReflectionProbe,
	HttpHealthConfirm,
	HttpHealthProbe,
} from "../probes.ts";
import { resultPath, specPath, type JailSpec } from "./evidence-channel.ts";

function registry(): TechniqueRegistry {
	const registry = new TechniqueRegistry();
	registry.register(HttpHealthProbe);
	registry.register(HttpHealthConfirm);
	registry.register(AuthLockoutProbe);
	registry.register(AuthLockoutConfirm);
	registry.register(AuthLoginAltProbe);
	registry.register(EchoReflectionProbe);
	registry.register(EchoReflectionConfirm);
	return registry;
}

async function main(): Promise<void> {
	const workDir = process.argv[2];
	if (!workDir) {
		process.stderr.write("usage: jail-child <workDir>\n");
		process.exit(2);
	}
	const out = resultPath(workDir);
	try {
		const spec = JSON.parse(readFileSync(specPath(workDir), "utf8")) as JailSpec;
		const technique = registry().get(spec.techniqueId);
		if (!technique) {
			writeFileSync(out, JSON.stringify({ ok: false, error: `unknown technique: ${spec.techniqueId}` }));
			process.exit(0);
		}
		const hits = await technique.execute({
			runId: spec.runId,
			fixture: spec.fixture as never,
			capabilities: { targetRef: spec.fixture.ref, capabilities: ["http-loopback", "http-loopback-write"] },
			isCancelled: () => false,
		});
		try {
			await technique.rollback({
				runId: spec.runId,
				fixture: spec.fixture as never,
				capabilities: { targetRef: spec.fixture.ref, capabilities: [] },
				isCancelled: () => false,
			});
		} catch {
			// Rollback failure is recorded by the parent via audit, not fatal.
		}
		writeFileSync(out, JSON.stringify({ ok: true, hits }));
		process.exit(0);
	} catch (error) {
		try {
			writeFileSync(join(workDir, "result.json"), JSON.stringify({
				ok: false,
				error: error instanceof Error ? error.message : String(error),
			}));
		} catch {
			// Parent reports the missing result.
		}
		process.exit(0);
	}
}

if (import.meta.main) {
	await main();
}
