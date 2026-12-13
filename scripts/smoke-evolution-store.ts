#!/usr/bin/env bun

import { spawn } from "node:child_process";
import {
	appendFileSync,
	existsSync,
	mkdirSync,mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	appendEpisodeOutcome,
	evolutionStorePaths,
	readEpisodeOutcomes,
} from "../src/evolution/store.ts";
import type { EpisodeOutcome } from "../src/evolution/types.ts";

const helperHome = process.env.SVELKA_EVOLUTION_HELPER_HOME;
if (helperHome) {
	const index = Number(process.env.SVELKA_EVOLUTION_HELPER_INDEX);
	appendEpisodeOutcome({
		episode: {
			version: 1,
			episodeId: `parallel-${index}`,
			sessionId: "parallel",
			repository: {
				cwdDigest: "cwd",
				initialHead: "head",
				attestation: "git:head",
			},
			hashes: { model: "m", prompt: "p", toolSchema: "t" },
			toolTrace: [],
			workspace: { beforeHash: "a", afterHash: "a" },
			mutations: [],
			checks: [],
			stopReason: "fixture",
			durationMs: 1,
			tokens: { input: 0, output: 0 },
			costUsd: 0,
			outcome: "INCONCLUSIVE",
			startedAt: "2026-01-01T00:00:00.000Z",
			finishedAt: "2026-01-01T00:00:00.001Z",
		},
		home: helperHome,
	});
	process.exit(0);
}

let passed = 0;
let failed = 0;
function check(name: string, condition: boolean): void {
	if (condition) {
		passed++;
		console.error(`  ok   ${name}`);
	} else {
		failed++;
		console.error(`  FAIL ${name}`);
	}
}

const root = mkdtempSync(join(tmpdir(), "svelka-evolution-store-"));
const home = join(root, "home");
const episode = (id: string): EpisodeOutcome => ({
	version: 1,
	episodeId: id,
	sessionId: "session",
	repository: {
		cwdDigest: "cwd-secret-safe",
		initialHead: "head",
		attestation: "git:head",
	},
	hashes: { model: "m", prompt: "p", toolSchema: "t" },
	toolTrace: [
		{
			sequence: 1,
			name: "Write",
			inputHash: "i",
			resultHash: "r",
			isError: false,
			durationMs: 2,
		},
	],
	workspace: { beforeHash: "a", afterHash: "b" },
	mutations: [
		{
			path: "/Users/atakan/private/token.txt",
			kind: "modified",
			beforeHash: "a",
			afterHash: "b",
		},
	],
	checks: [],
	stopReason: "stop api_key=sk-secretvalue",
	durationMs: 3,
	tokens: { input: 1, output: 2 },
	costUsd: 0,
	outcome: "VERIFIED",
	startedAt: "2026-01-01T00:00:00.000Z",
	finishedAt: "2026-01-01T00:00:00.003Z",
});

try {
	appendEpisodeOutcome({ episode: episode("one"), home });
	appendEpisodeOutcome({ episode: episode("one"), home });
	check(
		"idempotent episode append",
		readEpisodeOutcomes({ home }).length === 1,
	);

	const raw = readFileSync(evolutionStorePaths(home).events, "utf8");
	check(
		"secret redaction",
		!raw.includes("sk-secretvalue") && raw.includes("[REDACTED]"),
	);
	check(
		"absolute path redaction",
		!raw.includes("/Users/atakan/") && raw.includes("<workspace>/"),
	);

	appendFileSync(evolutionStorePaths(home).events, '{"partial":');
	check(
		"partial tail recovery reads committed frames",
		readEpisodeOutcomes({ home }).length === 1,
	);
	appendEpisodeOutcome({ episode: episode("two"), home });
	check(
		"append truncates partial tail and recovers",
		readEpisodeOutcomes({ home }).length === 2,
	);
	rmSync(evolutionStorePaths(home).checkpoint, { force: true });
	check(
		"event log replays after checkpoint-loss crash",
		readEpisodeOutcomes({ home }).length === 2,
	);

	const paths = evolutionStorePaths(home);
	const lines = readFileSync(paths.events, "utf8").trimEnd().split("\n");
	const tampered = JSON.parse(lines[1]!);
	tampered.previousHash = "broken";
	writeFileSync(paths.events, `${lines[0]}\n${JSON.stringify(tampered)}\n`);
	let broken = false;
	try {
		readEpisodeOutcomes({ home });
	} catch {
		broken = true;
	}
	check("broken hash chain fails closed", broken);

	rmSync(home, { recursive: true, force: true });
	const workers = 12;
	const statuses = await Promise.all(
		Array.from(
			{ length: workers },
			(_, index) =>
				new Promise<number | null>((resolve) => {
					const child = spawn(process.execPath, ["run", import.meta.path], {
						env: {
							...process.env,
							SVELKA_EVOLUTION_HELPER_HOME: home,
							SVELKA_EVOLUTION_HELPER_INDEX: String(index),
						},
						stdio: "ignore",
					});
					child.on("close", resolve);
				}),
		),
	);
	check(
		"parallel writers all exit cleanly",
		statuses.every((status) => status === 0),
	);
	check(
		"parallel writer hash chain is complete",
		readEpisodeOutcomes({ home }).length === workers,
	);
	const deadLock = evolutionStorePaths(home).lock;
	mkdirSync(deadLock);
	writeFileSync(
		join(deadLock, "owner.json"),
		JSON.stringify({ pid: 999_999_999, token: "dead" }),
	);
	appendEpisodeOutcome({ episode: episode("after-crash"), home });
	check(
		"dead writer lock is recovered",
		readEpisodeOutcomes({ home }).length === workers + 1,
	);

	const symlinkHome = join(root, "symlink-home");
	const target = join(root, "target");
	mkdirSync(symlinkHome, { recursive: true });
	mkdirSync(target, { recursive: true });
	symlinkSync(target, join(symlinkHome, ".svelka"));
	let refused = false;
	try {
		appendEpisodeOutcome({ episode: episode("symlink"), home: symlinkHome });
	} catch (error) {
		refused = String(error).includes("symlink");
	}
	check("symlink path fails closed", refused);
	check(
		"tests never touched live home",
		!existsSync(
			join(process.env.HOME ?? "", ".svelka", "evolution", "parallel-fixture"),
		),
	);
} finally {
	rmSync(root, { recursive: true, force: true });
}

console.error(`\nevolution-store: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
