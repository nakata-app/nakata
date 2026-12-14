#!/usr/bin/env bun
// Legacy command alias. Use bin/nakata-advisor-mcp.ts.
import { installNakataEnvAliases } from "../src/compat/nakata-env.ts";

installNakataEnvAliases();
await import("./nakata-advisor-mcp.ts");
