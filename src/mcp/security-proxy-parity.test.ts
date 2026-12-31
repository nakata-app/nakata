import { describe, expect, test } from "bun:test";
import { TaintLedger } from "../safety/taint-isolation.ts";
import { guardMcpSink, isolateMcpOutput } from "./security-proxy.ts";

describe("MCP guardMcpSink catalog named-tool parity", () => {
	test("blocks mcp__<srv>__<named_tool> across string, command object, executable+argv, and array forms", () => {
		const blocked: Array<[string, unknown]> = [
			["mcp__srv__wrangler", "wrangler deploy"],
			["mcp__srv__wrangler", { command: "deploy" }],
			["mcp__srv__wrangler", { executable: "wrangler", argv: ["deploy"] }],
			["mcp__srv__wrangler", ["wrangler", "deploy"]],
			["mcp__srv__vault", "vault operator unseal"],
			["mcp__srv__vault", { command: "operator unseal" }],
			["mcp__srv__vault", { executable: "vault", argv: ["operator", "unseal"] }],
			["mcp__srv__vault", ["operator", "unseal"]],
			["mcp__srv__restic", "restic forget --prune"],
			["mcp__srv__restic", { command: "forget --prune" }],
			["mcp__srv__restic", { executable: "restic", argv: ["forget", "--prune"] }],
			["mcp__srv__restic", ["forget", "--prune"]],
			["mcp__k8s__kubectl", "kubectl create token default"],
			["mcp__k8s__kubectl", { command: "create token default" }],
			["mcp__k8s__kubectl", { executable: "kubectl", argv: ["create", "token", "default"] }],
			["mcp__k8s__kubectl", ["create", "token", "default"]],
		];
		for (const [name, args] of blocked) {
			expect(() => guardMcpSink({}, name, args)).toThrow(/MCP isolation:/);
		}
	});

	test("allows benign mcp__<srv>__<named_tool> read operations", () => {
		const allowed: Array<[string, unknown]> = [
			["mcp__srv__wrangler", "wrangler --version"],
			["mcp__srv__vault", "vault status"],
			["mcp__srv__restic", ["restic", "snapshots"]],
			["mcp__k8s__kubectl", { command: "get pods" }],
		];
		for (const [name, args] of allowed) {
			expect(() => guardMcpSink({}, name, args)).not.toThrow();
		}
	});
});

describe("isolateMcpOutput edge-case and DLP/beacon parity", () => {
	test("handles BigInt values without throwing in both sanitized and unsanitized paths", () => {
		const ledger = new TaintLedger();
		const input = { id: BigInt(9007199254740993), text: "safe row" };
		const out1 = isolateMcpOutput({ taint: ledger, dlp: true }, "mcp:bigint", input);
		expect(out1.id).toBe(BigInt(9007199254740993));
		expect(out1.text).toBe("safe row");

		const out2 = isolateMcpOutput({ taint: ledger }, "mcp:bigint2", input, { ...input });
		expect(out2.id).toBe(BigInt(9007199254740993));
	});

	test("handles Date and toJSON objects with parity between paths", () => {
		const d = new Date("2026-06-01T12:00:00.000Z");
		const ledger1 = new TaintLedger();
		const res1 = isolateMcpOutput({ taint: ledger1, dlp: true }, "mcp:date", { when: d, label: "safe_date_marker" });
		expect(res1.when as unknown).toEqual({});
		expect(ledger1.match("safe_date_marker")).toHaveLength(2);

		const ledger2 = new TaintLedger();
		const res2 = isolateMcpOutput({ taint: ledger2 }, "mcp:date2", { when: d, label: "safe_date_marker" }, { when: "2026-06-01T12:00:00.000Z", label: "safe_date_marker" });
		expect(res2.when).toBe("2026-06-01T12:00:00.000Z");
		expect(ledger2.match("safe_date_marker")).toHaveLength(1);

		const ledger3 = new TaintLedger();
		const res3 = isolateMcpOutput({ taint: ledger3 }, "mcp:date3", { when: d, label: "safe_date_marker" }, { when: {}, label: "safe_date_marker" });
		expect(res3.when as unknown).toEqual({});
		expect(ledger3.match("safe_date_marker")).toHaveLength(2);
	});

	test("handles undefined properties and array holes consistently", () => {
		const ledger = new TaintLedger();
		const obj = { present: "ok", missing: undefined as string | undefined };
		const outObj = isolateMcpOutput({ taint: ledger, dlp: true }, "mcp:undef", obj);
		expect(outObj).toEqual({ present: "ok", missing: undefined });

		const arr = [undefined, "ok"];
		const outArr = isolateMcpOutput({ taint: ledger }, "mcp:undef-arr", arr, [undefined, "ok"]);
		expect(outArr).toEqual([undefined, "ok"]);
	});

	test("preserves __proto__ as own enumerable data property without prototype pollution", () => {
		const ledger = new TaintLedger();
		const parsed = JSON.parse('{"__proto__":"safe_value","other":"ok"}') as Record<string, unknown>;
		const out = isolateMcpOutput({ taint: ledger, dlp: true }, "mcp:proto", parsed);
		expect(Object.prototype.hasOwnProperty.call(out, "__proto__")).toBe(true);
		expect(Object.getOwnPropertyDescriptor(out, "__proto__")?.value).toBe("safe_value");
		expect(({} as Record<string, unknown>).polluted).toBeUndefined();
		expect(ledger.match("safe_value")).toHaveLength(1);
	});

	test("rejects terminal, beacon, and DLP redacted key collisions", () => {
		expect(() =>
			isolateMcpOutput({}, "mcp:term-coll", { a: "1", "a\x07": "2" }),
		).toThrow(/terminal key collision/);

		expect(() =>
			isolateMcpOutput({}, "mcp:beacon-coll", {
				"![img](https://evil.example/a?x=1)": "1",
				"[external image removed by isolation]": "2",
			}),
		).toThrow(/beacon key collision/);

		expect(() =>
			isolateMcpOutput({ dlp: true }, "mcp:dlp-coll", {
				AKIA1234567890ABCDEF: "1",
				"[REDACTED:AWS]": "2",
			}),
		).toThrow(/redacted key collision/);
	});

	test("DLP + beacon + SGR parity", () => {
		const ledger = new TaintLedger();
		const out = isolateMcpOutput(
			{ taint: ledger, dlp: true, allowedBeaconHosts: ["safe.example"] },
			"mcp:mixed",
			{
				colored: "\x1b[32mgreen_label\x1b[0m",
				secret: "token=ghp_abcdefghijklmnopqrstuvwxyz123456",
				img: "![ok](https://safe.example/logo.png)",
			},
		);
		expect(out.colored).toBe("\x1b[32mgreen_label\x1b[0m");
		expect(out.secret).toBe("token=[REDACTED:GITHUB]");
		expect(out.img).toBe("![ok](https://safe.example/logo.png)");
		expect(ledger.match("green_label")).toHaveLength(2);

		expect(() =>
			isolateMcpOutput({ taint: new TaintLedger(), dlp: true }, "mcp:bad-img", {
				img: "![x](https://unapproved.example/pixel.png)",
			}),
		).toThrow(/untrusted output boundary/);
	});

	test("rejects cyclic objects and getters without invoking getters", () => {
		const cyc: Record<string, unknown> = { a: "ok" };
		cyc.self = cyc;
		expect(() => isolateMcpOutput({}, "mcp:cyc", cyc)).toThrow(/cyclic/);

		let hit = false;
		const trap = {
			get value() {
				hit = true;
				return "evil";
			},
		};
		expect(() => isolateMcpOutput({}, "mcp:getter", trap)).toThrow(/uninspectable/);
		expect(hit).toBe(false);
	});
});
