// Smoke test for Auto Mode (Guarded Autonomy):
// Safe workspace edits, local dev/test/git/fs Bash commands, and workspace
// orchestration tools are auto-approved; out-of-cwd writes, symlink escapes,
// secret files, explicit ask/deny rules, destructive/outward Bash, WebFetch,
// and unallowlisted MCP tools stay gated (`ask` / `deny`). Hermetic; uses temp
// dirs so symlink + realpath resolve honestly.

import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { classifyAutoModeRisk } from "../src/permission/auto-mode.ts";
import { checkPermission } from "../src/permission/engine.ts";
import type { PermissionConfig, PermissionContext } from "../src/permission/types.ts";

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

const READONLY = new Set(["Read", "Glob", "Grep", "LS"]);

function main(): void {
	const root = mkdtempSync(join(tmpdir(), "svelka-automode-"));
	try {
		const cwd = join(root, "cwd");
		mkdirSync(cwd);
		const outside = join(root, "outside");
		mkdirSync(outside);
		symlinkSync(outside, join(cwd, "leak")); // cwd/leak -> outside (escape)

		const at = (tool: string): PermissionContext => ({
			cwd,
			toolIsReadOnly: READONLY.has(tool),
		});
		const decide = (
			tool: string,
			input: unknown,
			config: PermissionConfig,
		): string => checkPermission(tool, input, config, at(tool)).behavior;

		const AUTO: PermissionConfig = { mode: "default", autoApprove: { enabled: true } };
		const OFF: PermissionConfig = { mode: "default" };
		const w = (p: string) => ({ file_path: p, content: "x" });

		// ── Baseline: off → default ask is untouched ──────────────────────────
		check("OFF: Write in cwd → ask (baseline)", decide("Write", w(join(cwd, "a.ts")), OFF) === "ask");
		check("OFF: Bash(mkdir) → ask (baseline)", decide("Bash", { command: "mkdir d" }, OFF) === "ask");

		// ── Core: on → in-cwd edits auto-approved ─────────────────────────────
		check("ON: Write in cwd → allow", decide("Write", w(join(cwd, "a.ts")), AUTO) === "allow");
		check("ON: Edit in cwd (missing parent) → allow", decide("Edit", w(join(cwd, "sub", "a.ts")), AUTO) === "allow");
		check("ON: MultiEdit in cwd → allow", decide("MultiEdit", w(join(cwd, "b.ts")), AUTO) === "allow");
		check("ON: NotebookEdit in cwd → allow", decide("NotebookEdit", { notebook_path: join(cwd, "n.ipynb") }, AUTO) === "allow");

		// ── Guarded Autonomy: out-of-cwd & symlink escapes stay gated (ask) ──
		check("ON: Write to /etc (outside) → ask (auto mode gates out-of-cwd)", decide("Write", w("/etc/svelka-evil"), AUTO) === "ask");
		check("ON: Write to sibling dir (outside) → ask", decide("Write", w(join(outside, "x")), AUTO) === "ask");
		check("ON: Write through cwd symlink escaping cwd → ask", decide("Write", w(join(cwd, "leak", "x")), AUTO) === "ask");

		// ── Deny is ABSOLUTE (returns before auto-mode) ───────────────────────
		check(
			"ON: deny rule on in-cwd Write → deny (deny beats auto)",
			decide("Write", w(join(cwd, "a.ts")), { ...AUTO, deny: [`Write(${cwd}/**)`] }) === "deny",
		);

		// ── Explicit ASK rules survive auto-mode ──────────────────────────────
		check(
			"ON: toolRule ask on Write → ask (explicit ask beats auto)",
			decide("Write", w(join(cwd, "a.ts")), {
				...AUTO,
				rules: { toolRules: [{ toolName: "Write", behavior: "ask" }] },
			}) === "ask",
		);
		check(
			"ON: pathRule ask on in-cwd edit → ask (explicit ask beats auto)",
			decide("Write", w(join(cwd, "a.ts")), {
				...AUTO,
				rules: { pathRules: [{ toolType: "edit", behavior: "ask", pattern: `${cwd}/**` }] },
			}) === "ask",
		);

		// ── Special modes win over auto-mode ──────────────────────────────────
		check("ON: plan mode + in-cwd Write → deny (plan is a hard read-only boundary)", decide("Write", w(join(cwd, "a.ts")), { ...AUTO, mode: "plan" }) === "deny");

		// ── Bash / network: local dev/fs auto-approved; destructive/outward ask ─
		check("ON: Bash(mkdir) → allow (fs cmd auto-approved)", decide("Bash", { command: "mkdir d" }, AUTO) === "allow");
		check("ON: Bash(rm -rf) → ask (destructive bash gated)", decide("Bash", { command: "rm -rf x" }, AUTO) === "ask");
		check("ON: read-only Bash(cat) → allow (unchanged, via step 9)", decide("Bash", { command: "cat a.ts" }, AUTO) === "allow");
		check("ON: Bash(touch x; rm y) → allow (safe local fs chain)", decide("Bash", { command: "touch x; rm y" }, AUTO) === "allow");
		check("ON: Bash(echo | sh) → ask (piped shell gated)", decide("Bash", { command: "echo x | sh" }, AUTO) === "ask");
		check("ON: Bash(echo $(id)) → ask (command substitution gated)", decide("Bash", { command: "echo $(id)" }, AUTO) === "ask");
		check("ON: WebFetch → ask (network egress gated)", decide("WebFetch", { url: "https://x.test" }, AUTO) === "ask");
		check("ON: Agent → allow (workspace orchestration tool)", decide("Agent", { prompt: "p" }, AUTO) === "allow");
		check("ON: MCP tool → ask (unallowlisted third-party gated)", decide("mcp__srv__do", { x: 1 }, AUTO) === "ask");

		// ── Read-only tools unaffected (already always-permitted) ─────────────
		check("ON: Read → allow (always-permitted, unchanged)", decide("Read", { file_path: join(cwd, "a.ts") }, AUTO) === "allow");

		// ── mode:"autoMode" (shift+tab cycle) drives the same classifier, no config flag ──
		const AUTOMODE: PermissionConfig = { mode: "autoMode" };
		check("autoMode mode: Write in cwd → allow", decide("Write", w(join(cwd, "a.ts")), AUTOMODE) === "allow");
		check("autoMode mode: Write to /etc → ask (out-of-cwd gated)", decide("Write", w("/etc/svelka-evil"), AUTOMODE) === "ask");
		check("autoMode mode: Bash(rm -rf) → ask (destructive bash gated)", decide("Bash", { command: "rm -rf x" }, AUTOMODE) === "ask");
		check("autoMode mode: Agent → allow (workspace orchestration tool)", decide("Agent", { prompt: "p" }, AUTOMODE) === "allow");
		check("autoMode mode: MCP → ask (parity with autoApprove.enabled)", decide("mcp__srv__do", { x: 1 }, AUTOMODE) === "ask");

		// ── Classifier unit (pure) ────────────────────────────────────────────
		check(
			"classifier: in-cwd edit → safe",
			classifyAutoModeRisk({ toolName: "Write", fileType: "edit", filePath: "/c/a", realTarget: "/c/a", cwd: "/c", realCwd: "/c" }) === "safe",
		);
		check(
			"classifier: out-of-cwd real target → risky",
			classifyAutoModeRisk({ toolName: "Write", fileType: "edit", filePath: "/c/a", realTarget: "/x/a", cwd: "/c", realCwd: "/c" }) === "risky",
		);
		check(
			"classifier: bash (no fileType) → risky",
			classifyAutoModeRisk({ toolName: "Bash", fileType: null, cwd: "/c", realCwd: "/c" }) === "risky",
		);
		check(
			"classifier: read tool → risky (never auto-approved by this layer)",
			classifyAutoModeRisk({ toolName: "Read", fileType: "read", filePath: "/c/a", realTarget: "/c/a", cwd: "/c", realCwd: "/c" }) === "risky",
		);
		// realTarget undefined (unresolvable parent chain) → the literal-path fallback
		// must STILL contain to cwd. Only the realTarget path was pinned; if the
		// fallback regressed to "safe whenever realTarget is missing", an out-of-cwd
		// unresolvable write would be auto-approved.
		check(
			"classifier: realTarget undefined + literal inside cwd → safe (fallback)",
			classifyAutoModeRisk({ toolName: "Write", fileType: "edit", filePath: "/c/sub/a", cwd: "/c", realCwd: "/c" }) === "safe",
		);
		check(
			"classifier: realTarget undefined + literal outside cwd → risky (fallback)",
			classifyAutoModeRisk({ toolName: "Write", fileType: "edit", filePath: "/x/a", cwd: "/c", realCwd: "/c" }) === "risky",
		);
		// Segment-safe containment: "/c-evil" must NOT count as inside "/c" despite the
		// shared string prefix. A startsWith without the "/" boundary would auto-approve
		// a sibling-dir escape.
		check(
			"classifier: a prefix-collision sibling dir (/c-evil) is NOT inside /c → risky",
			classifyAutoModeRisk({ toolName: "Write", fileType: "edit", filePath: "/c-evil/a", realTarget: "/c-evil/a", cwd: "/c", realCwd: "/c" }) === "risky",
		);
		// The real (canonical) target is compared against the canonical cwd, not the
		// literal cwd: a macOS firmlink (/var → /private/var) must not make a real
		// in-cwd write look like an escape. Here realTarget is inside realCwd but NOT
		// inside the literal cwd; the result must still be safe.
		check(
			"classifier: realTarget compared against realCwd, not literal cwd (firmlink) → safe",
			classifyAutoModeRisk({ toolName: "Write", fileType: "edit", filePath: "/var/w/a", realTarget: "/private/var/w/a", cwd: "/var/w", realCwd: "/private/var/w" }) === "safe",
		);
		check(
			"classifier: an edit with no filePath → risky",
			classifyAutoModeRisk({ toolName: "Write", fileType: "edit", cwd: "/c", realCwd: "/c" }) === "risky",
		);
		// toAbs RELATIVE-path branch (line 60 posix.join): every classifier test above
		// passes an ABSOLUTE filePath, so the literal-fallback's relative-to-cwd join
		// was never exercised. A relative path inside cwd is safe; a `../` traversal
		// that climbs OUT of cwd must be risky. This is the classic path-traversal
		// vector for auto-approval, so it must fail-safe.
		check(
			"classifier: relative path inside cwd → safe (toAbs join)",
			classifyAutoModeRisk({ toolName: "Write", fileType: "edit", filePath: "sub/a.ts", cwd: "/c", realCwd: "/c" }) === "safe",
		);
		check(
			"classifier: relative ../ traversal escaping cwd → risky",
			classifyAutoModeRisk({ toolName: "Write", fileType: "edit", filePath: "../escape/a", cwd: "/c", realCwd: "/c" }) === "risky",
		);
		check(
			"classifier: relative ../sibling escape (../c-evil) → risky",
			classifyAutoModeRisk({ toolName: "Write", fileType: "edit", filePath: "../c-evil/a", cwd: "/c", realCwd: "/c" }) === "risky",
		);
		// toAbs TILDE-expansion branch (lines 58-59): a `~`-prefixed literal expands to
		// the real home dir. With a project cwd, `~/secret` lands OUTSIDE cwd → risky
		// (a Write(~/.ssh/...) must never be auto-approved from a project). When cwd IS
		// home, the expanded path is contained → safe. Both use the same homedir() so
		// the assertion is deterministic.
		check(
			"classifier: ~/ path expands to home, outside a project cwd → risky",
			classifyAutoModeRisk({ toolName: "Write", fileType: "edit", filePath: "~/secret", cwd: "/c", realCwd: "/c" }) === "risky",
		);
		check(
			"classifier: ~/ path expands inside cwd when cwd is home → safe",
			classifyAutoModeRisk({ toolName: "Write", fileType: "edit", filePath: "~/proj/a", cwd: homedir(), realCwd: homedir() }) === "safe",
		);

		// Windows path handling: the classifier uses posix parsing, which treats
		// "\\" as an ordinary char and does not recognize "C:/" as absolute. Without
		// slash-normalization + drive-absolute detection, a backslash traversal (or
		// a Windows absolute path) escaping the cwd was mis-classified "safe" under
		// auto/yolo mode — a workspace-escape write with no prompt.
		const WC = "C:\\Users\\dev\\proj";
		const wc = (fp: string): string =>
			classifyAutoModeRisk({ toolName: "Write", fileType: "edit", filePath: fp, cwd: WC, realCwd: WC });
		check("win: backslash traversal escapes cwd → risky", wc("C:\\Users\\dev\\proj\\..\\..\\Windows\\evil") === "risky");
		check("win: relative backslash traversal → risky", wc("..\\..\\Windows\\evil") === "risky");
		check("win: absolute path in cwd → safe", wc("C:\\Users\\dev\\proj\\src\\a.ts") === "safe");
		check("win: relative path in cwd → safe", wc("src\\a.ts") === "safe");
		check("win: sibling directory escape → risky", wc("C:\\Users\\dev\\other\\x.ts") === "risky");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}

	console.error(`\nsmoke-automode: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

await main();
