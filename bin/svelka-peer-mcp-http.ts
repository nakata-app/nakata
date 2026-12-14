#!/usr/bin/env bun
// Legacy command alias. Use bin/nakata-peer-mcp-http.ts.
import { installNakataEnvAliases } from "../src/compat/nakata-env.ts";

installNakataEnvAliases();
await import("./nakata-peer-mcp-http.ts");
