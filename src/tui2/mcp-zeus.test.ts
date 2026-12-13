import { describe, expect, test } from "bun:test";
import { mcpZeusCallInfo } from "./mcp-zeus.ts";

describe("mcpZeusCallInfo", () => {
	test("marks an external Zeus run as one honest opaque orchestration", () => {
		expect(
			mcpZeusCallInfo("mcp__zeus__zeus_run", {
				task: "inspect the repository",
			}),
		).toEqual({
			workerType: "MCP run",
			task: "inspect the repository",
			activity: "starting external orchestration…",
		});
	});

	test("does not misclassify another MCP server as Zeus", () => {
		expect(mcpZeusCallInfo("mcp__wire__wire_send", { message: "hi" })).toBeNull();
	});
});
