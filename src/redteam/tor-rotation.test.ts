import { afterEach, describe, expect, test } from "bun:test";
import { createServer, type Socket } from "node:net";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renewCircuit, torControlFromEnv } from "./tor-rotation.ts";

const servers: Array<{ close: () => void }> = [];
afterEach(() => {
	while (servers.length) servers.pop()!.close();
});

/** Fake control port: records commands, answers 250 to everything. */
function fakeControl(reply: (line: string) => string): Promise<{ port: number; seen: string[] }> {
	return new Promise((resolve) => {
		const seen: string[] = [];
		const server = createServer((socket: Socket) => {
			socket.setEncoding("utf8");
			socket.on("data", (chunk: string) => {
				for (const line of chunk.split("\r\n").filter(Boolean)) {
					line.split(" ")[0];
					seen.push(line);
					socket.write(`${reply(line)}\r\n`);
				}
			});
		});
		servers.push({ close: () => server.close() });
		server.listen(0, "127.0.0.1", () => resolve({ port: (server.address() as { port: number }).port, seen }));
	});
}

const ok = (line: string) => (line === "QUIT" ? "250 closing connection" : "250 OK");

describe("tor control", () => {
	test("parses host:port and requires a valid port", () => {
		expect(torControlFromEnv({ SVELKA_OPSEC_CONTROL: "127.0.0.1:9051" })).toEqual({ host: "127.0.0.1", port: 9051, cookiePath: null });
		expect(torControlFromEnv({})).toBeNull();
		expect(() => torControlFromEnv({ SVELKA_OPSEC_CONTROL: "127.0.0.1" })).toThrow(/host:port/);
	});

	test("authenticates (cookie) then signals NEWNYM", async () => {
		const dir = await mkdtemp(join(tmpdir(), "torcookie-"));
		const cookiePath = join(dir, "control_auth_cookie");
		await writeFile(cookiePath, Buffer.from([0xaa, 0xbb]));
		const fake = await fakeControl(ok);
		await renewCircuit({ host: "127.0.0.1", port: fake.port, cookiePath }, 10_000, 0);
		expect(fake.seen[0]).toBe("AUTHENTICATE aabb");
		expect(fake.seen).toContain("SIGNAL NEWNYM");
		expect(fake.seen).toContain("QUIT");
	});

	test("surfaces a rejected signal", async () => {
		const fake = await fakeControl((line) => (line === "SIGNAL NEWNYM" ? "552 no circuit" : ok(line)));
		await expect(renewCircuit({ host: "127.0.0.1", port: fake.port, cookiePath: null }, 10_000, 0)).rejects.toThrow(/552 no circuit/);
	});
});
