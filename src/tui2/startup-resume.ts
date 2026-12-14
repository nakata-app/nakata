export interface StartupResumeRequest {
	requested: boolean;
	index: number;
	selector?: string;
}

export function startupResumeRequest(args: readonly string[]): StartupResumeRequest {
	const index = args.findIndex(
		(arg) => arg === "--resume" || arg === "-r" || arg === "--conversation",
	);
	if (index < 0) return { requested: false, index: -1 };
	// Collect contiguous non-flag tokens after --resume/-r/--conversation so
	// `nakata -r sesli ekran transkript` opens the picker pre-filtered with the whole phrase,
	// while `--resume @claude <id>` preserves `selector = "@claude"` for external import.
	const first = args[index + 1];
	if (!first || first.startsWith("-")) {
		return { requested: true, index, selector: undefined };
	}
	if (first.startsWith("@") || first === "claude" || first === "codex" || first === "hermes") {
		return { requested: true, index, selector: first };
	}
	const parts: string[] = [first];
	for (let i = index + 2; i < args.length; i++) {
		const tok = args[i]!;
		if (tok.startsWith("-")) break;
		parts.push(tok);
	}
	return {
		requested: true,
		index,
		selector: parts.join(" "),
	};
}

export function startupContinueRequested(args: readonly string[]): boolean {
	return args.some((arg) => arg === "--continue" || arg === "-c");
}
