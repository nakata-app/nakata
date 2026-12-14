#!/usr/bin/env bun
// Legacy command alias. Use bin/nakata-agent-mcp.ts.
import { installNakataEnvAliases } from "../src/compat/nakata-env.ts";

installNakataEnvAliases();
await import("./nakata-agent-mcp.ts");
