// Shared seam for the file-mutating tools (Edit, Write, MultiEdit): after a
// successful write, ask the entrypoint's LSP hook for diagnostics on the new
// content and append them to the success message. When no language server is
// configured the hook is absent and this is a no-op returning the message as-is.

import type { ToolContext, ToolResultData } from "./types.ts";

/**
 * Build a successful tool result, appending LSP diagnostics for `content` when a
 * server is wired. Diagnostics failures are swallowed: a flaky/slow server must
 * never turn a successful edit into an error.
 */
export async function withDiagnostics(
	ctx: ToolContext,
	absPath: string,
	content: string,
	message: string,
): Promise<ToolResultData> {
	if (!ctx.lspDiagnostics) return { content: message };
	let diag: string | null = null;
	try {
		diag = await ctx.lspDiagnostics(absPath, content);
	} catch {
		diag = null;
	}
	return { content: diag ? `${message}\n\n${diag}` : message };
}
