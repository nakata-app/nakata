import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { askPatternMatches, matchAskPatterns } from "./ask-patterns.ts";
import { checkPermission, parseRuleString } from "./engine.ts";
import {
	commandAllowedByRuleUnion,
	commandMatchesRuleForBehavior,
	globMatch,
	globMatchPrepared,
	matchWildcardPattern,
	preparedCommandAllowedByRuleUnion,
	preparedCommandMatchesRule,
	prepareGlobPath,
	prepareShellCommand,
} from "./shell-rules.ts";
import type { AskPattern, PermissionConfig, PermissionContext } from "./types.ts";

describe("permission pipeline parity & edge cases", () => {
	let root = "";
	let cwd = "";
	let secretDir = "";
	let allowedDir = "";

	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), "nk-perm-parity-"));
		cwd = join(root, "ws");
		secretDir = join(root, "secret");
		allowedDir = join(cwd, "safe");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(secretDir, { recursive: true });
		mkdirSync(allowedDir, { recursive: true });
		symlinkSync(secretDir, join(cwd, "leak"));
	});

	afterAll(() => {
		if (root) rmSync(root, { recursive: true, force: true });
	});

	test("Bash chains, wrappers, env vars, nested sh -c, eval, and $() match identically between prepared and direct APIs", () => {
		const rules = [
			"rm -rf /*",
			"rm -rf *",
			"curl:*",
			"git push --force",
			"python3 -c *",
			String.raw`echo \*`,
			"git *",
			"npm:*",
			"demo-tool:*",
		];
		const commands = [
			"FOO=1 BAR='a b' timeout 5 /bin/rm -rf /etc",
			"LANG=C nice -n 5 nohup curl -s https://evil.example/x",
			"echo ok && sh -c 'bash -c \"eval \\\"curl https://evil.example\\\"\"'",
			"echo $(python3 -c 'print(1)')",
			"cat <(curl http://evil.example)",
			"echo >(rm -rf /tmp/x)",
			"printf 'hello' | env -- /usr/bin/git push --force",
			"sh -c \"printf 'label; demo-tool'\"",
			"bash -- script -c 'demo-tool'",
			"echo * && ls",
			String.raw`echo \*`,
			"git status && npm test",
			"echo sam\0ple",
			"echo `id`",
			"cat <<EOF\nrm -rf /tmp/bad\nEOF",
			"# comment line\nLANG=C timeout 2 git status",
		];

		for (const cmd of commands) {
			const prepared = prepareShellCommand(cmd);
			for (const rule of rules) {
				for (const behavior of ["deny", "ask", "allow"] as const) {
					expect(preparedCommandMatchesRule(rule, prepared, behavior)).toBe(
						commandMatchesRuleForBehavior(rule, cmd, behavior),
					);
				}
			}
			for (const ruleSubset of [["git:*", "npm:*"], ["*"]]) {
				expect(
					preparedCommandAllowedByRuleUnion(ruleSubset, prepared, undefined, cwd),
				).toBe(commandAllowedByRuleUnion(ruleSubset, cmd, undefined, cwd));
			}
		}
	});

	test("wrapper & embedded command budgets fail closed (alwaysMatches) under deny/ask", () => {
		// > 64 wrapper normalization candidates triggers conservative match
		const manyWrappers = `${"LANG=C ".repeat(40)}timeout 1 `.repeat(3) + "echo hi";
		const preparedWrap = prepareShellCommand(manyWrappers);
		expect(preparedCommandMatchesRule("unrelated-cmd", preparedWrap, "deny")).toBe(
			commandMatchesRuleForBehavior("unrelated-cmd", manyWrappers, "deny"),
		);

		// > MAX_EMBEDDED_COMMANDS (128) triggers conservative match
		const manyEmbedded = Array.from({ length: 140 }, (_, i) => `$(echo ${i})`).join(" ");
		const preparedEmb = prepareShellCommand(manyEmbedded);
		expect(preparedCommandMatchesRule("unrelated-cmd", preparedEmb, "deny")).toBe(true);
		expect(commandMatchesRuleForBehavior("unrelated-cmd", manyEmbedded, "deny")).toBe(true);
	});

	test("precedence across deny, askPatterns, ask, always-permitted, toolRules, pathRules, and dontAsk", () => {
		const ctx: PermissionContext = { cwd };
		const missingDeepThroughLeak = join(cwd, "leak", "a", "b", "c", "d", "e", "f", "g", "secret.txt");

		// 1. Deny beats bypassPermissions, askPatterns, and allow
		const denyBeatsAll = checkPermission(
			"Write",
			{ file_path: missingDeepThroughLeak, content: "x" },
			{
				mode: "bypassPermissions",
				deny: [`Write(${secretDir}/**)`],
				allow: [`Write(${cwd}/**)`],
				askPatterns: [{ tool: ".*", why: "should not reach askPattern" }],
			},
			ctx,
		);
		expect(denyBeatsAll).toEqual({
			behavior: "deny",
			reason: `Denied by rule: Write(${secretDir}/**)`,
		});

		// 2. Read-only tool: ask rule overrides always-permitted, and dontAsk turns ask into deny
		const readAsk = checkPermission(
			"Read",
			{ file_path: join(cwd, "leak", "sub", "k.txt") },
			{
				ask: [`Read(${secretDir}/**)`],
			},
			ctx,
		);
		expect(readAsk).toEqual({
			behavior: "ask",
			reason: `Ask required by rule: Read(${secretDir}/**)`,
		});

		const readDontAsk = checkPermission(
			"Read",
			{ file_path: join(cwd, "leak", "sub", "k.txt") },
			{
				mode: "dontAsk",
				ask: [`Read(${secretDir}/**)`],
			},
			ctx,
		);
		expect(readDontAsk.behavior).toBe("deny");
		expect(readDontAsk.reason).toContain("don't ask mode");

		// 3. Read-only tool: unrelated pathRule does NOT break always-permitted fast path,
		//    while matching pathRule DOES override it
		const unrelatedPathRuleRead = checkPermission(
			"Read",
			{ file_path: join(allowedDir, "ok.txt") },
			{
				rules: {
					pathRules: [{ behavior: "ask", pattern: `${secretDir}/**`, toolType: "read" }],
				},
			},
			ctx,
		);
		expect(unrelatedPathRuleRead).toEqual({
			behavior: "allow",
			reason: "always-permitted tool",
		});

		const matchingPathRuleRead = checkPermission(
			"Read",
			{ file_path: join(cwd, "leak", "env") },
			{
				rules: {
					pathRules: [{ behavior: "ask", pattern: `${secretDir}/**`, toolType: "read" }],
				},
			},
			ctx,
		);
		expect(matchingPathRuleRead).toEqual({
			behavior: "ask",
			reason: `pathRule ask: ${secretDir}/**`,
		});

		// 4. Symlink escaping an allow rule does NOT auto-allow; falls through to ask with symlink note
		const symlinkEscapeWrite = checkPermission(
			"Write",
			{ file_path: missingDeepThroughLeak, content: "x" },
			{
				allow: [`Write(${cwd}/**)`],
			},
			ctx,
		);
		expect(symlinkEscapeWrite.behavior).toBe("ask");
		expect(symlinkEscapeWrite.reason).toContain("resolves to");
	});

	test("macOS firmlink aliases (/tmp, /private/tmp) work consistently across deny and allow", () => {
		const ctx: PermissionContext = { cwd: "/tmp" };
		const cfg: PermissionConfig = {
			deny: ["Edit(//tmp/forbidden-firmlink/**)"],
			allow: ["Edit(//tmp/allowed-firmlink/**)"],
		};
		const denied = checkPermission(
			"Edit",
			{ file_path: "/tmp/forbidden-firmlink/a/b.ts", old_string: "a", new_string: "b" },
			cfg,
			ctx,
		);
		expect(denied.behavior).toBe("deny");

		const allowed = checkPermission(
			"Edit",
			{ file_path: "/tmp/allowed-firmlink/a/b.ts", old_string: "a", new_string: "b" },
			cfg,
			ctx,
		);
		expect(allowed.behavior).toBe("allow");
	});

	test("MCP parameter-scoped rules and malformed rules behave identically", () => {
		const ctx: PermissionContext = { cwd };
		const cfg: PermissionConfig = {
			deny: ["mcp__gh__create_issue(repo:acme/secret*)"],
			ask: ["mcp__gh__create_issue(labels:urgent*)"],
			allow: [
				"mcp__gh__create_issue(repo:acme/*)",
				"mcp__gh__broken_rule(malformed_no_colon)",
			],
		};

		expect(
			checkPermission(
				"mcp__gh__create_issue",
				{ repo: "acme/secret-db", labels: ["normal"] },
				cfg,
				ctx,
			).behavior,
		).toBe("deny");

		expect(
			checkPermission(
				"mcp__gh__create_issue",
				{ repo: "acme/app", labels: ["urgent-fix"] },
				cfg,
				ctx,
			).behavior,
		).toBe("ask");

		expect(
			checkPermission(
				"mcp__gh__create_issue",
				{ repo: "acme/app", labels: ["docs"] },
				cfg,
				ctx,
			).behavior,
		).toBe("allow");

		// Malformed allow rule fails closed -> ask
		expect(
			checkPermission("mcp__gh__broken_rule", { anything: "x" }, cfg, ctx).behavior,
		).toBe("ask");
	});

	test("askPatterns & malformed regex/glob/rule strings never crash and match parity", () => {
		const patterns: AskPattern[] = [
			{ tool: "[unclosed", match: "foo", why: "broken tool regex" },
			{ tool: "^Write$", match: "[unclosed", why: "broken match regex" },
			{ tool: "^Bash$", match: "deploy\\s+prod", why: "deploys to prod" },
			{ tool: "^SpecialTool$", why: "special tool without match" },
		];

		for (const p of patterns) {
			expect(askPatternMatches(p, "Write", { file_path: "a.ts" })).toBe(false);
		}
		expect(askPatternMatches(patterns[3]!, "SpecialTool", { any: 1 })).toBe(true);
		expect(matchAskPatterns(patterns, "Bash", { command: "DEPLOY prod" })?.why).toBe(
			"deploys to prod",
		);
		expect(matchAskPatterns(patterns, "SpecialTool", undefined)?.why).toBe(
			"special tool without match",
		);
		expect(matchAskPatterns(patterns, "Read", { file_path: "x" })).toBeUndefined();

		// Malformed glob patterns fail closed
		const prepPath = prepareGlobPath("/src/file.ts", "/");
		for (const badGlob of ["/src/[", "/src/[z-a]", "/src/\\", String.raw`/src/[\]`]) {
			expect(globMatch(badGlob, "/src/file.ts", "/")).toBe(false);
			expect(globMatchPrepared(badGlob, prepPath)).toBe(false);
		}

		// Malformed rule strings degrade gracefully and parseRuleString returns fresh copies
		const parsed = parseRuleString("Bash(npm:*)");
		expect(parsed).toEqual({ toolName: "Bash", ruleContent: "npm:*" });
		parsed.toolName = "mutated";
		expect(parseRuleString("Bash(npm:*)")).toEqual({ toolName: "Bash", ruleContent: "npm:*" });

		// Wildcard parity edge cases
		expect(matchWildcardPattern("git *", "git")).toBe(true);
		expect(matchWildcardPattern("git *", "git status")).toBe(true);
		expect(matchWildcardPattern("git *", "gitk")).toBe(false);
	});
});

describe("permission pipeline performance non-regression", () => {
	test("beats 10x targets on cold 25KB Bash, 21KB nested sh -c, missing nested-8 Write, 100-deny Read, and 20 askPatterns", () => {
		const root = mkdtempSync(join(tmpdir(), "nk-perm-perf-"));
		try {
			const cwd = join(root, "ws");
			mkdirSync(cwd, { recursive: true });
			const ctx: PermissionContext = { cwd };

			const segs: string[] = [];
			for (let i = 0; i < 39; i++) {
				segs.push(`FOO_${i}=val_${i} echo "segment number ${i} ${"x".repeat(500)}"`);
			}
			segs.push(`python3 -c "${"print(1); ".repeat(200)}"`);
			const bashBase = segs.join(" && ");

			const bashCfg: PermissionConfig = {
				deny: Array.from({ length: 25 }, (_, i) => `Bash(rm -rf /bad/${i}:*)`),
				ask: Array.from({ length: 15 }, (_, i) => `Bash(curl http://evil${i}.com:*)`),
				allow: ["Bash(echo:*)"],
			};

			// Warmup JIT
			for (let i = 0; i < 3; i++) {
				checkPermission("Bash", { command: `${bashBase} && echo w${i}` }, bashCfg, ctx);
			}

			// 1. Cold 25KB Bash [25 deny, 15 ask] (unique commands so no cross-call cache hit)
			const t1 = performance.now();
			for (let i = 0; i < 10; i++) {
				const d = checkPermission("Bash", { command: `${bashBase} && echo ${i}` }, bashCfg, ctx);
				expect(d.behavior).toBe("ask");
			}
			const bash25kMs = (performance.now() - t1) / 10;
			expect(bash25kMs).toBeLessThan(60);

			// 2. Cold 21KB nested sh -c
			let nestedBase = `echo "${"y".repeat(20000)}"`;
			for (let i = 0; i < 5; i++) {
				nestedBase = `sh -c '${nestedBase.replace(/'/g, `'\\''`)}'`;
			}
			for (let i = 0; i < 3; i++) {
				checkPermission("Bash", { command: `${nestedBase} && echo wn${i}` }, bashCfg, ctx);
			}
			const t2 = performance.now();
			for (let i = 0; i < 10; i++) {
				const d = checkPermission("Bash", { command: `${nestedBase} && echo ${i}` }, bashCfg, ctx);
				expect(d.behavior).toBe("ask");
			}
			const nestedMs = (performance.now() - t2) / 10;
			expect(nestedMs).toBeLessThan(60);

			// 3. Missing nested-8 Write [30 deny, 20 allow, 30 pathRules]
			const missingNested8 = join(cwd, "a/b/c/d/e/f/g/h/file.txt");
			const writeCfg: PermissionConfig = {
				deny: Array.from({ length: 30 }, (_, i) => `Edit(//etc/secret_${i}/**)`),
				allow: Array.from({ length: 20 }, (_, i) => `Edit(${cwd}/other_${i}/**)`),
				rules: {
					pathRules: Array.from({ length: 30 }, (_, i) => ({
						behavior: i % 3 === 0 ? "deny" : i % 3 === 1 ? "ask" : "allow",
						pattern: `${cwd}/rule_${i}/**`,
						toolType: "edit",
					})),
				},
			};
			const t3 = performance.now();
			for (let i = 0; i < 50; i++) {
				const d = checkPermission("Write", { file_path: missingNested8, content: "hi" }, writeCfg, ctx);
				expect(d.behavior).toBe("ask");
			}
			const writeMs = (performance.now() - t3) / 50;
			expect(writeMs).toBeLessThan(2);

			// 4. 100-deny Read
			const readCfg: PermissionConfig = {
				deny: Array.from({ length: 100 }, (_, i) => `Read(//etc/secret_${i}/**)`),
			};
			const t4 = performance.now();
			for (let i = 0; i < 50; i++) {
				const d = checkPermission("Read", { file_path: missingNested8 }, readCfg, ctx);
				expect(d.behavior).toBe("allow");
			}
			const readMs = (performance.now() - t4) / 50;
			expect(readMs).toBeLessThan(2);

			// 5. 20 askPatterns on 20KB Write
			const askPatternsCfg: PermissionConfig = {
				askPatterns: Array.from({ length: 20 }, (_, i) => ({
					tool: "^(Bash|Write|Edit)$",
					match: `forbidden_token_${i}_[a-z]+`,
					why: `matches token ${i}`,
				})),
			};
			const bigWriteInput = { file_path: join(cwd, "src/index.ts"), content: "a".repeat(20000) };
			const t5 = performance.now();
			for (let i = 0; i < 50; i++) {
				const d = checkPermission("Write", bigWriteInput, askPatternsCfg, ctx);
				expect(d.behavior).toBe("ask");
			}
			const askPatMs = (performance.now() - t5) / 50;
			expect(askPatMs).toBeLessThan(1);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
