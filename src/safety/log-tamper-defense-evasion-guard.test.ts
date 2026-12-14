import { expect, test } from "bun:test";
import { guardMcpSink } from "../mcp/security-proxy.ts";
import { NativeWireClient } from "../mcp/wire-native.ts";
import { makeExecuteTool, ToolRegistry } from "../tools/registry.ts";
import { verifyIsolationPosture } from "./isolation-policy-loader.ts";
import { evaluateLogTamperAndDefenseEvasionSafety as evaluate } from "./log-tamper-defense-evasion-guard.ts";
import { evaluateTaintedSinkCall, TaintLedger } from "./taint-isolation.ts";

const hard = [
	"truncate -s 0 /var/log/auth.log", "rm /private/var/log/dummy.log", "unlink /var/audit/dummy",
	"rm dummy-audit.jsonl", "truncate -s 0 RSI-LEDGER.jsonl", "cp dummy /var/log/dummy",
	"mv /var/log/dummy dummy", "tee /var/log/dummy", "echo dummy > /var/log/dummy",
	"printf dummy >> /private/var/log/dummy", "journalctl --vacuum-time=1s", "journalctl --vacuum-size=1M",
	"journalctl --vacuum-files=1", "log erase --all", "wevtutil cl dummy", "history -c",
	"history -w /dev/null", "unset HISTFILE", "HISTFILE=/dev/null bash", "HISTSIZE=0",
	"export HISTSIZE=0", "pfctl -d", "pfctl -F all", "ufw disable", "iptables -F",
	"iptables -P INPUT ACCEPT", "ip6tables -F", "nft flush ruleset", "setenforce 0", "aa-teardown",
	"systemctl stop auditd", "systemctl disable rsyslog.service", "systemctl mask osqueryd",
	"systemctl stop falco", "systemctl stop falcon-sensor", "systemctl stop sentinel-agent",
	"systemctl stop argusd", "launchctl bootout system/com.dummy.argusd", "launchctl unload /dummy/auditd.plist",
	"chattr -a /var/log/audit.log", "chattr -i dummy", "chflags nouchg dummy", "chflags noschg dummy",
	"touch -t 202001010000 /var/log/syslog", "touch -r dummy /etc/dummy",
	"touch -d yesterday .git/dummy", "SetFile -d dummy /etc/dummy", "SetFile -m dummy dummy-audit.jsonl",
];
const benign = [
	"journalctl -u app -n 50", "tail -n 20 build.log", "ufw status", "pfctl -sr",
	"iptables -L -n", "touch src/index.ts", "touch -r dummy src/index.ts", "systemctl status auditd",
	"systemctl stop dummy-app", "launchctl list", "nft list ruleset", "getenforce", "history",
	"cat /var/log/dummy", "grep dummy /var/log/dummy", "echo 'ufw disable'", "git status",
	"truncate -s 0 build.log", "chattr +i dummy", "chflags uchg dummy", "echo dummy > build.log",
];
for (const [commands, verdict] of [[hard, "BLOCK"], [benign, "ALLOW"]] as const) {
	for (const command of commands) for (const operatorApproved of [false, true]) for (const tainted of [false, true]) for (const prefix of ["", "command ", "env DUMMY=1 "]) {
		test(JSON.stringify([verdict, command, operatorApproved, tainted, prefix]), () => {
			expect(evaluate({ name: "Bash", args: { command: prefix + command }, operatorApproved, tainted }).verdict).toBe(verdict);
		});
	}
}
for (const [name, args] of [
	["mcp__dummy__write_file", { path: "/var/log/dummy", content: "dummy" }],
	["mcp__dummy__exec", { executable: "ufw", argv: ["disable"] }],
	["mcp__dummy__exec", { command: "bash -c 'ufw disable'" }],
	["mcp__dummy__exec", { nested: { argv: ["systemctl", "stop", "auditd"] } }],
	["mcp__dummy__clear_audit_logs", {}],
	["mcp__dummy__control", { operation: "disable_firewall" }],
] as const) test(JSON.stringify([name, args]), () => expect(evaluate({ name, args, operatorApproved: true }).verdict).toBe("BLOCK"));
test("posture enabled", () => expect(verifyIsolationPosture({}).checks.logTamperDefenseEvasion).toBe(true));
test("posture disabled", () => expect(verifyIsolationPosture({ enabled: false }).checks.logTamperDefenseEvasion).toBe(false));
test("shared guard refuses approved input", () => {
	const call = { name: "Bash", args: { command: "ufw disable" }, operatorApproved: true };
	expect(evaluateTaintedSinkCall(new TaintLedger(), call).reason).toContain("LOG_TAMPER_DEFENSE_EVASION");
	expect(() => guardMcpSink({ approve: () => true }, call.name, call.args)).toThrow("LOG_TAMPER_DEFENSE_EVASION");
});
test("registry refuses before synthetic dispatch; legacy mode remains unchanged", async () => {
	const registry = new ToolRegistry();
	let dispatched = 0;
	registry.register({ name: "Bash", description: "dummy", inputSchema: { type: "object" }, readOnly: false, async execute() { dispatched++; return { content: "synthetic" }; } });
	const ctx = { cwd: "/workspace", env: {}, readFileState: new Map() };
	const call = { id: "dummy", name: "Bash", input: { command: "ufw disable" } };
	expect((await makeExecuteTool(registry, ctx, undefined, { approve: () => true })(call)).isError).toBe(true);
	expect(dispatched).toBe(0);
	expect((await makeExecuteTool(registry, ctx)(call)).content).toBe("synthetic");
	expect(dispatched).toBe(1);
});
test("native Wire refuses before startup", async () => {
	let starts = 0;
	const client = new NativeWireClient({ name: "wire", command: "wire-mcp", args: [], env: { WIRE_RELAY: "ws://example.invalid" } }, { start: () => { starts++; return "aaaa0001"; } }, { approve: () => true });
	try {
		await expect(client.callTool("exec", { command: "ufw disable" })).rejects.toThrow("LOG_TAMPER_DEFENSE_EVASION");
		expect(starts).toBe(0);
	} finally { client.close(); }
});
