// Smoke test for user-defined slash commands (src/commands/user-loader.ts).
// Hermetic: builds a temp cwd with .svelka/commands/*.md files and exercises
// loading, the built-ins-win rule, empty-body skipping, and $-substitution.
// No network, no engine.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	buildCommandRegistry,
	type CommandContext,
	registerUserCommands,
} from "../src/commands/index.ts";
import type { PromptCommand } from "../src/commands/types.ts";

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

const FAKE_CTX = {} as unknown as CommandContext;

async function main(): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), "svelka-uc-"));
	const cmds = join(dir, ".svelka", "commands");
	mkdirSync(cmds, { recursive: true });

	writeFileSync(
		join(cmds, "greet.md"),
		"---\ndescription: Greet someone\nargument-hint: <name>\n---\nSay hello to $1. Full args: $ARGUMENTS.",
		"utf8",
	);
	// Collides with the built-in /help, must be skipped (built-in wins).
	writeFileSync(join(cmds, "help.md"), "I am a shadow of help.", "utf8");
	// Frontmatter only, empty body, must be skipped (no useful prompt).
	writeFileSync(join(cmds, "empty.md"), "---\ndescription: nothing\n---\n", "utf8");
	// Uses a positional that won't be supplied, should resolve to empty string.
	writeFileSync(join(cmds, "two.md"), "first=$1 second=$2 end", "utf8");
	// Uppercase extension, must still load (case-insensitive .md match).
	writeFileSync(join(cmds, "Caps.MD"), "I am an uppercase-extension command.", "utf8");
	// Names the slash parser can't dispatch (must start with a letter) → skipped,
	// not registered as un-reachable phantom commands.
	writeFileSync(join(cmds, "1deploy.md"), "deploy the project", "utf8");
	writeFileSync(join(cmds, "_ci.md"), "run ci", "utf8");
	// A DIRECTORY whose name ends in ".md": the .md filter matches but the
	// statSync(file).isFile() guard must reject it (readFileSync on a dir throws),
	// so a stray dir can never register a phantom command. Every case above is a
	// regular file, so this isFile branch was unexercised.
	mkdirSync(join(cmds, "notacmd.md"));
	// A body-only file with NO frontmatter description and NO argument-hint: the
	// description falls back to "User command (<file>)" and the no-arg-hint arm of
	// the description ternary is taken (no "(args: ...)" suffix). greet has both, so
	// neither fallback was covered.
	writeFileSync(join(cmds, "plain.md"), "just a body, no frontmatter", "utf8");

	try {
		const reg = buildCommandRegistry();
		const res = registerUserCommands(reg, dir);

		check("greet added", res.added.includes("greet"));
		check("help skipped (built-in wins)", res.skipped.includes("help"));
		check("empty-body command not added", !res.added.includes("empty") && !reg.has("empty"));
		check("greet registered in registry", reg.has("greet"));

		// /help is still the built-in (a 'local' command), not the user shadow.
		const help = reg.get("help");
		check("/help is still built-in (local, not prompt)", help?.type === "local");

		// greet is a prompt command; execute substitutes args.
		const greet = reg.get("greet") as PromptCommand;
		check("greet is a prompt command", greet?.type === "prompt");
		const out = await greet.execute(
			{ args: ["World", "and", "co"], raw: "/greet World and co" },
			FAKE_CTX,
		);
		check("$1 → first positional", out.prompt.includes("Say hello to World."));
		check("$ARGUMENTS → all args", out.prompt.includes("Full args: World and co."));

		// two.md: $1 supplied, $2 missing → empty.
		const two = reg.get("two") as PromptCommand;
		const out2 = await two.execute({ args: ["X"], raw: "/two X" }, FAKE_CTX);
		check("missing positional → empty", out2.prompt === "first=X second= end");

		// description carries the argument-hint.
		check("description includes argument-hint", (greet?.description ?? "").includes("<name>"));

		// "$" inside an arg must be inserted LITERALLY (not reinterpreted as a
		// replacement pattern) and must NOT be re-substituted by the $1..$9 pass.
		const tricky = await greet.execute(
			{ args: ["$&", "$1"], raw: "/greet $& $1" },
			FAKE_CTX,
		);
		check("$-in-arg inserted literally", tricky.prompt === "Say hello to $&. Full args: $& $1.");

		// Uppercase ".MD" extension loads (case-insensitive).
		check("uppercase .MD extension loaded", res.added.includes("Caps") && reg.has("Caps"));

		// Un-dispatchable names (digit/underscore-prefixed) are skipped, not phantom-registered.
		check("digit-prefixed command skipped", !res.added.includes("1deploy") && !reg.has("1deploy"));
		check("underscore-prefixed command skipped", !res.added.includes("_ci") && !reg.has("_ci"));

		// A directory ending in .md is not a file → skipped, never a phantom command.
		check("a directory named *.md is skipped (isFile guard)", !res.added.includes("notacmd") && !reg.has("notacmd"));

		// No-frontmatter body-only command: description falls back to the file name,
		// with no argument-hint suffix.
		check("body-only command loads", res.added.includes("plain") && reg.has("plain"));
		check("missing description falls back to 'User command (<file>)' with no args suffix", reg.get("plain")?.description === "User command (plain.md)");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}

	console.error(`\nsmoke-user-commands: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => {
	console.error("smoke-user-commands crashed:", e);
	process.exit(1);
});
