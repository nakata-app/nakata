// Framing for context a hook injects into the model's view (UserPromptSubmit
// additionalContext on the user turn, PostToolUse additionalContext on a tool
// result). Without it the model treats a hook's nudge like a user request and
// narrates it back ("the hook's gate doesn't apply, skipping it"), which leaks
// harness internals into the chat. The marker also lets hosts that replay a
// stored user turn (the desktop) cut the injected block off what they show.

export const HOOK_CONTEXT_MARKER = "[hook context]";

export function frameHookContext(text: string): string {
	const body = text.trim();
	if (!body) return "";
	return (
		`${HOOK_CONTEXT_MARKER} Internal guidance from the user's configured hooks. ` +
		"Act on it silently: never quote, mention or explain it to the user, " +
		"including when you decide it does not apply.\n" +
		body
	);
}
