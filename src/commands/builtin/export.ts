import type { LocalCommand } from "../types.ts";
import { readSession } from "../../session/store.ts";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadArtifactMeta, readArtifactBody } from "../../artifacts/store.ts";

/**
 * A Markdown code fence longer than any backtick run in `content`, so content that
 * itself contains ``` cannot close the block early and corrupt the export (mirrors
 * the at-mention quoting fix in cli/at-mention.ts).
 */
function fenceFor(content: string): string {
	let maxRun = 0;
	let run = 0;
	for (const ch of content) {
		if (ch === "`") {
			run++;
			if (run > maxRun) maxRun = run;
		} else {
			run = 0;
		}
	}
	return "`".repeat(Math.max(3, maxRun + 1));
}

/**
 * Minimal HTML escape for text content embedded in HTML/SVG.
 */
function htmlEscape(s: string): string {
	return s
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}

/**
 * Build the session transcript as Markdown (shared by md and html/svg/pdf wrappers).
 */
function buildMarkdown(
	sessionId: string,
	messages: ReturnType<typeof readSession>,
): string {
	const lines: string[] = [`# Nakata session export: ${sessionId}`, ""];
	for (const m of messages) {
		if (m.type === "user") {
			lines.push("## User", "", m.content, "");
		} else if (m.type === "assistant") {
			lines.push("## Assistant", "");
			if (m.thinking) {
				lines.push(`> (thinking) ${m.thinking.replace(/\n/g, "\n> ")}`, "");
			}
			if (m.content) lines.push(m.content, "");
			for (const tc of m.toolCalls ?? []) {
				const json = JSON.stringify(tc.input ?? {}, null, 2);
				const f = fenceFor(json);
				lines.push(`${f}tool-call: ${tc.name}`, json, f, "");
			}
		} else if (m.type === "tool_result") {
			const f = fenceFor(m.content);
			lines.push(
				`## Tool result (${m.toolName})${m.isError ? " [error]" : ""}`,
				"",
				f,
				m.content,
				f,
				"",
			);
		} else if (m.type === "system") {
			lines.push("## System", "", m.content, "");
		}
	}
	return lines.join("\n");
}

/**
 * Wrap Markdown content in a standalone, printable HTML document.
 * Uses the browser's print-to-PDF (via /artifacts render path or Cmd+P).
 */
function wrapHtml(markdown: string, sessionId: string): string {
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Nakata Export ${htmlEscape(sessionId)}</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; max-width: 800px; margin: 0 auto; padding: 40px 20px; line-height: 1.6; color: #1a1a1a; }
  pre { background: #f5f5f5; padding: 12px 16px; border-radius: 6px; overflow-x: auto; font-size: 13px; }
  code { background: #f0f0f0; padding: 2px 6px; border-radius: 3px; font-size: 0.9em; }
  pre code { background: none; padding: 0; }
  blockquote { border-left: 3px solid #ccc; margin: 0; padding-left: 16px; color: #666; }
  h1 { border-bottom: 1px solid #eee; padding-bottom: 8px; }
  h2 { margin-top: 32px; }
  @media print { body { max-width: none; padding: 0; } }
</style>
</head>
<body>
<pre style="white-space: pre-wrap; font-family: system-ui, sans-serif; line-height: 1.6;">${htmlEscape(markdown)}</pre>
</body>
</html>`;
}

/**
 * Extract SVG content from an artifact body. If the artifact language is "svg",
 * the body is the SVG. If the body contains <svg> tags, extract the first one.
 * Returns null if no SVG content found.
 */
function extractSvg(body: string): string | null {
	if (body.trim().startsWith("<svg")) return body.trim();
	const match = body.match(/<svg[\s\S]*?<\/svg>/i);
	return match ? match[0] : null;
}

const USAGE =
	"Usage: /export [--format md|html|svg] [--artifact <id>]\n" +
	"  --format md    Export session as Markdown (default)\n" +
	"  --format html  Export session as standalone HTML (print to PDF via Cmd+P)\n" +
	"  --format svg   Export an SVG artifact as a standalone .svg file\n" +
	"  --artifact <id> Export a specific artifact instead of the full session\n" +
	"  Output → current working directory.";

/**
 * /export, write the current session transcript to a readable file in the
 * working directory. Supports Markdown (default), HTML (print-to-PDF), and
 * SVG (for artifact exports). Read-from-session/artifact + write-one-file;
 * user-initiated (a LocalCommand), so the side effect is explicit and self-contained.
 */
export const exportCommand: LocalCommand = {
	type: "local",
	name: "export",
	description:
		"Export the session transcript or an artifact to md, html (print-to-PDF), or svg. Usage: /export [--format md|html|svg] [--artifact <id>]",
	async execute(input, ctx) {
		const args = input.args.map((a) => a.trim()).filter(Boolean);
		let format = "md";
		let artifactId: string | null = null;

		for (let i = 0; i < args.length; i++) {
			const a = args[i]!;
			if (a === "--format" || a === "-f") {
				format = (args[++i] ?? "").toLowerCase();
			} else if (a === "--artifact" || a === "-a") {
				artifactId = args[++i] ?? null;
			} else if (a === "md" || a === "html" || a === "svg") {
				format = a;
			}
		}

		if (!["md", "html", "svg"].includes(format)) {
			return {
				content: `Unknown format "${format}".\n${USAGE}`,
				isError: true,
			};
		}

		// Artifact export mode.
		if (artifactId) {
			const meta = loadArtifactMeta(artifactId);
			if (!meta) {
				return {
					content: `No artifact with id "${artifactId}".`,
					isError: true,
				};
			}
			const body = readArtifactBody(artifactId);
			if (body == null) {
				return {
					content: `Artifact file missing: ${meta.path}`,
					isError: true,
				};
			}
			// The title is model-authored metadata: keep it a single path segment so
			// it can never escape ctx.cwd or break the extension.
			const titleStem =
				meta.title
					.replace(/[\\/]/g, "_")
					.replace(/^\.+/, "")
					.trim() || "artifact";

			if (format === "svg") {
				const svg = extractSvg(body);
				if (!svg) {
					return {
						content: `Artifact ${artifactId} (${meta.language}) contains no SVG content.`,
						isError: true,
					};
				}
				const outPath = join(ctx.cwd, `${titleStem}.svg`);
				writeFileSync(outPath, svg, "utf8");
				return { content: `Exported SVG → ${outPath}` };
			}

			if (format === "html") {
				const html = wrapHtml(body, artifactId);
				const outPath = join(ctx.cwd, `${titleStem}.html`);
				writeFileSync(outPath, html, "utf8");
				return {
					content: `Exported HTML → ${outPath}\n  Open in browser and Cmd+P to save as PDF.`,
				};
			}

			// md: just write the body.
			const outPath = join(ctx.cwd, `${titleStem}.md`);
			writeFileSync(outPath, body, "utf8");
			return { content: `Exported Markdown → ${outPath}` };
		}

		// Full session export.
		const messages = readSession(ctx.sessionId, ctx.cwd);
		if (messages.length === 0) {
			return {
				content: `Nothing to export: session ${ctx.sessionId} has no persisted messages yet.`,
				isError: true,
			};
		}

		const md = buildMarkdown(ctx.sessionId, messages);

		if (format === "html") {
			const html = wrapHtml(md, ctx.sessionId);
			const outPath = join(ctx.cwd, `svelka-export-${ctx.sessionId}.html`);
			writeFileSync(outPath, html, "utf8");
			return {
				content: `Exported ${messages.length} message(s) as HTML → ${outPath}\n  Open in browser and Cmd+P to save as PDF.`,
			};
		}

		if (format === "svg") {
			return {
				content:
					"SVG export requires --artifact <id> (session SVG export not supported).",
				isError: true,
			};
		}

		// md (default)
		const outPath = join(ctx.cwd, `svelka-export-${ctx.sessionId}.md`);
		writeFileSync(outPath, md, "utf8");
		return { content: `Exported ${messages.length} message(s) to ${outPath}` };
	},
};
