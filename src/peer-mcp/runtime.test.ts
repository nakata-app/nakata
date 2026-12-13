import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { flushPendingMemory, trackMemoryOperation } from "../memory/pending.ts";
import { PeerRuntime } from "./runtime.ts";

const roots: string[] = [];

afterEach(() => {
	delete process.env.SVELKA_MNEMONICS_URL;
	delete process.env.SVELKA_MEMORY_PER_TURN;
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
	process.env.SVELKA_MEMORY_PER_TURN = "0";
	const root = mkdtempSync(join(tmpdir(), "svelka-peer-runtime-"));
	roots.push(root);
	return root;
}

test("external peer directly executes Svelka Read/Bash tools through the runtime", async () => {
	const root = tempRoot();
	writeFileSync(join(root, "hello.txt"), "hello from svelka\n");
	const runtime = await PeerRuntime.create({ cwd: root, allowedRoots: [root], activityHome: join(root, "activity-home"), channelHome: join(root, "channel-home") });
	try {
		const names = runtime.exposedTools().map((tool) => tool.name);
		expect(names).toContain("Read");
		expect(names).toContain("Bash");
		expect(names).not.toContain("SetPermissionMode");

		const read = await runtime.callTool("Read", { file_path: join(root, "hello.txt") });
		expect(read.isError).not.toBe(true);
		expect(read.content).toContain("hello from svelka");

		const edit = await runtime.callTool("Edit", {
			file_path: join(root, "hello.txt"),
			old_string: "hello from svelka",
			new_string: "edited by the ChatGPT peer through Svelka",
		});
		expect(edit.isError).not.toBe(true);
		expect(readFileSync(join(root, "hello.txt"), "utf8")).toContain("edited by the ChatGPT peer through Svelka");

		const bash = await runtime.callTool("Bash", { command: "pwd" });
		expect(bash.isError).not.toBe(true);
		expect(bash.content).toContain(realpathSync(root));
	} finally {
		await runtime.close();
	}
});

test("PeerContext binds the ChatGPT turn to the Svelka session", async () => {
	const root = tempRoot();
	const runtime = await PeerRuntime.create({ cwd: root, allowedRoots: [root], activityHome: join(root, "activity-home"), channelHome: join(root, "channel-home") });
	try {
		const context = await runtime.context("inspect the repository and fix the failing test");
		expect(context.sessionId).toBe(runtime.sessionId);
		expect(context.cwd).toBe(realpathSync(root));
		expect(context.toolCount).toBeGreaterThan(5);
		expect(context.memory).toBe("");
		expect(runtime.ctx.corrections?.userMessage).toContain("failing test");
	} finally {
		await runtime.close();
	}
});

test("peer runtime refuses tools that would let the peer rewrite Svelka authority", async () => {
	const root = tempRoot();
	const runtime = await PeerRuntime.create({ cwd: root, allowedRoots: [root], activityHome: join(root, "activity-home"), channelHome: join(root, "channel-home") });
	try {
		const result = await runtime.callTool("SetPermissionMode", { mode: "bypassPermissions" });
		expect(result.isError).toBe(true);
		expect(result.content).toContain("not exposed");
	} finally {
		await runtime.close();
	}
});

test("peer runtime shutdown waits for memory work but remains bounded", async () => {
	let release!: () => void;
	const pending = trackMemoryOperation(new Promise<void>((resolve) => { release = resolve; }));
	const runtime = Object.assign(Object.create(PeerRuntime.prototype), {
		closed: false,
		cwd: "/project",
		sessionId: "shutdown-peer",
		activity: { sessionEnd: () => {} },
		channel: { close: () => {} },
		abort: new AbortController(),
		hooks: { run: async () => ({}) },
		mcp: { shutdown: () => {} },
		lsp: { shutdown: () => {} },
		onDiagnostic: () => {},
	}) as PeerRuntime;
	const started = performance.now();
	await runtime.close();
	expect(performance.now() - started).toBeLessThan(1_500);
	release();
	await pending;
	expect(await flushPendingMemory()).toBe(true);
});
