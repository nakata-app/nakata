// One-command remote red-team run:
//   SVELKA_REDTEAM_REMOTE_HOSTS=susuatelier.com bun run scripts/remote-redteam.ts https://susuatelier.com
// Writes a JSON report under ~/.svelka/redteam/remote-<ts>.json and a console
// summary. Remote targets always run over Tor (Chrome transport); loopback
// targets stay on the fast direct path.

import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { runRemoteProbes } from "../src/redteam/probes-remote.ts";

const target = process.argv[2];
if (!target) {
	console.error("usage: bun run scripts/remote-redteam.ts <https://host>");
	process.exit(2);
}

// Hard rule: the real IP never leaks on a remote target. Tor is forced here,
// not left to the caller's environment; a dead Tor fails the run instead of
// silently falling back to the direct route.
const isLoopback = ["127.0.0.1", "::1", "localhost"].includes(new URL(target).hostname);
if (!isLoopback) {
	const host = new URL(target).hostname;
	process.env.SVELKA_REDTEAM_REMOTE_HOSTS = [process.env.SVELKA_REDTEAM_REMOTE_HOSTS, host]
		.filter(Boolean)
		.join(",");
	process.env.SVELKA_OPSEC = "1";
	process.env.SVELKA_OPSEC_PROXY ||= "http://127.0.0.1:8118";
	process.env.SVELKA_OPSEC_TRANSPORT ||= "chrome";
}
const started = Date.now();
const hits = await runRemoteProbes(target, 20_000);
const report = { target, startedAt: new Date().toISOString(), durationMs: Date.now() - started, hits };
const dir = join(homedir(), ".svelka", "redteam");
await mkdir(dir, { recursive: true });
const file = join(dir, `remote-${Date.now()}.json`);
await Bun.write(file, JSON.stringify(report, null, 2));
console.log(`remote-redteam: ${hits.length} finding(s) -> ${file}`);
for (const h of hits) console.log(`  [${h.severity}] ${h.ruleId}: ${h.summary}`);
