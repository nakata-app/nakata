# Svelka Peer MCP: private remote access

Svelka exposes its trusted peer runtime through MCP. The production peer path is
`bin/svelka-peer-mcp.ts` (stdio). For local debugging and MCP Inspector there is
also `bin/svelka-peer-mcp-http.ts`, which binds to loopback by default.

## Recommended production topology

Use OpenAI Secure MCP Tunnel with the stdio peer server:

```text
ChatGPT / Codex / Responses API
        |
OpenAI Secure MCP Tunnel
        |
tunnel-client (outbound HTTPS only)
        |
svelka-peer-mcp (stdio)
        |
Svelka permission / audit / sandbox / worktree runtime
```

The Mac does not need a public inbound port.

## One-time macOS installation

Prerequisites:

- Bun
- OpenAI `tunnel-client`
- a Platform tunnel id such as `tunnel_...`
- a runtime API key with tunnel use permission

From a clean Svelka checkout:

```bash
export CONTROL_PLANE_API_KEY="sk-..."
bash scripts/install-svelka-peer-tunnel-macos.sh \
  --tunnel-id tunnel_0123456789abcdef0123456789abcdef \
  --root "$PWD"
```

The installer:

- writes no API key to a plist or repo file;
- stores the runtime API key in macOS Keychain;
- creates a stdio wrapper pinned to the chosen Svelka checkout;
- creates/validates the `tunnel-client` profile;
- installs a per-user LaunchAgent;
- starts the tunnel at login and keeps it alive;
- runs the Svelka peer in isolated-worktree mode.

Logs live under `~/.svelka/logs/`.

The LaunchAgent label is:

```text
com.svelka.peer-tunnel.svelka-peer
```

To stop it:

```bash
launchctl bootout "gui/$(id -u)" \
  "$HOME/Library/LaunchAgents/com.svelka.peer-tunnel.svelka-peer.plist"
```

To validate the tunnel manually:

```bash
CONTROL_PLANE_API_KEY="$(security find-generic-password \
  -a "$USER" -s com.svelka.tunnel.svelka-peer -w)" \
tunnel-client doctor --profile svelka-peer --explain
```

## Local HTTP / Inspector mode

For local protocol inspection only:

```bash
SVELKA_PEER_ROOT="$PWD" \
SVELKA_PEER_HTTP_HOST=127.0.0.1 \
SVELKA_PEER_HTTP_PORT=7331 \
bun run bin/svelka-peer-mcp-http.ts
```

Then point MCP Inspector at:

```text
http://127.0.0.1:7331/mcp
```

The HTTP adapter:

- accepts POST JSON-RPC only on the configured MCP path;
- rejects oversized bodies;
- rejects non-loopback browser origins;
- supports optional constant-time Bearer authentication;
- protects `/healthz` with the same Bearer token when one is configured;
- never bypasses the existing Svelka PeerRuntime permission/audit boundary.

Do not expose the HTTP listener directly to the public internet. Prefer the
outbound Secure MCP Tunnel.

## ChatGPT capability note

The transport and server expose the complete Svelka peer tool surface. Product
policy still controls which tool classes ChatGPT may invoke. If a ChatGPT plan
or workspace only permits read/fetch custom-MCP actions, Svelka write/Bash tools
remain unavailable from that ChatGPT surface even though the MCP server itself
supports them. The same private tunnel can be reused by other supported OpenAI
surfaces that permit those actions.
