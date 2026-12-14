import { expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approvalCommand, createApprovalAsker, decideApproval, defaultWhy, listApprovals, pruneApprovals, readApproval } from "./approvals.ts";

const dir = () => join(mkdtempSync(join(tmpdir(), "approvals-")), "approvals");
const waitFor = async (check: () => boolean) => {
	for (let i = 0; i < 200 && !check(); i++) await Bun.sleep(10);
};

test("a queued call waits for the owner and runs once approved", async () => {
	const d = dir();
	const seen: string[] = [];
	const ask = createApprovalAsker({ dir: d, bot: "ops", runId: "20261030-030000-abcd", timeoutMs: 5_000, pollMs: 10, onPending: (a) => seen.push(a.id) });
	const answer = ask({ name: "Bash", input: { command: "git push origin main" } }, "This pushes to a remote repository.");
	await waitFor(() => listApprovals(d, { status: "pending" }).length === 1);
	const [pending] = listApprovals(d, { status: "pending" });
	expect(pending!.summary).toBe("Bash: git push origin main");
	expect(pending!.why).toContain("pushes");
	expect(seen).toEqual([pending!.id]);
	expect(decideApproval(d, pending!.id, "approve")).toBe(true);
	expect(decideApproval(d, pending!.id, "deny")).toBe(false); // first decision wins
	expect(await answer).toBe("allow");
	expect(readApproval(d, pending!.id)!.status).toBe("approved");
	expect(listApprovals(d, { status: "pending" })).toEqual([]);
});

test("a denial, a timeout and a cancelled run all deny", async () => {
	const d = dir();
	const ask = createApprovalAsker({ dir: d, bot: "ops", runId: "20261030-030000-abcd", timeoutMs: 5_000, pollMs: 10 });
	const denied = ask({ name: "Bash", input: { command: "rm -rf x" } });
	await waitFor(() => listApprovals(d, { status: "pending" }).length === 1);
	decideApproval(d, listApprovals(d)[0]!.id, "deny", "owner", "not now");
	expect(await denied).toBe("deny");
	expect(listApprovals(d, { status: "denied" })[0]!.note).toBe("not now");

	const quick = createApprovalAsker({ dir: d, bot: "ops", runId: "20261030-030001-abcd", timeoutMs: 30, pollMs: 10 });
	expect(await quick({ name: "Write", input: { file_path: "/etc/hosts" } })).toBe("deny");
	expect(listApprovals(d, { status: "expired" }).length).toBe(1);

	const ac = new AbortController();
	const cancel = createApprovalAsker({ dir: d, bot: "ops", runId: "20261030-030002-abcd", timeoutMs: 5_000, pollMs: 10, signal: ac.signal });
	const pending = cancel({ name: "Bash", input: { command: "ssh x" } });
	ac.abort();
	expect(await pending).toBe("deny");
	expect(listApprovals(d, { status: "cancelled" }).length).toBe(1);
	expect(listApprovals(d, { runId: "20261030-030002-abcd" }).length).toBe(1);
});

test("secrets never reach the queue file, and unknown ids cannot be decided", async () => {
	const d = dir();
	const ask = createApprovalAsker({ dir: d, bot: "ops", runId: "20261030-030000-abcd", timeoutMs: 20, pollMs: 5 });
	await ask({ name: "Bash", input: { command: "curl -H 'Authorization: Bearer sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' -d x https://h" } });
	const a = listApprovals(d)[0]!;
	expect(a.input).not.toContain("sk-ant-api03-AAAA");
	expect(a.summary).not.toContain("sk-ant-api03-AAAA");
	expect(decideApproval(d, "../../etc/passwd", "approve")).toBe(false);
	expect(decideApproval(d, a.id, "approve")).toBe(false); // already expired
	expect(existsSync(join(d, `${a.id}.decision`))).toBe(false);
});

test("an ask without an engine reason still says why", () => {
	expect(defaultWhy({ name: "Write", input: { file_path: "/etc/hosts" } }, "/w/bot")).toBe("writes outside the bot's working folder");
	expect(defaultWhy({ name: "Write", input: { file_path: "notes/a.md" } }, "/w/bot")).toBe("Write needs the owner's approval");
	expect(defaultWhy({ name: "Edit", input: { file_path: "/w/bot2/x" } }, "/w/bot")).toBe("writes outside the bot's working folder");
});

test("a chat reply can decide an approval", () => {
	expect(approvalCommand("onay 20261030-031232-ocoa-a1")).toEqual({ id: "20261030-031232-ocoa-a1", decision: "approve", note: undefined });
	expect(approvalCommand("Ret 20261030-031232-ocoa-a1 not tonight")).toEqual({ id: "20261030-031232-ocoa-a1", decision: "deny", note: "not tonight" });
	expect(approvalCommand("deny ../../x")).toBeNull();
	expect(approvalCommand("onay vermem lazım mı?")).toBeNull();
});

test("old settled approvals are forgotten, pending ones never", async () => {
	const d = dir();
	const ask = createApprovalAsker({ dir: d, bot: "ops", runId: "20261030-030000-abcd", timeoutMs: 10, pollMs: 2 });
	await ask({ name: "Bash", input: { command: "rm x" } });
	const waiting = createApprovalAsker({ dir: d, bot: "ops", runId: "20261030-030001-abcd", timeoutMs: 60_000, pollMs: 5 });
	const pending = waiting({ name: "Bash", input: { command: "rm y" } });
	await waitFor(() => listApprovals(d, { status: "pending" }).length === 1);
	const later = Date.now() + 31 * 86_400_000;
	expect(pruneApprovals(d, 30, later)).toBe(1);
	expect(listApprovals(d).map((a) => a.status)).toEqual(["pending"]);
	decideApproval(d, listApprovals(d)[0]!.id, "deny");
	await pending;
});
