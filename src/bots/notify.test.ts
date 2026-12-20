import { afterAll, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Approval } from "./approvals.ts";
import { appleScriptString, notifyApprovalPending, saveNotifyConfig } from "./notify.ts";

const got: { message: string }[] = [];

test("appleScriptString escapes quotes and backslashes instead of dropping them", () => {
	expect(appleScriptString('say "hi"')).toBe('say \\"hi\\"');
	expect(appleScriptString("C:\\temp\\run")).toBe("C:\\\\temp\\\\run");
	expect(appleScriptString("line1\nline2")).toBe("line1 line2");
	expect(appleScriptString("x".repeat(500))).toHaveLength(200);
});
const hook = Bun.serve({ port: 0, async fetch(req) { got.push(await req.json()); return Response.json({ success: true }); } });
afterAll(() => hook.stop(true));
const url = `http://127.0.0.1:${hook.port}/api/notify`;
const approval: Approval = { id: "20261030-040000-abcd-a1", bot: "assistant", runId: "20261030-040000-abcd", tool: "Bash", summary: "Bash: git push", input: "{}", why: "This pushes to a remote repository.", status: "pending", createdAt: "", expiresAt: "" };
const quiet = { NAKATA_BOT_QUIET: "1" };

test("an explicit notify URL delivers pending approvals even without opt-in config", async () => {
	const home = mkdtempSync(join(tmpdir(), "notify-"));
	const env = { ...quiet, NAKATA_BOT_NOTIFY_URL: url };
	expect(await notifyApprovalPending(approval, home, env)).toBe(true);
	expect(got.at(-1)!.message).toContain("nakata bot approve 20261030-040000-abcd-a1");
});

test("otherwise only the owner's opt-in sends, and approvals: false silences it", async () => {
	const home = mkdtempSync(join(tmpdir(), "notify-"));
	const before = got.length;
	expect(await notifyApprovalPending(approval, home, quiet)).toBe(false);
	saveNotifyConfig({ webhook: { url } }, home);
	expect(await notifyApprovalPending(approval, home, quiet)).toBe(true);
	saveNotifyConfig({ webhook: { url, approvals: false } }, home);
	expect(await notifyApprovalPending(approval, home, quiet)).toBe(false);
	expect(got.length).toBe(before + 1);
});
