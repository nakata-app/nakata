# Svelka Agent MCP bridge

Svelka remains the agent runtime. MCP is only an optional client-facing transport.

This bridge is for **whole-task delegation**. If an external ChatGPT peer should remain the
reasoning agent and directly operate Svelka's Read/Edit/Bash/MCP/swarm tools, use
`svelka-peer-mcp` instead; see `docs/chatgpt-peer-runtime.md`.

```text
human / ChatGPT / editor / automation
              |
              | high-level task
              v
      svelka-agent-mcp
              |
              | spawns/resumes Svelka headless
              v
        Svelka engine
   planning + memory + tools
 permissions + hooks + verifier
      swarm/orchestration
              |
              v
      local workspace / MCPs
```

The client does **not** receive raw Bash/Read/Edit tools from this bridge. It can only start,
observe, continue, or cancel a Svelka-owned task. That keeps planning and tool orchestration
inside Svelka instead of turning Svelka into a remote shell.

## MCP tools

- `svelka_start_task` — asynchronous task start; returns a task id immediately.
- `svelka_get_task` — status, Svelka session id, and accumulated assistant text.
- `svelka_follow_task` — cursor-based structured event stream.
- `svelka_continue_task` — resumes the persisted Svelka session.
- `svelka_cancel_task` — terminates the task process group.

## Security boundaries

The server confines task working directories to `SVELKA_AGENT_ALLOWED_ROOTS` (default:
the server startup directory), limits concurrency, bounds retained output, and redacts
credential-shaped strings before MCP export. `bypassPermissions` is never available through
this bridge.

By default tasks use Svelka auto mode: deterministic safe operations may proceed, while risky
operations still fail closed unless the operator has configured Svelka to allow them. The MCP
caller cannot select a permission mode or inject allow/deny rules; policy stays owned by Svelka
and the machine operator rather than by the external model/client.

## Running from source

```sh
SVELKA_AGENT_ROOT=/path/to/project \
SVELKA_AGENT_ALLOWED_ROOTS=/path/to/project \
bun bin/svelka-agent-mcp.ts
```

To make the bridge invoke a specific installed build instead of the source entrypoint:

```sh
SVELKA_AGENT_BIN=/Users/me/bin/svelka bun bin/svelka-agent-mcp.ts
```

The protocol is newline-delimited JSON-RPC MCP over stdio, matching Svelka's existing MCP
client transport. ACP remains the interactive editor/client protocol; this MCP bridge is the
high-level asynchronous task surface for MCP-capable clients.
