#!/usr/bin/env bun
export {};

import { installNakataEnvAliases } from "../src/compat/nakata-env.ts";
import { ensureNakataHomeStorage } from "../src/compat/nakata-storage.ts";
import { runtimeHome } from "../src/profile/runtime.ts";

installNakataEnvAliases();
ensureNakataHomeStorage(runtimeHome());
await import("./internal/nakata-peer-mcp-http.ts");
