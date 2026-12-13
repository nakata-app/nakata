import { expect, test } from "bun:test";
import {
	linkSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GatewayCore } from "./core.ts";
import { GatewayStore } from "./store.ts";
import {
	abortableDelay,
	MAX_BODY_BYTES,
	MAX_CONFIG_BYTES,
} from "./security.ts";
import {
	loadTelegramOffset,
	runTelegramPoll,
	saveTelegramOffset,
	sendTelegramMessage,
	type TelegramPollConfig,
} from "./telegram-poll.ts";
import {
	fetchCustomerList,
	parseCustomerList,
	parseVerifyCode,
	verifyCode,
} from "./whatsapp-sync.ts";
import { daemonScript, toJid, writeWhatsAppPersonal } from "./whatsappSetup.ts";

const token = "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ_123456789";
const jid = "15551234567@s.whatsapp.net";
const customer = {
	jid,
	email: "user@example.com",
	tier: "pro" as const,
	active: true,
};
const url = "https://worker.example/customers";
const reply = {
	ok: true,
	result: "ok",
	sessionId: "s",
	profile: "default",
	cached: false,
};
const mockFetch = (
	fn: (url: string, opts?: RequestInit) => Response | Promise<Response>,
): typeof fetch =>
	Object.assign(
		async (input: string | URL | Request, opts?: RequestInit) =>
			fn(String(input), opts),
		{ preconnect: () => {} },
	);
const json = (data: unknown) => new Response(JSON.stringify(data));
async function fixture(fn: (dir: string) => void | Promise<void>) {
	const dir = mkdtempSync(join(tmpdir(), "gen070-"));
	try {
		await fn(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
function config(dir: string): TelegramPollConfig {
	return {
		token,
		profile: "default",
		allowFrom: ["42"],
		statePath: join(dir, "offset"),
	};
}
function fakeCore(seen: string[]): GatewayCore {
	return {
		handle: async (msg: { requestId: string }) => {
			seen.push(msg.requestId);
			return reply;
		},
	} as unknown as GatewayCore;
}
function update(
	id: unknown,
	chat: unknown = 42,
	sender: unknown = 42,
	text: unknown = "hello",
) {
	return {
		update_id: id,
		message: { chat: { id: chat }, from: { id: sender }, text },
	};
}
for (const raw of [
	"true",
	"-1",
	"1.5",
	"9007199254740992",
	"1e999",
	'"NaN"',
	"null",
	'"42"',
]) {
	test(`offset rejects ${raw}`, () =>
		fixture((dir) => {
			const path = join(dir, "offset");
			writeFileSync(path, `{"offset":${raw}}`);
			expect(() => loadTelegramOffset(path)).toThrow();
		}));
}
for (const value of [
	NaN,
	Infinity,
	-1,
	1.5,
	Number.MAX_SAFE_INTEGER + 1,
	true,
]) {
	test(`save rejects ${String(value)}`, () =>
		fixture((dir) => {
			expect(() =>
				saveTelegramOffset(join(dir, "offset"), value as number),
			).toThrow();
		}));
	test(`poll interval rejects ${String(value)}`, () =>
		fixture(async (dir) => {
			await expect(
				runTelegramPoll(
					fakeCore([]),
					{ ...config(dir), pollSeconds: value as number },
					{ maxIterations: 0 },
				),
			).rejects.toThrow();
		}));
	test(`iteration limit rejects ${String(value)}`, () =>
		fixture(async (dir) => {
			await expect(
				runTelegramPoll(fakeCore([]), config(dir), {
					maxIterations: value as number,
				}),
			).rejects.toThrow();
		}));
}
for (const kind of [
	"fifo",
	"symlink",
	"hardlink",
	"sparse",
	"poison",
] as const) {
	for (const surface of ["offset", "setup"] as const) {
		test(`${surface} refuses ${kind}`, () =>
			fixture((dir) => {
				const path = join(dir, "target");
				const real = join(dir, "real");
				writeFileSync(real, surface === "offset" ? '{"offset":3}' : "{}");
				if (kind === "fifo")
					expect(Bun.spawnSync(["mkfifo", path]).exitCode).toBe(0);
				if (kind === "symlink") symlinkSync(real, path);
				if (kind === "hardlink") linkSync(real, path);
				if (kind === "sparse") {
					writeFileSync(path, "{}");
					truncateSync(path, MAX_CONFIG_BYTES + 1);
				}
				if (kind === "poison")
					writeFileSync(path, '{"offset":3,"nested":{"__proto__":1}}');
				if (surface === "offset") {
					expect(() => loadTelegramOffset(path)).toThrow();
					expect(() => saveTelegramOffset(path, 5)).toThrow();
				} else {
					const before = process.env.NAKATA_CHANNEL_GATEWAY_CONFIG;
					process.env.NAKATA_CHANNEL_GATEWAY_CONFIG = path;
					try {
						expect(() => writeWhatsAppPersonal([jid])).toThrow();
					} finally {
						if (before === undefined)
							delete process.env.NAKATA_CHANNEL_GATEWAY_CONFIG;
						else process.env.NAKATA_CHANNEL_GATEWAY_CONFIG = before;
					}
				}
			}));
	}
}
test("offset monotonic private alias write", () =>
	fixture((dir) => {
		mkdirSync(join(dir, ".nakata"));
		symlinkSync(".nakata", join(dir, ".svelka"));
		const path = join(dir, ".svelka", "offset");
		saveTelegramOffset(path, 8);
		expect(loadTelegramOffset(path)).toBe(8);
		expect(statSync(join(dir, ".nakata", "offset")).mode & 0o777).toBe(0o600);
		expect(() => saveTelegramOffset(path, 7)).toThrow("rollback");
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ offset: 8 });
	}));
test("setup canonical alias private write", () =>
	fixture((dir) => {
		mkdirSync(join(dir, ".nakata"));
		symlinkSync(".nakata", join(dir, ".svelka"));
		const before = process.env.NAKATA_CHANNEL_GATEWAY_CONFIG;
		const path = join(dir, ".svelka", "gateway.json");
		process.env.NAKATA_CHANNEL_GATEWAY_CONFIG = path;
		try {
			writeWhatsAppPersonal([jid]);
			expect(statSync(path).mode & 0o777).toBe(0o600);
			expect(
				JSON.parse(readFileSync(path, "utf8")).channels.whatsappPersonal
					.allowFrom,
			).toEqual([jid]);
		} finally {
			if (before === undefined)
				delete process.env.NAKATA_CHANNEL_GATEWAY_CONFIG;
			else process.env.NAKATA_CHANNEL_GATEWAY_CONFIG = before;
		}
	}));
for (const id of [
	true,
	-1,
	1.5,
	Number.MAX_SAFE_INTEGER,
	Number.MAX_SAFE_INTEGER + 1,
	"1",
	null,
]) {
	test(`invalid update id ${String(id)}`, () =>
		fixture(async (dir) => {
			const seen: string[] = [];
			await runTelegramPoll(fakeCore(seen), config(dir), {
				maxIterations: 1,
				fetchImpl: mockFetch(() => json({ ok: true, result: [update(id)] })),
			});
			expect(seen).toEqual([]);
			expect(loadTelegramOffset(config(dir).statePath)).toBe(0);
		}));
}
for (const id of [
	true,
	"042",
	"42\n",
	["42"],
	{ id: 42 },
	9007199254740992,
	"-0",
]) {
	test(`spoofed chat or sender ${JSON.stringify(id)}`, () =>
		fixture(async (dir) => {
			const seen: string[] = [];
			await runTelegramPoll(fakeCore(seen), config(dir), {
				maxIterations: 1,
				fetchImpl: mockFetch(() =>
					json({ ok: true, result: [update(1, id, 42), update(2, 42, id)] }),
				),
			});
			expect(seen).toEqual([]);
		}));
}
test("stale and duplicate updates do not execute; ordered batch advances", () =>
	fixture(async (dir) => {
		const seen: string[] = [];
		const cfg = config(dir);
		saveTelegramOffset(cfg.statePath, 4);
		await runTelegramPoll(fakeCore(seen), cfg, {
			maxIterations: 1,
			fetchImpl: mockFetch((u, opts) => {
				expect(opts?.redirect).toBe("error");
				expect(opts?.signal).toBeDefined();
				return u.includes("getUpdates")
					? json({
							ok: true,
							result: [update(6), update(2), update(4), update(4)],
						})
					: json({ ok: true, result: {} });
			}),
		});
		expect(seen).toEqual(["4", "6"]);
		expect(loadTelegramOffset(cfg.statePath)).toBe(7);
	}));
for (const raw of [
	"[]",
	"null",
	'{"ok":true,"result":{}}',
	'{"ok":1,"result":[]}',
	'{"ok":true,"result":[],"constructor":1}',
	"x".repeat(MAX_BODY_BYTES + 1),
]) {
	test(`poll malformed response ${raw.slice(0, 32)}`, () =>
		fixture(async (dir) => {
			const seen: string[] = [];
			await runTelegramPoll(fakeCore(seen), config(dir), {
				maxIterations: 1,
				fetchImpl: mockFetch(() => new Response(raw)),
			});
			expect(seen).toEqual([]);
			expect(loadTelegramOffset(config(dir).statePath)).toBe(0);
		}));
}
test("poll refuses redirect", () =>
	fixture(async (dir) => {
		const seen: string[] = [];
		await runTelegramPoll(fakeCore(seen), config(dir), {
			maxIterations: 1,
			fetchImpl: mockFetch((_u, opts) => {
				expect(opts?.redirect).toBe("error");
				return Response.redirect("https://other.example");
			}),
		});
		expect(seen).toEqual([]);
	}));
for (const bad of ["bad", "123:bad", `${token}\n`, `${token}/evil`]) {
	test(`token rejects ${JSON.stringify(bad)}`, () =>
		fixture(async (dir) => {
			await expect(
				runTelegramPoll(
					fakeCore([]),
					{ ...config(dir), token: bad },
					{ maxIterations: 1 },
				),
			).rejects.toThrow("token");
			expect(
				await sendTelegramMessage(
					bad,
					"42",
					"hi",
					mockFetch(() => {
						throw new Error("unexpected fetch");
					}),
				),
			).toBe(false);
		}));
}
for (const field of ["email", "jid", "renewsOn"] as const) {
	for (const value of ["x\0y", "x\u001by", "x\ny"]) {
		test(`sync refuses ${field}${JSON.stringify(value)}`, () => {
			expect(
				parseCustomerList({ customers: [{ ...customer, [field]: value }] }),
			).toBeNull();
		});
	}
}
for (const raw of [
	'{"customers":[],"__proto__":{}}',
	'{"customers":[],"constructor":1}',
	"[]",
	"null",
	"x".repeat(MAX_BODY_BYTES + 1),
]) {
	test(`sync malformed response ${raw.slice(0, 32)}`, async () => {
		expect(
			await fetchCustomerList(
				url,
				token,
				mockFetch((_u, opts) => {
					expect(opts?.redirect).toBe("error");
					return new Response(raw);
				}),
			),
		).toBeNull();
	});
}
test("sync valid response and verification", async () => {
	expect(
		await fetchCustomerList(
			url,
			token,
			mockFetch(() => json({ customers: [customer] })),
		),
	).toEqual([customer]);
	expect(
		await verifyCode(
			url,
			token,
			jid,
			"SVK-ABC123",
			mockFetch(() => json({ ok: true, email: customer.email, tier: "pro" })),
		),
	).toEqual({ ok: true, email: customer.email, tier: "pro" });
});
test("sync refuses redirect and control code", async () => {
	expect(
		await fetchCustomerList(
			url,
			token,
			mockFetch(() => Response.redirect("https://other.example")),
		),
	).toBeNull();
	expect(
		await verifyCode(
			url,
			token,
			jid,
			"SVK-ABC123\n",
			mockFetch(() => {
				throw new Error("unexpected fetch");
			}),
		),
	).toBeNull();
	expect(parseVerifyCode("SVK-ABC123\0")).toBeNull();
});
for (const bad of [
	"+15551234567\0",
	"+15551234567\n",
	"+1555\u001b1234567",
	"abc15551234567",
]) {
	test(`setup refuses input ${JSON.stringify(bad)}`, () =>
		expect(() => toJid(bad, false)).toThrow());
}
test("setup script refuses controls", () =>
	expect(() =>
		daemonScript("/bin/bun\n", "/entry", "/config", "/home", "model"),
	).toThrow());
test("core stop aborts polling request and awaits it", () =>
	fixture(async (dir) => {
		const core = new GatewayCore(new GatewayStore(join(dir, "state")), {
			run: async () => reply,
		});
		let entered!: () => void;
		const started = new Promise<void>((resolve) => {
			entered = resolve;
		});
		let aborted = false;
		const poll = runTelegramPoll(core, config(dir), {
			fetchImpl: mockFetch(
				(_u, opts) =>
					new Promise((_resolve, reject) => {
						opts?.signal?.addEventListener(
							"abort",
							() => {
								aborted = true;
								reject(new Error("aborted"));
							},
							{ once: true },
						);
						entered();
					}),
			),
		});
		await started;
		await core.stop();
		await poll;
		expect(aborted).toBe(true);
		await expect(core.runPoller(async () => {})).rejects.toThrow("stopped");
	}));
test("core stops runner and queued work", () =>
	fixture(async (dir) => {
		let entered!: () => void;
		const started = new Promise<void>((resolve) => {
			entered = resolve;
		});
		let runs = 0;
		const core = new GatewayCore(new GatewayStore(join(dir, "state")), {
			run: async (_p, _t, _s, _progress, signal) => {
				runs++;
				return new Promise((_resolve, reject) => {
					signal?.addEventListener(
						"abort",
						() => reject(new Error("aborted")),
						{ once: true },
					);
					entered();
				});
			},
		});
		const msg = {
			channel: "api" as const,
			conversationId: "c",
			requestId: "a",
			profile: "default",
			text: "hi",
		};
		const first = core.handle(msg);
		const second = core.handle({ ...msg, requestId: "b" });
		const settled = Promise.allSettled([first, second]);
		await started;
		await core.stop();
		expect((await settled).map((x) => x.status)).toEqual([
			"fulfilled",
			"rejected",
		]);
		expect(runs).toBe(1);
		await expect(core.handle(msg)).rejects.toThrow();
	}));
test("core stop clears retry timer", () =>
	fixture(async (dir) => {
		const core = new GatewayCore(new GatewayStore(join(dir, "state")), {
			run: async () => reply,
		});
		let entered!: () => void;
		const retrying = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const poll = runTelegramPoll(core, config(dir), {
			fetchImpl: mockFetch(() => new Response("bad")),
			log: (line) => {
				if (line.includes("retrying")) entered();
			},
		});
		await retrying;
		await core.stop();
		await poll;
	}));
test("delay rejects nonfinite and resolves on abort", async () => {
	expect(() => abortableDelay(Infinity)).toThrow();
	const controller = new AbortController();
	const wait = abortableDelay(60_000, controller.signal);
	controller.abort();
	await wait;
});
