// Pull long fenced code (or huge prose) out of assistant text into artifacts.
// Pure transform + store writes: chat keeps a short card + path.

import { saveArtifact, type ArtifactMeta } from "./store.ts";

/** Fence longer than this (lines) becomes an artifact. */
export const ARTIFACT_MIN_LINES = 12;
/** Fence longer than this (chars) becomes an artifact even if fewer lines. */
export const ARTIFACT_MIN_CHARS = 600;
/** Whole assistant message without long fences, still promote if huge. */
export const ARTIFACT_PROSE_MIN_CHARS = 10_000;
/** Preview lines kept in chat for each extracted fence. */
export const ARTIFACT_PREVIEW_LINES = 12;

export interface ExtractResult {
	/** Assistant text with long fences replaced by artifact cards. */
	text: string;
	/** Artifacts created this pass. */
	artifacts: ArtifactMeta[];
}

interface ArtifactOptions {
	sessionId?: string;
	cwd?: string;
	save?: (body: string, language: string) => ArtifactMeta;
}

function guessTitle(body: string, language: string): string {
	// First non-empty line, strip comment markers.
	const first = body
		.split("\n")
		.map((l) => l.trim())
		.find((l) => l.length > 0);
	if (!first) return language || "artifact";
	const cleaned = first
		.replace(/^#+\s*/, "")
		.replace(/^\/\/\s*/, "")
		.replace(/^\/\*\s*/, "")
		.replace(/^\*\s*/, "")
		.replace(/^<!--\s*/, "")
		.slice(0, 60);
	// Prefer a filename-looking token.
	const fileHit = cleaned.match(
		/[\w.-]+\.(ts|tsx|js|jsx|py|rs|go|json|md|html|css|sql|sh|yml|yaml|toml|swift)\b/i,
	);
	if (fileHit) return fileHit[0];
	return cleaned.replace(/[^\w.-]+/g, "-").replace(/^-|-$/g, "") || language;
}

/**
 * Format the chat-side card (markdown, renders fine in TUI markdown).
 */
export function formatArtifactCard(meta: ArtifactMeta, preview: string): string {
	const previewFence = meta.language && meta.language !== "text" ? meta.language : "";
	const lines = [
		`📦 **Auto-saved artifact** \`${meta.title}\` · ${meta.lines} lines · ${meta.language}`,
		`Path: \`${meta.path}\``,
		`Open: \`/artifacts show ${meta.id}\` · \`/artifacts open ${meta.id}\``,
	];
	if (preview.trim()) {
		lines.push("", "```" + previewFence, preview.replace(/\n$/, ""), "```");
	}
	return lines.join("\n");
}

/**
 * Extract long ``` fences from assistant markdown into ~/.svelka/artifacts.
 * Short fences stay inline. Returns rewritten text + created metas.
 */
export function extractArtifactsFromAssistant(
	text: string,
	opts?: ArtifactOptions,
): ExtractResult {
	if (!text) {
		return { text, artifacts: [] };
	}

	const artifacts: ArtifactMeta[] = [];
	// Match fenced blocks: ```lang?\n...```
	const fenceRe = /```([^\n`]*)\n([\s\S]*?)```/g;
	let out = "";
	let last = 0;
	let m: RegExpExecArray | null;
	while ((m = fenceRe.exec(text)) !== null) {
		const full = m[0];
		const langRaw = (m[1] ?? "").trim();
		const language = langRaw.split(/\s+/)[0] || "text";
		const body = m[2] ?? "";
		const lineCount = body.length === 0 ? 0 : body.split("\n").length;
		const longEnough =
			lineCount >= ARTIFACT_MIN_LINES || body.length >= ARTIFACT_MIN_CHARS;

		out += text.slice(last, m.index);
		last = m.index + full.length;

		if (!longEnough) {
			out += full;
			continue;
		}

		const title = guessTitle(body, language);
		const meta = opts?.save
			? opts.save(body, language)
			: saveArtifact({
				body,
				language,
				title,
				sessionId: opts?.sessionId,
				cwd: opts?.cwd,
			});
		artifacts.push(meta);
		const previewLines = body.split("\n").slice(0, ARTIFACT_PREVIEW_LINES);
		const preview =
			previewLines.join("\n") +
			(lineCount > ARTIFACT_PREVIEW_LINES
				? `\n… (${lineCount - ARTIFACT_PREVIEW_LINES} more lines in artifact)`
				: "");
		out += formatArtifactCard(meta, preview);
	}
	out += text.slice(last);

	// Huge unfenced prose: whole message → one md artifact, keep head in chat.
	if (
		artifacts.length === 0 &&
		text.length >= ARTIFACT_PROSE_MIN_CHARS &&
		!/```/.test(text)
	) {
		const meta = saveArtifact({
			body: text,
			language: "md",
			title: "response",
			sessionId: opts?.sessionId,
			cwd: opts?.cwd,
		});
		artifacts.push(meta);
		const head = text.slice(0, 1_200);
		out =
			head +
			(text.length > 1_200 ? "\n\n…" : "") +
			"\n\n" +
			formatArtifactCard(meta, "");
	}

	return { text: out, artifacts };
}

/**
 * Walk display messages; promote long assistant fences to artifacts.
 * Impure (writes disk). Safe to call once per turn end.
 */
export function promoteArtifactsInMessages<
	T extends { kind: string; text?: string },
>(
	messages: T[],
	opts?: ArtifactOptions,
): { messages: T[]; created: ArtifactMeta[] } {
	const created: ArtifactMeta[] = [];
	const next = messages.map((m) => {
		if (m.kind !== "assistant" || typeof m.text !== "string" || !m.text) {
			return m;
		}
		// Skip if already promoted (card marker present and no huge fence left).
		if (
			(m.text.includes("📦 **Artifact**") ||
				m.text.includes("📦 **Auto-saved artifact**")) &&
			!/```[^\n]*\n[\s\S]{1800,}?```/.test(m.text)
		) {
			return m;
		}
		const r = extractArtifactsFromAssistant(m.text, opts);
		if (r.artifacts.length === 0) return m;
		created.push(...r.artifacts);
		return { ...m, text: r.text };
	});
	return { messages: next, created };
}
