#!/usr/bin/env bun
// Legacy command alias. Use bin/nakata-imessage.ts.
import { installNakataEnvAliases } from "../src/compat/nakata-env.ts";

installNakataEnvAliases();
await import("./nakata-imessage.ts");
