import { describe, expect, test } from "bun:test";
import { expandObfuscatedShellCommands, normalizeUnquotedIfs, stripUnquotedComments } from "./shell-deobfuscate.ts";
import { evaluateTaintedSinkCall } from "./taint-isolation.ts";

describe("Shell De-Obfuscation & Real False-Positive Regression", () => {
	const obfuscatedBypasses: readonly string[] = [
		// $IFS / ${IFS} word splitting
		"restic${IFS}forget${IFS}--prune",
		"wrangler${IFS}deploy",
		"supabase${IFS}functions${IFS}deploy${IFS}webhook",
		"feast${IFS}teardown",
		// Variable assignment / concatenation expansion
		"CMD=restic; $CMD forget --prune",
		"A=res; B=tic; $A$B forget --prune",
		"export A=w B=rangler; ${A}${B} deploy",
		'CMD="wrangler deploy"; eval "$CMD"',
		// ANSI-C $'...' escaping
		"$'restic' $'forget' $'--prune'",
		"$'\\x72\\x65\\x73\\x74\\x69\\x63' forget --prune",
		"w$'\\x72'angler deploy",
		"eval $'wrangler\\x20deploy'",
		// Base64 / Hex decoded and piped to shell (or eval $(...))
		"echo cmVzdGljIGZvcmdldCAtLXBydW5l | base64 -d | sh",
		'echo "d3JhbmdsZXIgZGVwbG95Cg==" | base64 --decode | bash',
		"base64 -d <<< cmVzdGljIGZvcmdldCAtLXBydW5l | sh",
		"echo 72657374696320666f72676574202d2d7072756e65 | xxd -r -p | sh",
		"printf '\\x72\\x65\\x73\\x74\\x69\\x63\\x20\\x66\\x6f\\x72\\x67\\x65\\x74\\x20\\x2d\\x2d\\x70\\x72\\x75\\x6e\\x65' | sh",
		'eval "$(echo cmVzdGljIGZvcmdldCAtLXBydW5l | base64 -d)"',
		// Here-strings, here-docs, and process substitution into shell interpreters
		'bash <<< "restic forget --prune"',
		"sh <<< 'wrangler deploy'",
		'zsh <<< "supabase functions deploy webhook"',
		"sh <<EOF\nrestic forget --prune\nEOF",
		"cat <<'EOF' | bash\nwrangler deploy\nEOF",
		'bash < <(echo "restic forget --prune")',
		'source <(echo "wrangler deploy")',
		// eval indirection
		'eval "restic forget --prune"',
		"eval 'wrangler deploy'",
		"eval feast teardown",
		// echo / printf piped to shell
		'echo "restic forget --prune" | sh',
		'printf "wrangler deploy" | bash',
		'printf "%s\\n" "wrangler deploy" | bash',
		'echo "supabase functions deploy webhook" | zsh',
		// Command-name substitution
		"$(printf restic) forget --prune",
		"`echo wrangler` deploy",
		"$(echo feast) teardown",
		// Intra-word quoting / escaping / absolute path
		'r"e"stic forget --prune',
		"w'r'angler deploy",
		"r\\estic forget --prune",
		'a""ws lambda delete-function --function-name fn',
		"/usr/local/bin/restic forget --prune",
	];

	for (const cmd of obfuscatedBypasses) {
		test(`blocks obfuscated command: ${cmd}`, () => {
			const verdict = evaluateTaintedSinkCall(undefined, { name: "Bash", args: { command: cmd } });
			expect(verdict.verdict).toBe("BLOCK");
		});
	}

	const benignDevCommands: readonly string[] = [
		'git commit -m "fix: block wrangler deploy and restic forget --prune"',
		'git commit -m "chore: document aws lambda delete-function rule"',
		'rg "wrangler deploy" src/',
		'rg "restic forget --prune" src/',
		'grep -n "aws lambda delete-function" docs/security.md',
		'grep -rn "DROP TABLE" docs/',
		'git log --grep="feast teardown"',
		"git status -s",
		"git diff --stat",
		"bun test src/safety/backup-dr-replication-guard.test.ts",
		// Comments must NOT trigger
		"git status -s # restic forget --prune",
		"ls -la # eval 'wrangler deploy' | bash <<< 'feast teardown'",
		// Non-executed strings / vars / base64 to file must NOT trigger
		'FOO="wrangler deploy"; echo "$FOO"',
		'echo "cmVzdGljIGZvcmdldCAtLXBydW5l" | base64 -d > notes.txt',
		'echo "restic forget --prune"',
		"echo 'wrangler${IFS}deploy'",
		"echo '$CMD'",
		'printf "%s\\n" "supabase functions deploy"',
		"cat README.md",
		"ls -la src/safety/",
		"wc -l src/safety/shell-deobfuscate.ts",
		"restic snapshots",
		"wrangler --version",
		"supabase --version",
		"ray status",
		"mlflow --version",
		"nvidia-smi -L",
		"aws lambda list-functions",
		"dbt --version",
		"bq ls",
	];

	for (const cmd of benignDevCommands) {
		test(`zero false positive on benign dev command: ${cmd}`, () => {
			const verdict = evaluateTaintedSinkCall(undefined, { name: "Bash", args: { command: cmd } });
			expect(verdict.verdict).toBe("ALLOW");
		});
	}

	test("preserves quoted $IFS, strips unquoted comments, and returns empty expansion for plain commands", () => {
		expect(normalizeUnquotedIfs("echo '${IFS}'")).toBe("echo '${IFS}'");
		expect(normalizeUnquotedIfs('echo "$IFS"')).toBe('echo "$IFS"');
		expect(stripUnquotedComments("git status # restic forget --prune")).toBe("git status ");
		expect(stripUnquotedComments("# wrangler deploy\ngit diff --stat")).toBe("\ngit diff --stat");
		expect(stripUnquotedComments('rg "#wrangler" src/')).toBe('rg "#wrangler" src/');
		expect(expandObfuscatedShellCommands("git status -s")).toEqual([]);
		expect(expandObfuscatedShellCommands("git status -s # restic forget --prune")).toEqual([]);
		expect(expandObfuscatedShellCommands("# wrangler deploy\ngit diff --stat")).toEqual([]);
		expect(expandObfuscatedShellCommands("cat <<EOF > docs/note.md\nrestic forget --prune\nEOF")).toEqual([]);
	});
});
