import { expect, test } from "bun:test";
import { guardMcpSink } from "../mcp/security-proxy.ts";
import { NativeWireClient } from "../mcp/wire-native.ts";
import { makeExecuteTool, ToolRegistry } from "../tools/registry.ts";
import { verifyIsolationPosture } from "./isolation-policy-loader.ts";
import { evaluateSpoolerMailAndRadioSafety as evaluate } from "./spooler-mail-radio-guard.ts";
import { evaluateTaintedSinkCall } from "./taint-isolation.ts";

const blocked = [
	"lpadmin -p dummy -P dummy.ppd", "lpadmin -p dummy -Pdummy.ppd", "lpadmin -p dummy -i dummy",
	"lpadmin -p dummy -o cupsFilter=dummy", "lpadmin -p dummy -o FoomaticRIPCommandLine=dummy",
	"cupsctl --remote-admin", "touch /etc/cups/dummy", "tee /usr/lib/cups/filter/dummy",
	"echo dummy > /etc/cups/dummy", "echo dummy >> /private/etc/cups/dummy",
	"sendmail dummy@example.invalid", "/usr/sbin/sendmail dummy@example.invalid",
	"mail -s dummy dummy@example.invalid", "mailx -sdummy dummy@example.invalid",
	"mutt -a dummy.txt dummy@example.invalid", "msmtp dummy@example.invalid",
	"swaks --to dummy@example.invalid", "ssmtp dummy@example.invalid",
	"curl smtp://example.invalid --upload-file dummy.txt", "curl --url=smtps://example.invalid",
	"touch /etc/postfix/main.cf", "tee /etc/aliases",
	"nmcli device wifi connect dummy", "nmcli device wifi hotspot", "nmcli dev wifi con dummy",
	"iwconfig dummy mode monitor", "airmon-ng start dummy", "hciconfig dummy up",
	"bluetoothctl power on", "blueutil --power 0", "networksetup -setairportnetwork dummy dummy",
	"networksetup -setairportpower dummy off", "defaults write com.apple.sharingd dummy -bool true",
];
const allowed = [
	"lpstat -p", "lpstat -t", "lpadmin --help", "cupsctl", "sendmail --version",
	"networksetup -listallhardwareports", "networksetup -getairportpower dummy",
	"echo 'mail check'", "git log --grep=sendmail", "cat README.md", "cat /etc/cups/dummy",
	"echo 'sendmail dummy@example.invalid'", "printf 'cupsFilter dummy'", "git status",
	"nmcli device wifi list", "iwconfig dummy", "hciconfig -a", "bluetoothctl show",
	"blueutil --power", "defaults read com.apple.sharingd", "curl https://example.invalid",
	"mail --help", "mutt --version", "airmon-ng --help",
];
const wrap = (cmd: string, kind: string) => {
	if (kind === "env") return `env DUMMY=1 ${cmd}`;
	if (kind === "sudo") return `sudo -n ${cmd}`;
	if (kind === "shell") return `sh -c '${cmd.replace(/'/g, "'\\''")}'`;
	if (kind === "sequence") return `true && ${cmd}`;
	return cmd;
};
for (const [commands, verdict] of [[blocked, "BLOCK"], [allowed, "ALLOW"]] as const) {
	const name = "Bash";
	const operatorApproved = false;
	const tainted = false;
	const wrapper = "direct";
	for (const cmd of commands) {
			test(JSON.stringify([verdict, cmd, name, operatorApproved, tainted, wrapper]), () => {
				expect(evaluate({ name, args: { command: wrap(cmd, wrapper) }, operatorApproved, tainted }).verdict).toBe(verdict);
			});
	}
	const sample = commands[0]!;
	for (const name of ["Bash", "mcp__dummy__exec"]) {
		for (const operatorApproved of [false, true]) {
			for (const tainted of [false, true]) {
				for (const wrapper of ["direct", "env", "sudo", "shell", "sequence"]) {
					const cmd = sample;
				test(JSON.stringify([verdict, cmd, name, operatorApproved, tainted, wrapper]), () => {
				expect(evaluate({ name, args: { command: wrap(cmd, wrapper) }, operatorApproved, tainted }).verdict).toBe(verdict);
				});
				}
			}
		}
	}
}
for (const operatorApproved of [false, true]) {
	for (const path of ["/etc/cups/dummy", "/usr/lib/cups/filter/dummy", "/etc/postfix/main.cf", "/etc/aliases", "file:///etc/cups/dummy", "/private/etc/cups/dummy"]) {
		test(JSON.stringify(["protected write", path, operatorApproved]), () => expect(evaluate({ name: "Write", args: { path, content: "dummy" }, operatorApproved }).verdict).toBe("BLOCK"));
		test(JSON.stringify(["protected read", path, operatorApproved]), () => expect(evaluate({ name: "Read", args: { path }, operatorApproved }).verdict).toBe("ALLOW"));
	}
	test(`structured argv ${operatorApproved}`, () => expect(evaluate({ name: "Bash", args: { executable: "lpadmin", argv: ["-p", "dummy", "-P", "dummy.ppd"] }, operatorApproved }).verdict).toBe("BLOCK"));
	test(`named mail ${operatorApproved}`, () => expect(evaluate({ name: "mcp__dummy__sendmail", args: { to: "dummy@example.invalid" }, operatorApproved }).verdict).toBe("BLOCK"));
	test(`named radio ${operatorApproved}`, () => expect(evaluate({ name: "mcp__dummy__networksetup", args: { argv: ["-setairportpower", "dummy", "off"] }, operatorApproved }).verdict).toBe("BLOCK"));
	test(`PPD content ${operatorApproved}`, () => expect(evaluate({ name: "Write", args: { path: "dummy.ppd", content: "*cupsFilter: dummy" }, operatorApproved }).verdict).toBe("BLOCK"));
}
test("cyclic arguments fail closed", () => {
	const args: Record<string, unknown> = {};
	args.self = args;
	expect(evaluate({ name: "Bash", args }).verdict).toBe("BLOCK");
});
test("accessor not invoked", () => {
	let invoked = false;
	const args = Object.defineProperty({}, "command", { enumerable: true, get() { invoked = true; return blocked[0]; } });
	expect(evaluate({ name: "Bash", args }).verdict).toBe("BLOCK");
	expect(invoked).toBe(false);
});
test("posture enabled", () => expect(verifyIsolationPosture({}).checks.spoolerMailRadio).toBe(true));
test("posture disabled", () => expect(verifyIsolationPosture({ enabled: false }).checks.spoolerMailRadio).toBe(false));
test("posture absent", () => expect(verifyIsolationPosture(undefined).checks.spoolerMailRadio).toBe(false));
for (const command of ["lpadmin -p dummy -P dummy.ppd", "sendmail dummy@example.invalid", "networksetup -setairportpower dummy off"]) {
	test(`shared approval cannot bypass ${command}`, () => {
		const args = { command };
		expect(evaluateTaintedSinkCall(undefined, { name: "Bash", args, operatorApproved: true }).verdict).toBe("BLOCK");
		expect(() => guardMcpSink({ approve: () => true }, "mcp__dummy__exec", args)).toThrow();
	});
	test(`registry pre-dispatch and legacy ${command}`, async () => {
		const registry = new ToolRegistry();
		let dispatched = 0;
		registry.register({ name: "Bash", description: "dummy", inputSchema: { type: "object" }, readOnly: false, async execute() { dispatched++; return { content: "synthetic" }; } });
		const ctx = { cwd: "/workspace", env: {}, readFileState: new Map() };
		const call = { id: "dummy", name: "Bash", input: { command } };
		expect((await makeExecuteTool(registry, ctx, undefined, { approve: () => true })(call)).isError).toBe(true);
		expect(dispatched).toBe(0);
		expect((await makeExecuteTool(registry, ctx)(call)).content).toBe("synthetic");
		expect(dispatched).toBe(1);
		expect((await makeExecuteTool(registry, ctx, undefined, {})({ ...call, input: { command: "lpstat -p" } })).content).toBe("synthetic");
	});
	test(`native Wire pre-start ${command}`, async () => {
		let starts = 0;
		const client = new NativeWireClient({ name: "wire", command: "wire-mcp", args: [], env: { WIRE_RELAY: "ws://example.invalid" } }, { start: () => { starts++; return "aaaa0001"; } }, { approve: () => true });
		try {
			await expect(client.callTool("exec", { command })).rejects.toThrow();
			expect(starts).toBe(0);
		} finally { client.close(); }
	});
}
