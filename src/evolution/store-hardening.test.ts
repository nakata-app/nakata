import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, test } from "bun:test";
import {
	appendEpisodeOutcome,
	evolutionStorePaths,
	primeEpisodeStore,
	readEpisodeOutcomes,
} from "./store.ts";
import type { EpisodeOutcome } from "./types.ts";

function episode(episodeId: string): EpisodeOutcome {
	return {
		version: 1,
		episodeId,
		sessionId: "hardening-session",
		repository: { cwdDigest: "cwd", initialHead: null, attestation: "attestation" },
		hashes: { model: "model", prompt: "prompt", toolSchema: "tools" },
		toolTrace: [],
		workspace: { beforeHash: "before", afterHash: "after" },
		mutations: [],
		checks: [],
		stopReason: "completed",
		durationMs: 1,
		tokens: { input: 1, output: 1 },
		costUsd: 0,
		outcome: "VERIFIED",
		startedAt: "2026-11-20T00:00:00.000Z",
		finishedAt: "2026-11-20T00:00:01.000Z",
	};
}

function withHome(run: (home: string) => void): void {
	const home = mkdtempSync(join(tmpdir(), "evolution-hardening-"));
	try {
		run(home);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
}

describe("evolution store symlink containment", () => {
	test("dangling .svelka fails closed and never creates its target", () => {
		withHome((home) => {
			const target = join(home, "absent-root");
			symlinkSync("absent-root", join(home, ".svelka"), "dir");
			expect(() => appendEpisodeOutcome({ home, episode: episode("root") })).toThrow(/evolution store refuses symlink/);
			expect(() => readEpisodeOutcomes({ home })).toThrow(/evolution store refuses symlink/);
			expect(existsSync(target)).toBe(false);
		});
	});

	for (const which of ["evolution", "episodes.jsonl", "checkpoint.json"] as const) {
		test("dangling " + which + " is rejected without target creation", () => {
			withHome((home) => {
				const paths = evolutionStorePaths(home);
				const link = which === "evolution" ? paths.dir : which === "episodes.jsonl" ? paths.events : paths.checkpoint;
				const target = join(dirname(link), "never-created");
				mkdirSync(dirname(link), { recursive: true });
				if (which !== "evolution") mkdirSync(paths.dir, { recursive: true });
				symlinkSync("never-created", link, which === "evolution" ? "dir" : "file");
				expect(() => appendEpisodeOutcome({ home, episode: episode(which) })).toThrow(/evolution store refuses symlink/);
				expect(() => readEpisodeOutcomes({ home })).toThrow(/evolution store refuses symlink/);
				expect(existsSync(target)).toBe(false);
			});
		});
	}

	test("non-sibling legacy link is refused while exact sibling alias works", () => {
		withHome((home) => {
			const outside = join(home, "different-root");
			mkdirSync(outside);
			symlinkSync("different-root", join(home, ".svelka"), "dir");
			expect(() => appendEpisodeOutcome({ home, episode: episode("outside") })).toThrow(/evolution store refuses symlink/);
			unlinkSync(join(home, ".svelka"));
			mkdirSync(join(home, ".nakata"));
			symlinkSync(".nakata", join(home, ".svelka"), "dir");
			const stored = appendEpisodeOutcome({ home, episode: episode("canonical") });
			expect(stored.episodeId).toBe("canonical");
			expect(evolutionStorePaths(home).dir).toBe(join(home, ".nakata", "evolution"));
			expect(readEpisodeOutcomes({ home }).map((item) => item.episodeId)).toEqual(["canonical"]);
		});
	});
});


test("primeEpisodeStore rejects dangling event and checkpoint symlinks", async () => {
	for (const which of ["events", "checkpoint"] as const) {
		const home = mkdtempSync(join(tmpdir(), "evolution-prime-hardening-"));
		try {
			const paths = evolutionStorePaths(home);
			mkdirSync(paths.dir, { recursive: true });
			symlinkSync("missing-target", paths[which]);
			await expect(primeEpisodeStore(home)).rejects.toThrow(/evolution store refuses symlink/);
			expect(existsSync(join(paths.dir, "missing-target"))).toBe(false);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	}
});

describe("evolution event redaction", () => {
	test("redacts token shapes, PEM, and normalizes both home directory styles", () => {
		withHome((home) => {
			const secrets = [
				"Authorization: Bearer my-actual-bearer-access-token",
				"AKIA" + "A".repeat(16),
				"ghp_" + "a".repeat(36),
				"github_pat_" + "a".repeat(62),
				"xoxb-" + "A".repeat(24),
				"AIza" + "A".repeat(35),
				"sk_live_" + "A".repeat(24),
				"eyJ" + "A".repeat(12) + "." + "B".repeat(16) + "." + "C".repeat(16),
				"token=confidential-value-123",
				"api_key=confidential-value-456",
				"sk-confidential-12345",
				"-----BEGIN PRIVATE KEY-----\nMIIEVeryPrivateBase64\n-----END PRIVATE KEY-----",
			];
			const input = episode("secrets");
			input.stopReason = secrets.join(" | ") + " | /Users/alice/project/src/a.ts /home/bob/project/src/b.ts";
			appendEpisodeOutcome({ home, episode: input });
			const raw = readFileSync(evolutionStorePaths(home).events, "utf8");
			for (const secret of secrets) expect(raw).not.toContain(secret);
			expect(raw).not.toContain("/Users/alice/");
			expect(raw).not.toContain("/home/bob/");
			const stored = readEpisodeOutcomes({ home })[0];
			expect(stored?.stopReason).toContain("<workspace>/project/src/a.ts");
			expect(stored?.stopReason).toContain("<workspace>/project/src/b.ts");
			expect(stored?.stopReason).toContain("[REDACTED]");
		});
	});
});

describe("evolution event defensive decoding", () => {
	test("invalid JSON frame shapes fail with clean corruption errors, never TypeError", () => {
		const genesis = "0".repeat(64);
		const nullHash = createHash("sha256").update("1\0" + genesis + "\0null").digest("hex");
		const cases: unknown[] = [
			null,
			[],
			123,
			{ version: 1, sequence: 1, previousHash: genesis, hash: nullHash, episode: null },
			{ version: 1, sequence: 1, previousHash: genesis, hash: "x".repeat(64), episode: { episodeId: "  " } },
		];
		for (const value of cases) {
			withHome((home) => {
				const paths = evolutionStorePaths(home);
				mkdirSync(paths.dir, { recursive: true });
				writeFileSync(paths.events, JSON.stringify(value) + "\n");
				expect(() => readEpisodeOutcomes({ home })).toThrow(/evolution event frame is corrupt|evolution event hash chain is broken/);
				expect(() => appendEpisodeOutcome({ home, episode: episode("next") })).toThrow(/evolution event frame is corrupt|evolution event hash chain is broken/);
			});
		}
	});

	test("empty and whitespace episodeId fail before persistence", () => {
		for (const id of ["", "   "]) {
			withHome((home) => {
				expect(() => appendEpisodeOutcome({ home, episode: episode(id) })).toThrow(/episodeId must be a non-empty string/);
				expect(existsSync(evolutionStorePaths(home).dir)).toBe(false);
			});
		}
	});

	test("two secrets that normalize to the same episodeId are idempotent", () => {
		withHome((home) => {
			const first = appendEpisodeOutcome({ home, episode: episode("token=secret-value-A") });
			const second = appendEpisodeOutcome({ home, episode: episode("token=secret-value-B") });
			expect(second).toEqual(first);
			expect(readEpisodeOutcomes({ home })).toHaveLength(1);
			expect(readFileSync(evolutionStorePaths(home).events, "utf8").trim().split("\n")).toHaveLength(1);
		});
	});

	test("oversized checkpoint rejects both readers and appenders without overwriting it", () => {
		withHome((home) => {
			appendEpisodeOutcome({ home, episode: episode("checkpoint-one") });
			const paths = evolutionStorePaths(home);
			const oversized = "x".repeat(16 * 1024 + 1);
			writeFileSync(paths.checkpoint, oversized);
			expect(() => readEpisodeOutcomes({ home })).toThrow(/checkpoint exceeds 16 KiB/);
			expect(() => appendEpisodeOutcome({ home, episode: episode("checkpoint-two") })).toThrow(/checkpoint exceeds 16 KiB/);
			expect(readFileSync(paths.checkpoint, "utf8")).toBe(oversized);
		});
	});

	test("existing checkpoint symlink cannot redirect a writer or reader", () => {
		withHome((home) => {
			appendEpisodeOutcome({ home, episode: episode("checkpoint-one") });
			const paths = evolutionStorePaths(home);
			const target = join(home, "outside-checkpoint");
			writeFileSync(target, "outside must not change");
			unlinkSync(paths.checkpoint);
			symlinkSync(target, paths.checkpoint);
			expect(() => readEpisodeOutcomes({ home })).toThrow(/evolution store refuses symlink/);
			expect(() => appendEpisodeOutcome({ home, episode: episode("checkpoint-two") })).toThrow(/evolution store refuses symlink/);
			expect(readFileSync(target, "utf8")).toBe("outside must not change");
		});
	});
});
