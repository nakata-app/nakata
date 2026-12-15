# Security Policy

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Report vulnerabilities privately to:
- **Email:** `security@nakata.app` (or `hello@nakata.app`)
- **GitHub:** Private Vulnerability Reporting on `nakata-app/nakata` if enabled

Include:
1. A minimal reproduction or proof of concept
2. Affected version / commit SHA
3. Potential impact (e.g., permission-engine bypass, sandbox escape, MCP command injection, secret leakage)

## Scope

In scope for Nakata CLI:
- `src/` permission engine, lifecycle hooks, credential redaction, and MCP/tool boundary enforcement
- `guard/` Go execution sandbox
- `npm/` launcher & postinstall verification

Out of scope:
- Prompt-level model jailbreaks without a tool/permission boundary bypass
- Synthetic test fixtures in `labs/` and `*.test.ts`

See [docs/BLUE_TEAM.md](docs/BLUE_TEAM.md) and [docs/ENTERPRISE_AI_SECURITY.md](docs/ENTERPRISE_AI_SECURITY.md) for architecture details and known boundaries.
