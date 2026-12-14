/**
 * Local, free EN->TR (and other directions the model supports) machine
 * translation for /subtitle, via the bundled scripts/mt_translate.py Opus-MT
 * subprocess. This is the OPT-IN (`--local`) path: the default /subtitle flow
 * still uses the LLM 2-pass in translate.ts (glossary + condense), which is
 * higher quality. Opus-MT is a translation-trained seq2seq model, NOT an
 * instruction LLM, so it cannot follow a glossary or a character budget; this
 * path is plain per-cue text replacement with timings preserved.
 *
 * The subprocess speaks a line protocol: one cue's text per stdin line, one
 * translated line per stdout line, same order, blank lines preserved. Cue text
 * may itself contain newlines (multi-line subtitle), so each cue is collapsed to
 * a single line before sending and the count is checked on return; any mismatch
 * or process failure falls back to the ORIGINAL text (never drop or misalign a
 * cue) plus a warning.
 *
 * The runner is injected so the whole module is testable with a fake, no Python
 * and no model download in tests.
 */
import { spawn } from "node:child_process";
import type { Cue } from "./types.ts";

export interface LocalMTResult {
	stdout: string;
	stderr: string;
	code: number | null;
}

/** Takes the newline-joined cue texts on stdin, returns the process result. */
export type LocalMTRunner = (input: string) => Promise<LocalMTResult>;

export interface PythonRunnerOptions {
	/** Python interpreter (default python3). */
	python?: string;
	/** Path to mt_translate.py. */
	scriptPath: string;
	/** HF model id; forwarded as MT_MODEL (default is the script's own default). */
	model?: string;
	timeoutMs?: number;
}

/** Default runner: spawn python on mt_translate.py, feed stdin, collect stdout. */
export function makePythonRunner(opts: PythonRunnerOptions): LocalMTRunner {
	return (input: string) =>
		new Promise<LocalMTResult>((resolve) => {
			let stdout = "";
			let stderr = "";
			let settled = false;
			const finish = (r: LocalMTResult) => {
				if (!settled) {
					settled = true;
					resolve(r);
				}
			};
			let child: ReturnType<typeof spawn>;
			try {
				child = spawn(opts.python ?? "python3", [opts.scriptPath], {
					stdio: ["pipe", "pipe", "pipe"],
					env: opts.model
						? { ...process.env, MT_MODEL: opts.model }
						: process.env,
				});
			} catch (e) {
				finish({ stdout: "", stderr: String(e), code: null });
				return;
			}
			const timer = setTimeout(() => {
				stderr += "\n[timeout] mt_translate exceeded time limit, killed";
				try {
					child.kill("SIGKILL");
				} catch {
					/* already gone */
				}
				setTimeout(() => finish({ stdout, stderr, code: null }), 500);
			}, opts.timeoutMs ?? 600_000);
			child.stdout?.on("data", (d) => {
				stdout += String(d);
			});
			child.stderr?.on("data", (d) => {
				stderr += String(d);
			});
			child.on("error", (e) => {
				clearTimeout(timer);
				finish({ stdout, stderr: stderr + String(e), code: null });
			});
			child.on("close", (code) => {
				clearTimeout(timer);
				finish({ stdout, stderr, code });
			});
			// Collapse each cue to ONE line (the protocol is line-per-cue); the caller
			// already did this, here we just write and close stdin.
			try {
				child.stdin?.write(input);
				child.stdin?.end();
			} catch {
				/* close handler reports the failure */
			}
		});
}

/** One stdin line per cue: internal newlines collapsed to spaces so the count is stable. */
function toLine(text: string): string {
	return text.replace(/\s*\n\s*/g, " ").trim();
}

/**
 * Translate cues with the local MT subprocess, preserving every cue's timing and
 * index. On any failure (nonzero exit, empty output, line-count mismatch) the
 * original cues are returned unchanged with a warning, so a flaky model can never
 * silently drop or misalign subtitles.
 */
export async function translateCuesLocal(
	cues: Cue[],
	runner: LocalMTRunner,
): Promise<{ cues: Cue[]; warnings: string[] }> {
	const warnings: string[] = [];
	if (cues.length === 0) return { cues, warnings };

	const input = cues.map((c) => toLine(c.text)).join("\n");
	const res = await runner(input);

	if (res.code !== 0) {
		warnings.push(
			`local MT failed (exit ${res.code}); kept original text. ${res.stderr.trim().split("\n").pop() ?? ""}`.trim(),
		);
		return { cues, warnings };
	}

	let lines = res.stdout.split("\n");
	// The script drops a single trailing empty from a final newline; mirror that
	// so the count matches the cue count exactly.
	if (lines.length && lines[lines.length - 1] === "") lines = lines.slice(0, -1);

	if (lines.length !== cues.length) {
		warnings.push(
			`local MT returned ${lines.length} lines for ${cues.length} cues; kept original text to preserve alignment.`,
		);
		return { cues, warnings };
	}

	const out = cues.map((c, i) => {
		const t = lines[i]?.trim();
		return t ? { ...c, text: t } : c;
	});
	return { cues: out, warnings };
}
