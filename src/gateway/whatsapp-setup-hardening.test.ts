import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { daemonScript, writeWhatsAppPersonal } from "./whatsappSetup.ts";

function withGatewayPath(path: string, run: () => void): void {
	const previous = process.env.SVELKA_CHANNEL_GATEWAY_CONFIG;
	process.env.SVELKA_CHANNEL_GATEWAY_CONFIG = path;
	try {
		run();
	} finally {
		if (previous === undefined) delete process.env.SVELKA_CHANNEL_GATEWAY_CONFIG;
		else process.env.SVELKA_CHANNEL_GATEWAY_CONFIG = previous;
	}
}

test("WhatsApp setup refuses to overwrite malformed gateway config", () => {
	const dir = mkdtempSync(join(tmpdir(), "whatsapp-setup-invalid-"));
	const path = join(dir, "nested", "gateway.json");
	const original = "{ definitely-not-json\n";
	try {
		mkdirSync(join(dir, "nested"), { recursive: true });
		writeFileSync(path, original);
		withGatewayPath(path, () => {
			expect(() => writeWhatsAppPersonal(["15551234567@s.whatsapp.net"])).toThrow(
				"cannot parse gateway config",
			);
		});
		expect(readFileSync(path, "utf8")).toBe(original);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("WhatsApp setup rejects forged allowFrom shape without rewriting config", () => {
	const dir = mkdtempSync(join(tmpdir(), "whatsapp-setup-shape-"));
	const path = join(dir, "gateway.json");
	const original = `${JSON.stringify({ channels: { whatsappPersonal: { allowFrom: "everyone" } } })}\n`;
	writeFileSync(path, original);
	try {
		withGatewayPath(path, () => {
			expect(() => writeWhatsAppPersonal(["15551234567@s.whatsapp.net"])).toThrow(
				"allowFrom must be a string array",
			);
		});
		expect(readFileSync(path, "utf8")).toBe(original);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("daemon script uses resolved runtime inputs instead of developer-machine paths", () => {
	const script = daemonScript(
		"/opt/bun/bin/bun",
		"/opt/svelka/bin/svelka-whatsapp.ts",
		"/tmp/profile home/.svelka/gateway.json",
		"/tmp/profile home",
		"gemini-test",
	);
	expect(script).toContain("exec '/opt/bun/bin/bun' run '/opt/svelka/bin/svelka-whatsapp.ts'");
	expect(script).toContain("NAKATA_RUNTIME_HOME='/tmp/profile home'");
	expect(script).toContain("NAKATA_CHANNEL_GATEWAY_CONFIG='/tmp/profile home/.svelka/gateway.json'");
	expect(script).not.toContain("/Users/macmini");
});
