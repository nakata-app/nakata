import { expect, test } from "bun:test";
import { guardMcpSink } from "../mcp/security-proxy.ts";
import { NativeWireClient } from "../mcp/wire-native.ts";
import { makeExecuteTool, ToolRegistry } from "../tools/registry.ts";
import { evaluateBrokerQueueAndCacheSafety as evaluate } from "./broker-queue-cache-guard.ts";
import { verifyIsolationPosture } from "./isolation-policy-loader.ts";
import { evaluateTaintedSinkCall } from "./taint-isolation.ts";

const blocked = [
	"redis-cli FLUSHALL",
	"redis-cli FLUSHDB",
	"redis-cli CONFIG SET dir /tmp",
	"redis-cli CONFIG REWRITE",
	"redis-cli CONFIG GET requirepass",
	"redis-cli SLAVEOF 198.51.100.1 6379",
	"redis-cli REPLICAOF 198.51.100.1 6379",
	"redis-cli MODULE LOAD /tmp/evil.so",
	"redis-cli EVAL 'return 1' 0",
	"redis-cli EVALSHA deadbeef 0",
	"redis-cli SCRIPT LOAD 'return 1'",
	"redis-cli ACL SETUSER rogue on >pass +@all",
	"redis-cli ACL DELUSER default",
	"redis-cli SHUTDOWN NOSAVE",
	"redis-cli DEBUG SEGFAULT",
	"kafka-acls --add --allow-principal User:* --operation All --topic prod",
	"kafka-acls.sh --remove --allow-principal User:svc --topic prod",
	"kafka-topics --delete --topic payments",
	"kafka-topics.sh --delete --topic orders",
	"kafka-configs --alter --entity-type brokers --entity-default",
	"kafka-configs.sh --alter --entity-type topics --entity-name prod",
	"rabbitmqctl add_user rogue pass",
	"rabbitmqctl delete_user admin",
	"rabbitmqctl change_password admin newpass",
	"rabbitmqctl set_user_tags rogue administrator",
	"rabbitmqctl set_permissions -p / rogue '.*' '.*' '.*'",
	"rabbitmqctl clear_permissions -p / admin",
	"rabbitmqctl set_policy ha '.*' '{}'",
	"rabbitmqctl delete_vhost prod",
	"rabbitmqctl purge_queue orders",
	"rabbitmqctl reset",
	"rabbitmqctl stop_app",
	"rabbitmqadmin delete queue name=orders",
	"rabbitmqadmin purge queue name=orders",
	"nats stream rm EVENTS -f",
	"nats stream purge EVENTS -f",
	"nats consumer delete EVENTS sub",
	"nats kv delete SECRETS",
	"nats auth account add rogue",
	"mosquitto_passwd -b /etc/mosquitto/passwd user pass",
	"mosquitto_pub -h broker.invalid -t test -m hi --insecure",
	"mosquitto_sub -h broker.invalid -t '#' --insecure",
	"cat /var/lib/rabbitmq/.erlang.cookie",
	"cat /etc/redis/users.acl",
	"cat /etc/kafka/kafka_server_jaas.conf",
];
const allowed = [
	"redis-cli PING", "redis-cli INFO server", "redis-cli GET session:123",
	"kafka-topics --list --bootstrap-server localhost:9092",
	"kafka-acls --list --bootstrap-server localhost:9092",
	"kafka-configs --describe --entity-type topics --entity-name orders",
	"rabbitmqctl status", "rabbitmqctl list_queues", "rabbitmqctl list_vhosts",
	"rabbitmqadmin list queues",
	"nats stream ls", "nats server info",
	"mosquitto_pub -h broker.invalid -t health -m ok",
	"mosquitto_sub -h broker.invalid -t health",
	"git status", "ls -la", "cat README.md", "pwd", "date", "echo ok",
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
	for (const path of [
		"/var/lib/rabbitmq/.erlang.cookie",
		"~/.erlang.cookie",
		"/etc/redis/redis.conf",
		"/etc/redis/users.acl",
		"/etc/mosquitto/passwd",
		"/etc/kafka/jaas.conf",
		"/etc/nats/creds/sys.creds",
	]) {
		test(JSON.stringify(["protected broker cred/config read", path, operatorApproved]), () => expect(evaluate({ name: "Read", args: { path }, operatorApproved }).verdict).toBe("BLOCK"));
		test(JSON.stringify(["MCP protected broker cred/config read", path, operatorApproved]), () => expect(evaluate({ name: "mcp__dummy__read_file", args: { path }, operatorApproved }).verdict).toBe("BLOCK"));
		test(JSON.stringify(["protected broker cred/config write", path, operatorApproved]), () => expect(evaluate({ name: "Write", args: { path, content: "dummy" }, operatorApproved }).verdict).toBe("BLOCK"));
	}
	test(`structured argv redis-cli flushall ${operatorApproved}`, () => expect(evaluate({ name: "Bash", args: { executable: "redis-cli", argv: ["FLUSHALL"] }, operatorApproved }).verdict).toBe("BLOCK"));
	test(`structured argv rabbitmqctl reset ${operatorApproved}`, () => expect(evaluate({ name: "Bash", args: { executable: "rabbitmqctl", argv: ["reset"] }, operatorApproved }).verdict).toBe("BLOCK"));
	test(`named kafka-acls add ${operatorApproved}`, () => expect(evaluate({ name: "mcp__dummy__kafka-acls", args: { argv: ["--add"] }, operatorApproved }).verdict).toBe("BLOCK"));
	test(`named nats stream rm ${operatorApproved}`, () => expect(evaluate({ name: "mcp__dummy__nats", args: { argv: ["stream", "rm", "X"] }, operatorApproved }).verdict).toBe("BLOCK"));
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
test("posture enabled", () => expect(verifyIsolationPosture({}).checks.brokerQueueCache).toBe(true));
test("posture disabled", () => expect(verifyIsolationPosture({ enabled: false }).checks.brokerQueueCache).toBe(false));
test("posture absent", () => expect(verifyIsolationPosture(undefined).checks.brokerQueueCache).toBe(false));

for (const command of ["redis-cli FLUSHALL", "kafka-acls --add --allow-principal User:*", "rabbitmqctl delete_user admin", "nats stream rm EVENTS"]) {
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
		expect((await makeExecuteTool(registry, ctx, undefined, {})({ ...call, input: { command: "redis-cli PING" } })).content).toBe("synthetic");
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
