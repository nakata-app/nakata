import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, existsSync, writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bindAutoResumeCancellation } from "./auto-resume-scheduler.ts";
import { markCheckpoint, readCheckpoint } from "./checkpoint.ts";

for (const preAborted of [false, true]) {
	test(`preflight iptali eski otomatik işi siler (önceden iptal: ${preAborted})`, async () => {
		const dir = mkdtempSync(join(tmpdir(), "resume-abort-"));
		try {
			const path = join(dir, "job.plist");
			writeFileSync(path, "scheduled");
			markCheckpoint(dir, "0b1ba2e1-0000-4000-8000-000000000001", "scheduled");
			const ac = new AbortController();
			if (preAborted) ac.abort();
			const removed: string[] = [];
			// Replace only the OS scheduler boundary; checkpoint persistence is real.
			bindAutoResumeCancellation(ac.signal, dir, "0b1ba2e1-0000-4000-8000-000000000001", sessionId => {
				removed.push(sessionId); unlinkSync(path); return { ok: true };
			});
			let terminalReached = false;
			try { ac.abort(); ac.signal.throwIfAborted(); terminalReached = true; } catch {}
			expect(terminalReached).toBe(false);
			expect(existsSync(path)).toBe(false);
			expect(readCheckpoint(dir, "0b1ba2e1-0000-4000-8000-000000000001")?.status).toBe("stopped");
			expect(readCheckpoint(dir, "0b1ba2e1-0000-4000-8000-000000000001")?.stopReason.kind).toBe("user_interrupt");
			expect(removed).toEqual(["0b1ba2e1-0000-4000-8000-000000000001"]);
		} finally { rmSync(dir, { recursive: true, force: true }); }
	});
}
