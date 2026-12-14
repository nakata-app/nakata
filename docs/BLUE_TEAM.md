# Nakata Blue Team

Blue Team is part of the normal Nakata application runtime. It is not a
separate CLI command and does not replace Nakata's existing permission engine,
hooks, audit trail, or undo system.

## Default behavior

External stdio MCP servers started by McpManager are launched through the
locally installed Pipelock proxy. The default is enforce; a missing,
non-executable, symlinked, or otherwise unusable Pipelock binary/policy
prevents the MCP child from being launched directly. This is fail-closed.

For controlled observation, start Nakata with:

    NAKATA_BLUE_TEAM_MODE=monitor nakata

Monitor mode uses the separately maintained monitor policy. It reports
findings instead of blocking them according to that policy. There is no
environment variable that silently disables enforcement.

## Runtime controls

- MCP stdio request arguments and server responses pass through Pipelock
  request/response scanning, including tool-definition poisoning checks.
- MCP tool results, server-provided initialize instructions, MCP prompt
  output, and MCP resource reads are treated as untrusted context before the
  model receives them.
- Known credential-shaped values are rejected before external tools execute.
  The block log contains a short SHA-256 fingerprint, never the credential.
- The existing Nakata permission engine, user approvals, hooks, secret output
  redaction, and append-only audit trail remain in the execution path.
- MCP evidence is stored under ~/.nakata/security/pipelock-evidence; the
  directory is created with mode 0700.

## Scope and exclusions

This is an application-level MCP boundary, not a host-wide endpoint firewall.
It does not automatically intercept direct provider HTTP calls, all WebFetch
traffic, arbitrary child-process egress, or HTTPS CONNECT payloads. TLS
interception is disabled, so tunneled HTTPS content is not decrypted by
Pipelock. Nakata's built-in Wire bridge is in-process and is not wrapped as an
external stdio MCP child; it still passes through Nakata's regular permission,
tool-runner, secret-redaction, and untrusted-output handling.

The flight-recorder chain is currently unsigned because no separately managed
signing key is configured. Do not treat it as signed or independently
tamper-proof forensic evidence. Gitleaks and Pipelock are installed; optional
endpoint products such as osquery, Santa, Wazuh, and Velociraptor are not
installed by this integration.

## Verification

Run from the source worktree:

    bun test src/mcp/security-proxy.test.ts src/agent/input-guard.test.ts src/agent/tool-runner-blue-team.test.ts
    bun scripts/smoke-mcp.ts
    bun scripts/smoke-blue-team-mcp.ts
    bun run typecheck

The dedicated smoke harness uses disposable local MCP servers. It checks a
benign request, poisoned tool metadata, prompt-injected tool output, outbound
credential blocking, and Pipelock evidence generation. It does not contact
external services or use real credentials.
