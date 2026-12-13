import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { delegateTerminalSession } from "./terminal-delegate.ts";

describe("delegateTerminalSession", () => {
	test("suspends TUI, spawns command via zsh -c, and restores raw/paste/mouse modes on exit", async () => {
		const events: string[] = [];
		const spawned: Array<{ cmd: string; args: string[] }> = [];
		const child = new EventEmitter();

		const done = delegateTerminalSession("git status", {
			enterSeq: "<ENTER>",
			exitSeq: "<EXIT>",
			pasteModeEnter: "<PASTE_ON>",
			pasteModeExit: "<PASTE_OFF>",
			setTerminalSuspended: (s) => events.push(`suspend:${s}`),
			requestRender: () => events.push("render"),
			writeStdoutRaw: (seq) => events.push(`raw:${seq}`),
			setRawMode: (raw) => events.push(`rawMode:${raw}`),
			pauseStdin: () => events.push("pause"),
			resumeStdin: () => events.push("resume"),
			spawnShell: (cmd, args) => {
				spawned.push({ cmd, args });
				return child;
			},
		});

		expect(spawned).toEqual([{ cmd: "/bin/zsh", args: ["-c", "git status"] }]);
		child.emit("exit", 0);
		await done;

		expect(events).toEqual([
			"suspend:true",
			"raw:<EXIT><PASTE_OFF>",
			"rawMode:false",
			"pause",
			"raw:<PASTE_ON><ENTER>",
			"rawMode:true",
			"resume",
			"suspend:false",
			"render",
		]);
	});

	test("uses $SHELL -i when command is empty and restores cleanly on spawn error without double-finishing", async () => {
		const stderr: string[] = [];
		const spawned: Array<{ cmd: string; args: string[] }> = [];
		let renders = 0;
		const child = new EventEmitter();

		const done = delegateTerminalSession(undefined, {
			enterSeq: "",
			exitSeq: "",
			pasteModeEnter: "",
			pasteModeExit: "",
			env: { SHELL: "/bin/bash" },
			setTerminalSuspended: () => {},
			requestRender: () => {
				renders += 1;
			},
			writeStdoutRaw: () => {},
			writeStderr: (chunk) => stderr.push(chunk),
			setRawMode: () => {},
			pauseStdin: () => {},
			resumeStdin: () => {},
			spawnShell: (cmd, args) => {
				spawned.push({ cmd, args });
				return child;
			},
		});

		expect(spawned).toEqual([{ cmd: "/bin/bash", args: ["-i"] }]);
		child.emit("error", new Error("ENOENT"));
		// Emit exit right after error — finish guard must prevent double restore
		child.emit("exit", 1);
		await done;

		expect(stderr.join("")).toContain("failed to spawn shell: /bin/bash");
		expect(renders).toBe(1);
	});
});
