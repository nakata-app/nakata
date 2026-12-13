#!/usr/bin/env bun
// nakata-swarm CLI — swarm orkestrasyonu.
//
// Kullanım:
//   bun bin/nakata-swarm.ts add "başlık" [description] [--priority N]   görev ekle
//   bun bin/nakata-swarm.ts start [--db PATH] [--workers 32] [--live]
//       [--max-active-turns N] [--quiet]  swarm başlat, drain'e kadar bekle
//   bun bin/nakata-swarm.ts stats                                       kuyruk durumu
//
// Ram kuralı (8 GB Mac): --workers default 32. 200 worker bulut dağıtımı
// gerektirir; supervisor remote-host alanı için hazır ama ilk sürüm tek makine.

import { join } from "node:path";
import { nakataStateHome } from "../../src/compat/nakata-storage.ts";
import { runtimeHome } from "../../src/profile/runtime.ts";
import { SwarmQueue } from "../../src/swarm/queue.ts";
import { SwarmSupervisor } from "../../src/swarm/supervisor.ts";

const DB = join(nakataStateHome(runtimeHome()), "taskboard.db");

function parseArgs(argv: string[]): Record<string, string | boolean> {
	const args: Record<string, string | boolean> = {};
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i]!;
		if (a.startsWith("--")) {
			const next = argv[i + 1];
			if (next && !next.startsWith("--")) {
				args[a.slice(2)] = next;
				i++;
			} else {
				args[a.slice(2)] = true;
			}
		}
	}
	return args;
}

const [cmd, ...rest] = process.argv.slice(2);
const args = parseArgs(rest);
const dbPath = (args.db as string) || DB;

async function main() {
	switch (cmd) {
		case "add": {
			const q = new SwarmQueue(dbPath);
			const description = rest[1] && !rest[1].startsWith("--") ? rest[1] : "";
			const id = q.add(rest[0] ?? "untitled", description, Number(args.priority ?? 0));
			console.log(JSON.stringify({ added: id, ...q.stats() }));
			q.close();
			break;
		}
		case "start": {
			const workers = Number(args.workers ?? 32);
			const sup = new SwarmSupervisor({
				dbPath,
				workerCount: workers,
				live: Boolean(args.live),
				maxActiveTurns: args["max-active-turns"] !== undefined || args["max-active"] !== undefined
					? Number(args["max-active-turns"] ?? args["max-active"]) : undefined,
				quiet: Boolean(args.quiet),
				autoRestart: true,
			});
			sup.start();
			if (!args.quiet) console.log(JSON.stringify({ supervisor: "started", workers, live: Boolean(args.live) }));
			process.on("SIGINT", () => {
				sup.shutdown();
				process.exit(130);
			});
			const final = await sup.waitDrain();
			sup.shutdown();
			console.log(JSON.stringify({ supervisor: final.pending || final.running ? "incomplete" : "drained", ...final }));
			if (final.failed || final.pending || final.running) process.exitCode = 1;
			break;
		}
		case "stats": {
			const q = new SwarmQueue(dbPath);
			console.log(JSON.stringify(q.stats()));
			q.close();
			break;
		}
		default:
			console.error("usage: add|start|stats");
			process.exit(2);
	}
}

void main();
