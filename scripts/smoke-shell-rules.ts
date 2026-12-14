#!/usr/bin/env bun
// Unit coverage for src/permission/shell-rules.ts, the shell-command permission
// matching core (quote-aware splitting, wrapper/env stripping, wildcard rule
// matching, the allow-union with its structural security guards). This module is
// security-critical (the comments cite real bypasses: HackerOne #3543050, CC-643,
// the Fire-7 background-& class) yet had NO dedicated suite: smoke-permission
// exercises it end-to-end through the engine (checkPermission), which proves the
// deny anti-bypass path but never isolates the pure primitives and does not reach
// several of their branches at all (the allow-union cap, the cd+git guard, the
// wildcard trailing-space special case, the escaped-star logic in hasWildcards).
// A regression in any of these silently widens or narrows the permission gate.
//
// This is the behavior/branch lens applied to a secondary-only-tested pure module
// (the same shape that hid timing.ts/layoutLines). Every pinned value was captured
// with a bun probe against the real module first. Fully hermetic and pure: the two
// functions with environment defaults are called with explicit args
// (commandAllowedByRuleUnion(..., cwd); globMatch is left to smoke-permission).
// ASCII-only (shell tokens are ASCII).

import {
	commandAllowedByRuleUnion,
	deobfuscateShellWord,
	filterCdCwdSubcommands,
	hasWildcards,
	isCompoundCommand,
	isNormalizedCdCommand,
	isNormalizedGitCommand,
	MAX_SUBCOMMANDS_FOR_SECURITY_CHECK,
	matchWildcardPattern,
	parseShellRule,
	splitCommand,
	stripAllLeadingEnvVars,
	stripSafeWrappers,
} from "../src/permission/shell-rules.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
	if (cond) {
		pass++;
		console.error(`  ok   ${name}`);
	} else {
		fail++;
		console.error(`  FAIL ${name}`);
	}
}
const eq = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

function main(): void {
	// ── splitCommand: quote-aware, redirect-stripping, separator-splitting ─────
	check("split chains &&/||/; into subcommands", eq(splitCommand("a && b || c ; d"), ["a", "b", "c", "d"]));
	check("split breaks a single pipe", eq(splitCommand("a | b"), ["a", "b"]));
	check("split breaks on no-space &&", eq(splitCommand("a&&b"), ["a", "b"]));
	check("split swallows a > redirect target", eq(splitCommand("echo hi > out.txt"), ["echo hi"]));
	check("split swallows a >> redirect target", eq(splitCommand("echo hi >> out.txt"), ["echo hi"]));
	check("split swallows a 2>&1 fd redirect", eq(splitCommand("cmd 2>&1"), ["cmd"]));
	check("split swallows a 2>/dev/null fd redirect", eq(splitCommand("cmd 2>/dev/null"), ["cmd"]));
	check("split leaves a plain command intact", eq(splitCommand("ls -la"), ["ls -la"]));
	// A separator inside quotes is NOT a real separator.
	check("split keeps a separator inside single quotes", eq(splitCommand("echo 'a; b' x"), ["echo 'a; b' x"]));
	check("split keeps operators inside double quotes", eq(splitCommand('echo "a && b" y'), ['echo "a && b" y']));
	// Heredoc: conservative fail-safe, return the whole command unsplit.
	check("split returns a heredoc command unsplit (fail-safe)", eq(splitCommand("cat <<EOF\nx\nEOF"), ["cat <<EOF\nx\nEOF"]));
	// Background & is a real separator (Fire-7 anti-bypass) ...
	check("split treats background & as a separator", eq(splitCommand("a & b"), ["a", "b"]));
	// ... but &> is a redirect, not a background separator (GEN-056 strips &> f cleanly).
	check("split treats &> as a redirect, not a separator", eq(splitCommand("a &> f"), ["a"]));
	check("split of an empty string is empty", eq(splitCommand("   "), []));

	// ── isCompoundCommand: separator/unsafe-syntax guard (&&, ||, ;, |, $()) ───
	check("compound detects &&", isCompoundCommand("a && b") === true);
	check("compound detects ;", isCompoundCommand("a;b") === true);
	check("compound detects ||", isCompoundCommand("a||b") === true);
	check("compound detects $(...)", isCompoundCommand("x$(y)") === true);
	check("compound flags a bare pipe (GEN-056 anti-bypass)", isCompoundCommand("a | b") === true);
	check("compound is false for a plain command", isCompoundCommand("plain") === false);

	// ── parseShellRule: prefix (:*), wildcard, exact ──────────────────────────
	check("parse npm:* as a prefix rule", eq(parseShellRule("npm:*"), { type: "prefix", prefix: "npm" }));
	check("parse 'git *' as a wildcard rule", eq(parseShellRule("git *"), { type: "wildcard", pattern: "git *" }));
	check("parse 'rm -rf *' as a wildcard rule", eq(parseShellRule("rm -rf *"), { type: "wildcard", pattern: "rm -rf *" }));
	check("parse 'ls' as an exact rule", eq(parseShellRule("ls"), { type: "exact", command: "ls" }));

	// ── hasWildcards: real * vs escaped \* vs the legacy :* prefix form ────────
	check("hasWildcards true for a real *", hasWildcards("git *") === true);
	check("hasWildcards true for a lone *", hasWildcards("*") === true);
	check("hasWildcards false for the :* prefix form", hasWildcards("npm:*") === false);
	check("hasWildcards false for no wildcard", hasWildcards("plain") === false);
	check("hasWildcards false for an escaped \\* (odd backslashes)", hasWildcards("a\\*b") === false);
	check("hasWildcards true for a literal backslash then a real * (even backslashes)", hasWildcards("a\\\\*b") === true);

	// ── matchWildcardPattern: * glob, escaped literals, trailing-space case ────
	check("wildcard 'git *' matches 'git status'", matchWildcardPattern("git *", "git status") === true);
	check("wildcard 'git *' does NOT match 'gitx' (needs the space)", matchWildcardPattern("git *", "gitx") === false);
	// Trailing " *" special case: "foo *" matches "foo" with OR without args.
	check("wildcard 'foo *' matches the bare command 'foo'", matchWildcardPattern("foo *", "foo") === true);
	check("wildcard 'foo *' matches 'foo bar'", matchWildcardPattern("foo *", "foo bar") === true);
	// Escaped \* is a literal asterisk, not a glob.
	check("wildcard 'a\\*b' matches the literal 'a*b'", matchWildcardPattern("a\\*b", "a*b") === true);
	check("wildcard 'a\\*b' does NOT match 'axb'", matchWildcardPattern("a\\*b", "axb") === false);
	// A regex metachar in the pattern is escaped to a literal, never a regex op.
	check("wildcard 'a[b' is treated as a literal bracket", matchWildcardPattern("a[b", "a[b") === true);
	check("wildcard '**' matches anything", matchWildcardPattern("**", "anything") === true);
	// The bracket case above guards a metachar that is INVALID unescaped (it would
	// throw and fail closed). A dot is the more dangerous case: unescaped it is a
	// VALID regex that SILENTLY over-matches, broadening a permission rule. It must
	// be escaped to a literal, so "a.b" matches only "a.b", never "axb".
	check("wildcard 'a.b' matches the literal 'a.b'", matchWildcardPattern("a.b", "a.b") === true);
	check("wildcard 'a.b' does NOT over-match 'axb' (dot is literal)", matchWildcardPattern("a.b", "axb") === false);
	// The trailing "<space>*" -> optional-args rewrite applies ONLY to a single
	// star (`stars === 1`). A single-star "a *" matches the bare "a"; a two-star
	// pattern ending in " *" keeps the trailing arg MANDATORY, so "a* *" needs a
	// space-separated tail and does not match a bare-prefix-only command.
	check("wildcard single-star 'a *' matches the bare command (optional tail)", matchWildcardPattern("a *", "a") === true);
	check("wildcard two-star 'a* *' requires the trailing arg (no optional rewrite)", matchWildcardPattern("a* *", "a xx yy") === true && matchWildcardPattern("a* *", "axx") === false);

	// ── stripSafeWrappers: timeout/nice/nohup/time + safe-env + comments ───────
	check("strip timeout wrapper", stripSafeWrappers("timeout 5 rm x") === "rm x");
	check("strip nice wrapper", stripSafeWrappers("nice -n 10 make") === "make");
	check("strip nohup wrapper", stripSafeWrappers("nohup server") === "server");
	check("strip time wrapper", stripSafeWrappers("time make") === "make");
	check("strip a safe env var (LANG)", stripSafeWrappers("LANG=en_US.UTF-8 ls") === "ls");
	check("strip a safe env var (NODE_ENV)", stripSafeWrappers("NODE_ENV=prod npm run") === "npm run");
	// An UNSAFE env var must NOT be stripped by the safe-wrapper pass (HackerOne #3543050).
	check("does NOT strip an unsafe env var", stripSafeWrappers("FOO=bar rm x") === "FOO=bar rm x");
	check("strips a leading comment line", stripSafeWrappers("# comment\nls -la") === "ls -la");
	check("leaves a plain command untouched", stripSafeWrappers("plain cmd") === "plain cmd");

	// ── stripAllLeadingEnvVars: harder env strip for deny/ask matching ─────────
	check("strip a single leading env var", stripAllLeadingEnvVars("FOO=bar rm x") === "rm x");
	check("strip multiple leading env vars", stripAllLeadingEnvVars("A=1 B=2 cmd") === "cmd");
	check("strip a quoted-value env var", stripAllLeadingEnvVars('X="a b" cmd') === "cmd");
	check("strip a path-valued env var", stripAllLeadingEnvVars("PATH=/x:/y prog") === "prog");
	check("leaves a command with no env prefix untouched", stripAllLeadingEnvVars("plain cmd") === "plain cmd");

	// ── deobfuscateShellWord: ${IFS}/$IFS/backslash/quote stripping ───────────
	check("deobfuscate ${IFS} to a space", deobfuscateShellWord("rm${IFS}foo") === "rm foo");
	check("deobfuscate $IFS to a space", deobfuscateShellWord("rm$IFS foo") === "rm foo");
	check("deobfuscate strips a backslash escape", deobfuscateShellWord("\\rm foo") === "rm foo");
	check("deobfuscate strips double quotes", deobfuscateShellWord('"rm" foo') === "rm foo");
	check("deobfuscate strips empty single quotes", deobfuscateShellWord("r''m foo") === "rm foo");
	check("deobfuscate collapses whitespace runs", deobfuscateShellWord("rm   foo") === "rm foo");

	// ── isNormalizedCdCommand / isNormalizedGitCommand (after wrapper strip) ───
	check("cd is a normalized cd", isNormalizedCdCommand("cd /x") === true);
	check("pushd is a normalized cd", isNormalizedCdCommand("pushd a") === true);
	check("popd is a normalized cd", isNormalizedCdCommand("popd") === true);
	check("cd behind a timeout wrapper is still a cd", isNormalizedCdCommand("timeout 5 cd /x") === true);
	check("a non-cd is not a cd", isNormalizedCdCommand("ls") === false);
	check("git is a normalized git", isNormalizedGitCommand("git status") === true);
	check("bare git is a normalized git", isNormalizedGitCommand("git") === true);
	check("git behind a timeout wrapper is still git", isNormalizedGitCommand("timeout 3 git log") === true);
	check("xargs ... git is conservatively a git (fail-safe over-detect)", isNormalizedGitCommand("xargs echo git") === true);
	check("a non-git is not git", isNormalizedGitCommand("ls") === false);

	// ── filterCdCwdSubcommands: drop the no-op `cd <cwd>` only ─────────────────
	check("filter drops only the no-op cd <cwd>", eq(filterCdCwdSubcommands(["cd /work", "ls", "cd /other"], "/work"), ["ls", "cd /other"]));

	// ── commandAllowedByRuleUnion: every-subcommand-covered + structural guards
	const allow = ["cat:*", "ls:*", "echo:*"];
	const CWD = "/work";
	check("union: empty command is not allowed", commandAllowedByRuleUnion(allow, "", undefined, CWD) === false);
	check("union: a single covered command is allowed", commandAllowedByRuleUnion(allow, "cat x", undefined, CWD) === true);
	check("union: a single uncovered command is not allowed", commandAllowedByRuleUnion(allow, "rm x", undefined, CWD) === false);
	check("union: a chain where ALL are covered is allowed", commandAllowedByRuleUnion(allow, "cat x && ls -la", undefined, CWD) === true);
	check("union: one uncovered subcommand sinks the chain", commandAllowedByRuleUnion(allow, "cat x && rm y", undefined, CWD) === false);
	check("union: a heredoc is never auto-allowed", commandAllowedByRuleUnion(allow, "cat <<EOF\nx\nEOF", undefined, CWD) === false);
	check("union: command substitution $() is never auto-allowed", commandAllowedByRuleUnion(allow, "cat $(rm x)", undefined, CWD) === false);
	check("union: backtick substitution is never auto-allowed", commandAllowedByRuleUnion(allow, "cat `rm x`", undefined, CWD) === false);
	check("union: a no-op cd <cwd> is filtered, the rest still allows", commandAllowedByRuleUnion(allow, "cd /work && cat x", undefined, CWD) === true);
	check("union: more than one cd forces a prompt (not allowed)", commandAllowedByRuleUnion(["cd:*", ...allow], "cd /a && cd /b && cat x", undefined, CWD) === false);
	check("union: cd + git together forces a prompt (bare-repo risk)", commandAllowedByRuleUnion(["cd:*", "git:*"], "cd /a && git status", undefined, CWD) === false);
	check("union: a subcommand count over the security cap is not allowed", commandAllowedByRuleUnion(allow, Array.from({ length: MAX_SUBCOMMANDS_FOR_SECURITY_CHECK + 1 }, () => "cat x").join(" && "), undefined, CWD) === false);
	check("union: a subcommand count exactly at the cap is still allowed", commandAllowedByRuleUnion(allow, Array.from({ length: MAX_SUBCOMMANDS_FOR_SECURITY_CHECK }, () => "cat x").join(" && "), undefined, CWD) === true);
	check("union: an uncovered subcommand passes if independently preapproved", commandAllowedByRuleUnion(allow, "rm x", (s) => s === "rm x", CWD) === true);
	check("security cap constant is 50", MAX_SUBCOMMANDS_FOR_SECURITY_CHECK === 50);

	console.error(`\nsmoke-shell-rules: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
