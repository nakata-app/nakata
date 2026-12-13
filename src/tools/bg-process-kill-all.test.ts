import { expect, test } from "bun:test";
import { getOutput, killAllBackground, spawnBackground } from "./bg-process.ts";

test("killAllBackground stops every running background job, children included", async () => {
	const a = spawnBackground("sleep 30 & sleep 30; wait", { cwd: process.cwd(), env: {} });
	const b = spawnBackground("while true; do sleep 1; done", { cwd: process.cwd(), env: {} });
	await new Promise((r) => setTimeout(r, 200));
	expect(getOutput(a.id)?.running).toBe(true);
	expect(killAllBackground()).toBe(2);
	for (let i = 0; i < 40 && (getOutput(a.id)?.running || getOutput(b.id)?.running); i++) {
		await new Promise((r) => setTimeout(r, 50));
	}
	expect(getOutput(a.id)?.running).toBe(false);
	expect(getOutput(b.id)?.running).toBe(false);
	expect(killAllBackground()).toBe(0);
});
