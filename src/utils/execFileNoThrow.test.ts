import { expect, test } from "bun:test";
import { execFileNoThrow } from "./execFileNoThrow.ts";

test("execFileNoThrow keeps a UTF-8 char split across stdout chunks intact", async () => {
	const line = "ağb";
	const bytes = Buffer.from(line, "utf8").toString("hex");
	// The child writes the first half of 'ğ' (2 bytes: 'a' + lead), pauses so it
	// lands in its own chunk, then writes the remaining continuation bytes.
	const script = [
		`const b=Buffer.from("${bytes}","hex");`,
		`process.stdout.write(b.subarray(0,2));`,
		`setTimeout(()=>process.stdout.write(b.subarray(2)),40);`,
	].join("");
	const res = await execFileNoThrow(process.execPath, ["-e", script], { timeout: 10_000 });
	expect(res.code).toBe(0);
	expect(res.stdout).toBe(line);
	expect(res.stdout).not.toContain("\uFFFD");
});
