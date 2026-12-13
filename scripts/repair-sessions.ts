// One-shot maintenance: walk every stored session and repair any with invalid
// tool-call pairing (orphan tool_result / dangling toolCall) so they can never
// replay a 400. Idempotent: clean sessions are left untouched (no write).

import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { decodeCwd, repairSession } from "../src/session/store.ts";

const root = join(homedir(), ".svelka", "projects");
let scanned = 0;
let repaired = 0;
let dropped = 0;

let projects: string[];
try {
	projects = readdirSync(root, { withFileTypes: true })
		.filter((d) => d.isDirectory())
		.map((d) => d.name);
} catch {
	console.error(`no session root at ${root}`);
	process.exit(0);
}

for (const proj of projects) {
	let cwd: string;
	try { cwd = decodeCwd(proj); } catch { continue; }
	let files: string[];
	try { files = readdirSync(join(root, proj)).filter((f) => f.endsWith(".jsonl")); } catch { continue; }
	for (const f of files) {
		const id = f.slice(0, -".jsonl".length);
		scanned++;
		const { removed } = repairSession(id, cwd);
		if (removed > 0) {
			repaired++;
			dropped += removed;
			console.error(`  repaired ${f}  (dropped ${removed} unpaired msg${removed === 1 ? "" : "s"})`);
		}
	}
}

console.error(`\nscanned ${scanned} sessions, repaired ${repaired}, dropped ${dropped} unpaired messages`);
