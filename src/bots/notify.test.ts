import { afterAll, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Approval } from "./approvals.ts";
import { notifyApprovalPending, saveNotifyConfig } from "./notify.ts";

const got: { recipient: string; message: string }[] = [];
const bridge = Bun.serve({ port: 0, async fetch(req) { got.push(await req.json()); return Response.json({ success: true }); } });
afterAll(() => bridge.stop(true));
const url = `http://127.0.0.1:${bridge.port}/api/send`;
const approval: Approval = { id: "20261030-040000-abcd-a1", bot: "asistan", runId: "20261030-040000-abcd", tool: "Bash", summary: "Bash: git push", input: "{}", why: "This pushes to a remote repository.", status: "pending", createdAt: "", expiresAt: "" };
const quiet = { NAKATA_BOT_QUIET: "1" };

test("a run asked from WhatsApp asks for approval in that chat, even without the opt-in", async () => {
	const home = mkdtempSync(join(tmpdir(), "notify-"));
	const env = { ...quiet, NAKATA_BOT_NOTIFY_JID: "905000000000@s.whatsapp.net", NAKATA_BOT_NOTIFY_URL: url };
	expect(await notifyApprovalPending(approval, home, env)).toBe(true);
	expect(got.at(-1)!.recipient).toBe("905000000000@s.whatsapp.net");
	expect(got.at(-1)!.message).toContain("Cevapla: onay 20261030-040000-abcd-a1 · ret 20261030-040000-abcd-a1");
});

test("otherwise only the owner's opt-in sends, and approvals: false silences it", async () => {
	const home = mkdtempSync(join(tmpdir(), "notify-"));
	const before = got.length;
	expect(await notifyApprovalPending(approval, home, quiet)).toBe(false);
	saveNotifyConfig({ whatsapp: { recipient: "905111111111@s.whatsapp.net", url } }, home);
	expect(await notifyApprovalPending(approval, home, quiet)).toBe(true);
	saveNotifyConfig({ whatsapp: { recipient: "905111111111@s.whatsapp.net", url, approvals: false } }, home);
	expect(await notifyApprovalPending(approval, home, quiet)).toBe(false);
	expect(got.length).toBe(before + 1);
});
