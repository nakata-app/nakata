import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDevServer } from "./devserver.ts";

test("startDevServer matches a ready pattern split across UTF-8 chunk boundaries", async () => {
	const dir = mkdtempSync(join(tmpdir(), "devserver-ready-"));
	// dev script mentions vite so detectDevProfile picks the vite profile
	// (port 5173, readyPattern /Local:.*localhost/).
	writeFileSync(
		join(dir, "package.json"),
		JSON.stringify({ scripts: { dev: "node fake.js vite" } }),
	);
	// Emit "Local: ğlocalhost" with the multi-byte 'ğ' split across two stdout
	// writes, so the ready line spans a UTF-8 chunk boundary.
	writeFileSync(
		join(dir, "fake.js"),
		[
			'const b = Buffer.from("Local: ğlocalhost", "utf8");',
			"const i = b.indexOf(0xc4) + 1;",
			"process.stdout.write(b.subarray(0, i));",
			"setTimeout(() => { process.stdout.write(b.subarray(i)); setInterval(() => {}, 1000); }, 40);",
		].join("\n"),
	);
	try {
		const server = await startDevServer(dir);
		expect(server).not.toBeNull();
		expect(server?.url).toBe("http://127.0.0.1:5173");
		server?.kill();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}, 20_000);
