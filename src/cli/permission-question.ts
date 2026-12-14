/**
 * The question text a host shows for a permission prompt:
 * "Allow <Tool>?\n<input JSON, cut at 400 chars>" and, when the engine knows
 * why this call asks despite the allow list, "\n\nWhy: <note>". JSON.stringify
 * never emits a raw newline, so hosts can split the note off safely.
 */
export function permissionQuestion(tool: string, input: unknown, why?: string): string {
	const json = JSON.stringify(input ?? {}).slice(0, 400);
	const note = why?.trim();
	return `Allow ${tool}?\n${json}${note ? `\n\nWhy: ${note}` : ""}`;
}
