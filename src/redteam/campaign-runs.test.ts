// Boundary tests for the model-callable Red Team tool layer. The campaign
// executor itself is covered by lab-campaign.test.ts; here we verify the
// structural safety boundaries: target validation (http + loopback + allowlist
// via the SAME checkUrl boundary as real traffic), unknown-session behavior,
// and cancel idempotency. No network: targets are loopback literals only.
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	cancelRedTeamForParent,
	cancelRedTeamRun,
	joinRedTeamRun,
	redTeamStatus,
	startRedTeamRun,
	validateRedTeamTarget,
} from "./campaign-runs.ts";
import { KillSwitchError } from "./target-adapter.ts";
import { startVulnLab } from "./vuln-lab-server.ts";
import { createSession, listSessions } from "../director/swarm-session.ts";

const KILL_SWITCH_ENV = "REDTEAM_KILL_SWITCH";

afterEach(() => {
	delete process.env[KILL_SWITCH_ENV];
});

describe("redteam tools boundary", () => {
	test("validateRedTeamTarget rejects non-http and non-loopback", () => {
		expect(() => validateRedTeamTarget("ftp://127.0.0.1:8099")).toThrow(/only http/);
		// DNS names are refused: allowlist pins the literal loopback host.
		expect(() => validateRedTeamTarget("http://example.com:8099")).toThrow(/non-loopback/);
		expect(() => validateRedTeamTarget("not a url")).toThrow(/invalid target URL/);
		// Loopback http with explicit port is the only accepted shape.
		const ok = validateRedTeamTarget("http://127.0.0.1:8099");
		expect(ok.url.hostname).toBe("127.0.0.1");
		expect(ok.allowlist.ports).toEqual([8099]);
	});

	test("unknown ids: status throws, cancel is a no-op, kind is enforced", () => {
		expect(() => redTeamStatus("rt_unknown")).toThrow(/unknown red team session/);
		expect(cancelRedTeamRun("rt_unknown").cancelled).toBe(false);

		// A non-redteam session id must not be status-able or cancel-able via
		// the redteam API even if it exists (kind is enforced, not guessed).
		const s = createSession("swarm", 1);
		expect(() => redTeamStatus(s.id)).toThrow(/unknown red team session/);
		expect(cancelRedTeamRun(s.id).cancelled).toBe(false);
	});

	test("kill switch engages at the same boundary for tools", () => {
		process.env[KILL_SWITCH_ENV] = "1";
		expect(() => validateRedTeamTarget("http://127.0.0.1:8099")).toThrow(KillSwitchError);
	});

	test("cancelRedTeamForParent cleans up only this parent's redteam runs", async () => {
		// No campaigns running for this parent: expect a clean zero, and the
		// global redteam session list untouched by the scoped sweep.
		const before = listSessions("redteam").length;
		const n = await cancelRedTeamForParent("sess_no_such_parent");
		expect(n).toBe(0);
		expect(listSessions("redteam").length).toBe(before);
	});

	test("completed lab campaigns learn and stage a candidate without auto-promotion", async () => {
		const dir = mkdtempSync(join(tmpdir(), "redteam-learning-run-"));
		const lab = startVulnLab();
		process.env.SVELKA_REDTEAM_STRATEGY_EVALUATOR_HOME = join(dir, "evaluator-keys");
		try {
			let incumbentId = "";
			let lastSession = "";
			for (let i = 0; i < 3; i++) {
				const handle = startRedTeamRun({ cwd: dir, target: lab.url });
				lastSession = handle.sessionId;
				await joinRedTeamRun(handle.sessionId);
				const status = redTeamStatus(handle.sessionId);
				if (!incumbentId) incumbentId = status.strategyId;
				expect(status.strategyId).toBe(incumbentId);
				expect(status.strategyGeneration).toBe(0);
			}
			const finalStatus = redTeamStatus(lastSession);
			expect(finalStatus.strategyLearning).toMatch(/^pending-/);
			expect(finalStatus.strategyCandidateId).toBeTruthy();
			expect(finalStatus.strategyPreview).toMatch(/^(ACCEPT|REJECT|INCONCLUSIVE):/);
			const strategyPath = join(dir, ".svelka", "redteam", "strategy.json");
			const pendingPath = join(dir, ".svelka", "redteam", "strategy-pending.json");
			expect(existsSync(strategyPath)).toBe(true);
			expect(existsSync(pendingPath)).toBe(true);
			const strategy = JSON.parse(readFileSync(strategyPath, "utf8")) as {
				incumbent: { id: string; generation: number };
				telemetry: unknown[];
			};
			expect(strategy.incumbent.id).toBe(incumbentId);
			expect(strategy.incumbent.generation).toBe(0);
			expect(strategy.telemetry.length).toBeGreaterThanOrEqual(3);
		} finally {
			delete process.env.SVELKA_REDTEAM_STRATEGY_EVALUATOR_HOME;
			lab.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 60_000);

	test("crashed campaign leaves an honest aborted trace, not a silent gap", async () => {
		// Live lab, then sabotage the audit file mid-run: the next append
		// throws EISDIR, which is exactly the crash path the catch block guards.
		const dir = mkdtempSync(join(tmpdir(), "redteam-abort-trace-"));
		const lab = startVulnLab();
		try {
			const handle = startRedTeamRun({ cwd: dir, target: lab.url });
			rmSync(join(handle.runDir, "audit.jsonl"));
			mkdirSync(join(handle.runDir, "audit.jsonl"));
			await joinRedTeamRun(handle.sessionId).catch(() => undefined);
			const summary = JSON.parse(readFileSync(join(handle.runDir, "aborted-summary.json"), "utf8")) as {
				aborted: boolean;
				error: string;
				attemptsObserved: number;
			};
			expect(summary.aborted).toBe(true);
			expect(summary.error.length).toBeGreaterThan(0);
			const session = listSessions("redteam").find((s) => s.id === handle.sessionId);
			expect(session?.status).toBe("failed");
		} finally {
			lab.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 30_000);

	test("completed API-run campaigns write a top-level verdict.json like scripts do", async () => {
		const dir = mkdtempSync(join(tmpdir(), "redteam-verdict-snap-"));
		const lab = startVulnLab();
		try {
			const handle = startRedTeamRun({ cwd: dir, target: lab.url });
			const verdict = await joinRedTeamRun(handle.sessionId);
			expect(verdict.aborted).toBeFalsy();
			const saved = JSON.parse(readFileSync(join(handle.runDir, "verdict.json"), "utf8"));
			expect(saved.runId).toBe(handle.sessionId);
			expect(saved.independentVerification).toBe(verdict.independentVerification);
		} finally {
			lab.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 60_000);
});