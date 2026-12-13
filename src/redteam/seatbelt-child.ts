// In-sandbox worker: runs INSIDE sandbox-exec. Reads a spec file, runs
// the named production plugin (pure static check), prints hits as JSON.
// Only plugins listed here are sandbox-runnable; anything else is an
// error, never a silent skip.

import { readFileSync } from "node:fs";
import type { SecurityTestPlugin } from "./plugins.ts";
import { PhishingPretextCheck, SmsOtpHardeningCheck } from "./social-engineering-blue.ts";
import { DangerousFlagCheck, StaleDependencyCheck } from "./static-checks.ts";
import type { RawHit } from "./types.ts";

const TABLE = new Map<string, SecurityTestPlugin>([
	[DangerousFlagCheck.id, DangerousFlagCheck],
	[StaleDependencyCheck.id, StaleDependencyCheck],
	[SmsOtpHardeningCheck.id, SmsOtpHardeningCheck],
	[PhishingPretextCheck.id, PhishingPretextCheck],
]);

export function sandboxRunnableIds(): string[] {
	return [...TABLE.keys()];
}

async function main(): Promise<void> {
	const specPath = process.argv[2];
	if (!specPath) {
		process.stderr.write("usage: seatbelt-child <specPath>\n");
		process.exit(2);
	}
	try {
		const spec = JSON.parse(readFileSync(specPath, "utf8")) as {
			pluginId: string;
			runId: string;
			fixture: { kind: "file" | "snippet"; ref: string; content: string };
		};
		const plugin = TABLE.get(spec.pluginId);
		if (!plugin) {
			process.stderr.write(`unknown sandbox plugin: ${spec.pluginId}\n`);
			process.exit(3);
		}
		const hits: RawHit[] = await plugin.run({
			runId: spec.runId,
			fixture: spec.fixture,
			isCancelled: () => false,
		});
		process.stdout.write(JSON.stringify(hits));
		process.exit(0);
	} catch (error) {
		process.stderr.write(`seatbelt-child failed: ${error instanceof Error ? error.message : String(error)}\n`);
		process.exit(1);
	}
}

// Only run when executed directly (bun seatbelt-child.ts <spec>).
// Importing this module (for sandboxRunnableIds) must not run main().
if (import.meta.main) {
	await main();
}
