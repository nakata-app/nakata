#!/usr/bin/env bun

import { spawnSync } from "node:child_process";
import { join } from "node:path";

const test = join(import.meta.dirname, "test_voice_vad.py");
const result = spawnSync("python3", [test], { encoding: "utf8" });
if (result.stdout) process.stdout.write(result.stdout);
if (result.stderr) process.stderr.write(result.stderr);
process.exit(result.status ?? 1);
