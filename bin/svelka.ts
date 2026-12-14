#!/usr/bin/env bun
// Legacy command alias. The canonical CLI implementation is bin/nakata.ts.
import { installNakataEnvAliases } from "../src/compat/nakata-env.ts";

installNakataEnvAliases();
await import("./nakata.ts");
