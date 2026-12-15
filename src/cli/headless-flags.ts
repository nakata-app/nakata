// Warn about flags headless does not recognise. A typo like `--max-ms` (the real
// flag is `--max-time`) used to be swallowed silently: the run proceeded with NO
// time limit, so an autonomous run the operator believed was bounded was not.
// This only warns — it never changes behaviour or exits — so existing scripts
// that pass extra flags keep working.

/** Flags that consume the following token as their value. */
const VALUE_FLAGS = new Set([
	"--input-format",
	"--output-format",
	"--max-turns",
	"--max-time",
	"--append-system-prompt",
	"--json-schema",
	"--model",
	"-m",
	"--stop-auto-resume",
	"--permission-mode",
	"--allowedTools",
	"--disallowedTools",
	"--only-tools",
	"--bot-policy",
	"--best-of-n",
	"--best-of-n-judge",
	"-p",
	"--print",
	"-r",
	"--resume",
]);

/** Flags that stand alone. */
const BOOLEAN_FLAGS = new Set([
	"--auto",
	"--auto-mode",
	"--auto-resume",
	"-c",
	"--continue",
	"--compile-instructions",
	"--explain-instruction",
	"-h",
	"--help",
	"-v",
	"--version",
	"--dangerously-skip-permissions",
	"--ask-stdin",
	"--super-agent",
	"--lean",
	"--full",
	"--tui2",
	"--best-of-n-apply",
	"--best-of-n-keep",
]);

const KNOWN_FLAGS = new Set([...VALUE_FLAGS, ...BOOLEAN_FLAGS]);

/**
 * Return the dash-led tokens in argv that are not known headless flags.
 *
 * A value token is skipped exactly as the real parsers do: the token after a
 * value flag counts as its value ONLY when it is not itself dash-led (every
 * parser guards with `!v.startsWith("-")`). So a dash-led token is never
 * swallowed as a value, and a value like a prompt or model id (which does not
 * start with `-`) is never mistaken for an unknown flag.
 */
export function unknownFlags(argv: string[]): string[] {
	const out: string[] = [];
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i]!;
		// Positional tokens (prompt, session id, model id) and the bare "-"/"--"
		// markers are not flags.
		if (!a.startsWith("-") || a === "-" || a === "--") continue;
		if (KNOWN_FLAGS.has(a)) {
			if (VALUE_FLAGS.has(a)) {
				const next = argv[i + 1];
				if (next !== undefined && !next.startsWith("-")) i++;
			}
			continue;
		}
		out.push(a);
	}
	return out;
}

/** Write a single warning line to stderr for any unknown flags. Never exits. */
export function warnUnknownFlags(
	argv: string[] = process.argv.slice(2),
	write: (s: string) => void = (s) => void process.stderr.write(s),
): void {
	const unknown = unknownFlags(argv);
	if (unknown.length === 0) return;
	write(
		`[warn] ignoring unrecognized flag${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")} ` +
			`(not a nakata option, so it had no effect; a mistyped flag like --max-ms will NOT apply its limit). ` +
			`Run --help for valid flags.\n`,
	);
}
