import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateCompletion } from "./completion-gate.ts";
import { verifyCompletionEvidence } from "./evidence-verifier.ts";
import {
	EvolutionObserver,
	assertsCompletion,
	assertsContinuation,
	mutatesWorkspace,
} from "./observer.ts";
import { latestVerificationChecks } from "./types.ts";
import type { CompletionEvidence, VerificationCheck } from "./types.ts";

const cwd = mkdtempSync(join(tmpdir(), "gen047-observer-evidence-"));
afterAll(() => rmSync(cwd, { recursive: true, force: true }));

function observer(): EvolutionObserver {
	return new EvolutionObserver({
		sessionId: "gen047",
		cwd,
		model: "fixture",
		systemPrompt: "",
		tools: [],
		messages: [],
	});
}

function runBash(command: string, isError = false): CompletionEvidence {
	const o = observer();
	o.observe({ type: "tool_call", toolCall: { id: "cmd", name: "Bash", input: { command } } });
	o.observe({
		type: "tool_result",
		toolResult: { toolCallId: "cmd", content: isError ? "failed" : "ok", isError },
	});
	return o.collect("stop");
}

function evidence(tests: VerificationCheck[], paths: string[] = []): CompletionEvidence {
	return {
		evidenceComplete: true,
		expectedMutation: paths.length > 0,
		mutations: paths.map((path) => ({ path, kind: "modified" })),
		tests,
		userInputRequired: false,
	};
}

function check(name: string, status: "passed" | "failed", checkId?: string): VerificationCheck {
	return { name, status, required: true, durationMs: 1, ...(checkId && { checkId }) };
}

describe("GEN-047 workspace mutation fidelity (7/7)", () => {
	for (const command of [
		"rg foo src 2>/dev/null",
		"git diff 2>/dev/null",
		"bun test 2>&1 >/dev/null",
		"ls -la 1>/dev/null 2>&1",
	]) {
		test("read-only redirection: " + command, () => {
			expect(mutatesWorkspace({ id: "check", name: "Bash", input: { command } })).toBe(false);
			const actual = runBash(command);
			expect(actual.sawMutatingTool).toBe(false);
			expect(actual.expectedMutation).toBe(false);
			expect(actual.authoritativeToolEvidence).toHaveLength(1);
			const decision = evaluateCompletion(actual, 0, 0);
			expect(decision.action).toBe("complete");
			if (decision.action === "complete") expect(decision.outcome).toBe("VERIFIED");
		});
	}
	for (const command of [
		"sed -i '' -e 's/a/b/' src/a.ts",
		"echo hello | tee out.txt",
		"echo hi > out.txt",
	]) {
		test("real mutator: " + command, () => {
			expect(mutatesWorkspace({ id: "mutate", name: "Bash", input: { command } })).toBe(true);
			const actual = runBash(command);
			expect(actual.sawMutatingTool).toBe(true);
			expect(actual.expectedMutation).toBe(true);
			expect(actual.authoritativeToolEvidence).toHaveLength(0);
		});
	}
	test("other mutators and harmless tee are distinguished", () => {
		for (const command of [
			"sed --in-place 's/a/b/' x", "perl -pi -e 's/a/b/' x", "patch -p1",
			"truncate -s 0 x", "tee /dev/null out.log", "git reset --soft HEAD~1",
			"git revert HEAD", "git cherry-pick abc", "git stash push",
			"git stash pop", "git stash apply", "git stash drop",
			"pnpm add lodash", "pnpm install", "yarn remove lodash", "yarn uninstall x",
			"echo ok >> trace.txt",
		]) {
			expect(mutatesWorkspace({ id: "mutate", name: "Bash", input: { command } })).toBe(true);
		}
		for (const command of ["tee /dev/null", "echo ok | tee -a /dev/null", "git stash list", "cat x >&2"]) {
			expect(mutatesWorkspace({ id: "safe", name: "Bash", input: { command } })).toBe(false);
		}
	});
});

describe("GEN-047 check metadata and category inference (5/5)", () => {
	test("reversed NAKATA scope/id metadata is order-independent", () => {
		const actual = runBash("NAKATA_CHECK_SCOPE=GOAL NAKATA_CHECK_ID=check:order bun test");
		expect(actual.tests).toHaveLength(1);
		expect(actual.tests[0]).toMatchObject({
			name: "bun test", checkId: "check:order", scope: "GOAL", category: "TEST",
		});
	});
	test("SVELKA explicit category overrides inference; invalid category falls back", () => {
		expect(runBash("SVELKA_CHECK_CATEGORY=INTEGRATION SVELKA_CHECK_ID=check:integration bun test").tests[0])
			.toMatchObject({ name: "bun test", checkId: "check:integration", category: "INTEGRATION" });
		expect(runBash("NAKATA_CHECK_CATEGORY=INVALID NAKATA_CHECK_SCOPE=ACT bun test").tests[0]?.category)
			.toBe("TEST");
	});
	test("biome and expanded linters are LINT", () => {
		for (const command of ["biome check src/", "eslint src/", "ruff check src/", "flake8 src/",
			"golangci-lint run", "cargo clippy", "go vet ./..."]) {
			expect(runBash(command).tests[0]?.category).toBe("LINT");
		}
	});
	test("mypy / cargo check and other typecheckers are TYPECHECK", () => {
		for (const command of ["mypy src/", "cargo check", "pyright src/", "bun run typecheck"]) {
			expect(runBash(command).tests[0]?.category).toBe("TYPECHECK");
		}
	});
	test("build and other runner commands are detected", () => {
		expect(runBash("bun run build").tests[0]?.category).toBe("BUILD");
		for (const command of ["cargo build", "go build"]) {
			expect(runBash(command).tests[0]?.category).toBe("BUILD");
		}
		for (const command of ["dotnet test", "mvn test", "gradle test", "mix test", "go test ./..."]) {
			expect(runBash(command).tests[0]?.category).toBe("TEST");
		}
	});
});

describe("GEN-047 bilingual completion/continuation precision (6/6)", () => {
	test("Markdown wrappers and colon/ellipsis do not hide continuation", () => {
		for (const statement of [
			"**Şimdi testleri çalıştırıyorum...**",
			"\u0060devam ediyorum\u0060", "Next I'll run the tests:", "Şimdi dosyaya bakıyorum…",
		]) expect(assertsContinuation(statement)).toBe(true);
	});
	test("Turkish plural and hortative continuations are intent", () => {
		for (const statement of [
			"Şimdi testlere geçiyoruz.", "Devam ediyoruz...", "Testleri çalıştıralım.",
		]) expect(assertsContinuation(statement)).toBe(true);
	});
	test("English Let's / We'll now are intent", () => {
		for (const statement of [
			"Let's continue.", "Let's fix the issue:", "We'll now inspect the changes...",
		]) expect(assertsContinuation(statement)).toBe(true);
	});
	test("extended Turkish completion verbs and Markdown wrapping", () => {
		for (const statement of [
			"**Tamamlandı.**", "Sorunu çözdüm.", "Değişikliği uyguladım.",
			"Dosyayı sildim.", "Paketi kaldırdım.", "İşi tamamladım.", "Bitirdim.",
			"Sorunu hallettim.", "Hatayı onardım.", "Sisteme entegre ettim.",
		]) expect(assertsCompletion(statement)).toBe(true);
	});
	test("questions, reported speech, ability and past speech remain negative", () => {
		for (const statement of [
			"Testleri çalıştıracak mısın?", "Kullanıcı devam ediyorum dedi.",
			"Gönderebilirim ama önce onay lazım.", "Dosyayı gönderdim.",
			"Tamamlandı mı?", "Model çözdüm dedi.", "İş hazır olduğunda haber ver.",
		]) {
			expect(assertsContinuation(statement)).toBe(false);
			expect(assertsCompletion(statement)).toBe(false);
		}
		expect(assertsContinuation("**Tamamlandı.**")).toBe(false);
		expect(assertsContinuation("I fixed it; let me know if anything else comes up.")).toBe(false);
	});
	test("continuation wins over intermediate completion claim", () => {
		const o = observer();
		o.observe({ type: "tool_call", toolCall: { id: "write", name: "Edit", input: { path: "x" } } });
		o.observe({ type: "tool_result", toolResult: { toolCallId: "write", content: "ok", isError: false } });
		o.observe({ type: "text", content: "Dosyayı güncelledim. Şimdi testleri çalıştırıyorum..." });
		const actual = o.collect("stop");
		expect(assertsCompletion("Dosyayı güncelledim.")).toBe(true);
		expect(actual.continuationIntent).toBe(true);
		expect(actual.claimedCompletionWithoutWork).toBe(false);
	});
});

describe("GEN-047 untagged superseding and code-file coverage (5/5)", () => {
	test("failed then passed same untagged bun test permits strict completion", () => {
		const raw = [check("bun test", "failed"), check("bun test", "passed")];
		const current = latestVerificationChecks(raw);
		expect(raw).toHaveLength(2);
		expect(current).toHaveLength(1);
		const result = verifyCompletionEvidence(evidence(raw, ["src/main.ts"]));
		expect(result).toMatchObject({ complete: true, failures: [], passedChecks: 1 });
		expect(result.sprScore).toBeGreaterThanOrEqual(1);
	});
	test("different failed typecheck is never superseded by passed test", () => {
		const result = verifyCompletionEvidence(evidence([
			check("bun run typecheck", "failed"), check("bun test", "passed"),
		], ["src/main.ts"]));
		expect(result.complete).toBe(false);
		expect(result.failures.join(" ")).toContain("bun run typecheck");
	});
	test("passing then failing same untagged check prevents completion", () => {
		const result = verifyCompletionEvidence(evidence([
			check("bun test", "passed"), check("bun test", "failed"),
		], ["src/main.ts"]));
		expect(result.complete).toBe(false);
		expect(result.passedChecks).toBe(0);
	});
	test("distinct commands, scopes and tagged checks never collide", () => {
		const raw = [
			check("bun test a.ts", "passed"), check("bun test b.ts", "passed"),
			check("  bun   test  ", "failed", "check:explicit"),
			check("bun test", "passed"),
			{ ...check("bun test", "failed"), scope: "GOAL" as const },
		];
		expect(latestVerificationChecks(raw)).toHaveLength(5);
		const result = verifyCompletionEvidence(evidence(raw.slice(0, 2), ["src/main.ts"]));
		expect(result).toMatchObject({ complete: true, passedChecks: 2 });
		expect(latestVerificationChecks([
			check("bun test", "failed", "check:id"),
			check("bun test", "passed"),
			check("bun test", "passed", "check:id"),
		])).toHaveLength(2);
	});
	test("Svelte/SQL and other new code extensions require a passed check", () => {
		for (const path of ["src/App.svelte", "db/schema.sql", "src/A.vue",
			"src/A.kt", "src/A.kts", "src/A.scala", "src/A.cs", "src/A.zig"]) {
			const result = verifyCompletionEvidence(evidence([], [path]));
			expect(result.complete).toBe(false);
			expect(result.failures.join(" ")).toContain("Code files were modified");
		}
		for (const path of ["README.md", "notes.txt", "config.json"]) {
			expect(verifyCompletionEvidence(evidence([], [path])).complete).toBe(true);
		}
	});
});
