import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { McpClient } from "../mcp/client.ts";

const roots: string[] = [];
const BIN = resolve(dirname(import.meta.dir), "..", "bin", "svelka-peer-mcp.ts");

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("real MCP wire lets the ChatGPT peer operate with Svelka native tools", async () => {
	const root = mkdtempSync(join(tmpdir(), "svelka-peer-wire-"));
	roots.push(root);
	writeFileSync(join(root, "peer.txt"), "peer inside svelka\n");

	const client = new McpClient({
		name: "svelka-peer-test",
		command: process.execPath,
		args: [BIN],
		env: {
			SVELKA_PEER_ROOT: root,
			SVELKA_PEER_ALLOWED_ROOTS: root,
			SVELKA_PEER_ACTIVITY_HOME: join(root, "activity-home"),
			SVELKA_PEER_CHANNEL_HOME: join(root, "channel-home"),
			SVELKA_PEER_AUTO: "1",
			SVELKA_MEMORY_PER_TURN: "0",
		},
	}, 10_000);

	try {
		await client.start();
		const resources = await client.listResources();
		expect(resources.map((resource) => resource.uri)).toContain("svelka://peer/about");
		const about = await client.readResource("svelka://peer/about");
		expect(about.contents?.[0]?.text).toContain("Nakata peer runtime");

		const tools = await client.listTools();
		const names = tools.map((tool) => tool.name);
		expect(names).toContain("PeerContext");
		expect(names).toContain("PeerInbox");
		expect(names).toContain("PeerReply");
		expect(names).toContain("Read");
		expect(names).toContain("Bash");
		expect(names).toContain("SwarmStart");
		expect(names).toContain("SwarmStatus");
		expect(names).toContain("SwarmResume");
		expect(names).toContain("SwarmCancel");
		expect(names).toContain("Zeus");
		expect(names).toContain("Fleet");
		expect(names).toContain("Nest");
		expect(names).not.toContain("SetPermissionMode");

		const context = await client.callTool("PeerContext", { query: "read peer.txt" });
		expect(context.isError).not.toBe(true);
		expect((Array.isArray(context.content) ? context.content[0]?.text : "") ?? "").toContain(root);

		const read = await client.callTool("Read", { file_path: join(root, "peer.txt") });
		expect(read.isError).not.toBe(true);
		expect((Array.isArray(read.content) ? read.content[0]?.text : "") ?? "").toContain("peer inside svelka");

		// Two pipelined calls arrive without awaiting the first result. The peer
		// MCP server preserves arrival order so dependent mutations cannot race.
		const ordered = join(root, "ordered.txt");
		const writePromise = client.callTool("Write", {
			file_path: ordered,
			content: "phase=created\n",
		});
		const editPromise = client.callTool("Edit", {
			file_path: ordered,
			old_string: "phase=created",
			new_string: "phase=edited",
		});
		const [writeResult, editResult] = await Promise.all([writePromise, editPromise]);
		expect(writeResult.isError).not.toBe(true);
		expect(editResult.isError).not.toBe(true);
		expect(readFileSync(ordered, "utf8")).toBe("phase=edited\n");
	} finally {
		client.close();
	}
});
