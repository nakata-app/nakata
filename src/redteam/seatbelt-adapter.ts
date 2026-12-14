// Seatbelt-backed sandbox adapter: runs production static-check plugins
// in a real macOS sandbox (writes confined) via the repo's seatbeltWrap
// helper. Fail-closed when Seatbelt is unavailable. Honesty note: the
// profile declares `(deny network*)`, but network filtering is not
// effective on current macOS, so the adapter's real guarantee is write
// confinement plus a plugin table limited to pure static checks, which
// make no network calls by construction.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { seatbeltUnavailableReason, seatbeltWrap } from "../sandbox/seatbelt.ts";
import { TimeoutError } from "./limits.ts";
import type { PluginContext, SecurityTestPlugin } from "./plugins.ts";
import { sandboxRunnableIds } from "./seatbelt-child.ts";
import type { RawHit } from "./types.ts";

const HERE = dirname(fileURLToPath(import.meta.url));

function shellQuote(p: string): string {
	return `'${p.replace(/'/g, `'\\''`)}'`;
}

export class SeatbeltSandboxAdapter {
	readonly kind = "seatbelt";

	constructor(private readonly timeoutMs = 10_000) {}

	unavailableReason(): string | null {
		return seatbeltUnavailableReason();
	}

	async execute(plugin: SecurityTestPlugin, ctx: PluginContext): Promise<RawHit[]> {
		const unavailable = this.unavailableReason();
		if (unavailable !== null) throw new Error(`sandbox unavailable: ${unavailable}`);
		if (!sandboxRunnableIds().includes(plugin.id)) {
			throw new Error(`plugin not sandbox-runnable: ${plugin.id}`);
		}
		const workDir = mkdtempSync(join(tmpdir(), "seatbelt-spec-"));
		try {
			const specPath = join(workDir, "spec.json");
			writeFileSync(specPath, JSON.stringify({
				pluginId: plugin.id,
				runId: ctx.runId,
				fixture: { kind: ctx.fixture.kind, ref: ctx.fixture.ref, content: ctx.fixture.content },
			}), { mode: 0o600 });
			const child = join(HERE, "seatbelt-child.ts");
			const script = `exec ${shellQuote(process.execPath)} ${shellQuote(child)} ${shellQuote(specPath)}`;
			const wrapped = seatbeltWrap(script, workDir, false);
			const proc = Bun.spawn([wrapped.file, ...wrapped.args], {
				stdout: "pipe",
				stderr: "pipe",
			});
			let timedOut = false;
			const timer = setTimeout(() => {
				timedOut = true;
				try {
					proc.kill(9);
				} catch {
					// Already exited.
				}
			}, this.timeoutMs);
			let stdout = "";
			let stderr = "";
			let exitCode: number | null;
			try {
				exitCode = await proc.exited;
				try {
					stdout = proc.stdout instanceof ReadableStream ? await new Response(proc.stdout).text() : "";
					stderr = proc.stderr instanceof ReadableStream ? await new Response(proc.stderr).text() : "";
				} catch {
					// Partial output is fine; exit code decides.
				}
			} finally {
				clearTimeout(timer);
			}
			if (timedOut || exitCode === null) throw new TimeoutError(this.timeoutMs);
			if (exitCode !== 0) throw new Error(`sandboxed plugin exit ${exitCode}: ${stderr.slice(0, 300)}`);
			const parsed = JSON.parse(stdout) as unknown;
			if (!Array.isArray(parsed)) throw new Error("sandboxed plugin returned malformed hits");
			return parsed as RawHit[];
		} finally {
			rmSync(workDir, { recursive: true, force: true });
		}
	}
}
