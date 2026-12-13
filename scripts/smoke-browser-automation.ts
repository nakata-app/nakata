#!/usr/bin/env bun
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { browserScreenshotTool, buildBrowserJob } from "../src/tools/browser-screenshot.ts";

let pass = 0;
let fail = 0;
function check(name: string, condition: boolean): void {
	if (condition) pass++;
	else { fail++; console.error(`FAIL ${name}`); }
}

const workspace = mkdtempSync(join(tmpdir(), "browser-smoke-"));
const payload = buildBrowserJob({
	url: "https://example.com",
	actions: [
		{ action: "click", selector: "button[data-x=\"'; process.exit(9); //\"]" },
		{ action: "type", selector: "#prompt", text: "literal ${TOKEN}" },
		{ action: "press", key: "Enter" },
		{ action: "wait", timeout: 50 },
	],
}, workspace, join(workspace, "result.png"));

check("browser tool exposes ordered interaction actions", Array.isArray(payload.actions) && payload.actions.length === 4);
check("selectors remain inert JSON data", payload.actions[0]?.selector?.includes("process.exit(9)") === true);
check("typed text remains literal data", payload.actions[1]?.text === "literal ${TOKEN}");
check("browser schema advertises actions", Boolean((browserScreenshotTool.inputSchema.properties as Record<string, unknown>).actions));
let invalidRejected = false;
try { buildBrowserJob({ url: "https://example.com", actions: [{ action: "eval", text: "x" }] }, workspace, join(workspace, "out.png")); }
catch { invalidRejected = true; }
check("unknown browser actions fail closed", invalidRejected);
let outsideWriteRejected = false;
try { buildBrowserJob({ url: "https://example.com" }, workspace, "/etc/svelka.png"); }
catch { outsideWriteRejected = true; }
check("browser screenshots cannot write outside the workspace or private screenshot directory", outsideWriteRejected);

console.error(`smoke-browser-automation: ${pass} passed, ${fail} failed`);
rmSync(workspace, { recursive: true, force: true });
process.exit(fail === 0 ? 0 : 1);
