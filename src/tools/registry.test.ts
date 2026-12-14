import { describe, expect, test } from "bun:test";
import { SECRET_MARK } from "../agent/secret-guard.ts";
import { ToolRegistry, makeExecuteTool } from "./registry.ts";
import type { Tool, ToolContext } from "./types.ts";

function stubTool(name: string): Tool {
  return {
    name,
    description: `stub ${name}`,
    inputSchema: { type: "object" },
    readOnly: true,
    async execute(input: Record<string, unknown>) {
      return { content: `${name} ran with ${JSON.stringify(input)}` };
    },
  };
}

function ctx(): ToolContext {
  return {
    cwd: "/tmp",
    env: { PATH: "/usr/bin" },
    readFileState: new Map(),
  };
}

describe("ToolRegistry.get", () => {
  test("exact match wins", () => {
    const reg = new ToolRegistry();
    reg.register(stubTool("Bash"));
    expect(reg.get("Bash")?.name).toBe("Bash");
  });

  test("case-insensitive fallback resolves lowercase model calls", () => {
    const reg = new ToolRegistry();
    reg.register(stubTool("Bash"));
    expect(reg.get("bash")?.name).toBe("Bash");
    expect(reg.get("BASH")?.name).toBe("Bash");
  });

  test("unknown names stay undefined", () => {
    const reg = new ToolRegistry();
    reg.register(stubTool("Bash"));
    expect(reg.get("Write")).toBeUndefined();
    expect(reg.get("console")).toBeUndefined();
  });

  test("case-insensitive collision falls back to the canonical exact match", () => {
    const reg = new ToolRegistry();
    const cano = stubTool("curl");
    reg.register(cano);
    // A differently-cased name is legal; exact lookup of "curl" still returns it.
    expect(reg.get("curl")).toBe(cano);
    expect(reg.get("Curl")?.name).toBe("curl");
  });
});

describe("makeExecuteTool", () => {
  test("lowercase tool call executes the registered tool", async () => {
    const reg = new ToolRegistry();
    reg.register(stubTool("Bash"));
    const executor = makeExecuteTool(reg, ctx());
    const out = await executor({ id: "c1", name: "bash", input: { cmd: "ls" } });
    expect(out.isError).toBeFalsy();
    expect(out.content).toBe('Bash ran with {"cmd":"ls"}');
  });

  test("unknown tool reports Unknown tool with available list", async () => {
    const reg = new ToolRegistry();
    reg.register(stubTool("Bash"));
    const executor = makeExecuteTool(reg, ctx());
    const out = await executor({ id: "c2", name: "NotATool", input: {} });
    expect(out.isError).toBe(true);
    expect(out.content).toContain('Unknown tool: "NotATool"');
    expect(out.content).toContain("Bash");
  });
});
describe("makeExecuteTool streaming (onPartial)", () => {
  test("forwards tool partial output chunks with the call id", async () => {
    const reg = new ToolRegistry();
    reg.register({
      name: "Streamer",
      description: "streams chunks",
      inputSchema: { type: "object" },
      readOnly: true,
      async execute(
        _input: Record<string, unknown>,
        toolCtx: ToolContext,
      ): Promise<{ content: string; isError?: boolean }> {
        toolCtx.onPartial?.("chunk-1\n");
        toolCtx.onPartial?.("chunk-2");
        return { content: "sealed" };
      },
    });
    const received: Array<{ id: string; chunk: string }> = [];
    const executor = makeExecuteTool(reg, ctx(), (call, chunk) => {
      received.push({ id: call.id, chunk });
    });
    const result = await executor({
      id: "call-42",
      name: "Streamer",
      input: {},
    });
    expect(result.content).toBe("sealed");
    expect(received).toEqual([
      { id: "call-42", chunk: "chunk-1\n" },
      { id: "call-42", chunk: "chunk-2" },
    ]);
  });

  test("redacts credentials before partial output reaches a display sink", async () => {
    const reg = new ToolRegistry();
    const token = "a".repeat(28);
    reg.register({
      name: "SecretStreamer",
      description: "streams a secret",
      inputSchema: { type: "object" },
      readOnly: true,
      async execute(
        _input: Record<string, unknown>,
        toolCtx: ToolContext,
      ): Promise<{ content: string; isError?: boolean }> {
        toolCtx.onPartial?.(`Authorization: Bearer ${token}`);
        return { content: `sealed ${token}` };
      },
    });
    const received: string[] = [];
    const executor = makeExecuteTool(reg, ctx(), (_call, chunk) => received.push(chunk));
    const result = await executor({ id: "secret", name: "SecretStreamer", input: {} });
    expect(received).toHaveLength(1);
    expect(received[0]).not.toContain(token);
    expect(received[0]).toContain(SECRET_MARK);
    // The model-facing sealed result remains unchanged; only the display stream is guarded.
    expect(result.content).toContain(token);
  });

  test("a throwing onPartial sink never breaks tool execution", async () => {
    const reg = new ToolRegistry();
    reg.register({
      name: "Boomer",
      description: "streams then returns",
      inputSchema: { type: "object" },
      readOnly: true,
      async execute(
        _input: Record<string, unknown>,
        toolCtx: ToolContext,
      ): Promise<{ content: string; isError?: boolean }> {
        toolCtx.onPartial?.("boom");
        return { content: "fine" };
      },
    });
    const executor = makeExecuteTool(reg, ctx(), () => {
      throw new Error("ui sink exploded");
    });
    const result = await executor({ id: "c1", name: "Boomer", input: {} });
    expect(result).toEqual({ content: "fine" });
  });

  test("without onPartial the tool context carries no sink (no crash)", async () => {
    const reg = new ToolRegistry();
    let sawSink: unknown = "unset";
    reg.register({
      name: "Probe",
      description: "checks the sink",
      inputSchema: { type: "object" },
      readOnly: true,
      async execute(
        _input: Record<string, unknown>,
        toolCtx: ToolContext,
      ): Promise<{ content: string; isError?: boolean }> {
        sawSink = toolCtx.onPartial;
        return { content: "ok" };
      },
    });
    const executor = makeExecuteTool(reg, ctx());
    const result = await executor({ id: "c1", name: "Probe", input: {} });
    expect(result.content).toBe("ok");
    expect(sawSink).toBeUndefined();
  });
});