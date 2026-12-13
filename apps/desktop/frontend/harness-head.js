// Injected into dist/harness.html BEFORE the bundled app module. The app reads
// window.__TAURI__.core.invoke at import time, so this must exist first.
const FIXTURE = {
	"": [
		{ name: "src", path: "src", isDir: true },
		{ name: "file00.ts", path: "file00.ts", isDir: false },
		{ name: "file01.ts", path: "file01.ts", isDir: false },
		{ name: "file02.ts", path: "file02.ts", isDir: false },
		{ name: "file03.ts", path: "file03.ts", isDir: false },
		{ name: "file04.ts", path: "file04.ts", isDir: false },
		{ name: "file05.ts", path: "file05.ts", isDir: false },
		{ name: "file06.ts", path: "file06.ts", isDir: false },
		{ name: "file07.ts", path: "file07.ts", isDir: false },
		{ name: "file08.ts", path: "file08.ts", isDir: false },
		{ name: "file09.ts", path: "file09.ts", isDir: false },
		{ name: "file10.ts", path: "file10.ts", isDir: false },
		{ name: "file11.ts", path: "file11.ts", isDir: false },
		{ name: "file12.ts", path: "file12.ts", isDir: false },
		{ name: "file13.ts", path: "file13.ts", isDir: false },
		{ name: "file14.ts", path: "file14.ts", isDir: false },
		{ name: "file15.ts", path: "file15.ts", isDir: false },
		{ name: "file16.ts", path: "file16.ts", isDir: false },
		{ name: "file17.ts", path: "file17.ts", isDir: false },
		{ name: "file18.ts", path: "file18.ts", isDir: false },
		{ name: "file19.ts", path: "file19.ts", isDir: false },
		{ name: "file20.ts", path: "file20.ts", isDir: false },
		{ name: "file21.ts", path: "file21.ts", isDir: false },
		{ name: "file22.ts", path: "file22.ts", isDir: false },
		{ name: "file23.ts", path: "file23.ts", isDir: false },
		{ name: "file24.ts", path: "file24.ts", isDir: false },
		{ name: "file25.ts", path: "file25.ts", isDir: false },
		{ name: "file26.ts", path: "file26.ts", isDir: false },
		{ name: "file27.ts", path: "file27.ts", isDir: false },
		{ name: "file28.ts", path: "file28.ts", isDir: false },
		{ name: "file29.ts", path: "file29.ts", isDir: false },
		{ name: "file30.ts", path: "file30.ts", isDir: false },
		{ name: "file31.ts", path: "file31.ts", isDir: false },
		{ name: "file32.ts", path: "file32.ts", isDir: false },
		{ name: "file33.ts", path: "file33.ts", isDir: false },
		{ name: "file34.ts", path: "file34.ts", isDir: false },
		{ name: "file35.ts", path: "file35.ts", isDir: false },
		{ name: "file36.ts", path: "file36.ts", isDir: false },
		{ name: "file37.ts", path: "file37.ts", isDir: false },
		{ name: "file38.ts", path: "file38.ts", isDir: false },
		{ name: "file39.ts", path: "file39.ts", isDir: false },
		{ name: "file40.ts", path: "file40.ts", isDir: false },
		{ name: "file41.ts", path: "file41.ts", isDir: false },
		{ name: "file42.ts", path: "file42.ts", isDir: false },
		{ name: "file43.ts", path: "file43.ts", isDir: false },
		{ name: "file44.ts", path: "file44.ts", isDir: false },
		{ name: "file45.ts", path: "file45.ts", isDir: false },
		{ name: "file46.ts", path: "file46.ts", isDir: false },
		{ name: "file47.ts", path: "file47.ts", isDir: false },
		{ name: "file48.ts", path: "file48.ts", isDir: false },
		{ name: "file49.ts", path: "file49.ts", isDir: false },
		{ name: "file50.ts", path: "file50.ts", isDir: false },
		{ name: "file51.ts", path: "file51.ts", isDir: false },
		{ name: "file52.ts", path: "file52.ts", isDir: false },
		{ name: "file53.ts", path: "file53.ts", isDir: false },
		{ name: "file54.ts", path: "file54.ts", isDir: false },
		{ name: "file55.ts", path: "file55.ts", isDir: false },
		{ name: "file56.ts", path: "file56.ts", isDir: false },
		{ name: "file57.ts", path: "file57.ts", isDir: false },
		{ name: "file58.ts", path: "file58.ts", isDir: false },
		{ name: "file59.ts", path: "file59.ts", isDir: false },
		{ name: "package.json", path: "package.json", isDir: false },
		{ name: "README.md", path: "README.md", isDir: false },
	],
	src: [
		{ name: "main.ts", path: "src/main.ts", isDir: false },
		{ name: "util.ts", path: "src/util.ts", isDir: false },
	],
};
const FILES = {
	"package.json": '{\n  "name": "harness-fixture",\n  "version": "0.1.0"\n}\n',
	"README.md": "# Harness fixture\n\n- one\n- two\n\n| Name | State |\n| --- | --- |\n| Preview | ready |\n\n```js\nconst value = 1;\n```\n\n<script>window.__previewInjected = true<\/script>\n",
	"src/main.ts": 'export const main = () => "hello";\n',
	"src/util.ts": "export const util = 42;\n",
};
const VISUAL_HARNESS = new URLSearchParams(location.search).has("visual");
window.__HARNESS__ = { calls: [], results: [], listeners: {} };
window.SpeechRecognition = window.webkitSpeechRecognition = class {
	constructor() {
		window.__HARNESS__.recognition = this;
	}
	start() {
		this.started = true;
	}
	stop() {
		this.onend?.();
	}
	abort() {
		this.onend?.();
	}
};
window.__HARNESS__.unhandledRejections=[];
window.addEventListener('unhandledrejection', event=>{
  window.__HARNESS__.unhandledRejections.push(String(event.reason?.stack||event.reason).slice(0,800));
});
window.__HARNESS__.check = (name, ok, detail = "") => {
	window.__HARNESS__.results.push(
		`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`,
	);
};
// Emit a streamed run event through the subscribed listener. The id mirrors
// the real Rust contract: the desktop sends a per-run requestId and Rust
// stamps it onto every emitted event. The invoke handler captures it below.
window.__HARNESS__.emit = (event) => {
	const cbs = window.__HARNESS__.listeners["svelka://run-event"] ?? [];
	for (const cb of cbs) cb({ runId: window.__HARNESS__.activeRunId ?? "run-fixture-1", event });
};
// Run-id-bound variant so concurrent fixture runs cannot cross wires.
window.__HARNESS__.emitAs = (runId, event) => {
	const cbs = window.__HARNESS__.listeners["svelka://run-event"] ?? [];
	for (const cb of cbs) cb({ runId: runId ?? "run-fixture-1", event });
};
const emitAs = (...args) => window.__HARNESS__.emitAs(...args);
// A native menu click, shaped like real Tauri: the callback gets { payload }.
window.__HARNESS__.emitMenu = (id) => {
	for (const cb of window.__HARNESS__.listeners["nakata://menu"] ?? []) cb({ payload: id });
};
window.confirm = () => true;
// Keep onboarding ON for boot so the driver can test the welcome flow, then
// dismiss it through the real Get started button.
window.localStorage.removeItem("svelka.prefs.onboarded");
window.localStorage.setItem("svelka.prefs.mode", "acceptEdits");
// Simulate the user's persisted pane sizes (wide rail + left panel) so the
// empty-state geometry probe measures the same squeeze the real app has.
window.localStorage.setItem("svelka.prefs.leftWidth", "229");
window.localStorage.setItem("svelka.prefs.railWidth", "425");
window.__TAURI__ = {
	core: {
		invoke: async (command, payload = {}) => {
			window.__HARNESS__.calls.push({ command, payload });
			switch (command) {
				case "web_show":
				case "web_hide":
					// Native WKWebView hosting is outside the Chrome fixture.
					// Acknowledge UI lifecycle calls without opening a web page.
					return null;
				case "swarm_builder_stage":
					return {stored:true,path:payload.path,candidateId:"fixture-artifact",bytes:new TextEncoder().encode(payload.content).length,verification:"staged-unverified"};
				case "swarm_mnemonics_health":
					return VISUAL_HARNESS ? {status:"unavailable"} : {status:"ok",version:"harness-fixture"};
				case "swarm_mnemonics_retrieve":
					if (VISUAL_HARNESS) throw Error("Synthetic visual fixture has no Mnemonics connection");
					return {results:[{id:771,text:payload.query?.includes("Benchmark each retrieval hypothesis")
						? "Benchmark each retrieval hypothesis before changing the harness."
						: "Fixture prior memory: benchmark agent routing independently and verify claims."}]};
				case "swarm_mnemonics_save":
					if(window.__HARNESS__.swarmWriteTimeoutOnce){
						window.__HARNESS__.swarmWriteTimeoutOnce=false;
						throw Error("Simulated write acknowledgement timeout");
					}
					return {canonical:{action:"add",id:773,canonical_key:`nakata:swarm:${payload.key}`}};
				case "list_dir":
					return FIXTURE[payload.path || ""] ?? [];
				case "search_files": {
					const q = String(payload.query || "").toLowerCase();
					if (!q) return [];
					const hits = [];
					for (const [dir, entries] of Object.entries(FIXTURE)) {
						for (const e of entries) {
							const full = e.path;
							const rel = full;
							if (e.name.toLowerCase().includes(q)) {
								hits.push({ name: e.name, path: full, relPath: rel, isDir: e.isDir });
							}
						}
					}
					return hits;
				}
				case "read_file":
					// Mirror the Rust workspace guard for absolute paths elsewhere.
					if (String(payload.path).startsWith("/outside/") && !String(payload.cwd).startsWith("/outside")) {
						throw new Error(`Path escapes the workspace: ${payload.path}`);
					}
					return FILES[payload.path] ?? "";
				case "write_file":
					if (String(payload.path).startsWith("/outside/") && !String(payload.cwd).startsWith("/outside")) {
						throw new Error(`Path escapes the workspace: ${payload.path}`);
					}
					FILES[payload.path] = payload.content;
					return null;				case "list_sessions":
					// Chat mode stores its sessions in its own folder.
					if (payload.cwd === "~/Nakata Chat") {
						return [{ id: "sess-chat-1", path: "~/fixture/chat/sess-chat-1.jsonl", mtimeMs: Date.now() - 30_000, firstUserLine: "Chat mode fixture conversation", seq: 3, closedAt: null, archivedAt: null }];
					}
					// Two fixture sessions: one from today, one older.
					return [
						{
							id: "sess-today-1",
							path: "~/fixture/sess-today-1.jsonl",
							mtimeMs: Date.now() - 60_000,
							firstUserLine: "Fix the fixture today",
							seq: 2,
							closedAt: null,
							archivedAt: null,
						},
						{
							id: "sess-old-1",
							path: "~/fixture/sess-old-1.jsonl",
							mtimeMs: Date.now() - 5 * 86_400_000,
							firstUserLine: "Old fixture work",
							seq: 1,
							closedAt: null,
						},
					];
				case "run_svelka":
					// Mirror the real Rust contract: capture the UI's correlation id
					// so emitted events carry exactly the id this run was given.
					window.__HARNESS__.activeRunId = payload.requestId ?? "run-fixture-1";
					if (String(payload.prompt).includes("MARKDOWN_ARTIFACT_FIXTURE")) {
						const runId = window.__HARNESS__.activeRunId;
						return new Promise((resolve) => setTimeout(() => {
							const content = `${FILES["README.md"]}\nArtifact note.\n`;
							window.__HARNESS__.emitAs(runId, { type: "tool_call", id: "md-artifact", name: "Write", input: { file_path: "README.md", content } });
							FILES["README.md"] = content;
							window.__HARNESS__.emitAs(runId, { type: "tool_result", id: "md-artifact", name: "Write", content: "wrote README.md", is_error: false });
							window.__HARNESS__.emitAs(runId, { type: "result", session_id: "sess-fixture-markdown", is_error: false });
							resolve({ isError: false, result: "", sessionId: "sess-fixture-markdown" });
						}, 20));
					}
				if (String(payload.prompt).includes("STREAM_BENCH_FIXTURE")) {
					// Token-accurate burst: the provider emits one text event per delta, so
					// this fires them synchronously — the driver measures how long the UI
					// takes to swallow all of them and put the reply on screen.
					const benchRunId = window.__HARNESS__.activeRunId;
					return new Promise((resolve) => setTimeout(() => {
						const chunk = "Bu cümle bir akış parçasıdır. ";
						const deltas = 1200;
						const t0 = performance.now();
						for (let i = 0; i < deltas; i++) {
							const tail = i === deltas - 1 ? " BENCH_END" : "";
							const text = `${chunk}${i % 24 === 23 ? "\n\n" : ""}${i % 97 === 96 ? "\n- madde\n" : ""}${tail}`;
							window.__HARNESS__.emitAs(benchRunId, { type: "text", content: text });
						}
						const emitMs = Math.round(performance.now() - t0);
						setTimeout(() => {
							window.__HARNESS__.streamBench = { deltas, chars: deltas * chunk.length, emitMs };
							window.__HARNESS__.emitAs(benchRunId, { type: "result", session_id: "sess-fixture-stream-bench", is_error: false });
							resolve({ isError: false, result: "", sessionId: "sess-fixture-stream-bench" });
						}, 250);
					}, 10));
				}
				if (String(payload.prompt).includes("LONG_CODE_FIXTURE")) {
					const longRunId = window.__HARNESS__.activeRunId;
					return new Promise((resolve) => setTimeout(() => {
						window.__HARNESS__.emitAs(longRunId, { type: "text", content: "Prompt:\n\n```text\n" + "Editorial fashion portrait of a handsome young man, ".repeat(12) + "\n```\n\nDONE" });
						window.__HARNESS__.emitAs(longRunId, { type: "result", session_id: "sess-fixture-long-code", is_error: false });
						resolve({ isError: false, result: "", sessionId: "sess-fixture-long-code" });
					}, 20));
				}
				if (String(payload.prompt).includes("STEER_TOOLS_FIXTURE")) {
					const toolsRunId = window.__HARNESS__.activeRunId;
					const emit = (event) => window.__HARNESS__.emitAs(toolsRunId, event);
					return new Promise((resolve) => {
						window.__HARNESS__.steerRun = {
							runId: toolsRunId,
							deliver: (content) => {
								window.__HARNESS__.steerRun = null;
								const said = content.trim();
								emit({ type: "steered", content: said });
								emit({ type: "tool_call", id: "st-after", name: "Bash", input: { command: "echo AFTER_STEER" } });
								emit({ type: "tool_result", id: "st-after", content: "AFTER_STEER", is_error: false });
								setTimeout(() => {
									window.__HARNESS__.steerToolsMidRun = [...document.querySelectorAll("#messages .message")].map((n) => n.textContent);
									emit({ type: "text", content: "Both steps done." });
									emit({ type: "result", session_id: "sess-fixture-steer-tools", is_error: false });
									resolve({ isError: false, result: "", sessionId: "sess-fixture-steer-tools", steered: [said] });
								}, 60);
							},
						};
						emit({ type: "tool_call", id: "st-before", name: "Bash", input: { command: "echo BEFORE_STEER" } });
						emit({ type: "tool_result", id: "st-before", content: "BEFORE_STEER", is_error: false });
					});
				}
				// STEER_FIXTURE: mirror --steer-stdin. The run stays open; a message
				// sent through send_user_message is folded in (a `steered` line),
				// answered, and the run then finishes reporting it in `steered`.
				// STEER_LATE_FIXTURE resolves first and emits `steered` afterwards,
				// the race where the command result beats the event channel.
				if (String(payload.prompt).includes("STEER_")) {
					const steerRunId = window.__HARNESS__.activeRunId;
					const late = String(payload.prompt).includes("STEER_LATE_FIXTURE");
					return new Promise((resolve) => {
						window.__HARNESS__.steerRun = {
							runId: steerRunId,
							deliver: (content) => {
								window.__HARNESS__.steerRun = null;
								const said = content.trim();
								const finish = () => {
									window.__HARNESS__.emitAs(steerRunId, { type: "text", content: `Folded in: ${said}` });
									window.__HARNESS__.emitAs(steerRunId, { type: "result", session_id: "sess-fixture-steer", is_error: false });
									resolve({ isError: false, result: "", sessionId: "sess-fixture-steer", steered: [said] });
								};
								if (late) {
									finish();
									setTimeout(() => window.__HARNESS__.emitAs(steerRunId, { type: "steered", content: said }), 120);
								} else {
									window.__HARNESS__.emitAs(steerRunId, { type: "steered", content: said });
									finish();
								}
							},
						};
						setTimeout(() => {
							window.__HARNESS__.emitAs(steerRunId, { type: "text", content: "Working on the first task." });
						}, 20);
					});
				}
				if (String(payload.prompt).includes("SCHEDULE_FIXTURE")) {
					const scheduleRunId = window.__HARNESS__.activeRunId;
					window.__HARNESS__.scheduled = [{ name: "task-spor", schedule: "30 18 * * 1", task: "Remind me to train", last: null }];
					window.__HARNESS__.emitAs(scheduleRunId, { type: "tool_call", id: "sch-1", name: "ScheduleTask", input: { action: "create", name: "spor" } });
					window.__HARNESS__.emitAs(scheduleRunId, { type: "tool_result", id: "sch-1", content: "Scheduled spor: every Monday at 18:30. It runs while this computer is on and you get a desktop notification with the result.", is_error: false });
					window.__HARNESS__.emitAs(scheduleRunId, { type: "result", session_id: "sess-fixture-sched", is_error: false });
					return Promise.resolve({ isError: false, result: "ok", sessionId: "sess-fixture-sched" });
				}
				// BOTPAY_FIXTURE: a bot whose own model is out of credit; reports
				// the model each run really used.
				if (String(payload.prompt).includes("BOTPAY_FIXTURE")) {
					const payRunId = window.__HARNESS__.activeRunId;
					(window.__HARNESS__.botPayModels ??= []).push(payload.model);
					const broke = payload.model === "deepseek-v4-pro";
					return new Promise((resolve) => setTimeout(() => {
						if (broke) {
							window.__HARNESS__.emitAs(payRunId, { type: "error", content: "402 Insufficient Balance" });
							window.__HARNESS__.emitAs(payRunId, { type: "result", session_id: "sess-fixture-botpay", is_error: true });
							resolve({ isError: true, result: "", error: "402 Insufficient Balance", sessionId: "sess-fixture-botpay" });
						} else {
							window.__HARNESS__.emitAs(payRunId, { type: "text", content: `Paid by ${payload.model}.` });
							window.__HARNESS__.emitAs(payRunId, { type: "result", session_id: "sess-fixture-botpay", is_error: false });
							resolve({ isError: false, result: "", sessionId: "sess-fixture-botpay" });
						}
					}, 20));
				}
				// CREDIT_FIXTURE: the provider account is out of credit until the
				// user switches model; the rerun on another model succeeds.
				if (String(payload.prompt).includes("CREDIT_FIXTURE")) {
					const creditRunId = window.__HARNESS__.activeRunId;
					const broke = !window.__HARNESS__.creditFixtureRan;
					window.__HARNESS__.creditFixtureRan = true;
					return new Promise((resolve) => setTimeout(() => {
						if (broke) {
							window.__HARNESS__.emitAs(creditRunId, { type: "error", content: "402 Insufficient Balance (request_id: abc)" });
							window.__HARNESS__.emitAs(creditRunId, { type: "result", session_id: "sess-fixture-credit", is_error: true });
							resolve({ isError: true, result: "", error: "402 Insufficient Balance", sessionId: "sess-fixture-credit" });
						} else {
							window.__HARNESS__.emitAs(creditRunId, { type: "text", content: `Answered by ${payload.model}.` });
							window.__HARNESS__.emitAs(creditRunId, { type: "result", session_id: "sess-fixture-credit", is_error: false });
							resolve({ isError: false, result: "", sessionId: "sess-fixture-credit" });
						}
					}, 20));
				}
				// STATUS_FIXTURE: the provider answers 503 and the CLI retries.
				if (String(payload.prompt).includes("STATUS_FIXTURE")) {
					const stRunId = window.__HARNESS__.activeRunId;
					const emit = (event) => window.__HARNESS__.emitAs(stRunId, event);
					return new Promise((resolve) => {
						setTimeout(() => emit({ type: "status", content: "Waiting 3s before retrying the connection. The same task will resume." }), 30);
						window.__HARNESS__.statusStep = () => {
							emit({ type: "text", content: "Back." });
							emit({ type: "result", session_id: "sess-fixture-status", is_error: false });
							resolve({ isError: false, result: "", sessionId: "sess-fixture-status" });
						};
					});
				}
				// FAILCMD_FIXTURE: a command that runs and exits non-zero.
				if (String(payload.prompt).includes("FAILCMD_FIXTURE")) {
					const failRunId = window.__HARNESS__.activeRunId;
					const emit = (event) => window.__HARNESS__.emitAs(failRunId, event);
					return new Promise((resolve) => setTimeout(() => {
						emit({ type: "tool_call", id: "fc-1", name: "Bash", input: { command: "ls /nope" } });
						emit({ type: "tool_result", id: "fc-1", name: "Bash", is_error: true, content: "Exit code 1\nls: /nope: No such file or directory" });
						emit({ type: "text", content: "It failed." });
						emit({ type: "result", session_id: "sess-fixture-failcmd", is_error: false });
						resolve({ isError: false, result: "", sessionId: "sess-fixture-failcmd" });
					}, 20));
				}
				// OUTSIDE_EDIT_FIXTURE: the agent edits a file outside the workspace.
				if (String(payload.prompt).includes("OUTSIDE_EDIT_FIXTURE")) {
					const outRunId = window.__HARNESS__.activeRunId;
					const emit = (event) => window.__HARNESS__.emitAs(outRunId, event);
					FILES["/outside/list.md"] = "# List\n- a\n- b\n- c\n";
					return new Promise((resolve) => setTimeout(() => {
						emit({ type: "tool_call", id: "oe-1", name: "Edit", input: { file_path: "/outside/list.md", old_string: "- c", new_string: "- d" } });
						setTimeout(() => {
							FILES["/outside/list.md"] = "# List\n- a\n- b\n- d\n";
							emit({ type: "tool_result", id: "oe-1", name: "Edit", is_error: false, content: "updated" });
							emit({ type: "text", content: "Done." });
							emit({ type: "result", session_id: "sess-fixture-outside", is_error: false });
							resolve({ isError: false, result: "", sessionId: "sess-fixture-outside" });
						}, 60);
					}, 20));
				}
				// HOOK_EDIT_FIXTURE: an Edit that landed, then a PostToolUse hook
				// (a formatter) flagged it; its output carries ANSI colour codes.
				if (String(payload.prompt).includes("HOOK_EDIT_FIXTURE")) {
					const hookRunId = window.__HARNESS__.activeRunId;
					const emit = (event) => window.__HARNESS__.emitAs(hookRunId, event);
					return new Promise((resolve) => setTimeout(() => {
						emit({ type: "tool_call", id: "he-1", name: "Edit", input: { file_path: "notes.md", old_string: "- armut", new_string: "- muz" } });
						emit({ type: "tool_result", id: "he-1", name: "Edit", is_error: true, content: "The file notes.md has been updated successfully.\n\n[PostToolUse hook blocked]: [Prettier] \u001b[33mwarn\u001b[39m notes.md" });
						emit({ type: "text", content: "Updated." });
						emit({ type: "result", session_id: "sess-fixture-hook-edit", is_error: false });
						resolve({ isError: false, result: "", sessionId: "sess-fixture-hook-edit" });
					}, 20));
				}
				// STOP_FIXTURE: a long command the user stops; the cancelled run
				// rejects with the CLI's stderr tail, as the real one does.
				if (String(payload.prompt).includes("STOP_FIXTURE")) {
					const stopRunId = window.__HARNESS__.activeRunId;
					return new Promise((resolve, reject) => {
						window.__HARNESS__.stopRun = reject;
						setTimeout(() => window.__HARNESS__.emitAs(stopRunId, { type: "tool_call", id: "stop-b", name: "Bash", input: { command: "sleep 60" } }), 20);
					});
				}
				// ERROR_FIXTURE: the first run dies on its step budget; a retry succeeds.
				if (String(payload.prompt).includes("ERROR_FIXTURE")) {
					const errRunId = window.__HARNESS__.activeRunId;
					const first = !window.__HARNESS__.errorFixtureRan;
					window.__HARNESS__.errorFixtureRan = true;
					return new Promise((resolve) => setTimeout(() => {
						if (first) {
							window.__HARNESS__.emitAs(errRunId, { type: "error", content: "max turns (3) exceeded" });
							window.__HARNESS__.emitAs(errRunId, { type: "result", session_id: "sess-fixture-error", is_error: true });
							resolve({ isError: true, result: "", error: "max turns (3) exceeded", sessionId: "sess-fixture-error" });
						} else {
							window.__HARNESS__.emitAs(errRunId, { type: "text", content: "Recovered." });
							window.__HARNESS__.emitAs(errRunId, { type: "result", session_id: "sess-fixture-error", is_error: false });
							resolve({ isError: false, result: "", sessionId: "sess-fixture-error" });
						}
					}, 20));
				}
				// LIVE_FIXTURE: a Write whose args are still streaming (tool_progress),
				// then a Bash that prints output before its result (tool_output). The
				// driver snapshots the pending rows between steps via liveStep().
				if (String(payload.prompt).includes("LIVE_FIXTURE")) {
					const liveRunId = window.__HARNESS__.activeRunId;
					const emit = (event) => window.__HARNESS__.emitAs(liveRunId, event);
					return new Promise((resolve) => {
						const steps = [
							() => emit({ type: "tool_progress", name: "Write", chars: 12400, index: 0 }),
							() => {
								emit({ type: "tool_call", id: "lv-w", name: "Write", input: { file_path: "notes.md", content: "x" } });
								emit({ type: "tool_result", id: "lv-w", name: "Write", content: "wrote notes.md", is_error: false });
								emit({ type: "tool_call", id: "lv-b", name: "Bash", input: { command: "npm run build" } });
								emit({ type: "tool_output", id: "lv-b", chunk: "\u001b[32mcompiling\u001b[0m 1/3\n" });
								emit({ type: "tool_output", id: "lv-b", chunk: "compiling 2/3\ncompiling 3/3\nbuilt in 4.2s\n" });
							},
							() => {
								emit({ type: "tool_result", id: "lv-b", name: "Bash", content: "built", is_error: false });
								emit({ type: "text", content: "Live done." });
								emit({ type: "result", session_id: "sess-fixture-live", is_error: false });
								resolve({ isError: false, result: "", sessionId: "sess-fixture-live" });
							},
						];
						window.__HARNESS__.liveStep = () => steps.shift()?.();
					});
				}
				// PERM_FIXTURE: two Bash permission prompts in one run (the CLI's
				// "Allow <Tool>?\n<json>" shape). Answering the first with the
				// run-wide allow must auto-answer the second.
				if (String(payload.prompt).includes("PERM_FIXTURE")) {
					const permRunId = window.__HARNESS__.activeRunId;
					const answers = [];
					const ask = (id, command, why = "") =>
						window.__HARNESS__.emitAs(permRunId, {
							type: "ask_user",
							id,
							header: "Permission",
							question: `Allow Bash?\n${JSON.stringify({ command, description: "List the build output", timeout: 120000 })}${why ? `\n\nWhy: ${why}` : ""}`,
							options: [
								{ label: "Allow once", description: "Run this call only." },
								{ label: "Deny", description: "Block this call." },
							],
							multiSelect: false,
						});
					return new Promise((resolve) => {
						window.__HARNESS__.pendingAsk = (answer) => {
							answers.push((answer.answers ?? []).join(","));
							window.__HARNESS__.pendingAsk = (second) => {
								answers.push((second.answers ?? []).join(","));
								window.__HARNESS__.permAnswers = answers;
								window.__HARNESS__.emitAs(permRunId, { type: "result", session_id: "sess-fixture-perm", is_error: false });
								resolve({ isError: false, result: "ok", sessionId: "sess-fixture-perm" });
							};
							setTimeout(() => ask("perm-2", "ls dist"), 30);
						};
						// The CLI announces the call, then asks before running it.
						setTimeout(() => {
							window.__HARNESS__.emitAs(permRunId, { type: "tool_call", id: "perm-call-1", name: "Bash", input: { command: "ls -la build" } });
							ask("perm-1", "ls -la build", "Bash is on your allow list, but this command uses backticks, which always asks.");
						}, 30);
					});
				}
				// ASK_FIXTURE: mirror --ask-stdin. Emit an ask_user question and block
				// until the UI answers it through answer_question, then finish the
				// run reporting what was received (as the CLI tool would).
				if (String(payload.prompt).includes("ASK_FIXTURE")) {
					const askRunId = window.__HARNESS__.activeRunId;
					return new Promise((resolve) => {
						window.__HARNESS__.pendingAsk = (answer) => {
							const said = answer.dismissed
								? "dismissed"
								: (answer.answers ?? []).join(", ");
							window.__HARNESS__.emitAs(askRunId, {
								type: "text",
								content: `You answered: ${said}`,
							});
							window.__HARNESS__.emitAs(askRunId, {
								type: "result",
								session_id: "sess-fixture-ask",
								is_error: false,
							});
							resolve({ isError: false, result: "ok", sessionId: "sess-fixture-ask" });
						};
						setTimeout(() => {
							window.__HARNESS__.emitAs(askRunId, {
								type: "ask_user",
								id: "q-fixture-1",
								question: "Delete the build folder?",
								header: "Cleanup",
								options: [
									{ label: "Yes", description: "rm -rf dist" },
									{ label: "No" },
								],
								multiSelect: false,
							});
						}, 30);
					});
				}
				// Stream a realistic run: assistant prose, a file edit, then the
				// terminal result line carrying real context usage. The edit
				// actually mutates the fixture so the review diff has a real
				// before/after pair to show. The invoke resolves AFTER the events
				// stream (mirroring the real CLI, where the process exits last), so
				// the app's post-run capture of "after" content sees the edit.
				return new Promise((resolve) => {
					const runId = window.__HARNESS__.activeRunId;
					setTimeout(() => {
						window.__HARNESS__.emitAs(runId, {
							type: "text",
							content: `Looking at the fixture, I see a package manifest. Docs: https://svelka.dev/guide. [${runId}]`,
						});
						window.__HARNESS__.emitAs(runId, {
							type: "tool_call",
							id: "t1",
							name: "Edit",
							input: {
								file_path: "src/main.ts",
								old_string: 'export const main = () => "hello";',
								new_string: 'export const main = () => "edited";',
							},
						});
						// The agent applies its edit to disk before the result event.
						FILES["src/main.ts"] = 'export const main = () => "edited";\n';
						window.__HARNESS__.emitAs(runId, {
							type: "tool_result",
							id: "t1",
							name: "Edit",
							content: "updated",
							is_error: false,
						});
						// The agent also produces an image artifact mid-run, so the
						// gallery renders a real thumbnail for it.
						window.__HARNESS__.emitAs(runId, {
							type: "tool_call",
							id: "t-img",
							name: "Write",
							input: { file_path: "assets/shot.png" },
						});
						window.__HARNESS__.emitAs(runId, {
							type: "tool_result",
							id: "t-img",
							name: "Write",
							content: "wrote assets/shot.png",
							is_error: false,
						});
						// A long response and many tool calls, like a real run, so the
						// layout is proven to stay bounded (composer visible, panes
						// scroll) instead of silently growing past the window.
						const longText = Array.from(
							{ length: 60 },
							(_, i) => `Detail line ${i} of a long streamed answer that fills the pane.`,
						).join("\n");
						window.__HARNESS__.emitAs(runId, {
							type: "text",
							content: longText,
						});
						for (let i = 0; i < 25; i++) {
							window.__HARNESS__.emitAs(runId, {
								type: "tool_call",
								id: `t2-${i}`,
								name: "Bash",
								input: { command: `echo step ${i}` },
							});
							window.__HARNESS__.emitAs(runId, {
								type: "tool_result",
								id: `t2-${i}`,
								name: "Bash",
								content: `step ${i} done`,
								is_error: false,
							});
						}
						const finishRun = () => {
							window.__HARNESS__.emitAs(runId, {
								type: "result",
								session_id: "sess-fixture-1",
								is_error: false,
								context_tokens: 12340,
							});
							resolve({
								isError: false,
								result: "Verified: fixture run complete.",
								sessionId: "sess-fixture-1",
							});
						};
						// Test hook: with holdRun set, the run stays open after its tool
						// events until releaseRun() is called, so a test can inspect the
						// live "running" UI (pending indicator + step chain). Unset (the
						// default) the run finishes immediately, exactly as before.
						if (window.__HARNESS__.holdRun) {
							window.__HARNESS__.releaseRun = () => {
								window.__HARNESS__.holdRun = false;
								finishRun();
							};
						} else {
							finishRun();
						}
					}, window.__HARNESS__.runDelay ?? 50);
				});
				case "save_attachment": {
					// Mirror the Rust contract: decode, store, return the ~ path.
					const saved = (window.__HARNESS__.savedAttachments ??= []);
					saved.push({ name: payload.name, bytes: atob(payload.data).length });
					const clean = payload.name.replace(/[^A-Za-z0-9.-]/g, "-");
					return `~/.nakata/attachments/170000000${saved.length}-${clean}`;
				}
								case "read_file_b64":
					// A tiny 1x1 PNG so the image artifact renders a real thumbnail.
					return "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
				case "open_url":
					window.__HARNESS__.lastUrl = payload.url;
					return null;
				case "open_file":
					window.__HARNESS__.lastOpened = payload.path;
					return null;
				case "set_svelka_bin":
					window.__HARNESS__.binPath = payload.path;
					return null;
				case "delete_session":
					window.__HARNESS__.deleted = payload.id;
					return "Deleted session.";
				case "set_session_archived":
					window.__HARNESS__.archived = payload;
					return payload.archived ? "Archived session." : "Restored session.";
				case "background_tool":
					return null;
				case "engine_path":
					// Mirrors Rust: a Settings override wins over the bundled sidecar.
					return window.__HARNESS__.binPath || "/Applications/Nakata.app/Contents/MacOS/nakata";
				case "read_session":
					// A session's usage sidecar: its last context size.
					if (String(payload.path).endsWith(".usage.json")) return JSON.stringify({ context: 55000, turns: 2 });
					// Canned transcript for any fixture session path.
					return [
						{ type: "user", content: "Fix the fixture today\n\n[hook context] Internal guidance from the user's configured hooks.\nGATE" },
						{ type: "assistant", content: "", toolCalls: [{ id: "rs-1", name: "Edit", input: { file_path: "src/fixture.js", old_string: "a", new_string: "b" } }] },
						{ type: "tool_result", toolCallId: "rs-1", toolName: "Edit", content: "updated" },
						{ type: "assistant", content: "Done editing." },
					].map((line) => JSON.stringify(line)).join("\n") + "\n";
				case "auth_status":
					if (VISUAL_HARNESS) return { signedIn: false, expired: false, expiresAt: null };
					return window.__HARNESS__.authState ?? { signedIn: true, expired: false, expiresAt: null };
				case "account_info":
					if (VISUAL_HARNESS) return { authenticated: false, email: null, plan: null, status: "signed_out", entitled: false };
					// Real account: the gateway returns no email, so the label stays "Signed in".
					return { authenticated: true, email: null, plan: "pro", status: "active", entitled: true };
				case "session_usage":
					return { turns: 3, input: 12000, output: 3400, costUsd: 0.0421, todayUsd: 0.14, last7Usd: 14.93, last30Usd: 21.75 };
				case "scheduled_tasks":
					window.__HARNESS__.scheduled ??= [
						{ name: "task-news", schedule: "0 9 * * *", task: "Summarize the news", last: { at: "2026-10-10T06:00:00Z", ok: true, text: "Quiet day." } },
						{ name: "task-gym", schedule: "30 18 * * 1", task: "Remind me to train", last: null },
					];
					return window.__HARNESS__.scheduled;
				case "scheduled_task_cancel":
					window.__HARNESS__.scheduled = (window.__HARNESS__.scheduled ?? []).filter((t) => t.name !== payload.name);
					return null;
				case "image_credits":
					return { available: true, creditsRemaining: 4800, costPerImage: 24, images: 200, videoSeconds: 17 };
				case "is_sandboxed":
					return false;
				case "set_provider_key":
					return "Saved key.";
				case "provider_status":
					// Canned /models --json: two providers, one with a key set.
					return [
						{
							provider: "deepseek",
							label: "DeepSeek",
							baseUrl: null,
							keyEnv: "DEEPSEEK_API_KEY",
							keySet: true,
							models: ["deepseek-v4-pro", "deepseek-v4-flash"],
						},
						{
							provider: "anthropic",
							label: "Anthropic",
							baseUrl: null,
							keyEnv: "ANTHROPIC_API_KEY",
							keySet: false,
							models: ["claude-fable-5", "claude-opus-5"],
						},
					];
				case "configured_desktop_plugins":
					return (window.__HARNESS__.plugins ??= [{ index: 0, name: "memory-plugin", enabled: true }, { index: 1, name: "legacy-addon", enabled: false }]).map((plugin) => ({ ...plugin }));
				case "set_desktop_plugin_enabled": {
					const plugin = (window.__HARNESS__.plugins ??= [{ index: 0, name: "memory-plugin", enabled: true }, { index: 1, name: "legacy-addon", enabled: false }]).find((entry) => entry.index === payload.index);
					if (!plugin || plugin.name !== payload.expectedName) throw new Error("Plugin settings changed; refresh before updating");
					plugin.enabled = payload.enabled;
					return null;
				}
				case "mcp_status":
					return [
						{ name: "memory", lazy: true, readOnly: true, toolAllowlistCount: 2 },
						{ name: "filesystem", lazy: false, readOnly: false, toolAllowlistCount: null },
					];
				case "discover_projects":
					// Two fixture repos (one nested) to exercise the Projects list.
					return [
						{ path: "~/fixture/repo-alpha", name: "repo-alpha" },
						{ path: "~/fixture/nested/repo-beta", name: "repo-beta" },
					];
				case "ctx_breakdown":
					// Canned breakdown mirroring the CLI /ctx --json payload.
					return {
						total: 12_345,
						threshold: 110_000,
						pct: 11,
						source: "estimate",
						categories: {
							system: 2_000,
							conversation: 6_000,
							tools: 4_345,
							total: 12_345,
						},
					};
				case "git_branch":
					return "main";
				case "git_worktrees":
					return [
						{ path: "/workspace", branch: "main", head: "abc1234", detached: false, locked: false, current: true },
						{ path: "/workspace-review", branch: "review", head: "def5678", detached: false, locked: false, current: false },
					];
				case "git_worktree_create": {
					window.__HARNESS__.createdWorktrees ??= [];
					const dir = `~/.nakata/worktrees/repo/${payload.threadId}`;
					window.__HARNESS__.createdWorktrees.push({
						threadId: payload.threadId,
						title: payload.title ?? null,
						path: dir,
						branch: `svelka/iso-${payload.threadId}`,
					});
					return { path: dir, branch: `svelka/iso-${payload.threadId}` };
				}
				case "git_worktree_remove":
					window.__HARNESS__.removedWorktrees ??= [];
					window.__HARNESS__.removedWorktrees.push({
						path: payload.path,
						force: payload.force === true,
					});
					if (window.__HARNESS__.blockCleanRemove && payload.force !== true) {
						throw new Error("Worktree has uncommitted changes; nothing was deleted");
					}
					return null;
				case "git_status":
					// The Edit tool already flipped src/main.ts to "edited"; mirror
					// that as an unstaged modification, plus a staged file.
					return [
						{ index: "M", worktree: " ", path: "package.json" },
						{ index: " ", worktree: "M", path: "src/main.ts" },
						{ index: " ", worktree: "M", path: "docs/notes.md" },
					];
				case "git_diff":
					if (payload.path === "src/main.ts") {
						return '--- a/src/main.ts\n+++ b/src/main.ts\n@@ -1 +1 @@\n-export const main = () => "hello";\n+export const main = () => "edited";\n';
					}
					return '--- a/package.json\n+++ b/package.json\n@@ -1 +1 @@\n-version: 0.1.0\n+version: 0.1.1\n';
				case "git_stage":
					return null;
				case "git_unstage":
					return null;
				case "git_revert":
					return null;
				case "git_commit":
					window.__HARNESS__.lastCommit = payload.message;
					return null;
				case "spawn_terminal":
					// Simulate a shell: echo back any command line the user types.
					window.__HARNESS__.termId = "term-fixture-1";
					setTimeout(() => {
						for (const cb of window.__HARNESS__.listeners["svelka://term-output"] ?? [])
							cb({ termId: "term-fixture-1", chunk: "fixture-shell $ \n" });
					}, 30);
					return "term-fixture-1";
				case "term_input":
					for (const cb of window.__HARNESS__.listeners["svelka://term-output"] ?? [])
						cb({ termId: "term-fixture-1", chunk: `echo: ${payload.line}\n` });
					return null;
				case "term_kill":
					return null;
				case "cancel_run":
					if (window.__HARNESS__.stopRun) {
						const fail = window.__HARNESS__.stopRun;
						window.__HARNESS__.stopRun = null;
						setTimeout(() => fail(new Error("Nakata ended the turn without a result. [mcp] connecting 1 eager: wire | [memory] startup")), 20);
					}
					return null;
				case "send_user_message": {
					const live = window.__HARNESS__.steerRun;
					if (!live || live.runId !== payload.runId) throw new Error("That run is no longer active");
					setTimeout(() => live.deliver(payload.content), 30);
					return null;
				}
				case "answer_question": {
					const pending = window.__HARNESS__.pendingAsk;
					if (!pending) throw new Error("That run is no longer active");
					window.__HARNESS__.pendingAsk = null;
					pending(payload);
					return null;
				}
				// Bots that work on their own: queue, runs, plan, scheduler.
				case "bot_overview": {
					const ops = window.__HARNESS__.botOps ?? {};
					return (window.__HARNESS__.bots ?? []).map((b) => ({ ...b, ...(ops.overview?.[b.name] ?? {}) }));
				}
				case "bot_approvals": {
					const list = window.__HARNESS__.botOps?.approvals ?? [];
					return list.filter((a) => (payload.all || a.status === "pending") && (!payload.bot || a.bot === payload.bot));
				}
				case "bot_decide": {
					const a = (window.__HARNESS__.botOps?.approvals ?? []).find((x) => x.id === payload.id);
					if (!a || a.status !== "pending") throw "Already decided.";
					a.status = payload.decision === "approve" ? "approved" : "denied";
					return null;
				}
				case "bot_scheduler": {
					const ops = (window.__HARNESS__.botOps ??= {});
					if (payload.action === "install") ops.schedulerLoaded = true;
					return { installed: Boolean(ops.schedulerLoaded), loaded: Boolean(ops.schedulerLoaded) };
				}
				case "bot_runs":
					return (window.__HARNESS__.botOps?.runs?.[payload.name] ?? []).slice(0, payload.limit ?? 30);
				case "chat_auth_token":
					return window.__HARNESS__.mobileFixtureToken ?? null;
				case "cua_screenshot":
					return { png_base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jDckAAAAASUVORK5CYII=" };
				case "bot_run_detail": {
					const ops = window.__HARNESS__.botOps ?? {};
					if (ops.detailDelayMs) await new Promise((r) => setTimeout(r, ops.detailDelayMs));
					const record = (ops.runs?.[payload.name] ?? []).find((r) => r.id === payload.id);
					if (!record) throw "No such run.";
					const events = (ops.events?.[payload.id] ?? []).slice(payload.from ?? 0);
					return { record, events, next: (payload.from ?? 0) + events.length, approvals: (ops.approvals ?? []).filter((a) => a.runId === payload.id) };
				}
				case "bot_run_start": {
					const ops = (window.__HARNESS__.botOps ??= {});
					const runId = "20261030-040000-live";
					((ops.runs ??= {})[payload.name] ??= []).unshift({ id: runId, bot: payload.name, trigger: "desktop", message: payload.message, status: "running", startedAt: new Date().toISOString(), pid: 1, tools: [{ id: "c1", name: "WebSearch", summary: "istanbul weather", at: new Date().toISOString() }], files: [], result: "" });
					(ops.events ??= {})[runId] = [{ type: "tool_call", id: "c1", name: "WebSearch" }, { type: "text", content: "Checking the forecast" }];
					return { runId };
				}
				case "bot_run_stop": {
					const run = (window.__HARNESS__.botOps?.runs?.[payload.name] ?? []).find((r) => r.id === payload.id);
					if (run) Object.assign(run, { status: "cancelled", error: "stopped by the owner" });
					return null;
				}
				case "bot_plan_save": {
					const bot = (window.__HARNESS__.bots ?? []).find((b) => b.name === payload.name);
					if (bot) bot.routines = payload.routines;
					(window.__HARNESS__.botOps ??= {}).savedPlan = payload;
					return { routines: payload.routines, next: [] };
				}
				case "bot_board":
					return window.__HARNESS__.botOps?.board ?? [];
				// Bots + self-improvement fixtures.
				case "list_bots":
					return window.__HARNESS__.bots ?? [];
				case "get_bot": {
					const bot = (window.__HARNESS__.bots ?? []).find((b) => b.name === payload.name);
					if (!bot) throw new Error(`No such bot: ${payload.name}`);
					return bot;
				}
				case "save_bot": {
					const list = (window.__HARNESS__.bots ??= []);
					const i = list.findIndex((b) => b.name === payload.bot.name);
					if (i >= 0) list[i] = payload.bot;
					else list.push(payload.bot);
					return null;
				}
				case "adult_consent_status":
					return window.__HARNESS__.adultConsent === true;
				case "set_adult_consent":
					window.__HARNESS__.adultConsent = payload.on === true;
					return payload.on === true;
				case "rename_bot": {
					const list = window.__HARNESS__.bots ?? [];
					if (list.some((b) => b.name.toLowerCase() === payload.to.toLowerCase() && b.name !== payload.from)) throw `A bot called ${payload.to} already exists.`;
					const bot = list.find((b) => b.name === payload.from);
					if (!bot) throw `There is no bot called ${payload.from}.`;
					bot.name = payload.to;
					return null;
				}
				case "delete_bot":
					window.__HARNESS__.bots = (window.__HARNESS__.bots ?? []).filter((b) => b.name !== payload.name);
					return null;
				case "bot_learn": {
					const bot = (window.__HARNESS__.bots ?? []).find((b) => b.name === payload.name);
					(bot.lessons ??= []).push({ text: payload.text, source: payload.source, wins: 0, losses: 0, active: true });
					return bot.lessons;
				}
				case "bot_lesson_feedback":
					return [];
				case "bot_set_lessons": {
					const bot = (window.__HARNESS__.bots ?? []).find((b) => b.name === payload.name);
					if (bot) bot.lessons = payload.lessons;
					return payload.lessons;
				}
				case "bot_reflect":
					return "Always cite a source.";
				case "search_sessions":
					(window.__HARNESS__.searchCalls ??= []).push(payload.query);
					return payload.query.includes("needle") ? payload.paths.filter((p) => p.includes("sess-old-1")) : [];
				case "prewarm_run":
					(window.__HARNESS__.prewarms ??= []).push(payload);
					return true;
				default:
					throw new Error(`unexpected command: ${command}`);
			}
		},
	},
	event: {
		listen: async (channel, callback) => {
			// Real Tauri supports many concurrent listeners per channel; each
			// unlisten removes exactly its own callback.
			const set = (window.__HARNESS__.listeners[channel] ??= new Set());
			set.add(callback);
			return () => {
				set.delete(callback);
			};
		},
	},
};
