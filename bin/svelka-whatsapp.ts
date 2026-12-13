#!/usr/bin/env bun
// Legacy command alias. Use bin/nakata-whatsapp.ts.
import { installNakataEnvAliases } from "../src/compat/nakata-env.ts";

installNakataEnvAliases();
await import("./nakata-whatsapp.ts");
