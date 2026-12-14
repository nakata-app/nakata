#!/usr/bin/env bun
// Legacy command alias. Use bin/nakata-gateway.ts.
import { installNakataEnvAliases } from "../src/compat/nakata-env.ts";

installNakataEnvAliases();
await import("./nakata-gateway.ts");
